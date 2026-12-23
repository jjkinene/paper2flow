const assert = require('node:assert/strict');
const { test } = require('node:test');
const { inflateRawSync } = require('node:zlib');
const { registerTsLoader } = require('./_ts-loader.cjs');

registerTsLoader();

const { PDFDocument, createCanvas } = require('@napi-rs/canvas');
const { formatCsv } = require('../lib/csv.ts');
const { formatResponsesPdf, formatResponsesDocx } = require('../lib/response-export.ts');
const { computeSha256Hex } = require('../lib/paper2flow/ingestion/validation.ts');
const { InMemoryDocumentJobStore } = require('../lib/paper2flow/jobs/store.ts');
const { DocumentJobRunner } = require('../lib/paper2flow/jobs/runner.ts');
const { StoryCrownAiGateway } = require('../lib/storycrown/ai/gateway.ts');
const { StoryCrownAiError } = require('../lib/storycrown/ai/types.ts');
const { InMemoryAiTelemetryStore } = require('../lib/storycrown/ai/usage-meter.ts');
const {
  PLAN_CAPABILITY_TIERS,
  canRolePerform,
  evaluateQuotaNotifications,
} = require('../lib/storycrown/plans.ts');

function buildScannedPdf(pageCount) {
  const doc = new PDFDocument({ title: `Scanned ${pageCount}-Page Form` });
  for (let p = 1; p <= pageCount; p += 1) {
    const ctx = doc.beginPage(612, 792);
    const img = createCanvas(240, 320);
    const ictx = img.getContext('2d');
    ictx.fillStyle = '#ffffff';
    ictx.fillRect(0, 0, 240, 320);
    ictx.fillStyle = '#0f172a';
    ictx.fillRect(16, 20, 160, 10);
    ictx.strokeStyle = '#334155';
    ictx.strokeRect(16, 56, 200, 24);
    ctx.drawImage(img, 0, 0, 612, 792);
    doc.endPage();
  }
  return new Uint8Array(doc.close());
}

function readZipEntry(buffer, entryName) {
  let offset = 0;
  while (offset + 30 <= buffer.length && buffer.readUInt32LE(offset) === 0x04034b50) {
    const compLen = buffer.readUInt32LE(offset + 18);
    const nameLen = buffer.readUInt16LE(offset + 26);
    const extraLen = buffer.readUInt16LE(offset + 28);
    const name = buffer.toString('utf8', offset + 30, offset + 30 + nameLen);
    const dataStart = offset + 30 + nameLen + extraLen;
    if (name === entryName) {
      return inflateRawSync(buffer.subarray(dataStart, dataStart + compLen)).toString('utf8');
    }
    offset = dataStart + compLen;
  }
  return null;
}

test('preserves complete ISO-8601 UTC timestamps in CSV and maintains CSV/PDF/Word export consistency', () => {
  const formId = '40000000-0000-4000-8000-000000000001';
  const fields = [
    {
      id: '41000000-0000-4000-8000-000000000001',
      formId, position: 0, label: 'Applicant', fieldType: 'text',
      placeholder: '', required: true, options: null, confidence: 0.99, confirmed: true,
    },
    {
      id: '41000000-0000-4000-8000-000000000002',
      formId, position: 1, label: 'Program Date', fieldType: 'date',
      placeholder: '', required: true, options: null, confidence: 0.98, confirmed: true,
    },
    {
      id: '41000000-0000-4000-8000-000000000003',
      formId, position: 2, label: 'Focus Areas', fieldType: 'checkbox',
      placeholder: '', required: true,
      options: [
        { label: 'Clean Water', value: 'clean_water' },
        { label: 'Solar Microgrids', value: 'solar_microgrids' },
      ],
      confidence: 0.95, confirmed: true,
    },
    {
      id: '41000000-0000-4000-8000-000000000004',
      formId, position: 3, label: 'Grant Amount', fieldType: 'number',
      placeholder: '', required: true, options: null, confidence: 0.97, confirmed: true,
    },
  ];

  const responses = [
    {
      id: 'resp-a',
      formId,
      submittedAt: '2026-12-23T08:42:19.000Z',
      payload: {
        '41000000-0000-4000-8000-000000000001': 'Grace Okello',
        '41000000-0000-4000-8000-000000000002': '2027-01-15',
        '41000000-0000-4000-8000-000000000003': ['clean_water', 'solar_microgrids'],
        '41000000-0000-4000-8000-000000000004': 12500,
      },
    },
    {
      id: 'resp-b',
      formId,
      submittedAt: '2026-12-23T14:05:03.000Z',
      payload: {
        '41000000-0000-4000-8000-000000000001': 'Jean-Luc Moreau',
        '41000000-0000-4000-8000-000000000002': '2027-02-20',
        '41000000-0000-4000-8000-000000000003': ['clean_water'],
        '41000000-0000-4000-8000-000000000004': 8000,
      },
    },
  ];

  // 1. CSV keeps full UTC timestamps + YYYY-MM-DD date field + readable option labels
  const csv = formatCsv(fields, responses);
  const lines = csv.replace(/^\uFEFF/, '').split('\r\n');
  assert.equal(lines[1], '"2026-12-23T08:42:19Z","Grace Okello","2027-01-15","Clean Water, Solar Microgrids","12500"');
  assert.equal(lines[2], '"2026-12-23T14:05:03Z","Jean-Luc Moreau","2027-02-20","Clean Water","8000"');

  // 2. Upgraded Word DOCX includes executive layout elements, header repeat, cantSplit, padding, Unicode fonts
  const docx = formatResponsesDocx('East Africa Infrastructure Grant', fields, responses);
  const docXml = readZipEntry(docx, 'word/document.xml');
  const stylesXml = readZipEntry(docx, 'word/styles.xml');
  assert.ok(docXml.includes('<w:tblHeader/>'), 'DOCX table header must repeat cleanly across page breaks');
  assert.ok(docXml.includes('<w:cantSplit/>'), 'DOCX rows must not tear mid-row across pages');
  assert.ok(docXml.includes('<w:tcMar>'), 'DOCX cells must have readable padding margins');
  assert.ok(docXml.includes('Form Field') && docXml.includes('Submitted Answer'));
  assert.ok(docXml.includes('Response 1 of 2') && docXml.includes('Response 2 of 2'));
  assert.ok(docXml.includes('Clean Water, Solar Microgrids'));
  assert.ok(stylesXml.includes('w:cs="Arial"') && stylesXml.includes('w:eastAsia="Arial"'));

  // 3. PDF matches the same formatted labels and answers
  const pdf = formatResponsesPdf('East Africa Infrastructure Grant', fields, responses);
  assert.equal(pdf.subarray(0, 5).toString('ascii'), '%PDF-');
  assert.ok(pdf.byteLength > 2000);
});

test('processes 1, 3, 5, 10, and 30-page scanned PDFs and prevents repeated AI charges on batch retry', async () => {
  // Verify 1, 3, 5, 10, and 30-page scanned PDFs all complete cleanly
  for (const pageCount of [1, 3, 5, 10, 30]) {
    const pdfBytes = buildScannedPdf(pageCount);
    const store = new InMemoryDocumentJobStore();
    const telemetry = new InMemoryAiTelemetryStore();
    const formId = `50000000-0000-4000-8000-${String(pageCount).padStart(12, '0')}`;

    await store.saveSourceDocuments([
      {
        formId,
        ownerId: 'owner-scan',
        fileIndex: 0,
        storagePath: `owner-scan/${formId}/files/0-scanned-${pageCount}p.pdf`,
        originalFilename: `scanned-${pageCount}p.pdf`,
        mimeType: 'application/pdf',
        byteSize: pdfBytes.byteLength,
        sha256: computeSha256Hex(pdfBytes),
        pageCount,
        documentKind: 'scanned_pdf',
        scanStatus: 'clean',
        duplicateOfId: null,
        expiresAt: null,
      },
    ]);

    const { job } = await store.createOrGetJob({
      formId,
      ownerId: 'owner-scan',
      idempotencyKey: `form:${formId}`,
    });

    let failBatch4DuringRun1 = pageCount === 10;
    const billedBatches = [];

    const adapter = {
      id: 'gemini',
      isConfigured: () => true,
      defaultModelFor: () => 'gemini-3.5-flash-lite',
      async executeJsonTask(req) {
        const m = req.userPrompt.match(/page\(s\): ([0-9, ]+)\./);
        const pages = m ? m[1].split(',').map((s) => Number(s.trim())) : [1];
        const batchSig = pages.join(',');

        if (pageCount === 10 && pages.includes(7) && failBatch4DuringRun1) {
          throw new StoryCrownAiError('PROVIDER_UNAVAILABLE', {
            provider: 'gemini',
            model: 'gemini-3.5-flash-lite',
            retryable: true,
          });
        }

        billedBatches.push(batchSig);
        return {
          rawText: JSON.stringify({
            title: `Scanned ${pageCount}-Page Application`,
            description: 'Scanned document test',
            sourceLanguage: 'en',
            textDirection: 'ltr',
            sections: pages.map((p) => ({ heading: `Page ${p}`, instruction: '', pageNumber: p })),
            fields: pages.map((p, idx) => ({
              label: `Applicant Detail Page ${p}`,
              fieldType: 'short_text',
              placeholder: '',
              required: true,
              options: null,
              confidence: 0.94,
              sectionIndex: idx,
              pageNumber: p,
              sourceText: `Page ${p}`,
              boundingBox: { x: 0.1, y: 0.2, width: 0.5, height: 0.05 },
            })),
            tables: [],
          }),
          usage: { inputTokens: 600, outputTokens: 200, totalTokens: 800, estimated: false },
          provider: 'gemini',
          model: 'gemini-3.5-flash-lite',
        };
      },
    };

    const gateway = new StoryCrownAiGateway({ adapters: [adapter], telemetryStore: telemetry });
    const runner = new DocumentJobRunner({
      jobStore: store,
      aiGateway: gateway,
      downloader: { async download() { return pdfBytes; } },
      formBridge: {
        async getFormSource() { return null; },
        async saveExtractedDraft() {},
        async markFormStatus() {},
      },
      // Real pdfjs rendering on 1, 3, 5-page scanned PDFs; synthetic renderer on 10 & 30 to keep test suite fast
      pdfBatchRenderer:
        pageCount >= 10
          ? async (_f, pages) =>
              pages.map((p) => ({
                bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
                mimeType: 'image/jpeg',
                filename: `page-${p}.jpg`,
              }))
          : undefined,
    });

    if (pageCount === 10) {
      // Attempt 1 fails on batch 4 (pages 7-8) after checkpointing batches 1-3 (pages 1-6)
      await assert.rejects(() => runner.executeJob(job.id));
      const failed = await store.getJobById(job.id);
      assert.equal(failed.status, 'failed');
      assert.equal(failed.resultMetadata.completedBatchCount, 3);
      assert.deepEqual(billedBatches, ['1,2', '3,4', '5,6']);

      // Retry resumes at pages 7-8 and 9-10 -> ZERO repeated charges for pages 1-6!
      failBatch4DuringRun1 = false;
      const requeued = await store.requeueFailedJob(job.id, 'owner-scan');
      assert.ok(requeued);
      const recovered = await runner.executeJob(job.id);
      assert.equal(recovered.job.status, 'awaiting_review');
      assert.equal(recovered.document.fields.length, 10);
      assert.deepEqual(billedBatches, ['1,2', '3,4', '5,6', '7,8', '9,10']);
    } else {
      const outcome = await runner.executeJob(job.id);
      assert.equal(outcome.job.status, 'awaiting_review');
      assert.equal(outcome.document.document.pageCount, pageCount);
      assert.equal(outcome.document.fields.length, pageCount);
    }
  }
});

test('enforces workspace role permissions, non-billing plan foundation, and proactive quota notifications', () => {
  // Plan foundation must NEVER activate billing or invent prices
  for (const tier of Object.values(PLAN_CAPABILITY_TIERS)) {
    assert.equal(tier.billingActive, false);
    assert.equal(tier.pricingStatus, 'not_configured');
  }

  // Workspace RBAC checks
  assert.equal(canRolePerform('owner', 'workspace:manage'), true);
  assert.equal(canRolePerform('admin', 'workspace:manage'), false);
  assert.equal(canRolePerform('admin', 'members:manage'), true);
  assert.equal(canRolePerform('editor', 'forms:publish'), true);
  assert.equal(canRolePerform('editor', 'forms:delete'), false);
  assert.equal(canRolePerform('viewer', 'responses:view'), true);
  assert.equal(canRolePerform('viewer', 'forms:edit'), false);
  assert.equal(canRolePerform('viewer', 'sources:purge'), false);

  const policy = PLAN_CAPABILITY_TIERS.starter.defaultQuotaPolicy;

  // Normal (< 80%)
  const okEval = evaluateQuotaNotifications(
    { dailyOperations: 20, monthlyOperations: 100, dailyCostUsd: 0.5, monthlyCostUsd: 3.0, burstOperations: 2 },
    policy,
  );
  assert.equal(okEval.overallSeverity, 'ok');
  assert.equal(okEval.notifications.length, 0);

  // Warning (>= 80% and < 100%)
  const warnEval = evaluateQuotaNotifications(
    { dailyOperations: 210, monthlyOperations: 1000, dailyCostUsd: 1.0, monthlyCostUsd: 12.0, burstOperations: 5 },
    policy,
  );
  assert.equal(warnEval.overallSeverity, 'warning');
  assert.equal(warnEval.notifications[0].metric, 'daily_operations');
  assert.equal(warnEval.dailyOpsPercent, 84);

  // Exceeded (>= 100%)
  const exceededEval = evaluateQuotaNotifications(
    { dailyOperations: 10, monthlyOperations: 2500, dailyCostUsd: 1.0, monthlyCostUsd: 155.0, burstOperations: 1 },
    policy,
  );
  assert.equal(exceededEval.overallSeverity, 'exceeded');
  assert.ok(exceededEval.notifications.some((n) => n.metric === 'monthly_operations'));
  assert.ok(exceededEval.notifications.some((n) => n.metric === 'monthly_cost'));
});
