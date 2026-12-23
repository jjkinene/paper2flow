'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';

interface ExtractionStatusProps {
  formId: string;
}

type Status = 'pending' | 'processing' | 'ready' | 'failed';

interface StatusResponse {
  status: Status;
  fieldCount?: number;
  error?: string | null;
  jobId?: string | null;
  jobState?: string;
  progress?: number;
  stageLabel?: string;
  attemptCount?: number;
  maxAttempts?: number;
  canRetry?: boolean;
  errorCategory?: string | null;
  completedBatchCount?: number;
  totalBatchCount?: number;
  totalPages?: number;
}

function guidanceForCategory(category: string | null): string | null {
  switch (category) {
    case 'PROVIDER_UNAVAILABLE':
    case 'RATE_LIMITED':
      return 'The AI service experienced temporary high demand. Click Retry Processing — any completed pages are preserved automatically.';
    case 'TIMEOUT':
      return 'Processing exceeded the time window for a batch. Click Retry Processing to resume from the last saved checkpoint.';
    case 'QUOTA_EXCEEDED':
    case 'ABNORMAL_USAGE':
      return 'Your account reached its current AI usage limit. Please check your dashboard usage summary or try again later.';
    case 'INVALID_DOCUMENT':
    case 'MALICIOUS_DOCUMENT':
      return 'This file could not be accepted safely. Please upload a clean PDF, JPG, PNG, or WebP document.';
    default:
      return null;
  }
}

export default function ExtractionStatus({ formId }: ExtractionStatusProps) {
  const [status, setStatus] = useState<Status>('pending');
  const [progress, setProgress] = useState<number>(5);
  const [stageLabel, setStageLabel] = useState<string>('Queued for processing');
  const [attemptCount, setAttemptCount] = useState<number>(0);
  const [maxAttempts, setMaxAttempts] = useState<number>(3);
  const [canRetry, setCanRetry] = useState<boolean>(false);
  const [errorCategory, setErrorCategory] = useState<string | null>(null);
  const [completedBatches, setCompletedBatches] = useState<number>(0);
  const [totalBatches, setTotalBatches] = useState<number>(0);
  const [totalPages, setTotalPages] = useState<number>(0);
  const [error, setError] = useState<string | null>(null);
  const [retrying, setRetrying] = useState<boolean>(false);
  const [runKey, setRunKey] = useState<number>(0);
  const router = useRouter();

  useEffect(() => {
    let intervalId: NodeJS.Timeout | null = null;
    let isActive = true;

    async function pollStatus() {
      try {
        const response = await fetch(`/api/forms/${formId}/status`, {
          method: 'GET',
          headers: { 'Content-Type': 'application/json' },
          cache: 'no-store',
        });

        if (!response.ok) {
          const errorText = await response.text();
          throw new Error(errorText || 'Failed to fetch extraction status');
        }

        const data: StatusResponse = await response.json();

        if (!isActive) return;

        setStatus(data.status);
        if (typeof data.progress === 'number') setProgress(data.progress);
        if (data.stageLabel) setStageLabel(data.stageLabel);
        if (typeof data.attemptCount === 'number') setAttemptCount(data.attemptCount);
        if (typeof data.maxAttempts === 'number') setMaxAttempts(data.maxAttempts);
        if (typeof data.canRetry === 'boolean') setCanRetry(data.canRetry);
        if (data.errorCategory !== undefined) setErrorCategory(data.errorCategory ?? null);
        if (typeof data.completedBatchCount === 'number') setCompletedBatches(data.completedBatchCount);
        if (typeof data.totalBatchCount === 'number') setTotalBatches(data.totalBatchCount);
        if (typeof data.totalPages === 'number') setTotalPages(data.totalPages);

        if (data.status === 'failed') {
          setError(data.error || 'Extraction failed. Try retrying or uploading a clearer document.');
        }

        if (data.status === 'ready') {
          if (intervalId) clearInterval(intervalId);
          router.push(`/admin/forms/${formId}/review`);
        } else if (data.status === 'failed') {
          if (intervalId) clearInterval(intervalId);
        }
      } catch (err) {
        if (!isActive) return;
        setError(err instanceof Error ? err.message : 'An error occurred');
        if (intervalId) clearInterval(intervalId);
      }
    }

    async function startExtraction() {
      try {
        await fetch(`/api/forms/${formId}/extract`, {
          method: 'POST',
          cache: 'no-store',
        });
        if (isActive) void pollStatus();
      } catch (cause) {
        console.error('Extraction start request failed:', cause);
      }
    }

    void startExtraction();
    void pollStatus();
    intervalId = setInterval(() => {
      void pollStatus();
    }, 2000);

    return () => {
      isActive = false;
      if (intervalId) clearInterval(intervalId);
    };
  }, [formId, router, runKey]);

  async function handleRetry() {
    setRetrying(true);
    setError(null);
    try {
      const response = await fetch(`/api/forms/${formId}/retry`, {
        method: 'POST',
        cache: 'no-store',
      });
      const payload = await response.json().catch(() => ({}));
      if (!response.ok) {
        setError(payload.error || 'Could not requeue processing job.');
        setCanRetry(false);
        setRetrying(false);
        return;
      }
      setStatus('pending');
      setProgress(5);
      setStageLabel('Queued for retry…');
      setCanRetry(false);
      setErrorCategory(null);
      setRetrying(false);
      setRunKey((k) => k + 1);
    } catch {
      setError('Could not reach the server to retry processing.');
      setRetrying(false);
    }
  }

  // Failed state
  if (status === 'failed') {
    return (
      <div className="flex flex-col items-center justify-center rounded-xl border-2 border-red-200 bg-red-50 px-6 py-12 text-center">
        <svg
          className="mb-4 h-12 w-12 text-red-500"
          xmlns="http://www.w3.org/2000/svg"
          fill="none"
          viewBox="0 0 24 24"
          strokeWidth={1.5}
          stroke="currentColor"
          aria-hidden="true"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126ZM12 15.75h.007v.008H12v-.008Z"
          />
        </svg>
        <h2 className="mb-2 text-lg font-semibold text-red-900">Extraction Failed</h2>
        <p className="mb-3 max-w-md text-sm text-red-700">
          {error || "We couldn't extract the form structure. Try a clear PDF, JPG, PNG, or WebP."}
        </p>
        {guidanceForCategory(errorCategory) && (
          <p className="mb-3 max-w-md text-xs text-red-800">
            {guidanceForCategory(errorCategory)}
          </p>
        )}
        {completedBatches > 0 && totalBatches > 1 && (
          <p className="mb-3 rounded-md bg-white/80 px-3 py-1.5 text-xs font-medium text-indigo-900">
            {completedBatches} of {totalBatches} page batches already saved — retrying resumes without repeating completed pages.
          </p>
        )}
        {errorCategory && (
          <p className="mb-5 text-xs font-medium text-red-800">
            Category: {errorCategory} · Attempt {attemptCount} of {maxAttempts}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-center gap-3">
          {canRetry && (
            <button
              type="button"
              onClick={handleRetry}
              disabled={retrying}
              className="rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-indigo-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 disabled:opacity-50"
            >
              {retrying ? 'Requeuing…' : 'Retry Processing'}
            </button>
          )}
          <Link
            href="/admin/upload"
            className="rounded-lg bg-red-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-red-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500"
          >
            Upload a Different Document
          </Link>
        </div>
      </div>
    );
  }

  // Error state
  if (error) {
    return (
      <div className="flex flex-col items-center justify-center rounded-xl border-2 border-red-200 bg-red-50 px-6 py-12 text-center">
        <svg
          className="mb-4 h-12 w-12 text-red-500"
          xmlns="http://www.w3.org/2000/svg"
          fill="none"
          viewBox="0 0 24 24"
          strokeWidth={1.5}
          stroke="currentColor"
          aria-hidden="true"
        >
          <path
            strokeLinecap="round"
            strokeLinejoin="round"
            d="M12 9v3.75m-9.303 3.376c-.866 1.5.217 3.374 1.948 3.374h14.71c1.73 0 2.813-1.874 1.948-3.374L13.949 3.378c-.866-1.5-3.032-1.5-3.898 0L2.697 16.126ZM12 15.75h.007v.008H12v-.008Z"
          />
        </svg>
        <h2 className="mb-2 text-lg font-semibold text-red-900">Error Loading Status</h2>
        <p className="mb-6 text-sm text-red-700">{error}</p>
        <Link
          href="/admin/upload"
          className="rounded-lg bg-red-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-red-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-red-500"
        >
          Try Uploading Again
        </Link>
      </div>
    );
  }

  // Processing state (queued, validating, normalizing, extracting, validating_result)
  return (
    <div className="flex flex-col items-center justify-center rounded-xl border-2 border-indigo-200 bg-indigo-50 px-6 py-12 text-center">
      <div
        role="status"
        aria-live="polite"
        aria-label={stageLabel}
        className="mb-4"
      >
        <svg
          className="h-12 w-12 animate-spin text-indigo-600"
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
            d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
          />
        </svg>
      </div>

      <h2 className="mb-2 text-lg font-semibold text-indigo-900">{stageLabel}</h2>
      <p className="mb-5 text-sm text-indigo-700">
        {totalBatches > 1
          ? `Processing ${totalPages || 'multi-page'} pages in safe batches (${completedBatches} of ${totalBatches} completed).`
          : "We're validating, normalizing, and extracting fields from your document. This usually takes 15–45 seconds."}
      </p>

      {/* Durable job progress bar */}
      <div className="w-full max-w-sm space-y-1.5">
        <div className="h-2 w-full overflow-hidden rounded-full bg-indigo-200">
          <div
            className="h-2 rounded-full bg-indigo-600 transition-all duration-500"
            style={{ width: `${Math.max(5, Math.min(100, progress))}%` }}
          />
        </div>
        <div className="flex justify-between text-xs font-medium text-indigo-800">
          <span>
            {attemptCount > 0 ? `Attempt ${attemptCount} of ${maxAttempts}` : 'Starting job'}
          </span>
          <span>{progress}%</span>
        </div>
      </div>
    </div>
  );
}
