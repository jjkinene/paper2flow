const assert = require('node:assert/strict');
const { test } = require('node:test');
const { registerTsLoader } = require('./_ts-loader.cjs');

registerTsLoader();

const { canTransitionJobState } = require('../lib/paper2flow/jobs/types.ts');
const { InMemoryDocumentJobStore } = require('../lib/paper2flow/jobs/store.ts');
const { DocumentJobRunner } = require('../lib/paper2flow/jobs/runner.ts');
const { StoryCrownAiGateway } = require('../lib/storycrown/ai/gateway.ts');
const { StoryCrownAiError } = require('../lib/storycrown/ai/types.ts');
const { InMemoryAiTelemetryStore } = require('../lib/storycrown/ai/usage-meter.ts');
const { computeSha256Hex } = require('../lib/paper2flow/ingestion/validation.ts');

function makeCleanPdf(label = 'Clean Form') {
  return new Uint8Array(
    Buffer.from(`%PDF-1.7\n1 0 obj << /Type /Page /Title (${label}) >> endobj\n%%EOF`, 'latin1'),
  );
}

function makeMockDraftResponse() {
  return JSON.stringify({
    title: 'Multi-Page Intake Form',
    description: 'Extracted from normalized pages',
    sourceLanguage: 'en',
    textDirection: 'ltr',
    sections: [{ heading: 'Applicant Details', instruction: '', pageNumber: 1 }],
    fields: [
      {
        label: 'Full Name',
        fieldType: 'short_text',
        placeholder: '',
        required: true,
        options: null,
        confidence: 0.99,
        sectionIndex: 0,
        pageNumber: 1,
      },
    ],
    tables: [],
  });
}

test('enforces valid durable job transitions and idempotent creation', async () => {
  assert.equal(canTransitionJobState('queued', 'validating'), true);
  assert.equal(canTransitionJobState('queued', 'awaiting_review'), false);
  assert.equal(canTransitionJobState('failed', 'queued'), true);
  assert.equal(canTransitionJobState('completed', 'queued'), false);

  const store = new InMemoryDocumentJobStore();
  const first = await store.createOrGetJob({
    formId: 'form-1',
    ownerId: 'owner-1',
    idempotencyKey: 'form:form-1',
  });
  const second = await store.createOrGetJob({
    formId: 'form-1',
    ownerId: 'owner-1',
    idempotencyKey: 'form:form-1',
  });

  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(first.job.id, second.job.id);
});

test('detects SHA-256 duplicates strictly within the same owner (tenant isolation)', async () => {
  const store = new InMemoryDocumentJobStore();
  const pdf = makeCleanPdf('Duplicate Doc');
  const sha = computeSha256Hex(pdf);

  await store.saveSourceDocuments([
    {
      formId: 'form-old',
      ownerId: 'owner-a',
      fileIndex: 0,
      storagePath: 'owner-a/form-old/files/0-doc.pdf',
      originalFilename: 'doc.pdf',
      mimeType: 'application/pdf',
      byteSize: pdf.byteLength,
      sha256: sha,
      pageCount: 1,
      documentKind: 'native_pdf',
      scanStatus: 'clean',
      duplicateOfId: null,
      expiresAt: null,
    },
  ]);

  const sameOwnerMatch = await store.findDuplicateBySha256('owner-a', sha, 'form-new');
  assert.ok(sameOwnerMatch);
  assert.equal(sameOwnerMatch.formId, 'form-old');

  const otherOwnerMatch = await store.findDuplicateBySha256('owner-b', sha, 'form-other');
  assert.equal(otherOwnerMatch, null, 'duplicate lookup must never leak across users');
});

test('executes multi-file job end-to-end, enforces idempotent claim, and recovers safely via retry', async () => {
  const store = new InMemoryDocumentJobStore();
  const pdf1 = makeCleanPdf('Page One');
  const pdf2 = makeCleanPdf('Page Two');
  const storage = new Map([
    ['owner-1/form-multi/files/0-p1.pdf', pdf1],
    ['owner-1/form-multi/files/1-p2.pdf', pdf2],
  ]);

  await store.saveSourceDocuments([
    {
      formId: 'form-multi',
      ownerId: 'owner-1',
      fileIndex: 0,
      storagePath: 'owner-1/form-multi/files/0-p1.pdf',
      originalFilename: 'p1.pdf',
      mimeType: 'application/pdf',
      byteSize: pdf1.byteLength,
      sha256: computeSha256Hex(pdf1),
      pageCount: 1,
      documentKind: null,
      scanStatus: 'clean',
      duplicateOfId: null,
      expiresAt: null,
    },
    {
      formId: 'form-multi',
      ownerId: 'owner-1',
      fileIndex: 1,
      storagePath: 'owner-1/form-multi/files/1-p2.pdf',
      originalFilename: 'p2.pdf',
      mimeType: 'application/pdf',
      byteSize: pdf2.byteLength,
      sha256: computeSha256Hex(pdf2),
      pageCount: 1,
      documentKind: null,
      scanStatus: 'clean',
      duplicateOfId: null,
      expiresAt: null,
    },
  ]);

  const { job } = await store.createOrGetJob({
    formId: 'form-multi',
    ownerId: 'owner-1',
    idempotencyKey: 'form:form-multi',
  });

  // First attempt fails with transient PROVIDER_UNAVAILABLE; second attempt succeeds!
  let gatewayAttempt = 0;
  let capturedFileCount = 0;
  const flakyAdapter = {
    id: 'gemini',
    isConfigured: () => true,
    defaultModelFor: () => 'gemini-2.5-flash',
    async executeJsonTask(req) {
      gatewayAttempt += 1;
      capturedFileCount = req.files?.length ?? 0;
      if (gatewayAttempt <= 2) {
        throw new StoryCrownAiError('PROVIDER_UNAVAILABLE', { provider: 'gemini', retryable: true });
      }
      return {
        rawText: makeMockDraftResponse(),
        usage: { inputTokens: 1200, outputTokens: 300, totalTokens: 1500, estimated: false },
        provider: 'gemini',
        model: req.model,
      };
    },
  };

  const telemetryStore = new InMemoryAiTelemetryStore();
  const gateway = new StoryCrownAiGateway({
    adapters: [flakyAdapter],
    telemetryStore,
  });

  let savedDraft = null;
  let formStatus = 'draft';
  const runner = new DocumentJobRunner({
    jobStore: store,
    aiGateway: gateway,
    downloader: {
      async download(storagePath) {
        const bytes = storage.get(storagePath);
        if (!bytes) throw new Error('missing');
        return bytes;
      },
    },
    formBridge: {
      async getFormSource() {
        return null;
      },
      async saveExtractedDraft(_formId, draft) {
        savedDraft = draft;
        formStatus = 'review';
      },
      async markFormStatus(_formId, status) {
        formStatus = status;
      },
    },
  });

  // Attempt 1 fails transiently -> marked failed with canRetry: true
  await assert.rejects(() => runner.executeJob(job.id));
  const failedJob = await store.getJobById(job.id);
  assert.equal(failedJob.status, 'failed');
  assert.equal(failedJob.errorCategory, 'PROVIDER_UNAVAILABLE');
  assert.equal(failedJob.canRetry, true);
  assert.equal(failedJob.attemptCount, 1);
  assert.ok(failedJob.nextRetryAt);
  assert.equal(formStatus, 'failed');

  // Requeue safely and execute attempt 2 -> succeeds!
  const requeued = await store.requeueFailedJob(job.id, 'owner-1');
  assert.ok(requeued);
  assert.equal(requeued.status, 'queued');

  const outcome = await runner.executeJob(job.id);
  assert.equal(outcome.job.status, 'awaiting_review');
  assert.equal(outcome.job.progress, 100);
  assert.equal(outcome.job.attemptCount, 2);
  assert.equal(capturedFileCount, 2, 'multi-file normalized bundle must pass all files to AI Gateway');
  assert.equal(formStatus, 'review');
  assert.ok(savedDraft && savedDraft.fields.length === 1);

  // Re-running an already completed/awaiting_review job is idempotently skipped
  const secondRun = await runner.executeJob(job.id);
  assert.equal(secondRun.skipped, true);
});

test('marks malicious document failure as non-retryable and blocks requeue', async () => {
  const store = new InMemoryDocumentJobStore();
  const evilPdf = new Uint8Array(Buffer.from('%PDF-1.7\n1 0 obj << /Type /Page /JavaScript (x) >> endobj\n%%EOF', 'latin1'));
  await store.saveSourceDocuments([
    {
      formId: 'form-evil',
      ownerId: 'owner-1',
      fileIndex: 0,
      storagePath: 'owner-1/form-evil/files/0-evil.pdf',
      originalFilename: 'evil.pdf',
      mimeType: 'application/pdf',
      byteSize: evilPdf.byteLength,
      sha256: computeSha256Hex(evilPdf),
      pageCount: 1,
      documentKind: null,
      scanStatus: 'pending',
      duplicateOfId: null,
      expiresAt: null,
    },
  ]);

  const { job } = await store.createOrGetJob({
    formId: 'form-evil',
    ownerId: 'owner-1',
    idempotencyKey: 'form:form-evil',
  });

  const runner = new DocumentJobRunner({
    jobStore: store,
    aiGateway: {
      async extractDocument() {
        throw new Error('AI Gateway must NEVER be called for malicious files');
      },
    },
    downloader: {
      async download() {
        return evilPdf;
      },
    },
    formBridge: {
      async getFormSource() { return null; },
      async saveExtractedDraft() {},
      async markFormStatus() {},
    },
  });

  await assert.rejects(() => runner.executeJob(job.id));
  const failed = await store.getJobById(job.id);
  assert.equal(failed.status, 'failed');
  assert.equal(failed.errorCategory, 'MALICIOUS_CONTENT_DETECTED');
  assert.equal(failed.canRetry, false);

  const retryAttempt = await store.requeueFailedJob(job.id, 'owner-1');
  assert.equal(retryAttempt, null, 'non-retryable security failure must not requeue');
});
