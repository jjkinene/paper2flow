const assert = require('node:assert/strict');
const { test } = require('node:test');
const { registerTsLoader } = require('./_ts-loader.cjs');

registerTsLoader();

const { PDFDocument, createCanvas } = require('@napi-rs/canvas');
const {
  planDocumentBatches,
  renderPdfPageBatchToImages,
  materializeBatchAiParts,
  mergeBatchCanonicalDocuments,
  shouldUseBatchExtraction,
} = require('../lib/paper2flow/ingestion/multipage.ts');
const { loadPdfJs } = require('../lib/paper2flow/ingestion/pdfjs-loader.ts');
const { normalizeDocumentFiles } = require('../lib/paper2flow/ingestion/normalize.ts');
const { computeSha256Hex } = require('../lib/paper2flow/ingestion/validation.ts');
const { InMemoryDocumentJobStore } = require('../lib/paper2flow/jobs/store.ts');
const { DocumentJobRunner } = require('../lib/paper2flow/jobs/runner.ts');
const { StoryCrownAiGateway } = require('../lib/storycrown/ai/gateway.ts');
const { StoryCrownAiError } = require('../lib/storycrown/ai/types.ts');
const { InMemoryAiTelemetryStore } = require('../lib/storycrown/ai/usage-meter.ts');
const { selectRankedGeminiModels } = require('../lib/storycrown/ai/adapters/gemini.ts');
const { FormSchemaZod, buildResponseSchema } = require('../lib/validation.ts');
const { normalizeResponsePayload } = require('../lib/response-data.ts');
const { formatCsv } = require('../lib/csv.ts');
const { formatResponsesPdf, formatResponsesDocx } = require('../lib/response-export.ts');

/**
 * Generate a real multi-page PDF (native text or rasterized scanned-image pages)
 * using @napi-rs/canvas PDFDocument so pdfjs-dist renders genuine PDF pages.
 */
function buildRealPdf(pageCount, { scanned = false } = {}) {
  const doc = new PDFDocument({ title: `Test ${pageCount}-Page Form` });
  for (let p = 1; p <= pageCount; p += 1) {
    const ctx = doc.beginPage(612, 792);
    if (scanned) {
      // Rasterize page to an image and draw image only (zero selectable text -> scanned_pdf!)
      const imgCanvas = createCanvas(300, 400);
      const ictx = imgCanvas.getContext('2d');
      ictx.fillStyle = '#ffffff';
      ictx.fillRect(0, 0, 300, 400);
      ictx.fillStyle = '#111111';
      ictx.fillRect(20, 30, 200, 12);
      ictx.strokeStyle = '#333333';
      ictx.strokeRect(20, 70, 240, 24);
      ctx.drawImage(imgCanvas, 0, 0, 612, 792);
    } else {
      ctx.fillStyle = '#111827';
      ctx.font = '14px sans-serif';
      ctx.fillText(`Multi-Page Application Form — Page ${p} of ${pageCount}`, 48, 64);
      ctx.fillText(`Section ${p}: Applicant & Table Details for Page ${p}`, 48, 108);
      ctx.fillText(`Full Name (Page ${p}): _________________________`, 48, 152);
    }
    doc.endPage();
  }
  return new Uint8Array(doc.close());
}

function makeBatchExtractionJson(pageNumbers, includeTable = false) {
  const sections = pageNumbers.map((p) => ({
    heading: `Section Page ${p}`,
    instruction: `Complete page ${p}`,
    pageNumber: p,
  }));

  const fields = [];
  pageNumbers.forEach((p, idx) => {
    fields.push({
      label: 'Full Name',
      fieldType: 'short_text',
      placeholder: `Name on page ${p}`,
      required: true,
      options: null,
      confidence: 0.96,
      sectionIndex: idx,
      pageNumber: p,
      sourceText: `Full Name (Page ${p})`,
      boundingBox: { x: 0.1, y: 0.2, width: 0.5, height: 0.05 },
    });
    fields.push({
      label: `Notes Page ${p}`,
      fieldType: 'long_text',
      placeholder: '',
      required: false,
      options: null,
      confidence: 0.91,
      sectionIndex: idx,
      pageNumber: p,
      sourceText: `Notes Page ${p}`,
      boundingBox: { x: 0.1, y: 0.35, width: 0.7, height: 0.1 },
    });
  });

  const tables = includeTable
    ? [
        {
          title: `Line Items Page ${pageNumbers[0]}`,
          pageNumber: pageNumbers[0],
          columns: ['Item', 'Quantity', 'Amount'],
          rowCountHint: 4,
        },
      ]
    : [];

  return JSON.stringify({
    title: 'Global Multi-Page Intake Form',
    description: 'Combined form across all pages',
    sourceLanguage: 'en',
    textDirection: 'ltr',
    sections,
    fields,
    tables,
  });
}

test('prioritizes fast Gemini 3.7 Flash ahead of deprecated 2.5 models and respects 404 blacklist', () => {
  const ranked = selectRankedGeminiModels(
    [
      'models/gemini-2.5-pro',
      'models/gemini-2.5-flash',
      'models/gemini-3.8-flash',
      'models/gemini-3.7-flash',
      'models/gemini-3.5-flash-lite',
    ],
    'complex',
    'gemini-2.5-pro',
    'gemini-2.5-flash',
  );
  assert.equal(ranked[0], 'gemini-3.7-flash');
  assert.ok(ranked.indexOf('gemini-3.8-flash') < ranked.indexOf('gemini-2.5-pro') || !ranked.includes('gemini-2.5-pro'));

  const afterBlacklist = selectRankedGeminiModels(
    ['models/gemini-3.7-flash', 'models/gemini-3.5-flash-lite', 'models/gemini-2.5-pro'],
    'standard',
    undefined,
    undefined,
    new Set(['gemini-2.5-pro']),
  );
  assert.ok(!afterBlacklist.includes('gemini-2.5-pro'));
});

test('renders real scanned 5-page PDF into bounded page batches without loading all pages at once', async () => {
  const scanned5 = buildRealPdf(5, { scanned: true });
  const bundle = await normalizeDocumentFiles([
    {
      bytes: scanned5,
      mimeType: 'application/pdf',
      filename: 'scanned-5p.pdf',
      sha256: computeSha256Hex(scanned5),
    },
  ]);

  assert.equal(bundle.totalPages, 5);
  assert.equal(bundle.documentKind, 'scanned_pdf');
  assert.equal(shouldUseBatchExtraction(bundle), true);

  const plans = planDocumentBatches(bundle);
  assert.equal(plans.length, 3);
  assert.deepEqual(
    plans.map((p) => p.pageNumbers),
    [[1, 2], [3, 4], [5]],
  );

  // Render batch 2 (pages 3-4) directly using real pdfjs-dist + @napi-rs/canvas
  const rendered = await renderPdfPageBatchToImages(scanned5, [3, 4]);
  assert.equal(rendered.length, 2);
  assert.equal(rendered[0].mimeType, 'image/jpeg');
  assert.equal(rendered[0].bytes[0], 0xff);
  assert.equal(rendered[0].bytes[1], 0xd8);
});

test('extracts 1, 2, 3, 5, 10, and 30-page PDFs end-to-end with tables, repeated fields, and full submit/export flow', async () => {
  const cases = [
    { pages: 1, scanned: false, expectedMode: 'single_shot', expectedBatches: 1 },
    { pages: 2, scanned: true, expectedMode: 'single_shot', expectedBatches: 1 },
    { pages: 3, scanned: true, expectedMode: 'chunked_batches', expectedBatches: 2 },
    { pages: 5, scanned: true, expectedMode: 'chunked_batches', expectedBatches: 3 },
    { pages: 10, scanned: false, expectedMode: 'chunked_batches', expectedBatches: 5 },
    { pages: 30, scanned: false, expectedMode: 'chunked_batches', expectedBatches: 15 },
  ];

  for (const tc of cases) {
    const pdfBytes = buildRealPdf(tc.pages, { scanned: tc.scanned });
    const store = new InMemoryDocumentJobStore();
    const formId = `00000000-0000-4000-8000-${String(tc.pages).padStart(12, '0')}`;
    const storagePath = `owner-1/${formId}/files/0-form-${tc.pages}p.pdf`;

    await store.saveSourceDocuments([
      {
        formId,
        ownerId: 'owner-1',
        fileIndex: 0,
        storagePath,
        originalFilename: `form-${tc.pages}p.pdf`,
        mimeType: 'application/pdf',
        byteSize: pdfBytes.byteLength,
        sha256: computeSha256Hex(pdfBytes),
        pageCount: tc.pages,
        documentKind: null,
        scanStatus: 'clean',
        duplicateOfId: null,
        expiresAt: null,
      },
    ]);

    const { job } = await store.createOrGetJob({
      formId,
      ownerId: 'owner-1',
      idempotencyKey: `form:${formId}`,
    });

    let aiCallCount = 0;
    const mockAdapter = {
      id: 'gemini',
      isConfigured: () => true,
      defaultModelFor: () => 'gemini-3.7-flash',
      async executeJsonTask(req) {
        aiCallCount += 1;
        // Parse page numbers from userPrompt hint
        const m = req.userPrompt.match(/page\(s\): ([0-9, ]+)\./);
        const pageNums = m
          ? m[1].split(',').map((s) => Number(s.trim())).filter(Boolean)
          : Array.from({ length: tc.pages }, (_, i) => i + 1);
        return {
          rawText: makeBatchExtractionJson(pageNums, true),
          usage: { inputTokens: 900, outputTokens: 350, totalTokens: 1250, estimated: false },
          provider: 'gemini',
          model: 'gemini-3.7-flash',
        };
      },
    };

    const gateway = new StoryCrownAiGateway({
      adapters: [mockAdapter],
      telemetryStore: new InMemoryAiTelemetryStore(),
    });

    let savedDraft = null;
    // Use real pdfjs rendering for 3 & 5 pages; fast synthetic renderer for 10 & 30 pages to keep unit test brisk
    const fastRenderer =
      tc.pages >= 10
        ? async (_file, pages) =>
            pages.map((p) => ({
              bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
              mimeType: 'image/jpeg',
              filename: `page-${p}.jpg`,
            }))
        : undefined;

    const runner = new DocumentJobRunner({
      jobStore: store,
      aiGateway: gateway,
      downloader: { async download() { return pdfBytes; } },
      formBridge: {
        async getFormSource() { return null; },
        async saveExtractedDraft(_id, draft) { savedDraft = draft; },
        async markFormStatus() {},
      },
      pdfBatchRenderer: fastRenderer,
    });

    const outcome = await runner.executeJob(job.id);
    assert.equal(outcome.job.status, 'awaiting_review');
    assert.equal(outcome.job.progress, 100);
    assert.equal(outcome.job.normalizationSummary.extractionMode, tc.expectedMode);
    assert.equal(aiCallCount, tc.expectedBatches, `${tc.pages}-page PDF should execute ${tc.expectedBatches} batch(es)`);
    assert.equal(outcome.document.document.pageCount, tc.pages);
    // Every page had 2 distinct fields (including repeated "Full Name" across distinct pages)
    // PLUS each batch had a 3-column table ('Item', 'Quantity', 'Amount') that Phase 3 now
    // preserves as properly typed fields instead of silently dropping!
    const expectedFieldCount = tc.pages * 2 + tc.expectedBatches * 3;
    assert.equal(outcome.document.fields.length, expectedFieldCount);
    assert.equal(outcome.document.sections.length, tc.pages);
    assert.equal(outcome.document.tables.length, tc.expectedBatches);
    assert.ok(
      outcome.document.fields.some((f) => f.source && f.source.pageNumber === tc.pages),
      'final page fields must be preserved',
    );
    assert.ok(savedDraft && savedDraft.fields.length === expectedFieldCount);
    assert.ok(
      outcome.job.resultMetadata.canonicalReview &&
        outcome.job.resultMetadata.canonicalReview.totalPages === tc.pages &&
        outcome.job.resultMetadata.canonicalReview.fields.length === expectedFieldCount,
      'canonicalReview provenance snapshot must preserve every page and field for side-by-side review',
    );

    // On the 5-page PDF, verify full review/save -> public submission -> recorded response -> CSV export chain
    if (tc.pages === 5) {
      const reviewFields = savedDraft.fields.map((f, idx) => ({
        id: `10000000-0000-4000-8000-${String(idx + 1).padStart(12, '0')}`,
        formId,
        position: idx,
        label: f.label,
        fieldType: f.fieldType,
        placeholder: f.placeholder,
        required: f.required,
        options: f.options,
        confidence: f.confidence,
        confirmed: true,
      }));
      assert.equal(
        FormSchemaZod.safeParse({ title: savedDraft.title, description: savedDraft.description, fields: reviewFields }).success,
        true,
      );
      const submission = Object.fromEntries(
        reviewFields.map((f, i) => [
          f.id,
          f.fieldType === 'number'
            ? (i + 1) * 10
            : f.fieldType === 'date'
              ? '2026-12-23'
              : `Answer ${i + 1}`,
        ]),
      );
      const validatedSubmission = buildResponseSchema(reviewFields).parse(submission);
      const storedPayload = normalizeResponsePayload(validatedSubmission, reviewFields);
      const mockResponses = [
        { id: 'resp-1', formId, submittedAt: '2026-12-22T17:00:00.000Z', payload: storedPayload },
      ];
      const csv = formatCsv(reviewFields, mockResponses);
      assert.ok(csv.includes('Answer 10'), 'CSV must preserve all 5-page answers');
      const pdf = formatResponsesPdf(savedDraft.title, reviewFields, mockResponses);
      assert.equal(pdf.slice(0, 5).toString('ascii'), '%PDF-');
      const docx = formatResponsesDocx(savedDraft.title, reviewFields, mockResponses);
      assert.equal(docx.slice(0, 2).toString('ascii'), 'PK');
    }
  }
});

test('deduplicates true same-page overlaps while preserving legitimate repeated fields across sections/pages', () => {
  const baseMeta = {
    product: 'paper2flow',
    provider: 'gemini',
    model: 'gemini-3.7-flash',
    requestId: 'req-1',
    jobId: 'job-1',
    extractedAt: '2026-12-22T17:00:00.000Z',
  };
  const baseConf = {
    totalFields: 2, scoredFields: 2, averageConfidence: 0.9, minConfidence: 0.85,
    autoAcceptEligibleCount: 0, normalReviewCount: 2, flaggedCount: 0, highRiskCount: 0, unresolvedHighRiskCount: 0,
  };

  const batch1Doc = {
    schemaVersion: '1.0',
    document: { id: 'd1', title: 'Application', description: '', sourceLanguage: 'en', textDirection: 'ltr', fileCount: 1, pageCount: 2, mimeTypes: ['application/pdf'] },
    pages: [{ pageNumber: 1, width: null, height: null, orientation: 'unknown', language: 'en', textDirection: 'ltr' }],
    sections: [{ id: 's1', position: 0, heading: 'Applicant', instruction: '', pageNumber: 1, boundingBox: null }],
    fields: [
      {
        id: 'f1', key: 'full_name', sectionId: 's1', position: 0, label: 'Full Name', fieldType: 'short_text', datatype: 'string',
        placeholder: '', required: true, value: null, options: null, confidence: 0.85,
        source: { pageNumber: 1, boundingBox: { x: 0.1, y: 0.2, width: 0.4, height: 0.05, units: 'normalized' }, sourceText: 'Full Name' },
        validationState: 'valid', validationMessages: [], reviewState: 'pending', corrections: [], extractionProvenance: null,
      },
      // True duplicate on same page with overlapping bounding box and higher confidence -> should merge into f1
      {
        id: 'f2', key: 'full_name_dup', sectionId: 's1', position: 1, label: 'Full Name:', fieldType: 'short_text', datatype: 'string',
        placeholder: '', required: true, value: null, options: null, confidence: 0.97,
        source: { pageNumber: 1, boundingBox: { x: 0.11, y: 0.2, width: 0.39, height: 0.05, units: 'normalized' }, sourceText: 'Full Name:' },
        validationState: 'valid', validationMessages: [], reviewState: 'pending', corrections: [], extractionProvenance: null,
      },
    ],
    tables: [],
    relationships: [{ id: 'r1', type: 'section_contains', sourceId: 's1', targetId: 'f1', expression: null }],
    metadata: baseMeta,
    confidence: baseConf,
    reviewStatus: 'pending_review',
  };

  const batch2Doc = {
    schemaVersion: '1.0',
    document: { id: 'd1', title: 'Application', description: '', sourceLanguage: 'en', textDirection: 'ltr', fileCount: 1, pageCount: 2, mimeTypes: ['application/pdf'] },
    pages: [{ pageNumber: 3, width: null, height: null, orientation: 'unknown', language: 'en', textDirection: 'ltr' }],
    sections: [{ id: 's1', position: 0, heading: 'Emergency Contact', instruction: '', pageNumber: 3, boundingBox: null }],
    fields: [
      // Legitimate repeated "Full Name" on page 3 -> MUST be preserved!
      {
        id: 'f1', key: 'full_name', sectionId: 's1', position: 0, label: 'Full Name', fieldType: 'short_text', datatype: 'string',
        placeholder: '', required: true, value: null, options: null, confidence: 0.94,
        source: { pageNumber: 3, boundingBox: { x: 0.1, y: 0.2, width: 0.4, height: 0.05, units: 'normalized' }, sourceText: 'Full Name' },
        validationState: 'valid', validationMessages: [], reviewState: 'pending', corrections: [], extractionProvenance: null,
      },
    ],
    tables: [],
    relationships: [{ id: 'r1', type: 'section_contains', sourceId: 's1', targetId: 'f1', expression: null }],
    metadata: baseMeta,
    confidence: { ...baseConf, totalFields: 1, scoredFields: 1, normalReviewCount: 1 },
    reviewStatus: 'pending_review',
  };

  const merged = mergeBatchCanonicalDocuments(
    [
      { batchKey: 'b0_p1-2', pageNumbers: [1, 2], document: batch1Doc },
      { batchKey: 'b1_p3-3', pageNumbers: [3], document: batch2Doc },
    ],
    { documentId: 'd1', fileCount: 1, totalPages: 3, mimeTypes: ['application/pdf'] },
  );

  assert.equal(merged.fields.length, 2, 'should collapse same-page overlap but keep page 3 repeated Full Name');
  assert.equal(merged.fields[0].confidence, 0.97, 'should keep higher confidence when collapsing duplicate');
  assert.equal(merged.fields[0].key, 'full_name');
  assert.equal(merged.fields[1].key, 'full_name_2');
  assert.equal(merged.fields[1].source.pageNumber, 3);
  assert.equal(merged.relationships.length, 2);
});

test('resumes multi-page retry from failed batch without reprocessing already-completed pages', async () => {
  const pdf5 = buildRealPdf(5, { scanned: false });
  const store = new InMemoryDocumentJobStore();
  const formId = '00000000-0000-4000-8000-000000000099';
  await store.saveSourceDocuments([
    {
      formId,
      ownerId: 'owner-1',
      fileIndex: 0,
      storagePath: `owner-1/${formId}/files/0-five.pdf`,
      originalFilename: 'five.pdf',
      mimeType: 'application/pdf',
      byteSize: pdf5.byteLength,
      sha256: computeSha256Hex(pdf5),
      pageCount: 5,
      documentKind: null,
      scanStatus: 'clean',
      duplicateOfId: null,
      expiresAt: null,
    },
  ]);

  const { job } = await store.createOrGetJob({
    formId,
    ownerId: 'owner-1',
    idempotencyKey: `form:${formId}`,
  });

  const processedPageBatches = [];
  let failPage5Once = true;

  const adapter = {
    id: 'gemini',
    isConfigured: () => true,
    defaultModelFor: () => 'gemini-3.7-flash',
    async executeJsonTask(req) {
      const m = req.userPrompt.match(/page\(s\): ([0-9, ]+)\./);
      const pageNums = m[1].split(',').map((s) => Number(s.trim()));
      processedPageBatches.push(pageNums.join(','));
      if (pageNums.includes(5) && failPage5Once) {
        failPage5Once = false;
        throw new StoryCrownAiError('TIMEOUT', { provider: 'gemini', model: 'gemini-3.7-flash', retryable: true });
      }
      return {
        rawText: makeBatchExtractionJson(pageNums, false),
        usage: { inputTokens: 800, outputTokens: 250, totalTokens: 1050, estimated: false },
        provider: 'gemini',
        model: 'gemini-3.7-flash',
      };
    },
  };

  const gateway = new StoryCrownAiGateway({
    adapters: [adapter],
    telemetryStore: new InMemoryAiTelemetryStore(),
  });

  const runner = new DocumentJobRunner({
    jobStore: store,
    aiGateway: gateway,
    downloader: { async download() { return pdf5; } },
    formBridge: {
      async getFormSource() { return null; },
      async saveExtractedDraft() {},
      async markFormStatus() {},
    },
    batchConcurrency: 1,
    pdfBatchRenderer: async (_f, pages) =>
      pages.map((p) => ({ bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), mimeType: 'image/jpeg', filename: `p${p}.jpg` })),
  });

  // Run 1: pages [1,2] and [3,4] succeed and checkpoint; page [5] times out!
  await assert.rejects(() => runner.executeJob(job.id));
  const failed = await store.getJobById(job.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.canRetry, true);
  assert.equal(failed.resultMetadata.completedBatchCount, 2);
  assert.deepEqual(processedPageBatches, ['1,2', '3,4', '5']);

  // Run 2 (Retry): pages [1,2] and [3,4] MUST NOT be reprocessed; ONLY page [5] runs!
  const requeued = await store.requeueFailedJob(job.id, 'owner-1');
  assert.ok(requeued);
  const recovered = await runner.executeJob(job.id);
  assert.equal(recovered.job.status, 'awaiting_review');
  assert.equal(recovered.document.fields.length, 10);
  assert.deepEqual(processedPageBatches, ['1,2', '3,4', '5', '5']);
});

test('loads pdfjs worker in-process on globalThis and renders concurrent 4-page and 5-page scanned PDF batches', async () => {
  const pdfjs = await loadPdfJs();
  assert.ok(pdfjs && typeof pdfjs.getDocument === 'function');
  assert.ok(
    globalThis.pdfjsWorker && typeof globalThis.pdfjsWorker.WorkerMessageHandler === 'function',
    'globalThis.pdfjsWorker.WorkerMessageHandler must be pre-registered for serverless zero-filesystem worker execution',
  );

  const scanned4 = buildRealPdf(4, { scanned: true });
  const scanned5 = buildRealPdf(5, { scanned: true });

  // Exercise concurrent batch rendering (mirrors runner DEFAULT_BATCH_CONCURRENCY = 2)
  const [b0, b1, b5] = await Promise.all([
    renderPdfPageBatchToImages(scanned4, [1, 2]),
    renderPdfPageBatchToImages(scanned4, [3, 4]),
    renderPdfPageBatchToImages(scanned5, [5]),
  ]);

  assert.equal(b0.length, 2);
  assert.equal(b1.length, 2);
  assert.equal(b5.length, 1);
  for (const part of [...b0, ...b1, ...b5]) {
    assert.equal(part.mimeType, 'image/jpeg');
    assert.equal(part.bytes[0], 0xff);
    assert.equal(part.bytes[1], 0xd8);
    assert.ok(part.bytes.byteLength > 1000);
  }
});

test('falls back cleanly to native PDF page-scoped extraction when rasterizer fails on 4-page and 5-page scanned PDFs', async () => {
  for (const pageCount of [4, 5]) {
    const pdfBytes = buildRealPdf(pageCount, { scanned: true });
    const bundle = await normalizeDocumentFiles([
      {
        bytes: pdfBytes,
        mimeType: 'application/pdf',
        filename: `scanned-${pageCount}p.pdf`,
        sha256: computeSha256Hex(pdfBytes),
      },
    ]);
    assert.equal(bundle.totalPages, pageCount);

    const plans = planDocumentBatches(bundle);
    const brokenRenderer = async () => {
      throw new Error('Setting up fake worker failed: Cannot find module pdf.worker.mjs');
    };

    // Unit-check materializeBatchAiParts fallback directly
    const fallbackParts = await materializeBatchAiParts(bundle, plans[0], brokenRenderer);
    assert.equal(fallbackParts.length, 1);
    assert.equal(fallbackParts[0].mimeType, 'application/pdf');
    assert.equal(fallbackParts[0].bytes.byteLength, pdfBytes.byteLength);

    // Full end-to-end runner test with failing rasterizer -> must succeed via native PDF page-scoped fallback
    const store = new InMemoryDocumentJobStore();
    const formId = `00000000-0000-4000-8000-00000000040${pageCount}`;
    await store.saveSourceDocuments([
      {
        formId,
        ownerId: 'owner-1',
        fileIndex: 0,
        storagePath: `owner-1/${formId}/files/0-scanned-${pageCount}p.pdf`,
        originalFilename: `scanned-${pageCount}p.pdf`,
        mimeType: 'application/pdf',
        byteSize: pdfBytes.byteLength,
        sha256: computeSha256Hex(pdfBytes),
        pageCount,
        documentKind: null,
        scanStatus: 'clean',
        duplicateOfId: null,
        expiresAt: null,
      },
    ]);

    const { job } = await store.createOrGetJob({
      formId,
      ownerId: 'owner-1',
      idempotencyKey: `form:${formId}`,
    });

    const seenPrompts = [];
    const seenMimes = [];
    const adapter = {
      id: 'gemini',
      isConfigured: () => true,
      defaultModelFor: () => 'gemini-3.7-flash',
      async executeJsonTask(req) {
        seenPrompts.push(req.userPrompt);
        seenMimes.push(req.files[0].mimeType);
        const m = req.userPrompt.match(/page\(s\): ([0-9, ]+)\./);
        assert.ok(m, 'native PDF fallback prompt must specify exact page numbers');
        assert.ok(req.userPrompt.includes('Ignore all other pages in the PDF'));
        const pageNums = m[1].split(',').map((s) => Number(s.trim()));
        return {
          rawText: makeBatchExtractionJson(pageNums, true),
          usage: { inputTokens: 1100, outputTokens: 320, totalTokens: 1420, estimated: false },
          provider: 'gemini',
          model: 'gemini-3.7-flash',
        };
      },
    };

    const gateway = new StoryCrownAiGateway({
      adapters: [adapter],
      telemetryStore: new InMemoryAiTelemetryStore(),
    });

    let savedDraft = null;
    const runner = new DocumentJobRunner({
      jobStore: store,
      aiGateway: gateway,
      downloader: { async download() { return pdfBytes; } },
      formBridge: {
        async getFormSource() { return null; },
        async saveExtractedDraft(_id, draft) { savedDraft = draft; },
        async markFormStatus() {},
      },
      pdfBatchRenderer: brokenRenderer,
    });

    const expectedFieldsWithTables = pageCount * 2 + Math.ceil(pageCount / 2) * 3;
    const outcome = await runner.executeJob(job.id);
    assert.equal(outcome.job.status, 'awaiting_review');
    assert.equal(outcome.job.progress, 100);
    assert.equal(outcome.document.document.pageCount, pageCount);
    assert.equal(outcome.document.fields.length, expectedFieldsWithTables);
    assert.ok(seenMimes.every((m) => m === 'application/pdf'));
    assert.equal(seenPrompts.length, Math.ceil(pageCount / 2));
    assert.ok(savedDraft && savedDraft.fields.length === expectedFieldsWithTables);
  }
});

test('records sanitized non-secret diagnostic metadata on unexpected INTERNAL_ERROR', async () => {
  const pdf1 = buildRealPdf(1, { scanned: false });
  const store = new InMemoryDocumentJobStore();
  const formId = '00000000-0000-4000-8000-000000000555';
  await store.saveSourceDocuments([
    {
      formId,
      ownerId: 'owner-1',
      fileIndex: 0,
      storagePath: `owner-1/${formId}/files/0-one.pdf`,
      originalFilename: 'one.pdf',
      mimeType: 'application/pdf',
      byteSize: pdf1.byteLength,
      sha256: computeSha256Hex(pdf1),
      pageCount: 1,
      documentKind: null,
      scanStatus: 'clean',
      duplicateOfId: null,
      expiresAt: null,
    },
  ]);
  const { job } = await store.createOrGetJob({
    formId,
    ownerId: 'owner-1',
    idempotencyKey: `form:${formId}`,
  });

  const runner = new DocumentJobRunner({
    jobStore: store,
    aiGateway: {
      async extractDocument() {
        const err = new TypeError('Unexpected failure in /var/task/node_modules/foo.js with key=AIzaSySecret1234567890');
        throw err;
      },
    },
    downloader: { async download() { return pdf1; } },
    formBridge: {
      async getFormSource() { return null; },
      async saveExtractedDraft() {},
      async markFormStatus() {},
    },
  });

  await assert.rejects(() => runner.executeJob(job.id));
  const failed = await store.getJobById(job.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.errorCategory, 'INTERNAL_ERROR');
  assert.equal(failed.canRetry, true);
  assert.ok(failed.resultMetadata && failed.resultMetadata.lastErrorDiagnostic);
  const diag = failed.resultMetadata.lastErrorDiagnostic;
  assert.equal(diag.errorName, 'TypeError');
  assert.ok(!String(diag.messageSnippet).includes('AIzaSySecret'), 'must redact secrets from diagnostics');
  assert.ok(!String(diag.messageSnippet).includes('/var/task/'), 'must redact host filesystem paths');
});
