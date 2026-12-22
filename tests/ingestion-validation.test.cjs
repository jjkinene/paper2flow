const assert = require('node:assert/strict');
const { test } = require('node:test');
const { registerTsLoader } = require('./_ts-loader.cjs');

registerTsLoader();

const {
  IngestionValidationError,
  computeSha256Hex,
  detectMimeFromMagicBytes,
  sanitizeStorageFilename,
  validateUploadBatchMetadata,
  validateUploadedFile,
} = require('../lib/paper2flow/ingestion/validation.ts');

function makePngHeader(width, height) {
  const buf = Buffer.alloc(32);
  // PNG signature
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  // IHDR chunk length & type
  buf.writeUInt32BE(13, 8);
  buf.write('IHDR', 12, 'ascii');
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  return new Uint8Array(buf);
}

function makeSimplePdf(pageCount = 1, extraBody = '') {
  const pages = Array.from({ length: pageCount }, (_, i) => `${i + 1} 0 obj << /Type /Page >> endobj`).join('\n');
  return new Uint8Array(Buffer.from(`%PDF-1.7\n${pages}\n${extraBody}\n%%EOF`, 'latin1'));
}

test('accepts valid PDF and PNG files and verifies SHA-256 integrity', async () => {
  const pdf = makeSimplePdf(2);
  const sha = computeSha256Hex(pdf);
  const result = await validateUploadedFile({
    bytes: pdf,
    declaredMimeType: 'application/pdf',
    filename: 'Clinic Intake.pdf',
    expectedSha256: sha,
  });

  assert.equal(result.mimeType, 'application/pdf');
  assert.equal(result.sha256, sha);
  assert.equal(result.estimatedPageCount, 2);
  assert.equal(result.scan.clean, true);

  const png = makePngHeader(800, 1000);
  const pngResult = await validateUploadedFile({
    bytes: png,
    declaredMimeType: 'image/png',
    filename: 'page1.png',
  });
  assert.equal(pngResult.mimeType, 'image/png');
  assert.deepEqual(pngResult.dimensions, { width: 800, height: 1000 });
});

test('rejects spoofed MIME types, mismatched integrity hashes, and executable payloads', async () => {
  const png = makePngHeader(400, 400);

  await assert.rejects(
    () => validateUploadedFile({ bytes: png, declaredMimeType: 'application/pdf' }),
    (err) => err instanceof IngestionValidationError && err.code === 'MAGIC_BYTE_MISMATCH',
  );

  await assert.rejects(
    () =>
      validateUploadedFile({
        bytes: png,
        declaredMimeType: 'image/png',
        expectedSha256: '0'.repeat(64),
      }),
    (err) => err instanceof IngestionValidationError && err.code === 'INTEGRITY_HASH_MISMATCH',
  );

  // PE executable header spoofed as JPEG
  const exeBytes = new Uint8Array([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00, 0x04, 0x00, 0x00, 0x00]);
  assert.equal(detectMimeFromMagicBytes(exeBytes), null);
  await assert.rejects(
    () => validateUploadedFile({ bytes: exeBytes, declaredMimeType: 'image/jpeg' }),
    (err) => err instanceof IngestionValidationError && err.code === 'MAGIC_BYTE_MISMATCH',
  );
});

test('blocks malicious active-content PDFs (/JavaScript, /Launch, /RichMedia)', async () => {
  for (const vector of ['/JavaScript (alert(1))', '/Launch /F (cmd.exe)', '/RichMedia <<>>']) {
    const evilPdf = makeSimplePdf(1, vector);
    await assert.rejects(
      () => validateUploadedFile({ bytes: evilPdf, declaredMimeType: 'application/pdf' }),
      (err) => err instanceof IngestionValidationError && err.code === 'MALICIOUS_CONTENT_DETECTED',
    );
  }
});

test('blocks image decompression bombs and excessive PDF page counts', async () => {
  const bombPng = makePngHeader(30_000, 30_000);
  await assert.rejects(
    () => validateUploadedFile({ bytes: bombPng, declaredMimeType: 'image/png' }),
    (err) => err instanceof IngestionValidationError && err.code === 'IMAGE_DIMENSIONS_EXCEEDED',
  );

  const hugePdf = makeSimplePdf(35);
  await assert.rejects(
    () => validateUploadedFile({ bytes: hugePdf, declaredMimeType: 'application/pdf' }),
    (err) => err instanceof IngestionValidationError && err.code === 'PDF_PAGE_LIMIT_EXCEEDED',
  );
});

test('enforces batch upload limits and sanitizes path-traversal filenames', () => {
  assert.throws(
    () =>
      validateUploadBatchMetadata(
        Array.from({ length: 11 }, () => ({ mimeType: 'image/png', byteSize: 1024 })),
      ),
    (err) => err instanceof IngestionValidationError && err.code === 'BATCH_TOO_MANY_FILES',
  );

  assert.throws(
    () =>
      validateUploadBatchMetadata([
        { mimeType: 'application/pdf', byteSize: 19 * 1024 * 1024 },
        { mimeType: 'application/pdf', byteSize: 19 * 1024 * 1024 },
        { mimeType: 'application/pdf', byteSize: 19 * 1024 * 1024 },
      ]),
    (err) => err instanceof IngestionValidationError && err.code === 'BATCH_TOO_LARGE',
  );

  assert.equal(sanitizeStorageFilename('../../secret\\evil form.pdf', 'pdf'), 'evil-form.pdf');
  assert.equal(sanitizeStorageFilename('استمارة.pdf', 'pdf'), 'document.pdf');
  assert.equal(sanitizeStorageFilename('..', 'jpg'), 'document.jpg');
});
