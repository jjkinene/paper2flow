'use client';

import { useMemo, useState, useTransition } from 'react';
import FormBuilder from '@/components/admin/FormBuilder';
import DocumentReviewViewer, { type ViewerFieldOverlay } from '@/components/admin/DocumentReviewViewer';
import { saveFormSchema } from '@/app/admin/actions';
import { DEFAULT_CONFIDENCE_THRESHOLDS } from '@/lib/storycrown/confidence';
import type { BoundingBox } from '@/lib/paper2flow/schema/v1';
import type { Field } from '@/types/schema';
import PublishButton from '@/components/admin/PublishButton';
import ShareUrlDisplay from '@/components/admin/ShareUrlDisplay';
import { PurgeSourceButton } from '@/components/admin/FormPrivacyControls';

export interface FieldSourceInfo {
  pageNumber: number;
  boundingBox: BoundingBox | null;
  sourceText: string | null;
  sectionHeading: string | null;
  canonicalFieldType?: string;
  validationState?: 'valid' | 'warning' | 'invalid' | 'pending';
  validationMessages: string[];
}

interface ReviewPageClientProps {
  formId: string;
  initialTitle: string;
  initialDescription: string;
  initialFields: Field[];
  initialSlug: string | null;
  hasSourceDocument?: boolean;
  totalPages?: number;
  fieldSourceMap?: Record<string, FieldSourceInfo>;
  extractionSummary?: {
    model: string;
    sourceLanguage: string;
    tableCount: number;
    sectionCount: number;
  } | null;
}

type ReviewFilter = 'all' | 'uncertain' | number;

export default function ReviewPageClient({
  formId,
  initialTitle,
  initialDescription,
  initialFields,
  initialSlug,
  hasSourceDocument = false,
  totalPages = 1,
  fieldSourceMap = {},
  extractionSummary = null,
}: ReviewPageClientProps) {
  const [title, setTitle] = useState(initialTitle);
  const [description, setDescription] = useState(initialDescription);
  const [fields, setFields] = useState<Field[]>(initialFields);
  const [slug, setSlug] = useState<string | null>(initialSlug);

  const [sourceAvailable, setSourceAvailable] = useState(hasSourceDocument);
  const [showDocumentPane, setShowDocumentPane] = useState(hasSourceDocument);
  const [activePage, setActivePage] = useState(1);
  const [selectedFieldId, setSelectedFieldId] = useState<string | null>(initialFields[0]?.id ?? null);
  const [filter, setFilter] = useState<ReviewFilter>('all');

  const [successMessage, setSuccessMessage] = useState<string | null>(null);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [isPending, startTransition] = useTransition();

  const pageFieldCounts = useMemo(() => {
    const counts: Record<number, number> = {};
    for (let p = 1; p <= Math.max(1, totalPages); p += 1) {
      counts[p] = 0;
    }
    for (const f of fields) {
      const p = fieldSourceMap[f.id]?.pageNumber ?? 1;
      counts[p] = (counts[p] ?? 0) + 1;
    }
    return counts;
  }, [fields, fieldSourceMap, totalPages]);

  const uncertainFieldIds = useMemo(() => {
    return fields
      .filter((f) => {
        if (f.confirmed) return false;
        const src = fieldSourceMap[f.id];
        const hasWarning = src?.validationState === 'warning' || src?.validationState === 'invalid';
        const isLowConf =
          f.confidence !== null && f.confidence < DEFAULT_CONFIDENCE_THRESHOLDS.normalReviewMin;
        return hasWarning || isLowConf;
      })
      .map((f) => f.id);
  }, [fields, fieldSourceMap]);

  const highConfidenceUnconfirmedCount = useMemo(() => {
    return fields.filter((f) => {
      if (f.confirmed || f.confidence === null) return false;
      const src = fieldSourceMap[f.id];
      const hasWarning = src?.validationState === 'warning' || src?.validationState === 'invalid';
      return !hasWarning && f.confidence >= DEFAULT_CONFIDENCE_THRESHOLDS.autoAcceptMin;
    }).length;
  }, [fields, fieldSourceMap]);

  const overlays: ViewerFieldOverlay[] = useMemo(() => {
    return fields.map((f) => {
      const src = fieldSourceMap[f.id];
      return {
        fieldId: f.id,
        label: f.label,
        pageNumber: src?.pageNumber ?? 1,
        boundingBox: src?.boundingBox ?? null,
        sourceText: src?.sourceText ?? null,
        confidence: f.confidence,
        confirmed: f.confirmed,
        validationMessages: src?.validationMessages ?? [],
      };
    });
  }, [fields, fieldSourceMap]);

  const visibleFieldIds = useMemo(() => {
    if (filter === 'all') return undefined;
    if (filter === 'uncertain') return new Set(uncertainFieldIds);
    return new Set(
      fields
        .filter((f) => (fieldSourceMap[f.id]?.pageNumber ?? 1) === filter)
        .map((f) => f.id),
    );
  }, [filter, fields, fieldSourceMap, uncertainFieldIds]);

  function handleSelectField(fieldId: string, scrollIntoView = false) {
    setSelectedFieldId(fieldId);
    const src = fieldSourceMap[fieldId];
    if (src?.pageNumber) {
      setActivePage(src.pageNumber);
    }
    if (scrollIntoView && typeof document !== 'undefined') {
      const el = document.getElementById(`field-row-${fieldId}`);
      el?.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  }

  function handleJumpToNextUncertain() {
    if (uncertainFieldIds.length === 0) return;
    const currentIdx = selectedFieldId ? uncertainFieldIds.indexOf(selectedFieldId) : -1;
    const nextId = uncertainFieldIds[(currentIdx + 1) % uncertainFieldIds.length];
    if (filter !== 'all' && filter !== 'uncertain') {
      setFilter('all');
    }
    handleSelectField(nextId, true);
  }

  function handleApproveAllHighConfidence() {
    setFields((prev) =>
      prev.map((f) => {
        if (f.confirmed || f.confidence === null) return f;
        const src = fieldSourceMap[f.id];
        const hasWarning = src?.validationState === 'warning' || src?.validationState === 'invalid';
        if (!hasWarning && f.confidence >= DEFAULT_CONFIDENCE_THRESHOLDS.autoAcceptMin) {
          return { ...f, confirmed: true };
        }
        return f;
      }),
    );
    setSuccessMessage('High-confidence validated fields marked confirmed. Click Save to persist.');
  }

  function handleSave() {
    setSuccessMessage(null);
    setErrors({});

    startTransition(async () => {
      const result = await saveFormSchema(formId, { title, description, fields });
      if (result.errors && Object.keys(result.errors).length > 0) {
        setErrors(result.errors);
      } else {
        setSuccessMessage('Form saved successfully.');
      }
    });
  }

  return (
    <div className="space-y-6">
      {/* Review Overview & Fast Human-in-the-Loop Action Bar */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-gray-200 bg-gray-50 px-4 py-3 text-xs text-gray-800">
        <div className="flex flex-wrap items-center gap-2">
          <span className="font-semibold text-gray-900">
            {fields.length} field{fields.length === 1 ? '' : 's'} across {totalPages} page
            {totalPages === 1 ? '' : 's'}
          </span>
          {extractionSummary && (
            <>
              <span className="text-gray-400">·</span>
              <span>
                {extractionSummary.sectionCount} section{extractionSummary.sectionCount === 1 ? '' : 's'},{' '}
                {extractionSummary.tableCount} table{extractionSummary.tableCount === 1 ? '' : 's'}
              </span>
              {extractionSummary.sourceLanguage && extractionSummary.sourceLanguage !== 'und' && (
                <>
                  <span className="text-gray-400">·</span>
                  <span>Lang: {extractionSummary.sourceLanguage}</span>
                </>
              )}
            </>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {uncertainFieldIds.length > 0 && (
            <button
              type="button"
              onClick={handleJumpToNextUncertain}
              className="rounded-md border border-amber-300 bg-amber-50 px-2.5 py-1.5 font-semibold text-amber-900 hover:bg-amber-100"
            >
              Next Uncertain ({uncertainFieldIds.length})
            </button>
          )}
          {highConfidenceUnconfirmedCount > 0 && (
            <button
              type="button"
              onClick={handleApproveAllHighConfidence}
              className="rounded-md border border-green-300 bg-green-50 px-2.5 py-1.5 font-semibold text-green-900 hover:bg-green-100"
            >
              Approve High-Confidence ({highConfidenceUnconfirmedCount})
            </button>
          )}
          {sourceAvailable && (
            <button
              type="button"
              onClick={() => setShowDocumentPane((v) => !v)}
              className="rounded-md border border-gray-300 bg-white px-2.5 py-1.5 font-semibold text-gray-800 hover:bg-gray-100"
            >
              {showDocumentPane ? 'Hide Original Document' : 'Show Original Document'}
            </button>
          )}
        </div>
      </div>

      {/* Main Side-by-Side Split Layout */}
      <div
        className={
          showDocumentPane && sourceAvailable
            ? 'grid grid-cols-1 items-start gap-6 lg:grid-cols-12'
            : 'space-y-8'
        }
      >
        {showDocumentPane && sourceAvailable && (
          <div className="lg:sticky lg:top-4 lg:col-span-5">
            <DocumentReviewViewer
              formId={formId}
              totalPages={totalPages}
              activePage={activePage}
              onPageChange={(page) => setActivePage(page)}
              overlays={overlays}
              selectedFieldId={selectedFieldId}
              onSelectField={(fieldId) => {
                if (filter !== 'all') setFilter('all');
                handleSelectField(fieldId, true);
              }}
              pageFieldCounts={pageFieldCounts}
            />
          </div>
        )}

        <div
          className={
            showDocumentPane && sourceAvailable ? 'space-y-6 lg:col-span-7' : 'space-y-8'
          }
        >
          {/* Title & Description */}
          <section className="space-y-4 rounded-xl border border-gray-200 bg-white p-5 shadow-sm">
            <div>
              <label
                htmlFor="form-title"
                className="block text-sm font-medium text-gray-700"
              >
                Form Title
              </label>
              <input
                id="form-title"
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                className="mt-1 block w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 placeholder:text-gray-700 shadow-sm focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500"
                placeholder="Enter form title"
              />
              {errors['title'] && (
                <p className="mt-1 text-xs text-red-600">{errors['title']}</p>
              )}
            </div>

            <div>
              <label
                htmlFor="form-description"
                className="block text-sm font-medium text-gray-700"
              >
                Description
              </label>
              <textarea
                id="form-description"
                value={description}
                onChange={(e) => setDescription(e.target.value)}
                rows={3}
                className="mt-1 block w-full rounded-md border border-gray-300 bg-white px-3 py-2 text-sm text-gray-900 placeholder:text-gray-700 shadow-sm focus:border-indigo-500 focus:outline-none focus:ring-1 focus:ring-indigo-500"
                placeholder="Optional description shown to respondents"
              />
              {errors['description'] && (
                <p className="mt-1 text-xs text-red-600">{errors['description']}</p>
              )}
            </div>
          </section>

          {/* Multi-Page Filter Bar (preserves all fields while letting reviewer verify page-by-page) */}
          {(totalPages > 1 || uncertainFieldIds.length > 0) && (
            <div className="flex flex-wrap items-center gap-1.5" aria-label="Filter fields by page">
              <button
                type="button"
                onClick={() => setFilter('all')}
                className={`rounded-md px-2.5 py-1 text-xs font-medium ${
                  filter === 'all'
                    ? 'bg-indigo-600 text-white'
                    : 'bg-gray-100 text-gray-800 hover:bg-gray-200'
                }`}
              >
                All Fields ({fields.length})
              </button>
              {uncertainFieldIds.length > 0 && (
                <button
                  type="button"
                  onClick={() => setFilter('uncertain')}
                  className={`rounded-md px-2.5 py-1 text-xs font-medium ${
                    filter === 'uncertain'
                      ? 'bg-amber-600 text-white'
                      : 'bg-amber-50 text-amber-900 hover:bg-amber-100'
                  }`}
                >
                  Needs Review ({uncertainFieldIds.length})
                </button>
              )}
              {totalPages > 1 &&
                Array.from({ length: totalPages }, (_, i) => {
                  const p = i + 1;
                  return (
                    <button
                      key={p}
                      type="button"
                      onClick={() => {
                        setFilter(p);
                        setActivePage(p);
                      }}
                      className={`rounded-md px-2.5 py-1 text-xs font-medium ${
                        filter === p
                          ? 'bg-indigo-600 text-white'
                          : 'bg-gray-100 text-gray-800 hover:bg-gray-200'
                      }`}
                    >
                      Page {p} ({pageFieldCounts[p] ?? 0})
                    </button>
                  );
                })}
            </div>
          )}

          {/* Form-level errors */}
          {errors['fields'] && (
            <p className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
              {errors['fields']}
            </p>
          )}
          {errors['_form'] && (
            <p className="rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
              {errors['_form']}
            </p>
          )}
          {Object.entries(errors).some(([k]) => k.startsWith('fields.') && k !== 'fields') && (
            <ul className="list-inside list-disc space-y-1 rounded-md border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">
              {Object.entries(errors)
                .filter(([k]) => k.startsWith('fields.') && k !== 'fields')
                .map(([k, v]) => (
                  <li key={k}>{v}</li>
                ))}
            </ul>
          )}

          {/* FormBuilder with source-to-field linkage */}
          <FormBuilder
            fields={fields}
            onChange={setFields}
            visibleFieldIds={visibleFieldIds}
            selectedFieldId={selectedFieldId}
            onSelectField={(fieldId) => handleSelectField(fieldId, false)}
            fieldSourceMap={fieldSourceMap}
          />

          {/* Success feedback */}
          {successMessage && (
            <p
              role="status"
              className="rounded-md border border-green-200 bg-green-50 px-4 py-3 text-sm font-medium text-green-800"
            >
              {successMessage}
            </p>
          )}

          {/* Save button */}
          <div className="flex justify-end">
            <button
              type="button"
              onClick={handleSave}
              disabled={isPending}
              className="inline-flex items-center gap-2 rounded-md bg-indigo-600 px-5 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-indigo-700 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 focus-visible:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-60"
            >
              {isPending && (
                <svg
                  className="h-4 w-4 animate-spin"
                  xmlns="http://www.w3.org/2000/svg"
                  fill="none"
                  viewBox="0 0 24 24"
                  aria-hidden="true"
                >
                  <circle
                    className="opacity-25"
                    cx="12"
                    cy="12"
                    r="10"
                    stroke="currentColor"
                    strokeWidth="4"
                  />
                  <path
                    className="opacity-75"
                    fill="currentColor"
                    d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4z"
                  />
                </svg>
              )}
              {isPending ? 'Saving…' : 'Save'}
            </button>
          </div>

          <div className="flex flex-col gap-4 border-t border-gray-200 pt-6 sm:flex-row sm:items-start sm:justify-between">
            <div className="flex-1">
              {slug && <ShareUrlDisplay slug={slug} />}
            </div>
            <PublishButton formId={formId} fields={fields} onPublished={setSlug} />
          </div>

          {sourceAvailable && (
            <PurgeSourceButton
              formId={formId}
              onPurged={() => {
                setSourceAvailable(false);
                setShowDocumentPane(false);
              }}
            />
          )}
        </div>
      </div>
    </div>
  );
}
