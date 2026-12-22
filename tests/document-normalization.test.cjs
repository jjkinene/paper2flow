const assert = require('node:assert/strict');
const { test } = require('node:test');
const { registerTsLoader } = require('./_ts-loader.cjs');

registerTsLoader();

const {
  parseJpegExifRotationDegrees,
  normalizeDocumentFiles,
} = require('../lib/paper2flow/ingestion/normalize.ts');
const { computeSha256Hex } = require('../lib/paper2flow/ingestion/validation.ts');
const { formatResponsesPdf } = require('../lib/response-export.ts');

function buildSyntheticExifJpeg(orientationValue) {
  // Minimal SOI + APP1(Exif\0\0 + Little-Endian TIFF + 1 IFD entry 0x0112) + EOI
  const tiff = Buffer.alloc(26);
  tiff.write('II', 0, 'ascii'); // little-endian
  tiff.writeUInt16LE(42, 2); // TIFF magic
  tiff.writeUInt32LE(8, 4); // offset to IFD0
  tiff.writeUInt16LE(1, 8); // 1 entry
  tiff.writeUInt16LE(0x0112, 10); // Orientation tag
  tiff.writeUInt16LE(3, 12); // SHORT
  tiff.writeUInt32LE(1, 14); // count = 1
  tiff.writeUInt16LE(orientationValue, 18); // orientation value

  const exifHeader = Buffer.from([0x45, 0x78, 0x69, 0x66, 0x00, 0x00]); // Exif\0\0
  const segmentPayload = Buffer.concat([exifHeader, tiff]);
  const lengthBuf = Buffer.alloc(2);
  lengthBuf.writeUInt16BE(segmentPayload.length + 2, 0);

  return new Uint8Array(
    Buffer.concat([
      Buffer.from([0xff, 0xd8, 0xff, 0xe1]),
      lengthBuf,
      segmentPayload,
      Buffer.from([0xff, 0xd9]),
    ]),
  );
}

test('parses JPEG EXIF orientation tags accurately for rotated mobile photographs', () => {
  assert.equal(parseJpegExifRotationDegrees(buildSyntheticExifJpeg(1)), 0);
  assert.equal(parseJpegExifRotationDegrees(buildSyntheticExifJpeg(3)), 180);
  assert.equal(parseJpegExifRotationDegrees(buildSyntheticExifJpeg(6)), 90);
  assert.equal(parseJpegExifRotationDegrees(buildSyntheticExifJpeg(8)), 270);
});

test('normalizes real native PDF and multi-file batches with accurate page counts and bundle hash', async () => {
  const realPdf = new Uint8Array(
    formatResponsesPdf(
      'Intake Sample Form',
      [{ id: 'f1', position: 0, label: 'Full Name', fieldType: 'text' }],
      [{ id: 'r1', formId: 'form-1', submittedAt: '2026-12-21T00:00:00.000Z', payload: { f1: 'Alice Example with selectable text content' } }],
    ),
  );

  const singleBundle = await normalizeDocumentFiles([
    {
      bytes: realPdf,
      mimeType: 'application/pdf',
      filename: 'intake.pdf',
      sha256: computeSha256Hex(realPdf),
    },
  ]);

  assert.equal(singleBundle.documentKind, 'native_pdf');
  assert.equal(singleBundle.totalPages, 1);
  assert.equal(singleBundle.aiFileParts.length, 1);
  assert.match(singleBundle.bundleSha256, /^[0-9a-f]{64}$/);

  const pngBytes = new Uint8Array(
    Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
      0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
      0x00, 0x00, 0x00, 0x10, 0x00, 0x00, 0x00, 0x10,
    ]),
  );

  const multiBundle = await normalizeDocumentFiles([
    {
      bytes: realPdf,
      mimeType: 'application/pdf',
      filename: 'page1.pdf',
      sha256: computeSha256Hex(realPdf),
    },
    {
      bytes: pngBytes,
      mimeType: 'image/png',
      filename: 'page2.png',
      sha256: computeSha256Hex(pngBytes),
    },
  ]);

  assert.equal(multiBundle.documentKind, 'multi_file');
  assert.equal(multiBundle.files.length, 2);
  assert.equal(multiBundle.totalPages, 2);
  assert.equal(multiBundle.aiFileParts.length, 2);
});
