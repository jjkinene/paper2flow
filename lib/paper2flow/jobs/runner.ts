import 'server-only';

/**
 * Paper2Flow — Durable Document Processing Job Runner
 *
 * Executes the complete Phase 2 pipeline with explicit state transitions,
 * idempotency, retries, and safe failure recovery:
 *
 *   queued -> validating -> normalizing -> extracting (Story Crown AI Gateway)
 *     -> validating_result -> awaiting_review
 *
 * Any failure categorizes the error, decides whether safe retry is allowed,
 * persists user-safe status on both `document_jobs` and `forms`, and never
 * leaks secrets or raw document content.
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
  canonicalV1ToDraftSchema,
  type Paper2FlowDocumentV1,
} from '../schema/v1';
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
  timeoutMs?: number;
}

export interface JobRunOutcome {
  job: DocumentJobRecord;
  document?: Paper2FlowDocumentV1;
  telemetry?: AiOperationRecord;
  skipped?: boolean;
}

const DEFAULT_JOB_TIMEOUT_MS = 120_000;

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
  return {
    category: 'INTERNAL_ERROR',
    userMessage: 'Document processing failed unexpectedly. Please retry or upload the document again.',
    retryable: true,
  };
}

export class DocumentJobRunner {
  private readonly deps: DocumentJobRunnerDeps;

  constructor(deps: DocumentJobRunnerDeps) {
    this.deps = deps;
  }

  /**
   * Execute a queued durable document job end-to-end with strict idempotency.
   * If the job was already claimed by another request/worker, returns `{ skipped: true }`.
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

      // 4. EXTRACTING stage: Invoke Phase 1 Story Crown AI Gateway with normalized multi-file bundle
      await this.deps.jobStore.transitionJob(claimed.id, 'extracting', {
        normalizationSummary: {
          documentKind: bundle.documentKind,
          fileCount: bundle.files.length,
          totalPages: bundle.totalPages,
          totalNormalizedBytes: bundle.totalNormalizedBytes,
          bundleSha256: bundle.bundleSha256,
          normalizationsApplied: bundle.normalizationsApplied,
        },
      });

      const extractionResult = await this.deps.aiGateway.extractDocument(
        {
          files: bundle.aiFileParts,
          pageCount: bundle.totalPages,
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

      // 5. VALIDATING_RESULT stage: Project canonical schema v1 & persist idempotently
      await this.deps.jobStore.transitionJob(claimed.id, 'validating_result');
      const draftSchema = canonicalV1ToDraftSchema(extractionResult.data);
      await this.deps.formBridge.saveExtractedDraft(claimed.formId, draftSchema);

      // 6. AWAITING_REVIEW stage: Ready for human-in-the-loop review
      const finishedJob = await this.deps.jobStore.transitionJob(claimed.id, 'awaiting_review', {
        resultMetadata: {
          schemaVersion: extractionResult.data.schemaVersion,
          provider: extractionResult.telemetry.provider,
          model: extractionResult.telemetry.model,
          sourceLanguage: extractionResult.data.document.sourceLanguage,
          textDirection: extractionResult.data.document.textDirection,
          fieldCount: extractionResult.data.fields.length,
          sectionCount: extractionResult.data.sections.length,
          confidence: extractionResult.data.confidence,
          estimatedCostUsd: extractionResult.telemetry.estimatedCostUsd,
        },
      });

      return {
        job: finishedJob ?? claimed,
        document: extractionResult.data,
        telemetry: extractionResult.telemetry,
      };
    } catch (error) {
      const failure = classifyFailure(error);
      const canRetry = failure.retryable && claimed.attemptCount < claimed.maxAttempts;
      const nextRetryAt = canRetry
        ? new Date(Date.now() + computeRetryBackoffMs(claimed.attemptCount)).toISOString()
        : null;

      await this.deps.jobStore.transitionJob(claimed.id, 'failed', {
        errorCategory: failure.category,
        errorMessage: failure.userMessage,
        canRetry,
        nextRetryAt,
        resultMetadata: failure.diagnostic
          ? { lastErrorDiagnostic: failure.diagnostic }
          : undefined,
      });

      await this.deps.formBridge.markFormStatus(claimed.formId, 'failed', failure.userMessage);
      throw error;
    }
  }
}
