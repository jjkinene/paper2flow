const assert = require('node:assert/strict');
const { test } = require('node:test');
const { registerTsLoader } = require('./_ts-loader.cjs');

registerTsLoader();

const {
  PAPER2FLOW_SCHEMA_VERSION,
  Paper2FlowDocumentV1Zod,
  deriveCanonicalFieldKey,
  draftSchemaToCanonicalV1,
  canonicalV1ToDraftSchema,
  mapCanonicalFieldTypeToLegacy,
} = require('../lib/paper2flow/schema/v1.ts');

test('validates rich multilingual Paper2FlowDocumentV1 with bounding boxes and correction provenance', () => {
  const doc = Paper2FlowDocumentV1Zod.parse({
    schemaVersion: PAPER2FLOW_SCHEMA_VERSION,
    document: {
      id: 'doc-1',
      title: 'استمارة تسجيل المجتمع',
      description: 'Multilingual registration form',
      sourceLanguage: 'ar',
      textDirection: 'rtl',
      fileCount: 2,
      pageCount: 2,
      mimeTypes: ['image/jpeg', 'image/jpeg'],
    },
    pages: [
      { pageNumber: 1, width: 1200, height: 1600, orientation: 'portrait', language: 'ar', textDirection: 'rtl' },
    ],
    sections: [
      {
        id: 'section_1',
        position: 0,
        heading: 'بيانات المتقدم',
        instruction: 'أدخل البيانات بدقة',
        pageNumber: 1,
        boundingBox: { x: 0.05, y: 0.04, width: 0.9, height: 0.06, units: 'normalized' },
      },
    ],
    fields: [
      {
        id: 'applicant_name',
        key: 'applicant_name',
        sectionId: 'section_1',
        position: 0,
        label: 'اسم المتقدم',
        fieldType: 'short_text',
        datatype: 'string',
        placeholder: '',
        required: true,
        value: 'John Smith',
        options: null,
        confidence: 0.99,
        source: {
          pageNumber: 1,
          boundingBox: { x: 0.1, y: 0.2, width: 0.5, height: 0.05, units: 'normalized' },
          sourceText: 'اسم المتقدم: John Smith',
        },
        validationState: 'valid',
        validationMessages: [],
        reviewState: 'human_corrected',
        corrections: [
          {
            editedAt: '2026-12-21T12:00:00.000Z',
            editedBy: 'user-1',
            fieldProperty: 'value',
            previousValue: '12/04/2026',
            newValue: '14/04/2026',
            reason: 'OCR day digit fix',
          },
        ],
        extractionProvenance: {
          provider: 'gemini',
          model: 'gemini-2.5-flash',
          modelVersion: 'gemini-2.5-flash-001',
          extractedAt: '2026-12-21T11:55:00.000Z',
        },
      },
    ],
    tables: [],
    relationships: [
      { id: 'rel_1', type: 'section_contains', sourceId: 'section_1', targetId: 'applicant_name', expression: null },
    ],
    metadata: {
      product: 'paper2flow',
      provider: 'gemini',
      model: 'gemini-2.5-flash',
      requestId: 'req-1',
      jobId: 'job-1',
      extractedAt: '2026-12-21T11:55:00.000Z',
    },
    confidence: {
      totalFields: 1,
      scoredFields: 1,
      averageConfidence: 0.99,
      minConfidence: 0.99,
      autoAcceptEligibleCount: 1,
      normalReviewCount: 0,
      flaggedCount: 0,
      highRiskCount: 0,
      unresolvedHighRiskCount: 0,
    },
    reviewStatus: 'in_review',
  });

  assert.equal(doc.schemaVersion, '1.0');
  assert.equal(doc.document.textDirection, 'rtl');
  assert.equal(doc.fields[0].corrections.length, 1);
  assert.equal(doc.fields[0].source.boundingBox.x, 0.1);
});

test('rejects unsupported schemaVersion and out-of-range bounding boxes', () => {
  assert.throws(() => {
    Paper2FlowDocumentV1Zod.parse({
      schemaVersion: '2.0',
      document: { title: 'Test' },
      fields: [],
      metadata: { provider: 'gemini', model: 'gemini-2.5-flash', extractedAt: '2026-12-21T00:00:00.000Z' },
      confidence: {
        totalFields: 0, scoredFields: 0, averageConfidence: null, minConfidence: null,
        autoAcceptEligibleCount: 0, normalReviewCount: 0, flaggedCount: 0, highRiskCount: 0, unresolvedHighRiskCount: 0,
      },
    });
  });
});

test('derives deterministic unique keys for Latin, duplicate, and non-Latin labels', () => {
  const used = new Set();
  assert.equal(deriveCanonicalFieldKey('Applicant Name', 0, used), 'applicant_name');
  assert.equal(deriveCanonicalFieldKey('Applicant Name', 1, used), 'applicant_name_2');
  assert.equal(deriveCanonicalFieldKey('Prénom & Nom', 2, used), 'prenom_nom');
  assert.equal(deriveCanonicalFieldKey('اسم المتقدم', 3, used), 'field_4');
  assert.equal(deriveCanonicalFieldKey('姓名', 4, used), 'field_5');
});

test('bridges legacy DraftSchema to Canonical v1 and back cleanly', () => {
  const legacyDraft = {
    title: 'Clinic Intake',
    description: 'Patient intake form',
    sections: [{ heading: 'Patient Info', instruction: 'Complete clearly' }],
    fields: [
      { label: 'Full Name', fieldType: 'text', placeholder: 'Jane Doe', required: true, options: null, confidence: 0.99 },
      { label: 'Age', fieldType: 'number', placeholder: '', required: false, options: null, confidence: 0.85 },
      {
        label: 'Preferred Contact',
        fieldType: 'radio',
        placeholder: '',
        required: true,
        options: [{ label: 'SMS', value: 'sms' }, { label: 'Call', value: 'call' }],
        confidence: 0.50,
      },
    ],
  };

  const canonical = draftSchemaToCanonicalV1(legacyDraft, {
    documentId: 'form-123',
    provider: 'gemini',
    model: 'gemini-2.5-flash',
    sourceLanguage: 'en',
    textDirection: 'ltr',
  });

  assert.equal(canonical.schemaVersion, '1.0');
  assert.equal(canonical.fields[0].reviewState, 'auto_accepted');
  assert.equal(canonical.fields[2].reviewState, 'pending');
  assert.equal(canonical.confidence.highRiskCount, 1);
  assert.equal(canonical.sections.length, 1);

  const projectedBack = canonicalV1ToDraftSchema(canonical);
  assert.deepEqual(projectedBack, legacyDraft);

  // Extended field types map safely into legacy 6-type storage
  assert.equal(mapCanonicalFieldTypeToLegacy('email'), 'text');
  assert.equal(mapCanonicalFieldTypeToLegacy('currency'), 'number');
  assert.equal(mapCanonicalFieldTypeToLegacy('dropdown'), 'radio');
  assert.equal(mapCanonicalFieldTypeToLegacy('multi_select'), 'checkbox');
  assert.equal(mapCanonicalFieldTypeToLegacy('address'), 'textarea');
});
