/**
 * Paper2Flow — Document Normalization Pipeline
 *
 * Normalizes heterogeneous user uploads into a clean, bounded, AI-ready
 * bundle before calling the Story Crown AI Gateway:
 * - Native PDF vs scanned PDF inspection + exact page count via pdfjs-dist
 * - JPEG EXIF Orientation parsing (tags 1–8 -> 0°/90°/180°/270°)
 * - Auto-rotation & oversized photo optimization via @napi-rs/canvas
 * - WebP -> PNG conversion for broad cross-provider AI compatibility
 * - Multi-page and multi-file submission ordering & aggregate content hash
 */

import { createHash } from 'node:crypto';
import type { AiFilePart } from '@/lib/storycrown/ai/types';
import {
  DEFAULT_INGESTION_LIMITS,
  IngestionValidationError,
  estimatePdfPageCountFast,
  type AllowedUploadMimeType,
  type IngestionLimits,
} from './validation';

export type DocumentKind = 'native_pdf' | 'scanned_pdf' | 'photograph' | 'multi_file';

export interface NormalizationInputFile {
  bytes: Uint8Array;
  mimeType: AllowedUploadMimeType;
  filename: string;
  sha256: string;
}

export interface NormalizedFile {
  fileIndex: number;
  filename: string;
  originalMimeType: AllowedUploadMimeType;
  normalizedMimeType: 'application/pdf' | 'image/jpeg' | 'image/png';
  bytes: Uint8Array;
  pageCount: number;
  documentKind: 'native_pdf' | 'scanned_pdf' | 'photograph';
  rotationDegreesApplied: 0 | 90 | 180 | 270;
  normalizationsApplied: string[];
  sha256: string;
}

export interface NormalizedDocumentBundle {
  files: NormalizedFile[];
  aiFileParts: AiFilePart[];
  documentKind: DocumentKind;
  totalPages: number;
  totalNormalizedBytes: number;
  bundleSha256: string;
  normalizationsApplied: string[];
}

const MAX_NORMALIZED_IMAGE_EDGE_PX = 2400;

/**
 * Parse EXIF Orientation tag (0x0112) from a JPEG APP1 segment without full decode.
 * Returns rotation degrees required to render upright (0, 90, 180, or 270).
 */
export function parseJpegExifRotationDegrees(bytes: Uint8Array): 0 | 90 | 180 | 270 {
  if (bytes.byteLength < 14 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return 0;

  let offset = 2;
  while (offset + 4 < bytes.byteLength) {
    if (bytes[offset] !== 0xff) break;
    const marker = bytes[offset + 1];
    offset += 2;

    if (marker === 0xda || marker === 0xd9) break; // SOS or EOI
    if (offset + 2 > bytes.byteLength) break;
    const segmentLength = (bytes[offset] << 8) | bytes[offset + 1];
    if (segmentLength < 2 || offset + segmentLength > bytes.byteLength) break;

    if (marker === 0xe1 && segmentLength >= 14) {
      const exifStart = offset + 2;
      // Check "Exif\0\0"
      if (
        bytes[exifStart] === 0x45 &&
        bytes[exifStart + 1] === 0x78 &&
        bytes[exifStart + 2] === 0x69 &&
        bytes[exifStart + 3] === 0x66 &&
        bytes[exifStart + 4] === 0x00 &&
        bytes[exifStart + 5] === 0x00
      ) {
        const tiffStart = exifStart + 6;
        if (tiffStart + 8 > bytes.byteLength) return 0;
        const littleEndian = bytes[tiffStart] === 0x49 && bytes[tiffStart + 1] === 0x49;
        const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        const firstIfdOffset = view.getUint32(tiffStart + 4, littleEndian);
        const ifdStart = tiffStart + firstIfdOffset;
        if (ifdStart + 2 > bytes.byteLength) return 0;
        const entryCount = view.getUint16(ifdStart, littleEndian);

        for (let i = 0; i < entryCount; i += 1) {
          const entryOffset = ifdStart + 2 + i * 12;
          if (entryOffset + 12 > bytes.byteLength) break;
          const tag = view.getUint16(entryOffset, littleEndian);
          if (tag === 0x0112) {
            const orientation = view.getUint16(entryOffset + 8, littleEndian);
            switch (orientation) {
              case 3:
                return 180;
              case 6:
                return 90;
              case 8:
                return 270;
              default:
                return 0;
            }
          }
        }
      }
    }

    offset += segmentLength;
  }

  return 0;
}

export interface PdfInspectionResult {
  pageCount: number;
  hasSelectableText: boolean;
}

/**
 * Inspect PDF page count and text-layer presence using pdfjs-dist when available,
 * with a deterministic fallback if pdfjs fails on an unusual PDF.
 */
export async function inspectPdfStructure(bytes: Uint8Array): Promise<PdfInspectionResult> {
  try {
    const pdfjs = await import('pdfjs-dist/legacy/build/pdf.mjs');
    const loadingTask = pdfjs.getDocument({
      data: new Uint8Array(bytes),
      verbosity: 0,
    });
    const pdf = await loadingTask.promise;
    try {
      const pageCount = Math.max(1, pdf.numPages);
      let extractedChars = 0;
      const samplePages = Math.min(pageCount, 3);
      for (let pageNum = 1; pageNum <= samplePages; pageNum += 1) {
        const page = await pdf.getPage(pageNum);
        const content = await page.getTextContent();
        for (const item of content.items) {
          if ('str' in item && typeof item.str === 'string') {
            extractedChars += item.str.trim().length;
          }
        }
        page.cleanup();
      }
      return {
        pageCount,
        hasSelectableText: extractedChars >= 25,
      };
    } finally {
      await loadingTask.destroy();
    }
  } catch {
    return {
      pageCount: estimatePdfPageCountFast(bytes),
      hasSelectableText: false,
    };
  }
}

/**
 * Normalize an image buffer when rotation, WebP transcoding, or oversized edge
 * downscaling is required. Leaves already-clean, upright JPEG/PNG bytes untouched
 * to avoid unnecessary recompression loss.
 */
async function normalizeImageFile(
  file: NormalizationInputFile,
): Promise<{
  bytes: Uint8Array;
  mimeType: 'image/jpeg' | 'image/png';
  rotationDegreesApplied: 0 | 90 | 180 | 270;
  normalizationsApplied: string[];
}> {
  const normalizationsApplied: string[] = [];
  const rotation =
    file.mimeType === 'image/jpeg' ? parseJpegExifRotationDegrees(file.bytes) : 0;
  const needsWebpTranscode = file.mimeType === 'image/webp';

  if (rotation === 0 && !needsWebpTranscode && file.bytes.byteLength <= 4 * 1024 * 1024) {
    return {
      bytes: file.bytes,
      mimeType: file.mimeType === 'image/png' ? 'image/png' : 'image/jpeg',
      rotationDegreesApplied: 0,
      normalizationsApplied,
    };
  }

  try {
    const { createCanvas, loadImage } = await import('@napi-rs/canvas');
    const img = await loadImage(Buffer.from(file.bytes));
    const srcWidth = img.width;
    const srcHeight = img.height;

    const longestEdge = Math.max(srcWidth, srcHeight);
    const scale =
      longestEdge > MAX_NORMALIZED_IMAGE_EDGE_PX
        ? MAX_NORMALIZED_IMAGE_EDGE_PX / longestEdge
        : 1;

    if (scale < 1) normalizationsApplied.push(`downscaled:${Math.round(scale * 100)}pct`);
    if (rotation !== 0) normalizationsApplied.push(`exif_rotated:${rotation}deg`);
    if (needsWebpTranscode) normalizationsApplied.push('transcoded:webp_to_png');

    // If image did not actually need rotation, downscaling, or transcoding, keep original
    if (normalizationsApplied.length === 0) {
      return {
        bytes: file.bytes,
        mimeType: file.mimeType === 'image/png' ? 'image/png' : 'image/jpeg',
        rotationDegreesApplied: 0,
        normalizationsApplied,
      };
    }

    const scaledW = Math.max(1, Math.round(srcWidth * scale));
    const scaledH = Math.max(1, Math.round(srcHeight * scale));
    const swapAxes = rotation === 90 || rotation === 270;
    const outW = swapAxes ? scaledH : scaledW;
    const outH = swapAxes ? scaledW : scaledH;

    const canvas = createCanvas(outW, outH);
    const ctx = canvas.getContext('2d');
    ctx.translate(outW / 2, outH / 2);
    if (rotation !== 0) {
      ctx.rotate((rotation * Math.PI) / 180);
    }
    ctx.drawImage(img, -scaledW / 2, -scaledH / 2, scaledW, scaledH);

    const outMime: 'image/jpeg' | 'image/png' =
      file.mimeType === 'image/jpeg' ? 'image/jpeg' : 'image/png';
    const outBuffer =
      outMime === 'image/jpeg'
        ? canvas.toBuffer('image/jpeg', 86)
        : canvas.toBuffer('image/png');

    return {
      bytes: new Uint8Array(outBuffer),
      mimeType: outMime,
      rotationDegreesApplied: rotation,
      normalizationsApplied,
    };
  } catch {
    // Graceful degradation if native image decoding fails on an unusual image variant
    if (needsWebpTranscode) {
      throw new IngestionValidationError('CORRUPT_DOCUMENT');
    }
    return {
      bytes: file.bytes,
      mimeType: file.mimeType === 'image/png' ? 'image/png' : 'image/jpeg',
      rotationDegreesApplied: 0,
      normalizationsApplied: ['image_normalization_passthrough'],
    };
  }
}

/**
 * Normalize one or more validated files into an ordered, AI-ready document bundle.
 */
export async function normalizeDocumentFiles(
  files: readonly NormalizationInputFile[],
  limits: IngestionLimits = DEFAULT_INGESTION_LIMITS,
): Promise<NormalizedDocumentBundle> {
  if (!files.length) {
    throw new IngestionValidationError('EMPTY_FILE');
  }

  const normalizedFiles: NormalizedFile[] = [];
  const allNormalizations: string[] = [];
  let totalPages = 0;
  let totalNormalizedBytes = 0;

  for (let index = 0; index < files.length; index += 1) {
    const file = files[index];
    if (file.mimeType === 'application/pdf') {
      const inspection = await inspectPdfStructure(file.bytes);
      if (inspection.pageCount > limits.maxPdfPages) {
        throw new IngestionValidationError('PDF_PAGE_LIMIT_EXCEEDED');
      }
      const kind = inspection.hasSelectableText ? 'native_pdf' : 'scanned_pdf';
      const notes = [`pdf_classified:${kind}`, `pages:${inspection.pageCount}`];
      normalizedFiles.push({
        fileIndex: index,
        filename: file.filename,
        originalMimeType: file.mimeType,
        normalizedMimeType: 'application/pdf',
        bytes: file.bytes,
        pageCount: inspection.pageCount,
        documentKind: kind,
        rotationDegreesApplied: 0,
        normalizationsApplied: notes,
        sha256: file.sha256,
      });
      allNormalizations.push(...notes);
      totalPages += inspection.pageCount;
      totalNormalizedBytes += file.bytes.byteLength;
    } else {
      const normalized = await normalizeImageFile(file);
      normalizedFiles.push({
        fileIndex: index,
        filename: file.filename,
        originalMimeType: file.mimeType,
        normalizedMimeType: normalized.mimeType,
        bytes: normalized.bytes,
        pageCount: 1,
        documentKind: 'photograph',
        rotationDegreesApplied: normalized.rotationDegreesApplied,
        normalizationsApplied: normalized.normalizationsApplied,
        sha256: file.sha256,
      });
      allNormalizations.push(...normalized.normalizationsApplied);
      totalPages += 1;
      totalNormalizedBytes += normalized.bytes.byteLength;
    }
  }

  if (totalPages > limits.maxPdfPages) {
    throw new IngestionValidationError('PDF_PAGE_LIMIT_EXCEEDED');
  }

  const documentKind: DocumentKind =
    normalizedFiles.length > 1
      ? 'multi_file'
      : normalizedFiles[0].documentKind;

  const bundleSha256 = createHash('sha256')
    .update(normalizedFiles.map((f) => f.sha256).join(':'))
    .digest('hex');

  const aiFileParts: AiFilePart[] = normalizedFiles.map((f) => ({
    bytes: f.bytes,
    mimeType: f.normalizedMimeType,
    filename: f.filename,
  }));

  return {
    files: normalizedFiles,
    aiFileParts,
    documentKind,
    totalPages,
    totalNormalizedBytes,
    bundleSha256,
    normalizationsApplied: allNormalizations,
  };
}
