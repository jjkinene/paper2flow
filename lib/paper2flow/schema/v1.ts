/**
 * Paper2Flow — Canonical Versioned Document Schema v1
 *
 * Provider-independent internal document model. Every AI provider adapter
 * (Gemini, OpenAI, or future models) MUST map its raw output into this strict,
 * runtime-validated schema. Application logic, review UI, localization, and
 * exports consume this canonical model—never raw vendor JSON.
 */

import { z } from 'zod';
import {
  DEFAULT_CONFIDENCE_THRESHOLDS,
  evaluateConfidence,
  summarizeConfidence,
  type ConfidenceThresholds,
} from '@/lib/storycrown/confidence';
import type { DraftSchema } from '@/lib/extraction/schema';
import type { FieldType as LegacyFieldType } from '@/types/schema';

export const PAPER2FLOW_SCHEMA_VERSION = '1.0' as const;

export const CANONICAL_FIELD_TYPES = [
  'short_text',
  'long_text',
  'number',
  'currency',
  'date',
  'time',
  'email',
  'phone',
  'url',
  'checkbox',
  'checkbox_group',
  'radio',
  'dropdown',
  'multi_select',
  'signature',
  'file_upload',
  'image',
  'address',
  'table',
  'repeating_group',
  'section_heading',
  'instructions',
  'calculated',
  'hidden',
] as const;

export type CanonicalFieldType = (typeof CANONICAL_FIELD_TYPES)[number];

export const CanonicalFieldTypeZod = z.enum(CANONICAL_FIELD_TYPES);

export const CanonicalDatatypeZod = z.enum([
  'string',
  'number',
  'boolean',
  'date',
  'array',
  'object',
  'file',
]);

export type CanonicalDatatype = z.infer<typeof CanonicalDatatypeZod>;

/** Normalized [0..1] coordinates relative to page width/height for resolution-independent highlighting. */
export const BoundingBoxZod = z.object({
  x: z.number().min(0).max(1),
  y: z.number().min(0).max(1),
  width: z.number().min(0).max(1),
  height: z.number().min(0).max(1),
  units: z.literal('normalized').default('normalized'),
});

export type BoundingBox = z.infer<typeof BoundingBoxZod>;

export const SourceReferenceZod = z.object({
  pageNumber: z.number().int().min(1),
  boundingBox: BoundingBoxZod.nullable(),
  sourceText: z.string().nullable(),
});

export type SourceReference = z.infer<typeof SourceReferenceZod>;

export const FieldOptionZod = z.object({
  label: z.string(),
  value: z.string(),
});

export const FieldCorrectionZod = z.object({
  editedAt: z.string(),
  editedBy: z.string().nullable(),
  fieldProperty: z.string().default('value'),
  previousValue: z.unknown(),
  newValue: z.unknown(),
  reason: z.string().nullable().default(null),
});

export type FieldCorrection = z.infer<typeof FieldCorrectionZod>;

export const ExtractionProvenanceZod = z.object({
  provider: z.string(),
  model: z.string(),
  modelVersion: z.string().nullable().default(null),
  extractedAt: z.string(),
});

export type ExtractionProvenance = z.infer<typeof ExtractionProvenanceZod>;

export const CanonicalFieldZod = z.object({
  id: z.string().min(1),
  /** Stable machine key (e.g. `applicant_name`) preserved across translations. */
  key: z.string().min(1),
  sectionId: z.string().nullable().default(null),
  position: z.number().int().min(0),
  label: z.string().min(1),
  fieldType: CanonicalFieldTypeZod,
  datatype: CanonicalDatatypeZod,
  placeholder: z.string().default(''),
  required: z.boolean().default(false),
  value: z.unknown().nullable().default(null),
  options: z.array(FieldOptionZod).nullable().default(null),
  confidence: z.number().min(0).max(1).nullable(),
  source: SourceReferenceZod.nullable().default(null),
  validationState: z.enum(['valid', 'warning', 'invalid', 'pending']).default('pending'),
  validationMessages: z.array(z.string()).default([]),
  reviewState: z
    .enum(['pending', 'auto_accepted', 'human_confirmed', 'human_corrected', 'rejected'])
    .default('pending'),
  corrections: z.array(FieldCorrectionZod).default([]),
  extractionProvenance: ExtractionProvenanceZod.nullable().default(null),
});

export type CanonicalField = z.infer<typeof CanonicalFieldZod>;

export const CanonicalSectionZod = z.object({
  id: z.string().min(1),
  position: z.number().int().min(0),
  heading: z.string(),
  instruction: z.string().default(''),
  pageNumber: z.number().int().min(1).nullable().default(null),
  boundingBox: BoundingBoxZod.nullable().default(null),
});

export type CanonicalSection = z.infer<typeof CanonicalSectionZod>;

export const CanonicalPageZod = z.object({
  pageNumber: z.number().int().min(1),
  width: z.number().positive().nullable().default(null),
  height: z.number().positive().nullable().default(null),
  orientation: z.enum(['portrait', 'landscape', 'unknown']).default('unknown'),
  language: z.string().nullable().default(null),
  textDirection: z.enum(['ltr', 'rtl', 'auto']).default('auto'),
});

export type CanonicalPage = z.infer<typeof CanonicalPageZod>;

export const CanonicalTableColumnZod = z.object({
  id: z.string().min(1),
  key: z.string().min(1),
  label: z.string().min(1),
  fieldType: CanonicalFieldTypeZod.default('short_text'),
});

export const CanonicalTableZod = z.object({
  id: z.string().min(1),
  sectionId: z.string().nullable().default(null),
  title: z.string().default(''),
  pageNumber: z.number().int().min(1).nullable().default(null),
  boundingBox: BoundingBoxZod.nullable().default(null),
  columns: z.array(CanonicalTableColumnZod).default([]),
  rowCountHint: z.number().int().min(0).nullable().default(null),
  repeatingGroupFieldId: z.string().nullable().default(null),
});

export type CanonicalTable = z.infer<typeof CanonicalTableZod>;

export const CanonicalRelationshipZod = z.object({
  id: z.string().min(1),
  type: z.enum([
    'section_contains',
    'conditional_visibility',
    'derived_from',
    'table_column',
    'grouped_with',
  ]),
  sourceId: z.string().min(1),
  targetId: z.string().min(1),
  expression: z.string().nullable().default(null),
});

export type CanonicalRelationship = z.infer<typeof CanonicalRelationshipZod>;

export const CanonicalConfidenceSummaryZod = z.object({
  totalFields: z.number().int().min(0),
  scoredFields: z.number().int().min(0),
  averageConfidence: z.number().min(0).max(1).nullable(),
  minConfidence: z.number().min(0).max(1).nullable(),
  autoAcceptEligibleCount: z.number().int().min(0),
  normalReviewCount: z.number().int().min(0),
  flaggedCount: z.number().int().min(0),
  highRiskCount: z.number().int().min(0),
  unresolvedHighRiskCount: z.number().int().min(0),
});

export const Paper2FlowDocumentV1Zod = z.object({
  schemaVersion: z.literal(PAPER2FLOW_SCHEMA_VERSION),
  document: z.object({
    id: z.string().nullable().default(null),
    title: z.string(),
    description: z.string().default(''),
    sourceLanguage: z.string().default('und'),
    textDirection: z.enum(['ltr', 'rtl', 'auto']).default('auto'),
    fileCount: z.number().int().min(1).default(1),
    pageCount: z.number().int().min(1).default(1),
    mimeTypes: z.array(z.string()).default([]),
  }),
  pages: z.array(CanonicalPageZod).default([]),
  sections: z.array(CanonicalSectionZod).default([]),
  fields: z.array(CanonicalFieldZod).min(1),
  tables: z.array(CanonicalTableZod).default([]),
  relationships: z.array(CanonicalRelationshipZod).default([]),
  metadata: z.object({
    product: z.string().default('paper2flow'),
    provider: z.string(),
    model: z.string(),
    requestId: z.string().nullable().default(null),
    jobId: z.string().nullable().default(null),
    extractedAt: z.string(),
  }),
  confidence: CanonicalConfidenceSummaryZod,
  reviewStatus: z
    .enum(['pending_review', 'in_review', 'approved', 'auto_accepted', 'rejected'])
    .default('pending_review'),
});

export type Paper2FlowDocumentV1 = z.infer<typeof Paper2FlowDocumentV1Zod>;

// ---------------------------------------------------------------------------
// Stable key & datatype helpers
// ---------------------------------------------------------------------------

/**
 * Derive a stable, readable machine key from any Unicode field label, falling
 * back deterministically to `field_<position>` for non-Latin labels when ASCII
 * transliteration yields empty text.
 */
export function deriveCanonicalFieldKey(label: string, position: number, existingKeys: Set<string>): string {
  const base = label
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);

  const root = base.length > 0 ? base : `field_${position + 1}`;
  if (!existingKeys.has(root)) {
    existingKeys.add(root);
    return root;
  }

  let suffix = 2;
  while (existingKeys.has(`${root}_${suffix}`)) {
    suffix += 1;
  }
  const uniqueKey = `${root}_${suffix}`;
  existingKeys.add(uniqueKey);
  return uniqueKey;
}

export function inferDatatypeForFieldType(fieldType: CanonicalFieldType): CanonicalDatatype {
  switch (fieldType) {
    case 'number':
    case 'currency':
    case 'calculated':
      return 'number';
    case 'date':
      return 'date';
    case 'checkbox':
      return 'boolean';
    case 'checkbox_group':
    case 'multi_select':
    case 'table':
    case 'repeating_group':
      return 'array';
    case 'address':
      return 'object';
    case 'file_upload':
    case 'image':
    case 'signature':
      return 'file';
    default:
      return 'string';
  }
}

// ---------------------------------------------------------------------------
// Backward-compatibility bridge with existing 6-type Paper2Flow schema
// ---------------------------------------------------------------------------

export function mapLegacyFieldTypeToCanonical(legacy: LegacyFieldType): CanonicalFieldType {
  switch (legacy) {
    case 'text':
      return 'short_text';
    case 'textarea':
      return 'long_text';
    case 'number':
      return 'number';
    case 'date':
      return 'date';
    case 'checkbox':
      return 'checkbox_group';
    case 'radio':
      return 'radio';
  }
}

export function mapCanonicalFieldTypeToLegacy(canonical: CanonicalFieldType): LegacyFieldType {
  switch (canonical) {
    case 'number':
    case 'currency':
    case 'calculated':
      return 'number';
    case 'date':
      return 'date';
    case 'checkbox':
    case 'checkbox_group':
    case 'multi_select':
      return 'checkbox';
    case 'radio':
    case 'dropdown':
      return 'radio';
    case 'long_text':
    case 'address':
    case 'instructions':
      return 'textarea';
    default:
      return 'text';
  }
}

export interface DraftToCanonicalMeta {
  documentId?: string | null;
  sourceLanguage?: string;
  textDirection?: 'ltr' | 'rtl' | 'auto';
  fileCount?: number;
  pageCount?: number;
  mimeTypes?: string[];
  provider: string;
  model: string;
  modelVersion?: string | null;
  requestId?: string | null;
  jobId?: string | null;
  extractedAt?: string;
  thresholds?: ConfidenceThresholds;
}

/**
 * Upgrade a validated legacy `DraftSchema` into a strict `Paper2FlowDocumentV1`.
 */
export function draftSchemaToCanonicalV1(
  draft: DraftSchema,
  meta: DraftToCanonicalMeta,
): Paper2FlowDocumentV1 {
  const extractedAt = meta.extractedAt ?? new Date().toISOString();
  const thresholds = meta.thresholds ?? DEFAULT_CONFIDENCE_THRESHOLDS;
  const pageCount = Math.max(1, meta.pageCount ?? 1);
  const usedKeys = new Set<string>();

  const sections: CanonicalSection[] = draft.sections.map((section, index) => ({
    id: `section_${index + 1}`,
    position: index,
    heading: section.heading,
    instruction: section.instruction,
    pageNumber: null,
    boundingBox: null,
  }));

  const fields: CanonicalField[] = draft.fields.map((field, index) => {
    const canonicalType = mapLegacyFieldTypeToCanonical(field.fieldType);
    const key = deriveCanonicalFieldKey(field.label, index, usedKeys);
    const evaluation = evaluateConfidence(
      { confidence: field.confidence, validationState: 'valid' },
      thresholds,
    );

    return {
      id: `field_${index + 1}`,
      key,
      sectionId: null,
      position: index,
      label: field.label,
      fieldType: canonicalType,
      datatype: inferDatatypeForFieldType(canonicalType),
      placeholder: field.placeholder,
      required: field.required,
      value: null,
      options: field.options,
      confidence: field.confidence,
      source: null,
      validationState: 'valid',
      validationMessages: [],
      reviewState: evaluation.recommendedReviewState,
      corrections: [],
      extractionProvenance: {
        provider: meta.provider,
        model: meta.model,
        modelVersion: meta.modelVersion ?? null,
        extractedAt,
      },
    };
  });

  const summary = summarizeConfidence(
    fields.map((f) => ({
      confidence: f.confidence,
      validationState: f.validationState,
      reviewState: f.reviewState,
    })),
    thresholds,
  );

  const allAutoAccepted =
    fields.length > 0 && fields.every((f) => f.reviewState === 'auto_accepted');

  const pages: CanonicalPage[] = Array.from({ length: pageCount }, (_, index) => ({
    pageNumber: index + 1,
    width: null,
    height: null,
    orientation: 'unknown',
    language: meta.sourceLanguage ?? null,
    textDirection: meta.textDirection ?? 'auto',
  }));

  return Paper2FlowDocumentV1Zod.parse({
    schemaVersion: PAPER2FLOW_SCHEMA_VERSION,
    document: {
      id: meta.documentId ?? null,
      title: draft.title,
      description: draft.description,
      sourceLanguage: meta.sourceLanguage ?? 'und',
      textDirection: meta.textDirection ?? 'auto',
      fileCount: Math.max(1, meta.fileCount ?? 1),
      pageCount,
      mimeTypes: meta.mimeTypes ?? [],
    },
    pages,
    sections,
    fields,
    tables: [],
    relationships: [],
    metadata: {
      product: 'paper2flow',
      provider: meta.provider,
      model: meta.model,
      requestId: meta.requestId ?? null,
      jobId: meta.jobId ?? null,
      extractedAt,
    },
    confidence: {
      totalFields: summary.totalFields,
      scoredFields: summary.scoredFields,
      averageConfidence: summary.averageConfidence,
      minConfidence: summary.minConfidence,
      autoAcceptEligibleCount: summary.autoAcceptEligibleCount,
      normalReviewCount: summary.normalReviewCount,
      flaggedCount: summary.flaggedCount,
      highRiskCount: summary.highRiskCount,
      unresolvedHighRiskCount: summary.unresolvedHighRiskCount,
    },
    reviewStatus: allAutoAccepted ? 'auto_accepted' : 'pending_review',
  });
}

/**
 * Project a `Paper2FlowDocumentV1` down to the legacy `DraftSchema` shape used
 * by the existing `fields` table and pipeline without breaking backward compatibility.
 */
export function canonicalV1ToDraftSchema(doc: Paper2FlowDocumentV1): DraftSchema {
  const inputFields = doc.fields.filter(
    (field) => field.fieldType !== 'section_heading' && field.fieldType !== 'instructions',
  );
  const effectiveFields = inputFields.length > 0 ? inputFields : doc.fields;

  return {
    title: doc.document.title,
    description: doc.document.description,
    sections: doc.sections.map((section) => ({
      heading: section.heading,
      instruction: section.instruction,
    })),
    fields: effectiveFields.map((field) => {
      const legacyType = mapCanonicalFieldTypeToLegacy(field.fieldType);
      const needsOptions = legacyType === 'checkbox' || legacyType === 'radio';
      const normalizedOptions = needsOptions
        ? field.options && field.options.length > 0
          ? field.options
          : [{ label: field.label, value: field.key }]
        : null;

      return {
        label: field.label,
        fieldType: legacyType,
        placeholder: field.placeholder,
        required: field.required,
        options: normalizedOptions,
        confidence: field.confidence ?? 0,
      };
    }),
  };
}

export function validateCanonicalDocumentV1(value: unknown): Paper2FlowDocumentV1 {
  return Paper2FlowDocumentV1Zod.parse(value);
}
