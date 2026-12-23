import 'server-only';

/**
 * Paper2Flow — Durable Document Processing Job Runner (Single-Shot + Multi-Page Batch)
 *
 * Executes the complete Phase 2 pipeline with explicit state transitions,
 * idempotency, per-batch checkpointing, retries, and safe failure recovery:
 *
 *   queued -> validating -> normalizing -> extracting (Story Crown AI Gateway)
 *     -> validating_result -> awaiting_review
 *
 * For documents >= 3 pages (or > 2 MB), splits extraction into controlled
 * 1–2 page batches, checkpoints each completed batch in `result_metadata`,
 * resumes only failed batches on retry without reprocessing completed ones,
 * and merges all pages into one strict `Paper2FlowDocumentV1`.
 */

import {
  IngestionValidationError,
  validateUploadedFile,
  type AllowedUploadMimeType,
  type MalwareScanner,
} from '../ingestion/validation';
import {
  normalizeDocumentFiles,
  type NormalizationInputFile,
} from '../ingestion/normalize';
import {
  materializeBatchAiParts,
  mergeBatchCanonicalDocuments,
  planDocumentBatches,
  shouldUseBatchExtraction,
  type CompletedBatchPayload,
  type PdfBatchRenderer,
} from '../ingestion/multipage';
import {
  Paper2FlowDocumentV1Zod,
  canonicalV1ToDraftSchema,
  type Paper2FlowDocumentV1,
} from '../schema/v1';
import {
  buildCanonicalReviewSnapshot,
  validateAndRefineCanonicalDocument,
} from '../extraction/field-intelligence';
import { ExtractionError, type DraftSchema } from '@/lib/extraction/schema';
import { StoryCrownAiError, type AiOperationRecord } from '@/lib/storycrown/ai/types';
import type { StoryCrownAiGateway } from '@/lib/storycrown/ai/gateway';
import {
  computeRetryBackoffMs,
  isRetryableJobErrorCategory,
  type DocumentJobRecord,
  type DocumentJobStore,
  type SourceDocumentRecord,
} from './types';

export interface StorageByteDownloader {
  download(storagePath: string): Promise<Uint8Array>;
}

export interface FormPersistenceBridge {
  getFormSource(formId: string): Promise<{ ownerId: string; sourcePath: string | null } | null>;
  saveExtractedDraft(formId: string, draft: DraftSchema): Promise<void>;
  markFormStatus(
    formId: string,
    status: 'processing' | 'review' | 'failed',
    errorMessage?: string | null,
  ): Promise<void>;
}

export interface DocumentJobRunnerDeps {
  jobStore: DocumentJobStore;
  downloader: StorageByteDownloader;
  aiGateway: Pick<StoryCrownAiGateway, 'extractDocument'>;
  formBridge: FormPersistenceBridge;
  scanner?: MalwareScanner;
  pdfBatchRenderer?: PdfBatchRenderer;
  batchConcurrency?: number;
  pagesPerBatch?: number;
  timeoutMs?: number;
}

export interface JobRunOutcome {
  job: DocumentJobRecord;
  document?: Paper2FlowDocumentV1;
  telemetry?: AiOperationRecord;
  skipped?: boolean;
}

interface StoredBatchCheckpoint {
  batchKey: string;
  pageNumbers: number[];
  emptyBatch?: boolean;
  document?: Paper2FlowDocumentV1;
  provider?: string;
  model?: string;
  estimatedCostUsd?: number;
}

const DEFAULT_JOB_TIMEOUT_MS = 165_000; // Fits safely inside 180s serverless route maxDuration
const DEFAULT_BATCH_CONCURRENCY = 1; // Sequential batches prevent 503 high-demand spikes and checkpoint every batch immediately

function mimeFromStoragePath(storagePath: string): AllowedUploadMimeType {
  const ext = storagePath.split('.').pop()?.toLowerCase() ?? '';
  switch (ext) {
    case 'pdf':
      return 'application/pdf';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'png':
      return 'image/png';
    case 'webp':
      return 'image/webp';
    default:
      throw new IngestionValidationError('UNSUPPORTED_MIME_TYPE');
  }
}

function sanitizeInternalErrorDiagnostic(error: unknown): Record<string, unknown> {
  if (!(error instanceof Error)) {
    return { errorName: 'NonErrorThrow' };
  }
  const errWithCode = error as Error & { code?: unknown };
  const rawMsg = typeof error.message === 'string' ? error.message : '';
  // Redact potential credentials, tokens, query params, and host filesystem prefixes
  const sanitizedMsg = rawMsg
    .replace(/(AIza[0-9A-Za-z_-]{10,}|sk-[0-9A-Za-z_-]{10,}|Bearer\s+[0-9A-Za-z._-]+|key=[^&\s]+)/gi, '[REDACTED]')
    .replace(/([A-Za-z]:\\[^\s'"]+\\|\/(?:var|home|Users|tmp)\/[^\s'"]+\/)/g, '.../')
    .slice(0, 180);

  return {
    errorName: error.name || 'Error',
    ...(typeof errWithCode.code === 'string' || typeof errWithCode.code === 'number'
      ? { errorCode: String(errWithCode.code) }
      : {}),
    ...(sanitizedMsg ? { messageSnippet: sanitizedMsg } : {}),
  };
}

function classifyFailure(error: unknown): {
  category: string;
  userMessage: string;
  retryable: boolean;
  diagnostic?: Record<string, unknown>;
} {
  if (error instanceof IngestionValidationError) {
    return {
      category: error.code,
      userMessage: error.message,
      retryable: false,
    };
  }
  if (error instanceof StoryCrownAiError) {
    return {
      category: error.category,
      userMessage: error.message,
      retryable: error.retryable && isRetryableJobErrorCategory(error.category),
      diagnostic: {
        provider: error.provider ?? null,
        model: error.model ?? null,
        ...(error.diagnostic ?? {}),
      },
    };
  }
  if (error instanceof ExtractionError) {
    return {
      category: error.code,
      userMessage: error.message,
      retryable: isRetryableJobErrorCategory(error.code),
    };
  }
  const name = error instanceof Error ? error.name : '';
  if (name === 'AbortError' || name === 'TimeoutError') {
    return {
      category: 'TIMEOUT',
      userMessage: 'Document processing timed out. You can safely retry processing.',
      retryable: true,
    };
  }
  const diagnostic = sanitizeInternalErrorDiagnostic(error);
  console.error('DocumentJobRunner internal error:', diagnostic);
  return {
    category: 'INTERNAL_ERROR',
    userMessage: 'Document processing failed unexpectedly. Please retry or upload the document again.',
    retryable: true,
    diagnostic,
  };
}

function loadExistingBatchCheckpoints(
  resultMetadata: Record<string, unknown> | null,
): Record<string, StoredBatchCheckpoint> {
  if (!resultMetadata || typeof resultMetadata !== 'object') return {};
  const raw = resultMetadata.completedBatches;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};

  const valid: Record<string, StoredBatchCheckpoint> = {};
  for (const [key, val] of Object.entries(raw as Record<string, unknown>)) {
    if (!val || typeof val !== 'object') continue;
    const entry = val as Record<string, unknown>;
    if (!Array.isArray(entry.pageNumbers)) continue;

    if (entry.emptyBatch === true) {
      valid[key] = {
        batchKey: key,
        pageNumbers: entry.pageNumbers.map(Number).filter((n) => Number.isInteger(n) && n >= 1),
        emptyBatch: true,
        estimatedCostUsd: Number(entry.estimatedCostUsd ?? 0),
      };
      continue;
    }

    const parsedDoc = Paper2FlowDocumentV1Zod.safeParse(entry.document);
    if (parsedDoc.success) {
      valid[key] = {
        batchKey: key,
        pageNumbers: entry.pageNumbers.map(Number).filter((n) => Number.isInteger(n) && n >= 1),
        document: parsedDoc.data,
        provider: typeof entry.provider === 'string' ? entry.provider : undefined,
        model: typeof entry.model === 'string' ? entry.model : undefined,
        estimatedCostUsd: Number(entry.estimatedCostUsd ?? 0),
      };
    }
  }
  return valid;
}

export class DocumentJobRunner {
  private readonly deps: DocumentJobRunnerDeps;

  constructor(deps: DocumentJobRunnerDeps) {
    this.deps = deps;
  }

  /**
   * Execute a queued durable document job end-to-end with strict idempotency
   * and per-batch resume on retry.
   */
  async executeJob(jobId: string): Promise<JobRunOutcome> {
    const claimed = await this.deps.jobStore.claimQueuedJob(jobId);
    if (!claimed) {
      const current = await this.deps.jobStore.getJobById(jobId);
      if (!current) {
        throw new Error(`Document job "${jobId}" not found.`);
      }
      return { job: current, skipped: true };
    }

    const timeoutMs = this.deps.timeoutMs ?? DEFAULT_JOB_TIMEOUT_MS;
    const signal = AbortSignal.timeout(timeoutMs);
    const completedBatches = loadExistingBatchCheckpoints(claimed.resultMetadata);
    let failedBatchKey: string | null = null;

    try {
      await this.deps.formBridge.markFormStatus(claimed.formId, 'processing', null);

      // 1. Resolve source files (multi-file `source_documents` or legacy single `forms.source_path`)
      let sourceDocs: SourceDocumentRecord[] = await this.deps.jobStore.listSourceDocuments(
        claimed.formId,
      );

      if (sourceDocs.length === 0) {
        const legacyForm = await this.deps.formBridge.getFormSource(claimed.formId);
        if (!legacyForm || !legacyForm.sourcePath) {
          throw new ExtractionError('SOURCE_UNAVAILABLE');
        }
        const mimeType = mimeFromStoragePath(legacyForm.sourcePath);
        sourceDocs = [
          {
            id: `legacy-${claimed.formId}`,
            formId: claimed.formId,
            ownerId: legacyForm.ownerId,
            fileIndex: 0,
            storagePath: legacyForm.sourcePath,
            originalFilename: legacyForm.sourcePath.split('/').pop() ?? 'original',
            mimeType,
            byteSize: 0,
            sha256: '',
            pageCount: 1,
            documentKind: null,
            scanStatus: 'pending',
            duplicateOfId: null,
            createdAt: claimed.createdAt,
            expiresAt: null,
          },
        ];
      }

      // 2. VALIDATING stage: Download bytes + verify magic bytes, integrity SHA-256 & malware scan
      const normalizationInputs: NormalizationInputFile[] = [];
      for (const doc of sourceDocs) {
        let bytes: Uint8Array;
        try {
          bytes = await this.deps.downloader.download(doc.storagePath);
        } catch {
          throw new ExtractionError('SOURCE_UNAVAILABLE');
        }

        const validated = await validateUploadedFile(
          {
            bytes,
            declaredMimeType: doc.mimeType,
            filename: doc.originalFilename,
            expectedSha256: doc.sha256 || null,
          },
          { scanner: this.deps.scanner },
        );

        normalizationInputs.push({
          bytes,
          mimeType: validated.mimeType,
          filename: validated.filename,
          sha256: validated.sha256,
        });
      }

      // 3. NORMALIZING stage: PDF inspection, EXIF orientation, WebP transcoding, multi-file bundling
      await this.deps.jobStore.transitionJob(claimed.id, 'normalizing');
      const bundle = await normalizeDocumentFiles(normalizationInputs);

      const useBatches = shouldUseBatchExtraction(bundle);
      const batchPlans = useBatches
        ? planDocumentBatches(bundle, { pagesPerBatch: this.deps.pagesPerBatch })
        : [];

      // 4. EXTRACTING stage
      await this.deps.jobStore.transitionJob(claimed.id, 'extracting', {
        progress: 45,
        normalizationSummary: {
          documentKind: bundle.documentKind,
          fileCount: bundle.files.length,
          totalPages: bundle.totalPages,
          totalNormalizedBytes: bundle.totalNormalizedBytes,
          bundleSha256: bundle.bundleSha256,
          normalizationsApplied: bundle.normalizationsApplied,
          extractionMode: useBatches ? 'chunked_batches' : 'single_shot',
          batchCount: useBatches ? batchPlans.length : 1,
        },
      });

      let finalDocument: Paper2FlowDocumentV1;
      let lastTelemetry: AiOperationRecord | undefined;
      let totalEstimatedCostUsd = 0;

      if (!useBatches) {
        // Fast single-shot path for 1–2 page documents (<= 2 MB)
        const extractionResult = await this.deps.aiGateway.extractDocument(
          {
            files: bundle.aiFileParts,
            pageCount: bundle.totalPages,
            pageNumbers: Array.from({ length: bundle.totalPages }, (_, i) => i + 1),
          },
          {
            userId: claimed.ownerId,
            product: 'paper2flow',
            documentId: claimed.formId,
            jobId: claimed.id,
            fileCount: bundle.files.length,
            pageCount: bundle.totalPages,
            signal,
          },
        );
        finalDocument = extractionResult.data;
        lastTelemetry = extractionResult.telemetry;
        totalEstimatedCostUsd = extractionResult.telemetry.estimatedCostUsd;
      } else {
        // Controlled small-batch path (3–30 pages or > 2 MB) with checkpointing & resume
        const pendingPlans = batchPlans.filter((plan) => !completedBatches[plan.batchKey]);
        const concurrency = Math.max(1, this.deps.batchConcurrency ?? DEFAULT_BATCH_CONCURRENCY);
        let cursor = 0;
        let firstBatchError: unknown = null;

        const runWorker = async () => {
          while (!firstBatchError) {
            const idx = cursor;
            cursor += 1;
            if (idx >= pendingPlans.length) break;

            const plan = pendingPlans[idx];
            try {
              const batchParts = await materializeBatchAiParts(
                bundle,
                plan,
                this.deps.pdfBatchRenderer,
              );

              const batchRes = await this.deps.aiGateway.extractDocument(
                {
                  files: batchParts,
                  pageCount: plan.pageNumbers.length,
                  pageNumbers: plan.pageNumbers,
                },
                {
                  userId: claimed.ownerId,
                  product: 'paper2flow',
                  documentId: claimed.formId,
                  jobId: claimed.id,
                  fileCount: batchParts.length,
                  pageCount: plan.pageNumbers.length,
                  signal,
                },
              );

              completedBatches[plan.batchKey] = {
                batchKey: plan.batchKey,
                pageNumbers: plan.pageNumbers,
                document: batchRes.data,
                provider: batchRes.telemetry.provider,
                model: batchRes.telemetry.model,
                estimatedCostUsd: batchRes.telemetry.estimatedCostUsd,
              };
              lastTelemetry = batchRes.telemetry;
            } catch (err) {
              // On multi-batch documents, a cover/instruction page with zero fields
              // returns INVALID_SCHEMA; mark it empty so remaining pages still succeed.
              if (
                batchPlans.length > 1 &&
                err instanceof StoryCrownAiError &&
                err.category === 'INVALID_SCHEMA'
              ) {
                completedBatches[plan.batchKey] = {
                  batchKey: plan.batchKey,
                  pageNumbers: plan.pageNumbers,
                  emptyBatch: true,
                  estimatedCostUsd: 0,
                };
              } else {
                if (!firstBatchError) {
                  firstBatchError = err;
                  failedBatchKey = plan.batchKey;
                }
                break;
              }
            }

            // Persist checkpoint progress after each completed batch so retries never repeat work
            const completedCount = Object.keys(completedBatches).length;
            const batchProgress = Math.min(
              88,
              45 + Math.round((completedCount / batchPlans.length) * 43),
            );
            await this.deps.jobStore.transitionJob(claimed.id, 'extracting', {
              progress: batchProgress,
              resultMetadata: {
                completedBatches,
                completedBatchCount: completedCount,
                totalBatchCount: batchPlans.length,
              },
            });
          }
        };

        const workerCount = Math.min(concurrency, Math.max(1, pendingPlans.length));
        await Promise.all(Array.from({ length: workerCount }, () => runWorker()));

        if (firstBatchError) {
          throw firstBatchError;
        }

        // Collect all non-empty batch documents in page order and merge into Canonical v1
        const mergedInputs: CompletedBatchPayload[] = [];
        for (const plan of batchPlans) {
          const cp = completedBatches[plan.batchKey];
          if (!cp) continue;
          totalEstimatedCostUsd += Number(cp.estimatedCostUsd ?? 0);
          if (!cp.emptyBatch && cp.document) {
            mergedInputs.push({
              batchKey: cp.batchKey,
              pageNumbers: cp.pageNumbers,
              document: cp.document,
            });
          }
        }

        if (mergedInputs.length === 0) {
          throw new StoryCrownAiError('INVALID_SCHEMA', { retryable: false });
        }

        finalDocument = mergeBatchCanonicalDocuments(mergedInputs, {
          documentId: claimed.formId,
          fileCount: bundle.files.length,
          totalPages: bundle.totalPages,
          mimeTypes: bundle.files.map((f) => f.originalMimeType),
          jobId: claimed.id,
        });
      }

      // 5. VALIDATING_RESULT stage: Run deterministic field intelligence, validation,
      //    table preservation, and persist canonical projection idempotently
      await this.deps.jobStore.transitionJob(claimed.id, 'validating_result', {
        progress: 92,
      });
      finalDocument = validateAndRefineCanonicalDocument(finalDocument);
      const canonicalReview = buildCanonicalReviewSnapshot(finalDocument);
      const draftSchema = canonicalV1ToDraftSchema(finalDocument);
      await this.deps.formBridge.saveExtractedDraft(claimed.formId, draftSchema);

      // 6. AWAITING_REVIEW stage: Ready for human-in-the-loop side-by-side review
      const finishedJob = await this.deps.jobStore.transitionJob(claimed.id, 'awaiting_review', {
        progress: 100,
        resultMetadata: {
          schemaVersion: finalDocument.schemaVersion,
          provider: lastTelemetry?.provider ?? finalDocument.metadata.provider,
          model: lastTelemetry?.model ?? finalDocument.metadata.model,
          sourceLanguage: finalDocument.document.sourceLanguage,
          textDirection: finalDocument.document.textDirection,
          totalPages: finalDocument.document.pageCount,
          batchCount: useBatches ? batchPlans.length : 1,
          fieldCount: finalDocument.fields.length,
          sectionCount: finalDocument.sections.length,
          tableCount: finalDocument.tables.length,
          confidence: finalDocument.confidence,
          estimatedCostUsd: Number(totalEstimatedCostUsd.toFixed(6)),
          canonicalReview,
        },
      });

      return {
        job: finishedJob ?? claimed,
        document: finalDocument,
        telemetry: lastTelemetry,
      };
    } catch (error) {
      const failure = classifyFailure(error);
      const canRetry = failure.retryable && claimed.attemptCount < claimed.maxAttempts;
      const nextRetryAt = canRetry
        ? new Date(Date.now() + computeRetryBackoffMs(claimed.attemptCount)).toISOString()
        : null;

      // Preserve any already-completed page batches so retry resumes without re-processing them!
      const hasCheckpoints = Object.keys(completedBatches).length > 0;
      const failureMeta: Record<string, unknown> = {};
      if (failure.diagnostic) {
        failureMeta.lastErrorDiagnostic = failure.diagnostic;
      }
      if (failedBatchKey) {
        failureMeta.failedBatchKey = failedBatchKey;
      }
      if (hasCheckpoints) {
        failureMeta.completedBatches = completedBatches;
        failureMeta.completedBatchCount = Object.keys(completedBatches).length;
      }

      await this.deps.jobStore.transitionJob(claimed.id, 'failed', {
        errorCategory: failure.category,
        errorMessage: failure.userMessage,
        canRetry,
        nextRetryAt,
        resultMetadata: Object.keys(failureMeta).length > 0 ? failureMeta : undefined,
      });

      await this.deps.formBridge.markFormStatus(claimed.formId, 'failed', failure.userMessage);
      throw error;
    }
  }
}
