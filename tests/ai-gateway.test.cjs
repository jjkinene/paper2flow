const assert = require('node:assert/strict');
const { test } = require('node:test');
const { registerTsLoader } = require('./_ts-loader.cjs');

registerTsLoader();

const { StoryCrownAiGateway } = require('../lib/storycrown/ai/gateway.ts');
const {
  GeminiProviderAdapter,
  selectRankedGeminiModels,
  buildThinkingConfigForModel,
} = require('../lib/storycrown/ai/adapters/gemini.ts');
const { InMemoryAiTelemetryStore } = require('../lib/storycrown/ai/usage-meter.ts');
const { calculateCostUsd, compareModelCosts } = require('../lib/storycrown/ai/pricing.ts');
const { StoryCrownAiError } = require('../lib/storycrown/ai/types.ts');

const samplePdfBytes = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37]);

function validExtractedJson() {
  return JSON.stringify({
    title: 'Registration Form',
    description: 'Community signup',
    sourceLanguage: 'sw',
    textDirection: 'ltr',
    sections: [{ heading: 'Taarifa Binafsi', instruction: 'Jaza kwa uangalifu', pageNumber: 1 }],
    fields: [
      {
        label: 'Jina Kamili',
        fieldType: 'short_text',
        placeholder: 'Andika jina lako',
        required: true,
        options: null,
        confidence: 0.99,
        sectionIndex: 0,
        pageNumber: 1,
        sourceText: 'Jina Kamili:',
        boundingBox: { x: 0.1, y: 0.2, width: 0.6, height: 0.05 },
      },
      {
        label: 'Tarehe ya Kuzaliwa',
        fieldType: 'date',
        placeholder: '',
        required: false,
        options: null,
        confidence: 0.52,
        sectionIndex: 0,
        pageNumber: 1,
        sourceText: 'Tarehe ya Kuzaliwa:',
        boundingBox: { x: 0.1, y: 0.3, width: 0.4, height: 0.05 },
      },
    ],
    tables: [],
  });
}

test('Gemini adapter sends API key only via header, parses usageMetadata, and routes standard vs complex models', async () => {
  let capturedUrl = '';
  let capturedHeaders = {};
  const fakeFetch = async (url, init) => {
    capturedUrl = String(url);
    capturedHeaders = init.headers;
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          modelVersion: 'gemini-2.5-flash-001',
          candidates: [
            {
              finishReason: 'STOP',
              content: { parts: [{ text: validExtractedJson() }] },
            },
          ],
          usageMetadata: {
            promptTokenCount: 2000,
            candidatesTokenCount: 500,
            totalTokenCount: 2500,
          },
        };
      },
    };
  };

  const store = new InMemoryAiTelemetryStore();
  const gemini = new GeminiProviderAdapter({
    apiKey: 'test-secret-key',
    standardModel: 'gemini-3.7-flash',
    complexModel: 'gemini-3.8-flash',
    enableModelDiscovery: false,
    fetchImpl: fakeFetch,
  });
  const gateway = new StoryCrownAiGateway({ adapters: [gemini], telemetryStore: store });

  const result = await gateway.extractDocument(
    { files: [{ bytes: samplePdfBytes, mimeType: 'application/pdf' }], pageCount: 1 },
    { userId: 'user-1', organizationId: 'org-1', product: 'paper2flow', documentId: 'doc-1' },
  );

  assert.doesNotMatch(capturedUrl, /test-secret-key/, 'API key must NEVER appear in request URL');
  assert.equal(capturedHeaders['x-goog-api-key'], 'test-secret-key');
  assert.match(capturedUrl, /models\/gemini-3\.7-flash:generateContent/);

  assert.equal(result.data.schemaVersion, '1.0');
  assert.equal(result.data.document.sourceLanguage, 'sw');
  assert.equal(result.data.sections.length, 1);
  assert.equal(result.data.fields[0].source.boundingBox.x, 0.1);
  assert.equal(result.data.confidence.autoAcceptEligibleCount, 1);
  assert.equal(result.data.confidence.highRiskCount, 1);

  // Verify full §4 telemetry recording
  assert.equal(store.records.length, 1);
  assert.equal(result.telemetry.provider, 'gemini');
  assert.equal(result.telemetry.model, 'gemini-3.7-flash');
  assert.equal(result.telemetry.inputTokens, 2000);
  assert.equal(result.telemetry.outputTokens, 500);
  assert.equal(result.telemetry.estimatedCostUsd, calculateCostUsd('gemini-3.7-flash', 2000, 500));
  assert.equal(result.telemetry.success, true);

  // Multi-page complex document escalates to configured complex model automatically
  await gateway.extractDocument(
    { files: [{ bytes: samplePdfBytes, mimeType: 'application/pdf' }], pageCount: 6 },
    { userId: 'user-1', organizationId: 'org-1', product: 'paper2flow', documentId: 'doc-1' },
  );
  assert.match(capturedUrl, /models\/gemini-3\.8-flash:generateContent/);

  const docUsage = await store.getDocumentUsage('doc-1');
  assert.equal(docUsage.operations, 2);
  assert.equal(docUsage.totalInputTokens, 4000);
});

test('falls back automatically from Gemini to OpenAI on retryable provider outage', async () => {
  const failingGemini = {
    id: 'gemini',
    isConfigured: () => true,
    defaultModelFor: () => 'gemini-2.5-flash',
    async executeJsonTask() {
      throw new StoryCrownAiError('PROVIDER_UNAVAILABLE', { provider: 'gemini', retryable: true });
    },
  };

  const healthyOpenAi = {
    id: 'openai',
    isConfigured: () => true,
    defaultModelFor: () => 'gpt-4o',
    async executeJsonTask(req) {
      return {
        rawText: validExtractedJson(),
        usage: { inputTokens: 1800, outputTokens: 450, totalTokens: 2250, estimated: false },
        provider: 'openai',
        model: req.model,
      };
    },
  };

  const store = new InMemoryAiTelemetryStore();
  const gateway = new StoryCrownAiGateway({
    adapters: [failingGemini, healthyOpenAi],
    telemetryStore: store,
    defaultProvider: 'gemini',
  });

  const result = await gateway.extractDocument(
    { files: [{ bytes: samplePdfBytes, mimeType: 'application/pdf' }] },
    { userId: 'user-2', product: 'paper2flow', documentId: 'doc-fallback' },
  );

  assert.equal(result.telemetry.provider, 'openai');
  assert.equal(result.telemetry.model, 'gpt-4o');
  assert.ok(result.telemetry.retries >= 2, 'should record retries across primary and fallback');
  assert.equal(result.data.fields.length, 2);
});

test('stops immediately on non-retryable REFUSED without fallback and records failure telemetry', async () => {
  let fallbackCalled = false;
  const refusingGemini = {
    id: 'gemini',
    isConfigured: () => true,
    defaultModelFor: () => 'gemini-2.5-flash',
    async executeJsonTask() {
      throw new StoryCrownAiError('REFUSED', { provider: 'gemini', retryable: false });
    },
  };
  const fallbackAdapter = {
    id: 'openai',
    isConfigured: () => true,
    defaultModelFor: () => 'gpt-4o',
    async executeJsonTask() {
      fallbackCalled = true;
      return { rawText: validExtractedJson(), usage: null, provider: 'openai', model: 'gpt-4o' };
    },
  };

  const store = new InMemoryAiTelemetryStore();
  const gateway = new StoryCrownAiGateway({
    adapters: [refusingGemini, fallbackAdapter],
    telemetryStore: store,
  });

  await assert.rejects(
    () =>
      gateway.extractDocument(
        { files: [{ bytes: samplePdfBytes, mimeType: 'application/pdf' }] },
        { userId: 'user-3', product: 'paper2flow', documentId: 'doc-refused' },
      ),
    (err) => err instanceof StoryCrownAiError && err.category === 'REFUSED',
  );

  assert.equal(fallbackCalled, false);
  assert.equal(store.records.length, 1);
  assert.equal(store.records[0].success, false);
  assert.equal(store.records[0].errorCategory, 'REFUSED');
});

test('enforces authentication, quotas, and abnormal burst detection before invoking provider', async () => {
  let providerCalls = 0;
  const adapter = {
    id: 'gemini',
    isConfigured: () => true,
    defaultModelFor: () => 'gemini-2.5-flash',
    async executeJsonTask(req) {
      providerCalls += 1;
      return {
        rawText: JSON.stringify({ translations: { applicant_name: 'Nom du demandeur' } }),
        usage: { inputTokens: 100, outputTokens: 50, totalTokens: 150, estimated: false },
        provider: 'gemini',
        model: req.model,
      };
    },
  };

  const store = new InMemoryAiTelemetryStore();
  store.setQuotaPolicy('user:limited-user', {
    dailyMaxOperations: 1,
    monthlyMaxOperations: 10,
    dailyMaxCostUsd: 5,
    monthlyMaxCostUsd: 50,
    burstWindowMinutes: 10,
    burstMaxOperations: 5,
  });
  store.setQuotaPolicy('user:burst-user', {
    dailyMaxOperations: 100,
    monthlyMaxOperations: 1000,
    dailyMaxCostUsd: 50,
    monthlyMaxCostUsd: 500,
    burstWindowMinutes: 10,
    burstMaxOperations: 1,
  });

  const gateway = new StoryCrownAiGateway({ adapters: [adapter], telemetryStore: store });

  // 1. Missing userId -> UNAUTHORIZED
  await assert.rejects(
    () =>
      gateway.translateContent(
        { sourceLanguage: 'en', targetLanguage: 'fr', entries: { applicant_name: 'Applicant Name' } },
        { userId: '', product: 'paper2flow' },
      ),
    (err) => err instanceof StoryCrownAiError && err.category === 'UNAUTHORIZED',
  );

  // 2. First call for limited-user succeeds
  const translated = await gateway.translateContent(
    { sourceLanguage: 'en', targetLanguage: 'fr', entries: { applicant_name: 'Applicant Name' } },
    { userId: 'limited-user', product: 'paper2flow' },
  );
  assert.equal(translated.data.translations.applicant_name, 'Nom du demandeur');
  assert.equal(providerCalls, 1);

  // 3. Second call for limited-user hits QUOTA_EXCEEDED without calling provider
  await assert.rejects(
    () =>
      gateway.translateContent(
        { sourceLanguage: 'en', targetLanguage: 'fr', entries: { applicant_name: 'Applicant Name' } },
        { userId: 'limited-user', product: 'paper2flow' },
      ),
    (err) => err instanceof StoryCrownAiError && err.category === 'QUOTA_EXCEEDED',
  );
  assert.equal(providerCalls, 1);

  // 4. Burst user triggers ABNORMAL_USAGE on 2nd call
  await gateway.translateContent(
    { sourceLanguage: 'en', targetLanguage: 'fr', entries: { applicant_name: 'Applicant Name' } },
    { userId: 'burst-user', product: 'paper2flow' },
  );
  await assert.rejects(
    () =>
      gateway.translateContent(
        { sourceLanguage: 'en', targetLanguage: 'fr', entries: { applicant_name: 'Applicant Name' } },
        { userId: 'burst-user', product: 'paper2flow' },
      ),
    (err) => err instanceof StoryCrownAiError && err.category === 'ABNORMAL_USAGE',
  );
});

test('compares provider/model costs accurately for cost visibility', () => {
  const comparison = compareModelCosts(10_000, 2_000);
  const flash = comparison.find((c) => c.model === 'gemini-2.5-flash');
  const gpt4o = comparison.find((c) => c.model === 'gpt-4o');
  assert.ok(flash && gpt4o);
  assert.ok(flash.estimatedCostUsd < gpt4o.estimatedCostUsd, 'Gemini 2.5 Flash should be cheaper than GPT-4o');
});

test('Gemini adapter discovers live project models, cascades on 404/schema errors, and never retries bad keys blindly', async () => {
  const ranked = selectRankedGeminiModels(
    [
      'models/embedding-001',
      'models/gemini-2.0-flash',
      'models/gemini-3.8-flash',
      'models/gemini-3.5-flash-lite',
      'models/imagen-3.0-generate-001',
    ],
    'complex',
    'gemini-2.5-pro',
    'gemini-2.5-flash',
  );
  assert.equal(ranked[0], 'gemini-3.8-flash');
  assert.ok(!ranked.includes('embedding-001'));
  assert.ok(!ranked.includes('imagen-3.0-generate-001'));

  // End-to-end discovery + 404 cascade + schema param retry
  const calls = [];
  const fakeFetch = async (url, init) => {
    const u = String(url);
    calls.push({ method: init.method, url: u, body: init.body ? JSON.parse(init.body) : null });

    if (init.method === 'GET' && u.includes('/models?')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            models: [
              { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: ['generateContent'] },
            ],
          };
        },
      };
    }

    // First model returns 404 NOT_FOUND -> must cascade immediately to second live model
    if (u.includes('models/gemini-3.8-flash:generateContent')) {
      return {
        ok: false,
        status: 404,
        async json() {
          return { error: { code: 404, status: 'NOT_FOUND', message: 'Model not found' } };
        },
      };
    }

    // Second model rejects responseJsonSchema once -> adapter retries without schema param and succeeds
    if (u.includes('models/gemini-3.5-flash-lite:generateContent')) {
      const parsedBody = JSON.parse(init.body);
      if (parsedBody.generationConfig.responseJsonSchema) {
        return {
          ok: false,
          status: 400,
          async json() {
            return {
              error: {
                code: 400,
                status: 'INVALID_ARGUMENT',
                message: 'Unknown name "responseJsonSchema" at generation_config',
              },
            };
          },
        };
      }
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            modelVersion: 'gemini-3.5-flash-lite-001',
            candidates: [{ finishReason: 'STOP', content: { parts: [{ text: validExtractedJson() }] } }],
            usageMetadata: { promptTokenCount: 1500, candidatesTokenCount: 350, totalTokenCount: 1850 },
          };
        },
      };
    }

    throw new Error(`Unexpected fetch URL: ${u}`);
  };

  const store = new InMemoryAiTelemetryStore();
  const gemini = new GeminiProviderAdapter({ apiKey: 'live-key', fetchImpl: fakeFetch });
  const gateway = new StoryCrownAiGateway({ adapters: [gemini], telemetryStore: store });

  const result = await gateway.extractDocument(
    { files: [{ bytes: samplePdfBytes, mimeType: 'application/pdf' }], pageCount: 5 },
    { userId: 'user-discovery', product: 'paper2flow', documentId: 'doc-discovery' },
  );

  assert.equal(result.telemetry.provider, 'gemini');
  assert.equal(result.telemetry.model, 'gemini-3.5-flash-lite');
  assert.equal(result.data.fields.length, 2);

  // Permanent 403 / API_KEY_INVALID must NOT retry blindly and must classify as CONFIGURATION_ERROR (retryable=false)
  const badKeyFetch = async () => ({
    ok: false,
    status: 403,
    async json() {
      return { error: { code: 403, status: 'PERMISSION_DENIED', message: 'API key not valid', details: [{ reason: 'API_KEY_INVALID' }] } };
    },
  });
  const badGemini = new GeminiProviderAdapter({ apiKey: 'bad-key', fetchImpl: badKeyFetch });
  const badGateway = new StoryCrownAiGateway({ adapters: [badGemini], telemetryStore: store });

  await assert.rejects(
    () =>
      badGateway.extractDocument(
        { files: [{ bytes: samplePdfBytes, mimeType: 'application/pdf' }] },
        { userId: 'user-badkey', product: 'paper2flow', documentId: 'doc-badkey' },
      ),
    (err) => err instanceof StoryCrownAiError && err.category === 'CONFIGURATION_ERROR' && err.retryable === false,
  );
});

test('ignores Gemini thought parts and never lets expired OpenAI fallback mask primary Gemini errors', async () => {
  const thoughtFetch = async () => ({
    ok: true,
    status: 200,
    async json() {
      return {
        modelVersion: 'gemini-3.8-flash-001',
        candidates: [
          {
            finishReason: 'STOP',
            content: {
              parts: [
                { thought: true, text: 'Let me think step by step about these fields...' },
                { text: validExtractedJson() },
              ],
            },
          },
        ],
        usageMetadata: { promptTokenCount: 1000, candidatesTokenCount: 400, totalTokenCount: 1400 },
      };
    },
  });

  const store = new InMemoryAiTelemetryStore();
  const thinkingGemini = new GeminiProviderAdapter({
    apiKey: 'live-key',
    enableModelDiscovery: false,
    fetchImpl: thoughtFetch,
  });
  const okGateway = new StoryCrownAiGateway({ adapters: [thinkingGemini], telemetryStore: store });
  const okRes = await okGateway.extractDocument(
    { files: [{ bytes: samplePdfBytes, mimeType: 'application/pdf' }] },
    { userId: 'user-think', product: 'paper2flow', documentId: 'doc-think' },
  );
  assert.equal(okRes.data.fields.length, 2);

  // Primary Gemini hits 429 RATE_LIMITED; fallback OpenAI fails with 401 expired_secret_key.
  // Gateway MUST report Gemini's RATE_LIMITED (retryable=true) and record ALL attempt diagnostics.
  const rateLimitedGemini = {
    id: 'gemini',
    isConfigured: () => true,
    defaultModelFor: () => 'gemini-3.8-flash',
    async executeJsonTask() {
      throw new StoryCrownAiError('RATE_LIMITED', {
        provider: 'gemini',
        model: 'gemini-3.8-flash',
        retryable: true,
        diagnostic: { httpStatus: 429, providerStatus: 'RESOURCE_EXHAUSTED', providerMessage: 'Quota exceeded' },
      });
    },
  };
  const expiredOpenAi = {
    id: 'openai',
    isConfigured: () => true,
    defaultModelFor: () => 'gpt-4o',
    async executeJsonTask() {
      throw new StoryCrownAiError('CONFIGURATION_ERROR', {
        provider: 'openai',
        model: 'gpt-4o',
        retryable: false,
        diagnostic: { httpStatus: 401, providerCode: 'expired_secret_key' },
      });
    },
  };

  const maskedCheckGateway = new StoryCrownAiGateway({
    adapters: [rateLimitedGemini, expiredOpenAi],
    telemetryStore: store,
    defaultProvider: 'gemini',
  });

  await assert.rejects(
    () =>
      maskedCheckGateway.extractDocument(
        { files: [{ bytes: samplePdfBytes, mimeType: 'application/pdf' }] },
        { userId: 'user-mask', product: 'paper2flow', documentId: 'doc-mask' },
      ),
    (err) => {
      assert.ok(err instanceof StoryCrownAiError);
      assert.equal(err.category, 'RATE_LIMITED');
      assert.equal(err.provider, 'gemini');
      assert.equal(err.retryable, true);
      assert.equal(err.diagnostic.attempts.length, 2);
      assert.equal(err.diagnostic.attempts[0].provider, 'gemini');
      assert.equal(err.diagnostic.attempts[0].httpStatus, 429);
      assert.equal(err.diagnostic.attempts[1].provider, 'openai');
      assert.equal(err.diagnostic.attempts[1].providerCode, 'expired_secret_key');
      return true;
    },
  );
});

test('interleaves Flash-Lite ahead of congested Flash siblings, uses minimal thinkingConfig with 400 fallback, and cascades immediately on 503', async () => {
  // 1. Even when 4 flagship Flash models exist, Flash-Lite MUST appear in slot #2 (never starved!)
  const ranked = selectRankedGeminiModels(
    [
      'models/gemini-3.8-flash',
      'models/gemini-3.7-flash',
      'models/gemini-3.6-flash',
      'models/gemini-3.5-flash',
      'models/gemini-3.5-flash-lite',
      'models/gemini-3.5-pro',
    ],
    'complex',
    'gemini-3.7-flash',
    'gemini-3.7-flash',
  );
  assert.equal(ranked[0], 'gemini-3.7-flash');
  assert.equal(ranked[1], 'gemini-3.5-flash-lite', 'Flash-Lite must be interleaved at index 1 so high-demand Flash spikes cascade immediately to Flash-Lite');
  assert.ok(ranked.includes('gemini-3.5-pro'));

  // 2. When 3.7-flash is marked 503-overloaded, healthy Flash / Flash-Lite rank ahead of it
  const after503 = selectRankedGeminiModels(
    [
      'models/gemini-3.7-flash',
      'models/gemini-3.5-flash-lite',
      'models/gemini-3.8-flash',
    ],
    'complex',
    'gemini-3.7-flash',
    'gemini-3.7-flash',
    undefined,
    new Set(['gemini-3.7-flash']),
  );
  assert.notEqual(after503[0], 'gemini-3.7-flash');
  assert.equal(after503[after503.length - 1], 'gemini-3.7-flash');

  // 3. buildThinkingConfigForModel sets MINIMAL for Gemini 3.x and budget 0 for 2.5 Flash
  assert.deepEqual(buildThinkingConfigForModel('gemini-3.7-flash'), {
    thinkingLevel: 'MINIMAL',
    includeThoughts: false,
  });
  assert.deepEqual(buildThinkingConfigForModel('gemini-2.5-flash'), {
    thinkingBudget: 0,
  });

  // 4. End-to-end: 3.7-flash returns 503 -> cascades IMMEDIATELY (zero duplicate 503 retry!)
  //    to 3.5-flash-lite; 3.5-flash-lite rejects thinkingConfig once -> retries without thinkingConfig & succeeds;
  //    then next call hits 3.5-flash-lite / 3.8-flash FIRST without touching overloaded 3.7-flash!
  const calledModels = [];
  let rejectedThinkingOnce = false;
  const fakeFetch = async (url, init) => {
    const u = String(url);
    if (init.method === 'GET' && u.includes('/models?')) {
      return {
        ok: true,
        status: 200,
        async json() {
          return {
            models: [
              { name: 'models/gemini-3.7-flash', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/gemini-3.8-flash', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/gemini-3.6-flash', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/gemini-3.5-flash', supportedGenerationMethods: ['generateContent'] },
              { name: 'models/gemini-3.5-flash-lite', supportedGenerationMethods: ['generateContent'] },
            ],
          };
        },
      };
    }

    const match = u.match(/models\/([^:]+):generateContent/);
    const model = match ? decodeURIComponent(match[1]) : 'unknown';
    const body = JSON.parse(init.body);
    calledModels.push({ model, hasThinkingConfig: Boolean(body.generationConfig.thinkingConfig) });

    if (model === 'gemini-3.7-flash') {
      return {
        ok: false,
        status: 503,
        async json() {
          return {
            error: {
              code: 503,
              status: 'UNAVAILABLE',
              message: 'This model is currently experiencing high demand.',
            },
          };
        },
      };
    }

    if (model === 'gemini-3.5-flash-lite' && body.generationConfig.thinkingConfig && !rejectedThinkingOnce) {
      rejectedThinkingOnce = true;
      return {
        ok: false,
        status: 400,
        async json() {
          return {
            error: {
              code: 400,
              status: 'INVALID_ARGUMENT',
              message: 'Unknown name "thinkingLevel" in thinkingConfig',
            },
          };
        },
      };
    }

    return {
      ok: true,
      status: 200,
      async json() {
        return {
          modelVersion: `${model}-001`,
          candidates: [{ finishReason: 'STOP', content: { parts: [{ text: validExtractedJson() }] } }],
          usageMetadata: { promptTokenCount: 1200, candidatesTokenCount: 300, totalTokenCount: 1500 },
        };
      },
    };
  };

  const store = new InMemoryAiTelemetryStore();
  const gemini = new GeminiProviderAdapter({ apiKey: 'live-key', fetchImpl: fakeFetch });
  const gateway = new StoryCrownAiGateway({ adapters: [gemini], telemetryStore: store });

  // Batch 1: tries 3.7-flash ONCE (gets 503), immediately cascades to 3.5-flash-lite, handles thinkingConfig 400, succeeds!
  const res1 = await gateway.extractDocument(
    { files: [{ bytes: samplePdfBytes, mimeType: 'application/pdf' }], pageCount: 2 },
    { userId: 'u-503', product: 'paper2flow', documentId: 'doc-503' },
  );
  assert.equal(res1.telemetry.model, 'gemini-3.5-flash-lite');
  const flash37CallsBatch1 = calledModels.filter((c) => c.model === 'gemini-3.7-flash');
  assert.equal(flash37CallsBatch1.length, 1, 'must NOT hammer a 503 model twice back-to-back when other models exist');
  assert.equal(flash37CallsBatch1[0].hasThinkingConfig, true);

  // Batch 2: 3.7-flash is demoted for 90s so Batch 2 does NOT call 3.7-flash at all!
  const prevLen = calledModels.length;
  const res2 = await gateway.extractDocument(
    { files: [{ bytes: samplePdfBytes, mimeType: 'application/pdf' }], pageCount: 2 },
    { userId: 'u-503', product: 'paper2flow', documentId: 'doc-503' },
  );
  const batch2Calls = calledModels.slice(prevLen);
  assert.equal(batch2Calls.length, 1);
  assert.notEqual(batch2Calls[0].model, 'gemini-3.7-flash');
  assert.equal(res2.data.fields.length, 2);
});
