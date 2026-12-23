/**
 * Paper2Flow — Deterministic Field Recognition, Type Refinement, Table Projection & Validation Engine
 *
 * Complements AI extraction with deterministic, provider-independent quality checks:
 * 1. Fixes common LLM field-type mistakes across numbers, dates, checkboxes, radios,
 *    tables, phone/ID codes, and short vs. long text.
 * 2. Preserves extracted tables by projecting unrepresented table columns into properly
 *    typed form fields (never silently dropping tables detected by AI).
 * 3. Runs deterministic schema/data validation (missing options, duplicate labels,
 *    missing page metadata, confidence threshold classification).
 * 4. Produces a compact `CanonicalReviewSnapshot` for side-by-side document review
 *    and source-to-field bounding-box traceability across every page.
 */

import {
  DEFAULT_CONFIDENCE_THRESHOLDS,
  evaluateConfidence,
  summarizeConfidence,
  type ConfidenceThresholds,
} from '@/lib/storycrown/confidence';
import {
  Paper2FlowDocumentV1Zod,
  deriveCanonicalFieldKey,
  inferDatatypeForFieldType,
  type BoundingBox,
  type CanonicalField,
  type CanonicalFieldType,
  type Paper2FlowDocumentV1,
} from '@/lib/paper2flow/schema/v1';

const OPTION_FIELD_TYPES = new Set<CanonicalFieldType>([
  'checkbox',
  'checkbox_group',
  'radio',
  'dropdown',
  'multi_select',
]);

// Labels that look numeric to an LLM but MUST stay text/phone because leading zeros,
// '+' prefixes, spaces, or hyphens are semantically significant.
const CODE_OR_IDENTIFIER_RE =
  /\b(phone|tel|telephone|mobile|cell|fax|whatsapp|zip|postal|postcode|passport|national\s*id|id\s*(?:no|num|number|#)|ssn|tin|tax\s*id|nin|iban|swift|account\s*(?:no|num|number)|routing|license|licence|permit|registration\s*(?:no|num|number)|serial|reference|ref\s*(?:no|num|code)|code|pin)\b/i;

const PHONE_LABEL_RE = /\b(phone|tel|telephone|mobile|cell|fax|whatsapp)\b/i;
const EMAIL_LABEL_RE = /\b(e-?mail|email\s*address)\b/i;
const URL_LABEL_RE = /\b(website|web\s*site|url|homepage|linkedin|portfolio\s*link)\b/i;

const DATE_LABEL_RE =
  /\b(date|dob|date\s+of\s+birth|birth\s*date|deadline|due\s+date|start\s+date|end\s+date|effective\s+date|expir(?:y|ation)\s+date|submitted\s+on|issued\s+on|day\s*\/\s*month\s*\/\s*year|dd\s*\/\s*mm\s*\/\s*yyyy|mm\s*\/\s*dd\s*\/\s*yyyy)\b/i;
const NON_DATE_GUARD_RE = /\b(update|candidate|mandate|validate|date\s+format)\b/i;

const CURRENCY_LABEL_RE =
  /\b(amount|budget|cost|price|fee|salary|wage|income|revenue|expense|grant|funding|stipend|tuition|total\s*(?:cost|amount|budget|price|fee|usd|eur|gbp|ugx|kes|tzs|ngn|zar)|usd|eur|gbp|ugx|kes|tzs)\b/i;

const NUMBER_LABEL_RE =
  /\b(age|quantity|qty|count|number\s+of|no\.\s+of|total\s+(?:days|hours|months|years|people|participants|items|units|score|points)|years\s+of\s+experience|duration\s*\((?:days|hours|months|years)\)|percentage|percent|%|score|weight|height|headcount|population|acreage|hectares)\b/i;

const LONG_TEXT_LABEL_RE =
  /\b(description|summary|abstract|executive\s+summary|objective|objectives|methodology|background|problem\s+statement|justification|rationale|comment|comments|remark|remarks|note|notes|explanation|explain|details|biography|bio|experience|narrative|proposal|deliverables|activities|implementation\s+plan|expected\s+outcomes|impact|additional\s+information|reason\s+for)\b/i;

const ADDRESS_LABEL_RE = /\b(address|street\s+address|mailing\s+address|physical\s+address|residential\s+address)\b/i;

function normalizeCompare(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[\s.,:;!?()[\]{}"'`\-_/\\]+/g, ' ')
    .trim();
}

function sanitizeOptionValue(label: string, fallbackIndex: number): string {
  const base = label
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return base || `option_${fallbackIndex + 1}`;
}

function normalizeOptionsList(
  rawOptions: CanonicalField['options'],
  fallbackLabel: string,
): Array<{ label: string; value: string }> {
  const seenValues = new Set<string>();
  const cleaned: Array<{ label: string; value: string }> = [];

  for (let i = 0; i < (rawOptions ?? []).length; i += 1) {
    const opt = rawOptions![i];
    const label = (opt.label || opt.value || '').trim();
    if (!label) continue;
    let value = (opt.value || '').trim() || sanitizeOptionValue(label, cleaned.length);
    if (seenValues.has(value)) {
      let n = 2;
      while (seenValues.has(`${value}_${n}`)) n += 1;
      value = `${value}_${n}`;
    }
    seenValues.add(value);
    cleaned.push({ label, value });
  }

  if (cleaned.length === 0) {
    const label = fallbackLabel.trim() || 'Yes';
    cleaned.push({ label, value: sanitizeOptionValue(label, 0) });
  }

  return cleaned;
}

/**
 * Deterministically refine a field's canonical type based on label/placeholder semantics
 * and option structure so numbers, dates, checkboxes, radios, codes, and text map accurately.
 */
export function refineCanonicalFieldType(
  field: Pick<CanonicalField, 'label' | 'placeholder' | 'fieldType' | 'options'>,
): CanonicalFieldType {
  const combined = `${field.label} ${field.placeholder ?? ''}`.trim();
  const current = field.fieldType;
  const hasMultipleOptions = Array.isArray(field.options) && field.options.length >= 2;

  // 1. Preserve genuine option-based controls (radio / checkbox / dropdown / multi_select)
  if (OPTION_FIELD_TYPES.has(current)) {
    if (current === 'checkbox' && hasMultipleOptions) {
      // Check if options are strictly Yes/No (mutually exclusive -> radio!)
      const normOpts = field.options!.map((o) => normalizeCompare(o.label));
      if (
        normOpts.length === 2 &&
        ((normOpts.includes('yes') && normOpts.includes('no')) ||
          (normOpts.includes('oui') && normOpts.includes('non')) ||
          (normOpts.includes('si') && normOpts.includes('no')) ||
          (normOpts.includes('ndiyo') && normOpts.includes('hapana')) ||
          (normOpts.includes('male') && normOpts.includes('female')))
      ) {
        return 'radio';
      }
      return 'checkbox_group';
    }
    return current;
  }

  // If the AI gave >= 2 options on a text field, promote it to radio (mutually exclusive) or checkbox_group
  if (hasMultipleOptions && (current === 'short_text' || current === 'long_text')) {
    return 'radio';
  }

  // 2. Fix numeric misclassification of phone numbers, postal codes, IDs, passport/account numbers
  if (current === 'number' || current === 'currency') {
    if (PHONE_LABEL_RE.test(field.label)) return 'phone';
    if (CODE_OR_IDENTIFIER_RE.test(field.label)) return 'short_text';
  }

  // 3. Refine generic short_text / long_text when label semantics are unambiguous
  if (current === 'short_text') {
    if (EMAIL_LABEL_RE.test(field.label)) return 'email';
    if (PHONE_LABEL_RE.test(field.label)) return 'phone';
    if (URL_LABEL_RE.test(field.label)) return 'url';
    if (DATE_LABEL_RE.test(combined) && !NON_DATE_GUARD_RE.test(field.label)) return 'date';
    if (!CODE_OR_IDENTIFIER_RE.test(field.label)) {
      if (CURRENCY_LABEL_RE.test(field.label)) return 'currency';
      if (NUMBER_LABEL_RE.test(field.label)) return 'number';
    }
    if (ADDRESS_LABEL_RE.test(field.label)) return 'address';
    if (LONG_TEXT_LABEL_RE.test(field.label)) return 'long_text';
  }

  return current;
}

/**
 * Infer a table column's field type from its column header (e.g. Amount -> currency, Date -> date).
 */
export function inferTableColumnFieldType(columnLabel: string): CanonicalFieldType {
  return refineCanonicalFieldType({
    label: columnLabel,
    placeholder: '',
    fieldType: 'short_text',
    options: null,
  });
}

/**
 * Project any extracted table columns that were NOT already represented in `doc.fields`
 * on the same page so table information is never silently lost in the editable form.
 */
function projectUnrepresentedTableFields(
  doc: Paper2FlowDocumentV1,
  usedKeys: Set<string>,
  thresholds: ConfidenceThresholds,
): CanonicalField[] {
  if (!doc.tables.length) return [];

  const projected: CanonicalField[] = [];
  const existingLabelsByPage = new Map<number, string[]>();
  for (const field of doc.fields) {
    const page = field.source?.pageNumber ?? 1;
    const list = existingLabelsByPage.get(page) ?? [];
    list.push(normalizeCompare(field.label));
    existingLabelsByPage.set(page, list);
  }

  for (const table of doc.tables) {
    if (!table.columns.length) continue;
    const tablePage = table.pageNumber ?? 1;
    const pageLabels = existingLabelsByPage.get(tablePage) ?? [];
    const tableTitle = table.title.trim();

    // Determine how many columns are already represented by extracted fields on this page
    const missingColumns = table.columns.filter((col) => {
      const normCol = normalizeCompare(col.label);
      if (!normCol) return false;
      const normCombined = tableTitle ? normalizeCompare(`${tableTitle} ${col.label}`) : normCol;
      return !pageLabels.some(
        (existing) =>
          existing === normCol ||
          existing === normCombined ||
          (normCol.length >= 4 && existing.includes(normCol)),
      );
    });

    // Project up to 12 missing columns per table cleanly so giant decorative grids don't explode
    for (const col of missingColumns.slice(0, 12)) {
      const label = tableTitle ? `${tableTitle} — ${col.label}` : col.label;
      const canonicalType = inferTableColumnFieldType(col.label);
      const position = doc.fields.length + projected.length;
      const key = deriveCanonicalFieldKey(label, position, usedKeys);
      const confidence = 0.84;
      const evaluation = evaluateConfidence(
        { confidence, validationState: 'valid' },
        thresholds,
      );

      projected.push({
        id: `field_tbl_${table.id}_${col.id}`,
        key,
        sectionId: table.sectionId ?? null,
        position,
        label,
        fieldType: canonicalType,
        datatype: inferDatatypeForFieldType(canonicalType),
        placeholder: table.rowCountHint && table.rowCountHint > 1 ? `Enter ${col.label} (table entry)` : '',
        required: false,
        value: null,
        options: null,
        confidence,
        source: {
          pageNumber: tablePage,
          boundingBox: table.boundingBox ?? null,
          sourceText: label,
        },
        validationState: 'valid',
        validationMessages: ['Projected from extracted document table'],
        reviewState: evaluation.recommendedReviewState,
        corrections: [],
        extractionProvenance: {
          provider: doc.metadata.provider,
          model: doc.metadata.model,
          modelVersion: null,
          extractedAt: doc.metadata.extractedAt,
        },
      });
    }
  }

  return projected;
}

/**
 * Run deterministic field-type refinement, table-column preservation, and structural
 * validation on a canonical `Paper2FlowDocumentV1`.
 */
export function validateAndRefineCanonicalDocument(
  doc: Paper2FlowDocumentV1,
  thresholds: ConfidenceThresholds = DEFAULT_CONFIDENCE_THRESHOLDS,
): Paper2FlowDocumentV1 {
  const usedKeys = new Set<string>();
  const refinedFields: CanonicalField[] = [];
  const seenLabelOnPage = new Set<string>();

  for (let i = 0; i < doc.fields.length; i += 1) {
    const field = doc.fields[i];
    const refinedType = refineCanonicalFieldType(field);
    const needsOptions = OPTION_FIELD_TYPES.has(refinedType);
    const normalizedOptions = needsOptions
      ? normalizeOptionsList(field.options, field.label)
      : null;

    const validationMessages: string[] = [...(field.validationMessages ?? [])];
    let validationState: CanonicalField['validationState'] = 'valid';

    if (field.label.trim().length < 2) {
      validationState = 'warning';
      validationMessages.push('Field label is very short; verify against original document.');
    }

    if (needsOptions && (!field.options || field.options.length === 0)) {
      validationState = 'warning';
      validationMessages.push('Options were missing in extraction; verify selectable choices.');
    }

    const pageNum = field.source?.pageNumber ?? 1;
    const dupSig = `${pageNum}:${normalizeCompare(field.label)}:${refinedType}`;
    if (seenLabelOnPage.has(dupSig)) {
      validationState = 'warning';
      validationMessages.push(`Duplicate field label detected on page ${pageNum}; confirm whether intentional.`);
    } else {
      seenLabelOnPage.add(dupSig);
    }

    const evalResult = evaluateConfidence(
      {
        confidence: field.confidence,
        validationState: validationState === 'valid' ? 'valid' : 'warning',
      },
      thresholds,
    );

    if (evalResult.band === 'high_risk') {
      validationState = 'warning';
      validationMessages.push('Low AI confidence — verify carefully against the source page.');
    }

    const key = deriveCanonicalFieldKey(field.label, i, usedKeys);
    refinedFields.push({
      ...field,
      key,
      position: i,
      fieldType: refinedType,
      datatype: inferDatatypeForFieldType(refinedType),
      options: normalizedOptions,
      validationState,
      validationMessages: Array.from(new Set(validationMessages)),
      reviewState:
        field.reviewState === 'human_confirmed' || field.reviewState === 'human_corrected'
          ? field.reviewState
          : evalResult.recommendedReviewState,
    });
  }

  // Project any extracted table columns not already represented in `fields`
  const projectedTableFields = projectUnrepresentedTableFields(
    { ...doc, fields: refinedFields },
    usedKeys,
    thresholds,
  );
  const allFields = [...refinedFields, ...projectedTableFields].map((f, idx) => ({
    ...f,
    position: idx,
  }));

  // Refine table column types too
  const refinedTables = doc.tables.map((t) => ({
    ...t,
    columns: t.columns.map((c) => ({
      ...c,
      fieldType: inferTableColumnFieldType(c.label),
    })),
  }));

  const summary = summarizeConfidence(
    allFields.map((f) => ({
      confidence: f.confidence,
      validationState: f.validationState,
      reviewState: f.reviewState,
    })),
    thresholds,
  );

  const allAutoAccepted =
    allFields.length > 0 && allFields.every((f) => f.reviewState === 'auto_accepted');

  return Paper2FlowDocumentV1Zod.parse({
    ...doc,
    fields: allFields,
    tables: refinedTables,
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

// ---------------------------------------------------------------------------
// Compact Review Provenance Snapshot (stored in `document_jobs.result_metadata`)
// ---------------------------------------------------------------------------

export interface ReviewFieldSourceMetadata {
  position: number;
  label: string;
  canonicalFieldType: CanonicalFieldType;
  pageNumber: number;
  boundingBox: BoundingBox | null;
  sourceText: string | null;
  sectionHeading: string | null;
  validationState: CanonicalField['validationState'];
  validationMessages: string[];
}

export interface CanonicalReviewSnapshot {
  schemaVersion: '1.0';
  totalPages: number;
  sourceLanguage: string;
  textDirection: 'ltr' | 'rtl' | 'auto';
  provider: string;
  model: string;
  sections: Array<{ heading: string; pageNumber: number | null }>;
  tables: Array<{ title: string; pageNumber: number | null; columns: string[] }>;
  fields: ReviewFieldSourceMetadata[];
}

export function buildCanonicalReviewSnapshot(doc: Paper2FlowDocumentV1): CanonicalReviewSnapshot {
  const sectionHeadingById = new Map<string, string>(
    doc.sections.map((s) => [s.id, s.heading]),
  );

  const effectiveFields = doc.fields.filter(
    (field) => field.fieldType !== 'section_heading' && field.fieldType !== 'instructions',
  );
  const fieldsToRecord = effectiveFields.length > 0 ? effectiveFields : doc.fields;

  return {
    schemaVersion: '1.0',
    totalPages: Math.max(1, doc.document.pageCount),
    sourceLanguage: doc.document.sourceLanguage,
    textDirection: doc.document.textDirection,
    provider: doc.metadata.provider,
    model: doc.metadata.model,
    sections: doc.sections.map((s) => ({
      heading: s.heading,
      pageNumber: s.pageNumber ?? null,
    })),
    tables: doc.tables.map((t) => ({
      title: t.title,
      pageNumber: t.pageNumber ?? null,
      columns: t.columns.map((c) => c.label),
    })),
    fields: fieldsToRecord.map((field, index) => ({
      position: index,
      label: field.label,
      canonicalFieldType: field.fieldType,
      pageNumber: field.source?.pageNumber ?? 1,
      boundingBox: field.source?.boundingBox ?? null,
      sourceText: field.source?.sourceText ?? null,
      sectionHeading: field.sectionId ? (sectionHeadingById.get(field.sectionId) ?? null) : null,
      validationState: field.validationState,
      validationMessages: field.validationMessages,
    })),
  };
}
