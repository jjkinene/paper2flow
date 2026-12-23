const assert = require('node:assert/strict');
const { test } = require('node:test');
const { inflateRawSync } = require('node:zlib');
const { registerTsLoader } = require('./_ts-loader.cjs');

registerTsLoader();

const {
  refineCanonicalFieldType,
  validateAndRefineCanonicalDocument,
  buildCanonicalReviewSnapshot,
} = require('../lib/paper2flow/extraction/field-intelligence.ts');
const {
  canonicalV1ToDraftSchema,
  PAPER2FLOW_SCHEMA_VERSION,
} = require('../lib/paper2flow/schema/v1.ts');
const { SlidingWindowRateLimiter, isValidUuid } = require('../lib/security/rate-limit.ts');
const { buildResponseSchema } = require('../lib/validation.ts');
const { normalizeResponsePayload, formatResponseAnswer } = require('../lib/response-data.ts');
const { formatCsv } = require('../lib/csv.ts');
const { formatResponsesPdf, formatResponsesDocx } = require('../lib/response-export.ts');

function extractDocxXml(zipBuffer, entryName) {
  // Parse ZIP local file headers to inflate the requested XML entry
  let offset = 0;
  while (offset + 30 <= zipBuffer.length) {
    if (zipBuffer.readUInt32LE(offset) !== 0x04034b50) break;
    const compLen = zipBuffer.readUInt32LE(offset + 18);
    const nameLen = zipBuffer.readUInt16LE(offset + 26);
    const extraLen = zipBuffer.readUInt16LE(offset + 28);
    const name = zipBuffer.slice(offset + 30, offset + 30 + nameLen).toString('utf8');
    const dataStart = offset + 30 + nameLen + extraLen;
    const dataEnd = dataStart + compLen;
    if (name === entryName) {
      return inflateRawSync(zipBuffer.slice(dataStart, dataEnd)).toString('utf8');
    }
    offset = dataEnd;
  }
  return null;
}

test('deterministically refines numbers, dates, phone/ID codes, checkboxes, radios, and long text', () => {
  // Phone & ID numbers must NOT remain `number` (leading zeros / '+' signs would be corrupted)
  assert.equal(
    refineCanonicalFieldType({ label: 'Mobile Phone Number', placeholder: '', fieldType: 'number', options: null }),
    'phone',
  );
  assert.equal(
    refineCanonicalFieldType({ label: 'National ID Number', placeholder: '', fieldType: 'number', options: null }),
    'short_text',
  );
  assert.equal(
    refineCanonicalFieldType({ label: 'Postal Code', placeholder: '', fieldType: 'number', options: null }),
    'short_text',
  );

  // Dates, currency, numbers, and narratives misclassified as short_text
  assert.equal(
    refineCanonicalFieldType({ label: 'Date of Birth', placeholder: 'YYYY-MM-DD', fieldType: 'short_text', options: null }),
    'date',
  );
  assert.equal(
    refineCanonicalFieldType({ label: 'Requested Budget (USD)', placeholder: '', fieldType: 'short_text', options: null }),
    'currency',
  );
  assert.equal(
    refineCanonicalFieldType({ label: 'Number of Participants', placeholder: '', fieldType: 'short_text', options: null }),
    'number',
  );
  assert.equal(
    refineCanonicalFieldType({ label: 'Project Objectives', placeholder: '', fieldType: 'short_text', options: null }),
    'long_text',
  );
  assert.equal(
    refineCanonicalFieldType({ label: 'Email Address', placeholder: '', fieldType: 'short_text', options: null }),
    'email',
  );

  // Mutually exclusive Yes/No checkbox -> radio; multi-choice checkbox -> checkbox_group
  assert.equal(
    refineCanonicalFieldType({
      label: 'Are you over 18?',
      placeholder: '',
      fieldType: 'checkbox',
      options: [
        { label: 'Yes', value: 'yes' },
        { label: 'No', value: 'no' },
      ],
    }),
    'radio',
  );
  assert.equal(
    refineCanonicalFieldType({
      label: 'Preferred Languages',
      placeholder: '',
      fieldType: 'checkbox',
      options: [
        { label: 'English', value: 'en' },
        { label: 'Kiswahili', value: 'sw' },
        { label: 'Français', value: 'fr' },
      ],
    }),
    'checkbox_group',
  );
});

test('preserves extracted tables as typed fields and builds complete side-by-side review provenance across pages', () => {
  const rawDoc = {
    schemaVersion: PAPER2FLOW_SCHEMA_VERSION,
    document: {
      id: 'form-p3',
      title: 'International Grant Concept Paper',
      description: 'Multi-page grant application',
      sourceLanguage: 'en',
      textDirection: 'ltr',
      fileCount: 1,
      pageCount: 3,
      mimeTypes: ['application/pdf'],
    },
    pages: [
      { pageNumber: 1, width: null, height: null, orientation: 'portrait', language: 'en', textDirection: 'ltr' },
      { pageNumber: 2, width: null, height: null, orientation: 'portrait', language: 'en', textDirection: 'ltr' },
      { pageNumber: 3, width: null, height: null, orientation: 'portrait', language: 'en', textDirection: 'ltr' },
    ],
    sections: [
      { id: 's1', position: 0, heading: 'Applicant Info', instruction: '', pageNumber: 1, boundingBox: null },
      { id: 's2', position: 1, heading: 'Proposal Details', instruction: '', pageNumber: 2, boundingBox: null },
      { id: 's3', position: 2, heading: 'Budget Schedule', instruction: '', pageNumber: 3, boundingBox: null },
    ],
    fields: [
      {
        id: 'f1', key: 'applicant_phone', sectionId: 's1', position: 0, label: 'Phone Number',
        fieldType: 'number', datatype: 'number', placeholder: '', required: true, value: null, options: null,
        confidence: 0.96, source: { pageNumber: 1, boundingBox: { x: 0.1, y: 0.2, width: 0.4, height: 0.04, units: 'normalized' }, sourceText: 'Phone Number:' },
        validationState: 'valid', validationMessages: [], reviewState: 'pending', corrections: [], extractionProvenance: null,
      },
      {
        id: 'f2', key: 'submission_date', sectionId: 's1', position: 1, label: 'Submission Date',
        fieldType: 'short_text', datatype: 'string', placeholder: '', required: true, value: null, options: null,
        confidence: 0.99, source: { pageNumber: 1, boundingBox: { x: 0.55, y: 0.2, width: 0.35, height: 0.04, units: 'normalized' }, sourceText: 'Submission Date:' },
        validationState: 'valid', validationMessages: [], reviewState: 'pending', corrections: [], extractionProvenance: null,
      },
      {
        id: 'f3', key: 'project_summary', sectionId: 's2', position: 2, label: 'Project Summary',
        fieldType: 'short_text', datatype: 'string', placeholder: '', required: true, value: null, options: null,
        confidence: 0.50, source: { pageNumber: 2, boundingBox: { x: 0.1, y: 0.15, width: 0.8, height: 0.2, units: 'normalized' }, sourceText: 'Project Summary' },
        validationState: 'valid', validationMessages: [], reviewState: 'pending', corrections: [], extractionProvenance: null,
      },
    ],
    tables: [
      {
        id: 't1',
        sectionId: 's3',
        title: 'Budget Breakdown',
        pageNumber: 3,
        boundingBox: { x: 0.08, y: 0.25, width: 0.84, height: 0.3, units: 'normalized' },
        columns: [
          { id: 'c1', key: 'item', label: 'Expense Item', fieldType: 'short_text' },
          { id: 'c2', key: 'quantity', label: 'Quantity', fieldType: 'short_text' },
          { id: 'c3', key: 'cost', label: 'Cost (USD)', fieldType: 'short_text' },
          { id: 'c4', key: 'target_date', label: 'Target Date', fieldType: 'short_text' },
        ],
        rowCountHint: 5,
        repeatingGroupFieldId: null,
      },
    ],
    relationships: [],
    metadata: {
      product: 'paper2flow',
      provider: 'gemini',
      model: 'gemini-3.5-flash-lite',
      requestId: 'req-p3',
      jobId: 'job-p3',
      extractedAt: '2026-12-23T08:00:00.000Z',
    },
    confidence: {
      totalFields: 3, scoredFields: 3, averageConfidence: 0.817, minConfidence: 0.5,
      autoAcceptEligibleCount: 1, normalReviewCount: 1, flaggedCount: 0, highRiskCount: 1, unresolvedHighRiskCount: 1,
    },
    reviewStatus: 'pending_review',
  };

  const refined = validateAndRefineCanonicalDocument(rawDoc);

  // Original 3 fields refined accurately
  assert.equal(refined.fields[0].fieldType, 'phone');
  assert.equal(refined.fields[1].fieldType, 'date');
  assert.equal(refined.fields[2].fieldType, 'long_text');
  assert.equal(refined.fields[2].validationState, 'warning', 'high-risk low confidence should add a warning');

  // All 4 unrepresented table columns projected onto Page 3 with accurate types!
  assert.equal(refined.fields.length, 7);
  const tblQuantity = refined.fields.find((f) => f.label === 'Budget Breakdown — Quantity');
  const tblCost = refined.fields.find((f) => f.label === 'Budget Breakdown — Cost (USD)');
  const tblDate = refined.fields.find((f) => f.label === 'Budget Breakdown — Target Date');
  assert.equal(tblQuantity.fieldType, 'number');
  assert.equal(tblCost.fieldType, 'currency');
  assert.equal(tblDate.fieldType, 'date');
  assert.equal(tblCost.source.pageNumber, 3);

  // Draft schema projection keeps all 7 fields mapped cleanly to legacy DB types
  const draft = canonicalV1ToDraftSchema(refined);
  assert.equal(draft.fields.length, 7);
  assert.equal(draft.fields[0].fieldType, 'text');
  assert.equal(draft.fields[1].fieldType, 'date');
  assert.equal(draft.fields[2].fieldType, 'textarea');
  assert.equal(draft.fields[4].fieldType, 'number');
  assert.equal(draft.fields[5].fieldType, 'number');
  assert.equal(draft.fields[6].fieldType, 'date');

  // Review provenance snapshot covers EVERY page (1, 2, 3) with bounding boxes
  const snapshot = buildCanonicalReviewSnapshot(refined);
  assert.equal(snapshot.totalPages, 3);
  assert.equal(snapshot.fields.length, 7);
  const pagesCovered = new Set(snapshot.fields.map((f) => f.pageNumber));
  assert.deepEqual(Array.from(pagesCovered).sort(), [1, 2, 3]);
  assert.ok(snapshot.fields[0].boundingBox && snapshot.fields[0].boundingBox.x === 0.1);
});

test('verifies multilingual response storage and CSV, PDF, and Word exports with formula-injection defense', () => {
  const formId = '20000000-0000-4000-8000-000000000001';
  const fields = [
    {
      id: '30000000-0000-4000-8000-000000000001',
      formId, position: 0, label: 'Nom / الاسم / Jina', fieldType: 'text',
      placeholder: '', required: true, options: null, confidence: 0.99, confirmed: true,
    },
    {
      id: '30000000-0000-4000-8000-000000000002',
      formId, position: 1, label: 'Budget (USD)', fieldType: 'number',
      placeholder: '', required: true, options: null, confidence: 0.97, confirmed: true,
    },
    {
      id: '30000000-0000-4000-8000-000000000003',
      formId, position: 2, label: 'Start Date', fieldType: 'date',
      placeholder: '', required: true, options: null, confidence: 0.98, confirmed: true,
    },
    {
      id: '30000000-0000-4000-8000-000000000004',
      formId, position: 3, label: 'Regions', fieldType: 'checkbox',
      placeholder: '', required: true,
      options: [
        { label: 'East Africa', value: 'east_africa' },
        { label: 'West Africa', value: 'west_africa' },
      ],
      confidence: 0.95, confirmed: true,
    },
    {
      id: '30000000-0000-4000-8000-000000000005',
      formId, position: 4, label: 'Organization Type', fieldType: 'radio',
      placeholder: '', required: true,
      options: [
        { label: 'Non-Profit NGO', value: 'ngo' },
        { label: 'Public University', value: 'university' },
      ],
      confidence: 0.95, confirmed: true,
    },
    {
      id: '30000000-0000-4000-8000-000000000006',
      formId, position: 5, label: 'Notes', fieldType: 'textarea',
      placeholder: '', required: false, options: null, confidence: 0.90, confirmed: true,
    },
  ];

  const submitted = {
    '30000000-0000-4000-8000-000000000001': 'Amina Ndiaye · أمينة · 田中',
    '30000000-0000-4000-8000-000000000002': 4500,
    '30000000-0000-4000-8000-000000000003': '2026-09-15',
    '30000000-0000-4000-8000-000000000004': ['east_africa', 'west_africa'],
    '30000000-0000-4000-8000-000000000005': 'ngo',
    '30000000-0000-4000-8000-000000000006': '=HYPERLINK("https://evil.example","click") & مرحبا',
  };

  const validated = buildResponseSchema(fields).parse(submitted);
  const storedPayload = normalizeResponsePayload(validated, fields);
  const responses = [
    { id: 'resp-intl-1', formId, submittedAt: '2026-12-23T08:15:00.000Z', payload: storedPayload },
  ];

  // Option label formatting helper
  assert.equal(formatResponseAnswer(['east_africa', 'west_africa'], fields[3]), 'East Africa, West Africa');
  assert.equal(formatResponseAnswer('ngo', fields[4]), 'Non-Profit NGO');

  // 1. CSV export: UTF-8 BOM + multilingual text + formula neutralization
  const csv = formatCsv(fields, responses);
  assert.ok(csv.startsWith('\uFEFF'), 'CSV must start with UTF-8 BOM for Excel international text');
  assert.ok(csv.includes('Amina Ndiaye · أمينة · 田中'));
  assert.ok(csv.includes('2026-09-15'));
  assert.ok(csv.includes('"\'=HYPERLINK(""https://evil.example"",""click"") & مرحبا"'), 'CSV must neutralize spreadsheet formula injection');

  // 2. PDF export: valid PDF header & non-empty multi-element rendering
  const pdf = formatResponsesPdf('Global Intake — Évaluation', fields, responses);
  assert.equal(pdf.slice(0, 5).toString('ascii'), '%PDF-');
  assert.ok(pdf.byteLength > 2000);

  // 3. Word (DOCX) export: valid ZIP + UTF-8 XML + human-readable option labels + XML escaping
  const docx = formatResponsesDocx('Global Intake — Évaluation', fields, responses);
  assert.equal(docx.slice(0, 2).toString('ascii'), 'PK');
  const docXml = extractDocxXml(docx, 'word/document.xml');
  assert.ok(docXml, 'DOCX must contain word/document.xml');
  assert.ok(docXml.includes('Amina Ndiaye · أمينة · 田中'));
  assert.ok(docXml.includes('East Africa, West Africa'), 'DOCX should format checkbox option labels cleanly');
  assert.ok(docXml.includes('Non-Profit NGO'), 'DOCX should format radio option labels cleanly');
  assert.ok(docXml.includes('&amp; مرحبا'), 'DOCX must XML-escape ampersands while keeping Arabic UTF-8 intact');
});

test('enforces sliding-window API rate limits and strict UUID validation', () => {
  assert.equal(isValidUuid('b1852724-d361-4f1f-abf9-b7b649a6bd9f'), true);
  assert.equal(isValidUuid('../etc/passwd'), false);
  assert.equal(isValidUuid('not-a-uuid'), false);
  assert.equal(isValidUuid(''), false);

  const limiter = new SlidingWindowRateLimiter();
  const t0 = 1_700_000_000_000;
  assert.equal(limiter.check('extract:user-1', 2, 60_000, t0).allowed, true);
  assert.equal(limiter.check('extract:user-1', 2, 60_000, t0 + 1000).allowed, true);

  const blocked = limiter.check('extract:user-1', 2, 60_000, t0 + 2000);
  assert.equal(blocked.allowed, false);
  assert.ok(blocked.retryAfterSeconds >= 58);

  // Independent user is unaffected (tenant isolation)
  assert.equal(limiter.check('extract:user-2', 2, 60_000, t0 + 2000).allowed, true);

  // After window expires, requests are permitted again
  assert.equal(limiter.check('extract:user-1', 2, 60_000, t0 + 61_000).allowed, true);
});
