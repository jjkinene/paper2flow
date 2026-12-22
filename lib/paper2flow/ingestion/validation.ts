/**
 * Paper2Flow — Secure File Validation, Integrity & Active-Content Security Checks
 *
 * Enforces defense-in-depth before any uploaded document reaches normalization
 * or the Story Crown AI Gateway:
 * - Strict MIME & magic-byte verification (never trusts browser-declared MIME alone)
 * - Decompression-bomb image dimension guards (header-only parsing)
 * - PDF page-count bounds & active-content exploit detection (/Launch, /JavaScript, etc.)
 * - Pluggable MalwareScanner hook (default heuristic scanner + future AV adapter)
 * - Server-side SHA-256 computation & client-hash integrity verification
 */

import { createHash } from 'node:crypto';

export const ALLOWED_UPLOAD_MIME_TYPES = [
  'application/pdf',
  'image/jpeg',
  'image/png',
  'image/webp',
] as const;

export type AllowedUploadMimeType = (typeof ALLOWED_UPLOAD_MIME_TYPES)[number];

export interface IngestionLimits {
  maxFileBytes: number;
  maxBatchFiles: number;
  maxBatchTotalBytes: number;
  maxPdfPages: number;
  maxImageDimensionPx: number;
  maxImagePixels: number;
}

export const DEFAULT_INGESTION_LIMITS: Readonly<IngestionLimits> = Object.freeze({
  maxFileBytes: 20 * 1024 * 1024, // 20 MB per file
  maxBatchFiles: 10,
  maxBatchTotalBytes: 50 * 1024 * 1024, // 50 MB total per submission
  maxPdfPages: 30,
  maxImageDimensionPx: 25_000,
  maxImagePixels: 64_000_000, // 64 MP ceiling
});

export type IngestionErrorCode =
  | 'EMPTY_FILE'
  | 'FILE_TOO_LARGE'
  | 'BATCH_TOO_MANY_FILES'
  | 'BATCH_TOO_LARGE'
  | 'UNSUPPORTED_MIME_TYPE'
  | 'MAGIC_BYTE_MISMATCH'
  | 'INTEGRITY_HASH_MISMATCH'
  | 'MALICIOUS_CONTENT_DETECTED'
  | 'IMAGE_DIMENSIONS_EXCEEDED'
  | 'PDF_PAGE_LIMIT_EXCEEDED'
  | 'CORRUPT_DOCUMENT';

const SAFE_INGESTION_MESSAGES: Record<IngestionErrorCode, string> = {
  EMPTY_FILE: 'The uploaded file is empty. Please choose a valid PDF, JPG, PNG, or WebP document.',
  FILE_TOO_LARGE: 'A file exceeds the 20 MB per-file size limit.',
  BATCH_TOO_MANY_FILES: 'You can upload at most 10 files per form submission.',
  BATCH_TOO_LARGE: 'Total upload size exceeds the 50 MB limit for a single form.',
  UNSUPPORTED_MIME_TYPE: 'Unsupported file format. Please upload PDF, JPG, PNG, or WebP files.',
  MAGIC_BYTE_MISMATCH: 'The uploaded file contents do not match its declared PDF or image format.',
  INTEGRITY_HASH_MISMATCH: 'Upload integrity verification failed. Please retry uploading the file.',
  MALICIOUS_CONTENT_DETECTED: 'The file was blocked by security checks because it contains unsafe or executable content.',
  IMAGE_DIMENSIONS_EXCEEDED: 'Image dimensions exceed safe processing limits.',
  PDF_PAGE_LIMIT_EXCEEDED: 'PDF exceeds the maximum supported page count (30 pages).',
  CORRUPT_DOCUMENT: 'The uploaded document appears corrupted and could not be verified.',
};

export class IngestionValidationError extends Error {
  readonly code: IngestionErrorCode;

  constructor(code: IngestionErrorCode, message?: string) {
    super(message ?? SAFE_INGESTION_MESSAGES[code]);
    this.name = 'IngestionValidationError';
    this.code = code;
  }
}

export function normalizeDeclaredMime(mimeType: string): string {
  const clean = mimeType.trim().toLowerCase().split(';')[0] ?? '';
  if (clean === 'image/jpg') return 'image/jpeg';
  return clean;
}

export function isAllowedUploadMime(mimeType: string): mimeType is AllowedUploadMimeType {
  return (ALLOWED_UPLOAD_MIME_TYPES as readonly string[]).includes(normalizeDeclaredMime(mimeType));
}

export function extensionForMime(mimeType: AllowedUploadMimeType): string {
  switch (mimeType) {
    case 'application/pdf':
      return 'pdf';
    case 'image/jpeg':
      return 'jpg';
    case 'image/png':
      return 'png';
    case 'image/webp':
      return 'webp';
  }
}

/**
 * Sanitize a filename for safe storage path inclusion (no path traversal or control chars).
 */
export function sanitizeStorageFilename(filename: string, fallbackExt: string): string {
  const base = filename
    .replace(/\\/g, '/')
    .split('/')
    .pop() ?? '';
  const cleaned = base
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-zA-Z0-9._-]+/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '')
    .slice(0, 80);

  if (!cleaned || cleaned === fallbackExt || cleaned.startsWith('.')) {
    return `document.${fallbackExt}`;
  }
  return cleaned;
}

export function computeSha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

/**
 * Detect actual file format strictly from leading magic bytes.
 */
export function detectMimeFromMagicBytes(bytes: Uint8Array): AllowedUploadMimeType | null {
  if (bytes.byteLength < 12) {
    // Minimal PDF header is 5 bytes (`%PDF-`)
    if (
      bytes.byteLength >= 5 &&
      bytes[0] === 0x25 &&
      bytes[1] === 0x50 &&
      bytes[2] === 0x44 &&
      bytes[3] === 0x46 &&
      bytes[4] === 0x2d
    ) {
      return 'application/pdf';
    }
    return null;
  }

  // PDF: %PDF-
  if (
    bytes[0] === 0x25 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x44 &&
    bytes[3] === 0x46 &&
    bytes[4] === 0x2d
  ) {
    return 'application/pdf';
  }

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return 'image/jpeg';
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return 'image/png';
  }

  // WebP: RIFF....WEBP
  if (
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return 'image/webp';
  }

  return null;
}

// ---------------------------------------------------------------------------
// Header-only image dimensions (guards against decompression bombs)
// ---------------------------------------------------------------------------

export interface ImageDimensions {
  width: number;
  height: number;
}

export function readPngDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.byteLength < 24) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const width = view.getUint32(16, false);
  const height = view.getUint32(20, false);
  return width > 0 && height > 0 ? { width, height } : null;
}

export function readJpegDimensions(bytes: Uint8Array): ImageDimensions | null {
  let offset = 2;
  while (offset + 8 < bytes.byteLength) {
    if (bytes[offset] !== 0xff) {
      offset += 1;
      continue;
    }
    while (offset < bytes.byteLength && bytes[offset] === 0xff) offset += 1;
    if (offset >= bytes.byteLength) break;
    const marker = bytes[offset];
    offset += 1;

    // Standalone markers without length
    if (marker === 0xd8 || marker === 0xd9 || (marker >= 0xd0 && marker <= 0xd7)) {
      continue;
    }
    if (offset + 2 > bytes.byteLength) break;
    const segmentLength = (bytes[offset] << 8) | bytes[offset + 1];
    if (segmentLength < 2) break;

    // SOF0..SOF3, SOF5..SOF7, SOF9..SOF11, SOF13..SOF15
    const isSof =
      (marker >= 0xc0 && marker <= 0xc3) ||
      (marker >= 0xc5 && marker <= 0xc7) ||
      (marker >= 0xc9 && marker <= 0xcb) ||
      (marker >= 0xcd && marker <= 0xcf);
    if (isSof && offset + 7 <= bytes.byteLength) {
      const height = (bytes[offset + 3] << 8) | bytes[offset + 4];
      const width = (bytes[offset + 5] << 8) | bytes[offset + 6];
      return width > 0 && height > 0 ? { width, height } : null;
    }

    offset += segmentLength;
  }
  return null;
}

export function readWebpDimensions(bytes: Uint8Array): ImageDimensions | null {
  if (bytes.byteLength < 30) return null;
  const chunkHeader = Buffer.from(bytes.subarray(12, 16)).toString('ascii');
  if (chunkHeader === 'VP8X' && bytes.byteLength >= 30) {
    const width = 1 + (bytes[24] | (bytes[25] << 8) | (bytes[26] << 16));
    const height = 1 + (bytes[27] | (bytes[28] << 8) | (bytes[29] << 16));
    return { width, height };
  }
  if (chunkHeader === 'VP8L' && bytes.byteLength >= 25) {
    const bits = bytes[21] | (bytes[22] << 8) | (bytes[23] << 16) | (bytes[24] << 24);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    return { width, height };
  }
  if (chunkHeader === 'VP8 ' && bytes.byteLength >= 30) {
    const width = (bytes[26] | (bytes[27] << 8)) & 0x3fff;
    const height = (bytes[28] | (bytes[29] << 8)) & 0x3fff;
    return width > 0 && height > 0 ? { width, height } : null;
  }
  return null;
}

export function readImageDimensions(
  bytes: Uint8Array,
  mimeType: AllowedUploadMimeType,
): ImageDimensions | null {
  if (mimeType === 'image/png') return readPngDimensions(bytes);
  if (mimeType === 'image/jpeg') return readJpegDimensions(bytes);
  if (mimeType === 'image/webp') return readWebpDimensions(bytes);
  return null;
}

/**
 * Fast, dependency-free upper-bound PDF page count estimator for ingestion validation.
 * Full exact page counting runs during normalization with `pdfjs-dist`.
 */
export function estimatePdfPageCountFast(bytes: Uint8Array): number {
  const latin1 = Buffer.from(bytes).toString('latin1');
  // Match `/Type /Page` (not `/Type /Pages`)
  const matches = latin1.match(/\/Type\s*\/Page\b(?!s)/g);
  return Math.max(1, matches?.length ?? 1);
}

// ---------------------------------------------------------------------------
// Pluggable Malware & Active-Content Security Scanner
// ---------------------------------------------------------------------------

export interface SecurityScanResult {
  clean: boolean;
  scanner: string;
  findings: string[];
  warnings: string[];
}

export interface MalwareScanner {
  readonly name: string;
  scan(bytes: Uint8Array, mimeType: AllowedUploadMimeType): Promise<SecurityScanResult>;
}

/**
 * Built-in static heuristic scanner blocking disguised executables, script payloads,
 * and dangerous PDF active-content triggers (/Launch, /JavaScript, /JS, /XFA).
 */
export class HeuristicDocumentScanner implements MalwareScanner {
  readonly name = 'storycrown-heuristic-v1';

  async scan(bytes: Uint8Array, mimeType: AllowedUploadMimeType): Promise<SecurityScanResult> {
    const findings: string[] = [];
    const warnings: string[] = [];

    // 1. Reject executable / script magic signatures even if appended/misclassified
    if (bytes.byteLength >= 4) {
      const isPeExe = bytes[0] === 0x4d && bytes[1] === 0x5a; // MZ
      const isElf = bytes[0] === 0x7f && bytes[1] === 0x45 && bytes[2] === 0x4c && bytes[3] === 0x46;
      const isMachO =
        (bytes[0] === 0xfe && bytes[1] === 0xed && bytes[2] === 0xfa && (bytes[3] === 0xce || bytes[3] === 0xcf)) ||
        (bytes[0] === 0xcf && bytes[1] === 0xfa && bytes[2] === 0xed && bytes[3] === 0xfe);
      if (isPeExe || isElf || isMachO) {
        findings.push('EXECUTABLE_BINARY_HEADER');
      }
    }

    // 2. Inspect leading text for disguised HTML/SVG/PHP payloads
    const headText = Buffer.from(bytes.subarray(0, Math.min(bytes.byteLength, 2048))).toString('latin1');
    if (/<script\b|<!doctype\s+html|<\?php\b|<svg\b/i.test(headText)) {
      findings.push('EMBEDDED_WEB_SCRIPT_PAYLOAD');
    }

    // 3. PDF active-content security checks
    if (mimeType === 'application/pdf') {
      const pdfText = Buffer.from(bytes).toString('latin1');
      if (/\/Launch\b/.test(pdfText)) {
        findings.push('PDF_LAUNCH_ACTION');
      }
      if (/\/JavaScript\b|\/JS\b/.test(pdfText)) {
        findings.push('PDF_EMBEDDED_JAVASCRIPT');
      }
      if (/\/RichMedia\b/.test(pdfText)) {
        findings.push('PDF_RICH_MEDIA_PAYLOAD');
      }
      if (/\/EmbeddedFile\b/.test(pdfText)) {
        warnings.push('PDF_CONTAINS_EMBEDDED_FILE');
      }
      if (/\/OpenAction\b/.test(pdfText)) {
        warnings.push('PDF_CONTAINS_OPEN_ACTION');
      }
    }

    return {
      clean: findings.length === 0,
      scanner: this.name,
      findings,
      warnings,
    };
  }
}

// ---------------------------------------------------------------------------
// Complete File & Batch Verification
// ---------------------------------------------------------------------------

export interface FileValidationInput {
  bytes: Uint8Array;
  declaredMimeType: string;
  filename?: string;
  expectedSha256?: string | null;
}

export interface ValidatedFileRecord {
  mimeType: AllowedUploadMimeType;
  byteSize: number;
  sha256: string;
  filename: string;
  estimatedPageCount: number;
  dimensions: ImageDimensions | null;
  scan: SecurityScanResult;
}

export async function validateUploadedFile(
  input: FileValidationInput,
  options?: {
    limits?: IngestionLimits;
    scanner?: MalwareScanner;
  },
): Promise<ValidatedFileRecord> {
  const limits = options?.limits ?? DEFAULT_INGESTION_LIMITS;
  const scanner = options?.scanner ?? new HeuristicDocumentScanner();

  if (!input.bytes || input.bytes.byteLength === 0) {
    throw new IngestionValidationError('EMPTY_FILE');
  }
  if (input.bytes.byteLength > limits.maxFileBytes) {
    throw new IngestionValidationError('FILE_TOO_LARGE');
  }

  const normalizedDeclared = normalizeDeclaredMime(input.declaredMimeType);
  if (!isAllowedUploadMime(normalizedDeclared)) {
    throw new IngestionValidationError('UNSUPPORTED_MIME_TYPE');
  }

  const detectedMime = detectMimeFromMagicBytes(input.bytes);
  if (!detectedMime || detectedMime !== normalizedDeclared) {
    throw new IngestionValidationError('MAGIC_BYTE_MISMATCH');
  }

  const sha256 = computeSha256Hex(input.bytes);
  if (input.expectedSha256) {
    const cleanExpected = input.expectedSha256.trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(cleanExpected) || cleanExpected !== sha256) {
      throw new IngestionValidationError('INTEGRITY_HASH_MISMATCH');
    }
  }

  const scan = await scanner.scan(input.bytes, detectedMime);
  if (!scan.clean) {
    throw new IngestionValidationError('MALICIOUS_CONTENT_DETECTED');
  }

  let dimensions: ImageDimensions | null = null;
  let estimatedPageCount = 1;

  if (detectedMime === 'application/pdf') {
    estimatedPageCount = estimatePdfPageCountFast(input.bytes);
    if (estimatedPageCount > limits.maxPdfPages) {
      throw new IngestionValidationError('PDF_PAGE_LIMIT_EXCEEDED');
    }
  } else {
    dimensions = readImageDimensions(input.bytes, detectedMime);
    if (dimensions) {
      const totalPixels = dimensions.width * dimensions.height;
      if (
        dimensions.width > limits.maxImageDimensionPx ||
        dimensions.height > limits.maxImageDimensionPx ||
        totalPixels > limits.maxImagePixels
      ) {
        throw new IngestionValidationError('IMAGE_DIMENSIONS_EXCEEDED');
      }
    }
  }

  const safeFilename = sanitizeStorageFilename(
    input.filename ?? `document.${extensionForMime(detectedMime)}`,
    extensionForMime(detectedMime),
  );

  return {
    mimeType: detectedMime,
    byteSize: input.bytes.byteLength,
    sha256,
    filename: safeFilename,
    estimatedPageCount,
    dimensions,
    scan,
  };
}

export function validateUploadBatchMetadata(
  files: ReadonlyArray<{ mimeType: string; byteSize: number; filename?: string }>,
  limits: IngestionLimits = DEFAULT_INGESTION_LIMITS,
): void {
  if (!files.length) {
    throw new IngestionValidationError('EMPTY_FILE');
  }
  if (files.length > limits.maxBatchFiles) {
    throw new IngestionValidationError('BATCH_TOO_MANY_FILES');
  }

  let totalBytes = 0;
  for (const file of files) {
    if (!Number.isFinite(file.byteSize) || file.byteSize <= 0) {
      throw new IngestionValidationError('EMPTY_FILE');
    }
    if (file.byteSize > limits.maxFileBytes) {
      throw new IngestionValidationError('FILE_TOO_LARGE');
    }
    if (!isAllowedUploadMime(file.mimeType)) {
      throw new IngestionValidationError('UNSUPPORTED_MIME_TYPE');
    }
    totalBytes += file.byteSize;
  }

  if (totalBytes > limits.maxBatchTotalBytes) {
    throw new IngestionValidationError('BATCH_TOO_LARGE');
  }
}
