'use client';

import { useEffect, useState } from 'react';
import { DEFAULT_CONFIDENCE_THRESHOLDS } from '@/lib/storycrown/confidence';
import type { BoundingBox } from '@/lib/paper2flow/schema/v1';

export interface ViewerFieldOverlay {
  fieldId: string;
  label: string;
  pageNumber: number;
  boundingBox: BoundingBox | null;
  sourceText: string | null;
  confidence: number | null;
  confirmed: boolean;
  validationMessages: string[];
}

interface DocumentReviewViewerProps {
  formId: string;
  totalPages: number;
  activePage: number;
  onPageChange: (page: number) => void;
  overlays: ViewerFieldOverlay[];
  selectedFieldId: string | null;
  onSelectField: (fieldId: string) => void;
  pageFieldCounts: Record<number, number>;
}

function overlayColorClasses(overlay: ViewerFieldOverlay, isSelected: boolean): string {
  if (isSelected) {
    return 'border-indigo-600 bg-indigo-500/20 ring-2 ring-indigo-500 ring-offset-1 z-20';
  }
  const conf = overlay.confidence;
  if (!overlay.confirmed && conf !== null && conf <= DEFAULT_CONFIDENCE_THRESHOLDS.highRiskMax) {
    return 'border-red-500 bg-red-500/15 hover:bg-red-500/25 z-10';
  }
  if (!overlay.confirmed && conf !== null && conf < DEFAULT_CONFIDENCE_THRESHOLDS.normalReviewMin) {
    return 'border-amber-500 bg-amber-400/15 hover:bg-amber-400/25 z-10';
  }
  return 'border-indigo-400/70 bg-indigo-400/10 hover:bg-indigo-400/20 z-10';
}

export default function DocumentReviewViewer({
  formId,
  totalPages,
  activePage,
  onPageChange,
  overlays,
  selectedFieldId,
  onSelectField,
  pageFieldCounts,
}: DocumentReviewViewerProps) {
  const [zoomed, setZoomed] = useState(false);
  const [isLoading, setIsLoading] = useState(true);
  const [hasError, setHasError] = useState(false);
  const [detectedPages, setDetectedPages] = useState<number>(Math.max(1, totalPages));

  const effectiveTotalPages = Math.max(1, totalPages, detectedPages);
  const safePage = Math.max(1, Math.min(effectiveTotalPages, activePage));
  const imageSrc = `/api/forms/${formId}/source?page=${safePage}`;

  useEffect(() => {
    setIsLoading(true);
    setHasError(false);
  }, [imageSrc]);

  // Also probe page-count header lightly once if totalPages defaulted to 1
  useEffect(() => {
    if (totalPages > 1) {
      setDetectedPages(totalPages);
      return;
    }
    let cancelled = false;
    fetch(`/api/forms/${formId}/source?page=1`, { method: 'GET', cache: 'force-cache' })
      .then((res) => {
        if (cancelled) return;
        const headerPages = Number(res.headers.get('X-Paper2Flow-Total-Pages') ?? '1');
        if (Number.isInteger(headerPages) && headerPages > 1) {
          setDetectedPages(headerPages);
        }
      })
      .catch(() => {
        // Non-fatal
      });
    return () => {
      cancelled = true;
    };
  }, [formId, totalPages]);

  const pageOverlays = overlays.filter(
    (item) => item.pageNumber === safePage && item.boundingBox !== null,
  );
  const selectedOverlay = overlays.find((item) => item.fieldId === selectedFieldId) ?? null;

  return (
    <section
      aria-label="Original document preview"
      className="flex flex-col overflow-hidden rounded-xl border border-gray-200 bg-white shadow-sm"
    >
      {/* Top Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-gray-200 bg-gray-50 px-4 py-3">
        <div>
          <h2 className="text-sm font-semibold text-gray-900">Original Document</h2>
          <p className="text-xs text-gray-700">
            Page {safePage} of {effectiveTotalPages} · {pageFieldCounts[safePage] ?? 0} extracted field
            {(pageFieldCounts[safePage] ?? 0) === 1 ? '' : 's'}
          </p>
        </div>

        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => onPageChange(Math.max(1, safePage - 1))}
            disabled={safePage <= 1}
            className="rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs font-medium text-gray-800 hover:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-40"
          >
            ← Prev
          </button>
          <button
            type="button"
            onClick={() => onPageChange(Math.min(effectiveTotalPages, safePage + 1))}
            disabled={safePage >= effectiveTotalPages}
            className="rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs font-medium text-gray-800 hover:bg-gray-100 disabled:cursor-not-allowed disabled:opacity-40"
          >
            Next →
          </button>
          <button
            type="button"
            onClick={() => setZoomed((z) => !z)}
            className="rounded-md border border-gray-300 bg-white px-2.5 py-1 text-xs font-medium text-gray-800 hover:bg-gray-100"
          >
            {zoomed ? 'Fit' : 'Zoom 150%'}
          </button>
        </div>
      </div>

      {/* Page Strip for Multi-Page PDFs */}
      {effectiveTotalPages > 1 && (
        <div
          className="flex items-center gap-1.5 overflow-x-auto border-b border-gray-200 bg-white px-4 py-2"
          role="tablist"
          aria-label="Document pages"
        >
          {Array.from({ length: effectiveTotalPages }, (_, idx) => {
            const p = idx + 1;
            const count = pageFieldCounts[p] ?? 0;
            const isCurrent = p === safePage;
            return (
              <button
                key={p}
                type="button"
                role="tab"
                aria-selected={isCurrent}
                onClick={() => onPageChange(p)}
                className={`shrink-0 rounded-md px-2.5 py-1 text-xs font-medium transition-colors ${
                  isCurrent
                    ? 'bg-indigo-600 text-white'
                    : 'bg-gray-100 text-gray-800 hover:bg-gray-200'
                }`}
              >
                P{p}
                <span
                  className={`ml-1 rounded-full px-1.5 py-0.2 text-[10px] ${
                    isCurrent ? 'bg-indigo-500 text-white' : 'bg-white text-gray-700'
                  }`}
                >
                  {count}
                </span>
              </button>
            );
          })}
        </div>
      )}

      {/* Rendered Page Canvas + Interactive Bounding Boxes */}
      <div className="relative max-h-[70vh] overflow-auto bg-gray-100 p-3">
        {isLoading && !hasError && (
          <div className="flex h-72 items-center justify-center text-sm text-gray-600">
            Rendering page {safePage}…
          </div>
        )}

        {hasError ? (
          <div className="flex h-64 flex-col items-center justify-center rounded-lg border border-dashed border-gray-300 bg-white p-6 text-center">
            <p className="text-sm font-medium text-gray-800">
              Preview unavailable for page {safePage}.
            </p>
            <p className="mt-1 text-xs text-gray-600">
              You can still edit and save all extracted fields on the right.
            </p>
          </div>
        ) : (
          <div
            className={`relative mx-auto bg-white shadow-sm ${
              zoomed ? 'w-[150%] max-w-none' : 'w-full'
            } ${isLoading ? 'hidden' : 'block'}`}
          >
            {/* eslint-disable-next-line @next/next/no-img-element */}
            <img
              src={imageSrc}
              alt={`Original uploaded document page ${safePage}`}
              onLoad={() => setIsLoading(false)}
              onError={() => {
                setIsLoading(false);
                setHasError(true);
              }}
              className="block h-auto w-full select-none"
            />

            {/* Bidirectional Source-to-Field Bounding Box Overlays */}
            {pageOverlays.map((overlay) => {
              const box = overlay.boundingBox!;
              const isSelected = overlay.fieldId === selectedFieldId;
              return (
                <button
                  key={overlay.fieldId}
                  type="button"
                  title={`${overlay.label} (Page ${overlay.pageNumber})`}
                  aria-label={`Jump to field ${overlay.label}`}
                  onClick={() => onSelectField(overlay.fieldId)}
                  style={{
                    left: `${(box.x * 100).toFixed(2)}%`,
                    top: `${(box.y * 100).toFixed(2)}%`,
                    width: `${Math.max(2, box.width * 100).toFixed(2)}%`,
                    height: `${Math.max(1.8, box.height * 100).toFixed(2)}%`,
                  }}
                  className={`absolute rounded-sm border-2 transition-all focus:outline-none ${overlayColorClasses(
                    overlay,
                    isSelected,
                  )}`}
                >
                  {isSelected && (
                    <span className="pointer-events-none absolute -top-6 left-0 whitespace-nowrap rounded bg-indigo-700 px-1.5 py-0.5 text-[10px] font-semibold text-white shadow">
                      {overlay.label.slice(0, 36)}
                    </span>
                  )}
                </button>
              );
            })}
          </div>
        )}
      </div>

      {/* Active Field Source Traceability Footer */}
      {selectedOverlay && (
        <div className="border-t border-gray-200 bg-indigo-50/70 px-4 py-2.5 text-xs text-gray-800">
          <div className="flex flex-wrap items-center justify-between gap-1">
            <span className="font-semibold text-indigo-950">
              Selected: {selectedOverlay.label || 'Untitled Field'}
            </span>
            <span className="rounded bg-white px-2 py-0.5 font-medium text-indigo-800">
              Source Page {selectedOverlay.pageNumber}
            </span>
          </div>
          {selectedOverlay.sourceText && (
            <p className="mt-1 truncate text-gray-700">
              Source text: &ldquo;{selectedOverlay.sourceText}&rdquo;
            </p>
          )}
          {selectedOverlay.validationMessages.length > 0 && (
            <p className="mt-1 font-medium text-amber-800">
              Note: {selectedOverlay.validationMessages[0]}
            </p>
          )}
        </div>
      )}
    </section>
  );
}
