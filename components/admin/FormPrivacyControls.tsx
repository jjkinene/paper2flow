'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';

interface DeleteFormButtonProps {
  formId: string;
  formTitle: string;
}

export function DeleteFormButton({ formId, formTitle }: DeleteFormButtonProps) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const router = useRouter();

  async function handleConfirmDelete() {
    setBusy(true);
    setError(null);
    try {
      const res = await fetch(`/api/forms/${formId}`, { method: 'DELETE' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setError(data.error || 'Could not delete form.');
        setBusy(false);
        return;
      }
      setConfirming(false);
      router.refresh();
    } catch {
      setError('Network error while deleting form.');
      setBusy(false);
    }
  }

  if (confirming) {
    return (
      <span className="inline-flex flex-wrap items-center gap-1.5 text-xs">
        <span className="font-medium text-red-800">
          Delete &ldquo;{(formTitle || 'Untitled Form').slice(0, 24)}&rdquo;?
        </span>
        <button
          type="button"
          disabled={busy}
          onClick={handleConfirmDelete}
          className="rounded bg-red-600 px-2 py-0.5 font-semibold text-white hover:bg-red-700 disabled:opacity-50"
        >
          {busy ? 'Deleting…' : 'Confirm'}
        </button>
        <button
          type="button"
          disabled={busy}
          onClick={() => {
            setConfirming(false);
            setError(null);
          }}
          className="rounded border border-gray-300 bg-white px-2 py-0.5 font-medium text-gray-700 hover:bg-gray-50"
        >
          Cancel
        </button>
        {error && <span className="text-red-700">{error}</span>}
      </span>
    );
  }

  return (
    <button
      type="button"
      onClick={() => setConfirming(true)}
      className="font-semibold text-red-700 underline underline-offset-2 hover:text-red-900"
    >
      Delete
    </button>
  );
}

interface PurgeSourceButtonProps {
  formId: string;
  onPurged?: () => void;
}

export function PurgeSourceButton({ formId, onPurged }: PurgeSourceButtonProps) {
  const [confirming, setConfirming] = useState(false);
  const [busy, setBusy] = useState(false);
  const [statusMsg, setStatusMsg] = useState<string | null>(null);

  async function handleConfirmPurge() {
    setBusy(true);
    setStatusMsg(null);
    try {
      const res = await fetch(`/api/forms/${formId}/source`, { method: 'DELETE' });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        setStatusMsg(data.error || 'Could not remove uploaded source file.');
        setBusy(false);
        return;
      }
      setConfirming(false);
      setBusy(false);
      setStatusMsg('Original source file permanently removed from private storage.');
      onPurged?.();
    } catch {
      setStatusMsg('Network error while removing source file.');
      setBusy(false);
    }
  }

  return (
    <div className="rounded-lg border border-gray-200 bg-gray-50 p-4 text-xs text-gray-800">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <p className="font-semibold text-gray-900">Source Document Privacy</p>
          <p className="mt-0.5 text-gray-700">
            Delete the uploaded PDF/image from storage once review is complete. Your digital form and collected responses stay intact.
          </p>
        </div>

        {!confirming ? (
          <button
            type="button"
            onClick={() => setConfirming(true)}
            className="rounded-md border border-red-300 bg-white px-3 py-1.5 font-semibold text-red-700 hover:bg-red-50"
          >
            Purge Source File
          </button>
        ) : (
          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={busy}
              onClick={handleConfirmPurge}
              className="rounded-md bg-red-600 px-3 py-1.5 font-semibold text-white hover:bg-red-700 disabled:opacity-50"
            >
              {busy ? 'Removing…' : 'Confirm Permanent Removal'}
            </button>
            <button
              type="button"
              disabled={busy}
              onClick={() => setConfirming(false)}
              className="rounded-md border border-gray-300 bg-white px-3 py-1.5 font-medium text-gray-700 hover:bg-gray-100"
            >
              Cancel
            </button>
          </div>
        )}
      </div>
      {statusMsg && (
        <p role="status" className="mt-2 font-medium text-indigo-800">
          {statusMsg}
        </p>
      )}
    </div>
  );
}
