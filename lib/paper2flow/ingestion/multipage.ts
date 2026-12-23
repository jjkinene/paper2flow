/**
 * Paper2Flow — Controlled Multi-Page Extraction, Rendering & Canonical Merge Engine
 *
 * Solves single-request timeouts and output-token exhaustion on 3–30 page PDFs
 * and multi-file uploads by:
 * 1. Splitting documents >= 3 pages (or > 2 MB) into bounded 1–2 page batches.
 * 2. Rendering only the active batch's PDF pages to crisp, compact JPEGs
 *    (bounded memory; cleans up every page immediately).
 * 3. Merging per-batch `Paper2FlowDocumentV1` outputs into a single strict
 *    canonical document—preserving exact 1-based page numbers, sections, tables,
 *    bounding boxes, relationships, confidence, and legitimate repeated fields
 *    while removing true duplicate extractions.
 */

import {
  DEFAULT_CONFIDENCE_THRESHOLDS,
  summarizeConfidence,
  type ConfidenceThresholds,
} from '@/lib/storycrown/confidence';
import {
  PAPER2FLOW_SCHEMA_VERSION,
  Paper2FlowDocumentV1Zod,
  deriveCanonicalFieldKey,
  type BoundingBox,
  type CanonicalField,
  type CanonicalPage,
  type CanonicalRelationship,
  type CanonicalSection,
  type CanonicalTable,
  type Paper2FlowDocumentV1,
} from '@/lib/paper2flow/schema/v1';
import type { AiFilePart } from '@/lib/storycrown/ai/types';
import type { NormalizedDocumentBundle, NormalizedFile } from './normalize';
import { openPdfDocument } from './pdfjs-loader';

export const DEFAULT_PAGES_PER_BATCH = 2;
const SINGLE_SHOT_MAX_PAGES = 2;
const SINGLE_SHOT_MAX_BYTES = 2 * 1024 * 1024; // 2 MB
const HEAVY_PAGE_BYTES_THRESHOLD = 1_200_000; // > 1.2 MB/page -> 1 page per batch
const MAX_RENDERED_PAGE_EDGE_PX = 1500;
const PDF_RENDER_DPI = 120; // Crisp legible form text/checkboxes with ~45% smaller payload for faster AI inference
const NATIVE_PDF_FALLBACK_MAX_BYTES = 10 * 1024 * 1024; // 10 MB safe inline PDF fallback limit

export interface ExtractionBatchPlan {
  batchIndex: number;
  batchKey: string;
  /** Global 1-based page numbers across the entire document bundle. */
  pageNumbers: number[];
  kind: 'pdf_pages' | 'image_files';
  /** For `pdf_pages`, which normalized file index & 1-based local PDF page numbers to render. */
  sourceFileIndex?: number;
  localPdfPages?: number[];
  /** For `image_files`, which normalized file indices belong to this batch. */
  fileIndices?: number[];
}

export function shouldUseBatchExtraction(bundle: NormalizedDocumentBundle): boolean {
  if (bundle.totalPages > SINGLE_SHOT_MAX_PAGES) return true;
  if (bundle.totalNormalizedBytes > SINGLE_SHOT_MAX_BYTES) return true;
  if (bundle.files.length > SINGLE_SHOT_MAX_PAGES) return true;
  return false;
}

/**
 * Plan deterministic, resumable page batches for any single-file or multi-file bundle.
 * Each batch gets a stable `batchKey` so retries skip already-completed batches.
 */
export function planDocumentBatches(
  bundle: NormalizedDocumentBundle,
  options?: { pagesPerBatch?: number },
): ExtractionBatchPlan[] {
  const defaultBatchSize = Math.max(1, options?.pagesPerBatch ?? DEFAULT_PAGES_PER_BATCH);
  const plans: ExtractionBatchPlan[] = [];
  let globalPageCursor = 1;
  let pendingImages: Array<{ fileIndex: number; globalPage: number }> = [];

  const flushPendingImages = () => {
    while (pendingImages.length > 0) {
      const slice = pendingImages.splice(0, defaultBatchSize);
      const batchIndex = plans.length;
      const pageNumbers = slice.map((item) => item.globalPage);
      plans.push({
        batchIndex,
        batchKey: `b${batchIndex}_p${pageNumbers[0]}-${pageNumbers[pageNumbers.length - 1]}`,
        pageNumbers,
        kind: 'image_files',
        fileIndices: slice.map((item) => item.fileIndex),
      });
    }
  };

  for (const file of bundle.files) {
    if (file.normalizedMimeType === 'application/pdf') {
      flushPendingImages();
      const bytesPerPage = file.bytes.byteLength / Math.max(1, file.pageCount);
      const batchSize =
        bytesPerPage > HEAVY_PAGE_BYTES_THRESHOLD ? 1 : defaultBatchSize;

      for (let start = 1; start <= file.pageCount; start += batchSize) {
        const end = Math.min(file.pageCount, start + batchSize - 1);
        const localPdfPages: number[] = [];
        const pageNumbers: number[] = [];
        for (let p = start; p <= end; p += 1) {
          localPdfPages.push(p);
          pageNumbers.push(globalPageCursor);
          globalPageCursor += 1;
        }
        const batchIndex = plans.length;
        plans.push({
          batchIndex,
          batchKey: `b${batchIndex}_p${pageNumbers[0]}-${pageNumbers[pageNumbers.length - 1]}`,
          pageNumbers,
          kind: 'pdf_pages',
          sourceFileIndex: file.fileIndex,
          localPdfPages,
        });
      }
    } else {
      pendingImages.push({ fileIndex: file.fileIndex, globalPage: globalPageCursor });
      globalPageCursor += 1;
    }
  }

  flushPendingImages();
  return plans;
}

/**
 * Render ONLY the requested 1-based PDF pages into crisp, compact JPEG `AiFilePart`s.
 * Keeps serverless memory flat even for 30-page PDFs by cleaning up every page immediately.
 */
export async function renderPdfPageBatchToImages(
  pdfBytes: Uint8Array,
  localPageNumbers: readonly number[],
): Promise<AiFilePart[]> {
  const { createCanvas } = await import('@napi-rs/canvas');
  const loadingTask = await openPdfDocument(pdfBytes);

  const pdf = await loadingTask.promise;
  const parts: AiFilePart[] = [];

  try {
    for (const pageNum of localPageNumbers) {
      if (pageNum < 1 || pageNum > pdf.numPages) continue;
      const page = await pdf.getPage(pageNum);
      try {
        const baseViewport = page.getViewport({ scale: PDF_RENDER_DPI / 72 });
        const longestEdge = Math.max(baseViewport.width, baseViewport.height);
        const clampScale =
          longestEdge > MAX_RENDERED_PAGE_EDGE_PX
            ? (PDF_RENDER_DPI / 72) * (MAX_RENDERED_PAGE_EDGE_PX / longestEdge)
            : PDF_RENDER_DPI / 72;

        const viewport = page.getViewport({ scale: clampScale });
        const width = Math.max(1, Math.ceil(viewport.width));
        const height = Math.max(1, Math.ceil(viewport.height));

        const canvas = createCanvas(width, height);
        const ctx = canvas.getContext('2d');
        // White paper background so transparent PDFs render crisply as JPEG
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);

        const renderTask = page.render({
          canvas: null,
          canvasContext: ctx as unknown as CanvasRenderingContext2D,
          viewport,
        });
        await renderTask.promise;

        const jpegBuf = canvas.toBuffer('image/jpeg', 80);
        parts.push({
          bytes: new Uint8Array(jpegBuf),
          mimeType: 'image/jpeg',
          filename: `page-${pageNum}.jpg`,
        });
      } finally {
        page.cleanup();
      }
    }
  } finally {
    await loadingTask.destroy();
  }

  return parts;
}

export type PdfBatchRenderer = (
  file: NormalizedFile,
  localPageNumbers: readonly number[],
) => Promise<AiFilePart[]>;

/**
 * Materialize the `AiFilePart[]` payload for a single extraction batch.
 */
export async function materializeBatchAiParts(
  bundle: NormalizedDocumentBundle,
  plan: ExtractionBatchPlan,
  pdfRenderer: PdfBatchRenderer = (file, pages) => renderPdfPageBatchToImages(file.bytes, pages),
): Promise<AiFilePart[]> {
  if (plan.kind === 'image_files') {
    const indices = plan.fileIndices ?? [];
    return indices
      .map((idx) => bundle.files.find((f) => f.fileIndex === idx))
      .filter((f): f is NormalizedFile => Boolean(f))
      .map((f) => ({
        bytes: f.bytes,
        mimeType: f.normalizedMimeType,
        filename: f.filename,
      }));
  }

  const file = bundle.files.find((f) => f.fileIndex === plan.sourceFileIndex);
  if (!file) {
    throw new Error(`Missing normalized PDF file index ${plan.sourceFileIndex} for batch ${plan.batchKey}`);
  }

  try {
    const renderedParts = await pdfRenderer(file, plan.localPdfPages ?? [1]);
    if (renderedParts.length > 0) {
      return renderedParts;
    }
    throw new Error(`PDF batch renderer produced 0 pages for batch ${plan.batchKey}`);
  } catch (renderError) {
    // Resilience fallback: if rasterization fails on an unusual PDF or serverless
    // codec/font edge case, send the native PDF directly for page-scoped extraction
    // instead of crashing the job with INTERNAL_ERROR.
    if (file.bytes.byteLength <= NATIVE_PDF_FALLBACK_MAX_BYTES) {
      console.warn('PDF batch rasterization failed; falling back to native PDF page-scoped extraction', {
        batchKey: plan.batchKey,
        pageNumbers: plan.pageNumbers,
        byteLength: file.bytes.byteLength,
        errorName: renderError instanceof Error ? renderError.name : 'UnknownError',
      });
      return [
        {
          bytes: file.bytes,
          mimeType: 'application/pdf',
          filename: file.filename,
        },
      ];
    }
    throw renderError;
  }
}

// ---------------------------------------------------------------------------
// Canonical Multi-Batch Merge & Smart Deduplication
// ---------------------------------------------------------------------------

export interface CompletedBatchPayload {
  batchKey: string;
  pageNumbers: number[];
  document: Paper2FlowDocumentV1;
}

function normalizeTextForComparison(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s.,:;!?()[\]{}"'`\-_/\\]+/g, ' ')
    .trim();
}

function boundingBoxesOverlapSignificantly(a: BoundingBox | null, b: BoundingBox | null): boolean {
  if (!a || !b) return false;
  const xOverlap = Math.max(0, Math.min(a.x + a.width, b.x + b.width) - Math.max(a.x, b.x));
  const yOverlap = Math.max(0, Math.min(a.y + a.height, b.y + b.height) - Math.max(a.y, b.y));
  const intersection = xOverlap * yOverlap;
  if (intersection <= 0) return false;
  const areaA = a.width * a.height;
  const areaB = b.width * b.height;
  const union = areaA + areaB - intersection;
  return union > 0 ? intersection / union >= 0.5 : false;
}

function anchorPageNumber(
  rawPage: number | null | undefined,
  batchPageNumbers: readonly number[],
): number {
  const first = batchPageNumbers[0] ?? 1;
  if (typeof rawPage !== 'number' || !Number.isInteger(rawPage) || rawPage < 1) {
    return first;
  }
  // If model already returned an exact global page number inside this batch, keep it
  if (batchPageNumbers.includes(rawPage)) {
    return rawPage;
  }
  // If model returned a 1-based batch-relative page number (e.g. 1 or 2 for batch [3, 4]), map it
  if (rawPage >= 1 && rawPage <= batchPageNumbers.length) {
    return batchPageNumbers[rawPage - 1];
  }
  return first;
}

function sameOptions(
  a: CanonicalField['options'],
  b: CanonicalField['options'],
): boolean {
  const listA = (a ?? []).map((o) => normalizeTextForComparison(o.label)).join('|');
  const listB = (b ?? []).map((o) => normalizeTextForComparison(o.label)).join('|');
  return listA === listB;
}

/**
 * Determine if an incoming field is a true duplicate of an already-merged field.
 *
 * IMPORTANT: Legitimate repeated fields on different pages or in different sections
 * (e.g. "Full Name" in Applicant section vs Emergency Contact section, or "Signature"
 * on page 2 and page 5) MUST NEVER be deduplicated.
 */
function isTrueDuplicateField(
  existing: CanonicalField,
  incoming: CanonicalField,
  existingSectionHeading: string,
  incomingSectionHeading: string,
): boolean {
  if (existing.fieldType !== incoming.fieldType) return false;
  if (normalizeTextForComparison(existing.label) !== normalizeTextForComparison(incoming.label)) {
    return false;
  }

  const existingPage = existing.source?.pageNumber ?? null;
  const incomingPage = incoming.source?.pageNumber ?? null;
  // Different pages => distinct field occurrence (preserve!)
  if (existingPage !== null && incomingPage !== null && existingPage !== incomingPage) {
    return false;
  }

  // Different sections => distinct field occurrence (preserve!)
  if (
    existingSectionHeading &&
    incomingSectionHeading &&
    existingSectionHeading !== incomingSectionHeading
  ) {
    return false;
  }

  // Same page + same label + same type: if both have bounding boxes, only dedupe if overlapping
  const boxA = existing.source?.boundingBox ?? null;
  const boxB = incoming.source?.boundingBox ?? null;
  if (boxA && boxB) {
    return boundingBoxesOverlapSignificantly(boxA, boxB);
  }

  // Without bounding boxes, dedupe only when same page, same section, same sourceText & options
  const srcA = normalizeTextForComparison(existing.source?.sourceText ?? '');
  const srcB = normalizeTextForComparison(incoming.source?.sourceText ?? '');
  return srcA === srcB && sameOptions(existing.options, incoming.options);
}

export interface MergeBatchesMeta {
  documentId?: string | null;
  fileCount: number;
  totalPages: number;
  mimeTypes: string[];
  requestId?: string | null;
  jobId?: string | null;
  thresholds?: ConfidenceThresholds;
}

/**
 * Merge ordered per-batch `Paper2FlowDocumentV1` extractions into a single,
 * validated canonical `Paper2FlowDocumentV1`.
 */
export function mergeBatchCanonicalDocuments(
  batches: readonly CompletedBatchPayload[],
  meta: MergeBatchesMeta,
): Paper2FlowDocumentV1 {
  if (batches.length === 0) {
    throw new Error('Cannot merge zero extraction batches.');
  }

  const thresholds = meta.thresholds ?? DEFAULT_CONFIDENCE_THRESHOLDS;
  const orderedBatches = [...batches].sort(
    (a, b) => (a.pageNumbers[0] ?? 1) - (b.pageNumbers[0] ?? 1),
  );

  const primaryDoc = orderedBatches[0].document;
  const title =
    orderedBatches.find((b) => b.document.document.title.trim().length > 0)?.document.document.title ??
    'Untitled Form';
  const description =
    orderedBatches.find((b) => b.document.document.description.trim().length > 0)?.document.document
      .description ?? '';
  const sourceLanguage =
    orderedBatches.find(
      (b) => b.document.document.sourceLanguage && b.document.document.sourceLanguage !== 'und',
    )?.document.document.sourceLanguage ?? 'und';
  const textDirection =
    orderedBatches.find(
      (b) => b.document.document.textDirection && b.document.document.textDirection !== 'auto',
    )?.document.document.textDirection ?? 'auto';

  const mergedSections: CanonicalSection[] = [];
  const sectionHeadingById = new Map<string, string>();
  const mergedFields: CanonicalField[] = [];
  const mergedTables: CanonicalTable[] = [];
  const mergedRelationships: CanonicalRelationship[] = [];
  const usedFieldKeys = new Set<string>();

  for (const batch of orderedBatches) {
    const doc = batch.document;
    const sectionIdMap = new Map<string, string>();
    const fieldIdMap = new Map<string, string>();
    const tableIdMap = new Map<string, string>();

    // 1. Merge sections with anchored global page numbers
    for (const section of doc.sections) {
      const anchoredPage = anchorPageNumber(section.pageNumber, batch.pageNumbers);
      const normHeading = normalizeTextForComparison(section.heading);

      // Avoid duplicating identical continued section header on the exact same page
      const existingSamePage = mergedSections.find(
        (s) =>
          s.pageNumber === anchoredPage &&
          normalizeTextForComparison(s.heading) === normHeading,
      );
      if (existingSamePage) {
        sectionIdMap.set(section.id, existingSamePage.id);
        continue;
      }

      const newSectionId = `section_${mergedSections.length + 1}`;
      sectionIdMap.set(section.id, newSectionId);
      sectionHeadingById.set(newSectionId, normHeading);
      mergedSections.push({
        ...section,
        id: newSectionId,
        position: mergedSections.length,
        pageNumber: anchoredPage,
      });
    }

    // 2. Merge fields with anchored global page numbers & smart deduplication
    for (const field of doc.fields) {
      const anchoredPage = anchorPageNumber(field.source?.pageNumber, batch.pageNumbers);
      const mappedSectionId = field.sectionId ? (sectionIdMap.get(field.sectionId) ?? null) : null;
      const incomingSectionHeading = mappedSectionId
        ? (sectionHeadingById.get(mappedSectionId) ?? '')
        : '';

      const candidateField: CanonicalField = {
        ...field,
        sectionId: mappedSectionId,
        source: {
          pageNumber: anchoredPage,
          boundingBox: field.source?.boundingBox ?? null,
          sourceText: field.source?.sourceText ?? null,
        },
      };

      const duplicate = mergedFields.find((existing) =>
        isTrueDuplicateField(
          existing,
          candidateField,
          existing.sectionId ? (sectionHeadingById.get(existing.sectionId) ?? '') : '',
          incomingSectionHeading,
        ),
      );

      if (duplicate) {
        // Keep higher-confidence version if incoming has better score
        if ((candidateField.confidence ?? 0) > (duplicate.confidence ?? 0)) {
          duplicate.confidence = candidateField.confidence;
          if (!duplicate.source?.boundingBox && candidateField.source?.boundingBox) {
            duplicate.source = candidateField.source;
          }
        }
        fieldIdMap.set(field.id, duplicate.id);
        continue;
      }

      const newFieldId = `field_${mergedFields.length + 1}`;
      const uniqueKey = deriveCanonicalFieldKey(candidateField.label, mergedFields.length, usedFieldKeys);
      fieldIdMap.set(field.id, newFieldId);
      mergedFields.push({
        ...candidateField,
        id: newFieldId,
        key: uniqueKey,
        position: mergedFields.length,
      });
    }

    // 3. Merge tables with anchored global page numbers
    for (const table of doc.tables) {
      const anchoredPage = anchorPageNumber(table.pageNumber, batch.pageNumbers);
      const newTableId = `table_${mergedTables.length + 1}`;
      tableIdMap.set(table.id, newTableId);
      mergedTables.push({
        ...table,
        id: newTableId,
        sectionId: table.sectionId ? (sectionIdMap.get(table.sectionId) ?? null) : null,
        pageNumber: anchoredPage,
        repeatingGroupFieldId: table.repeatingGroupFieldId
          ? (fieldIdMap.get(table.repeatingGroupFieldId) ?? null)
          : null,
      });
    }

    // 4. Remap relationships cleanly
    const remapId = (id: string) =>
      sectionIdMap.get(id) ?? fieldIdMap.get(id) ?? tableIdMap.get(id) ?? null;

    for (const rel of doc.relationships) {
      const sourceId = remapId(rel.sourceId);
      const targetId = remapId(rel.targetId);
      if (!sourceId || !targetId) continue;
      const alreadyExists = mergedRelationships.some(
        (r) => r.type === rel.type && r.sourceId === sourceId && r.targetId === targetId,
      );
      if (!alreadyExists) {
        mergedRelationships.push({
          ...rel,
          id: `rel_${mergedRelationships.length + 1}`,
          sourceId,
          targetId,
        });
      }
    }
  }

  const totalPages = Math.max(1, meta.totalPages);
  const pages: CanonicalPage[] = Array.from({ length: totalPages }, (_, index) => {
    const pageNum = index + 1;
    const batchForPage = orderedBatches.find((b) => b.pageNumbers.includes(pageNum));
    const pageMeta = batchForPage?.document.pages.find((p) => p.pageNumber === pageNum);
    return {
      pageNumber: pageNum,
      width: pageMeta?.width ?? null,
      height: pageMeta?.height ?? null,
      orientation: pageMeta?.orientation ?? 'unknown',
      language: pageMeta?.language ?? sourceLanguage,
      textDirection: pageMeta?.textDirection ?? textDirection,
    };
  });

  const summary = summarizeConfidence(
    mergedFields.map((f) => ({
      confidence: f.confidence,
      validationState: f.validationState,
      reviewState: f.reviewState,
    })),
    thresholds,
  );

  const allAutoAccepted =
    mergedFields.length > 0 && mergedFields.every((f) => f.reviewState === 'auto_accepted');

  return Paper2FlowDocumentV1Zod.parse({
    schemaVersion: PAPER2FLOW_SCHEMA_VERSION,
    document: {
      id: meta.documentId ?? primaryDoc.document.id ?? null,
      title,
      description,
      sourceLanguage,
      textDirection,
      fileCount: Math.max(1, meta.fileCount),
      pageCount: totalPages,
      mimeTypes: meta.mimeTypes,
    },
    pages,
    sections: mergedSections,
    fields: mergedFields,
    tables: mergedTables,
    relationships: mergedRelationships,
    metadata: {
      product: primaryDoc.metadata.product,
      provider: primaryDoc.metadata.provider,
      model: primaryDoc.metadata.model,
      requestId: meta.requestId ?? primaryDoc.metadata.requestId ?? null,
      jobId: meta.jobId ?? primaryDoc.metadata.jobId ?? null,
      extractedAt: new Date().toISOString(),
    },
    confidence: {
      totalFields: summary.totalFields,
      scoredFields: summary.scoredFields,
      averageConfidence: summary.averageConfidence,
      minConfidence: summary.minConfidence,
      autoAcceptEligibleCount: summary.autoAcceptEligibleCount,
      normalReviewCount: summary.normalReviewCount,
      flaggedCount: summary.flaggedCount,
      highRiskCount: summary.highRiskCount,
      unresolvedHighRiskCount: summary.unresolvedHighRiskCount,
    },
    reviewStatus: allAutoAccepted ? 'auto_accepted' : 'pending_review',
  });
}
