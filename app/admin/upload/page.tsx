'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import Link from 'next/link';
import FileUploader from '@/components/admin/FileUploader';

interface SignedFileSlot {
  fileIndex: number;
  storagePath: string;
  signedUrl: string;
  token: string;
  mimeType: string;
  safeFilename: string;
  duplicateOf: {
    sourceDocumentId: string;
    formId: string;
    originalFilename: string;
  } | null;
}

async function computeFileSha256Hex(file: File): Promise<string | undefined> {
  if (typeof crypto === 'undefined' || !crypto.subtle) return undefined;
  try {
    const buffer = await file.arrayBuffer();
    const hashBuffer = await crypto.subtle.digest('SHA-256', buffer);
    return Array.from(new Uint8Array(hashBuffer))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  } catch {
    return undefined;
  }
}

export default function UploadPage() {
  const router = useRouter();
  const [uploading, setUploading] = useState(false);
  const [progress, setProgress] = useState(0);
  const [statusText, setStatusText] = useState<string | null>(null);
  const [serverError, setServerError] = useState<string | null>(null);
  const [duplicateNotice, setDuplicateNotice] = useState<{
    filename: string;
    existingFormId: string;
  } | null>(null);

  async function handleUploadFiles(files: File[]) {
    setServerError(null);
    setDuplicateNotice(null);
    setUploading(true);
    setProgress(5);
    setStatusText('Verifying file integrity (SHA-256)…');

    try {
      // 1. Compute SHA-256 hashes client-side for end-to-end integrity & duplicate detection
      const hashedFiles = await Promise.all(
        files.map(async (file) => ({
          file,
          sha256: await computeFileSha256Hex(file),
        })),
      );
      setProgress(15);
      setStatusText('Requesting secure direct upload URLs…');

      // 2. Request tenant-scoped signed upload URLs from the server
      const urlRes = await fetch('/api/documents/upload-url', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          files: hashedFiles.map(({ file, sha256 }) => ({
            filename: file.name,
            mimeType: file.type,
            byteSize: file.size,
            ...(sha256 ? { sha256 } : {}),
          })),
        }),
      });

      const urlPayload = await urlRes.json().catch(() => ({}));
      if (!urlRes.ok) {
        setServerError(urlPayload.error || 'Could not initialize secure upload.');
        setUploading(false);
        setProgress(0);
        setStatusText(null);
        return;
      }

      const formId: string = urlPayload.formId;
      const slots: SignedFileSlot[] = urlPayload.files;

      const firstDuplicate = slots.find((slot) => slot.duplicateOf !== null);
      if (firstDuplicate?.duplicateOf) {
        setDuplicateNotice({
          filename: firstDuplicate.duplicateOf.originalFilename,
          existingFormId: firstDuplicate.duplicateOf.formId,
        });
      }

      // 3. Upload each file directly to Supabase Storage via signed URL
      for (let i = 0; i < slots.length; i += 1) {
        const slot = slots[i];
        const file = hashedFiles[i].file;
        setStatusText(
          slots.length > 1
            ? `Uploading page ${i + 1} of ${slots.length}…`
            : 'Uploading document directly to secure storage…',
        );

        const putRes = await fetch(slot.signedUrl, {
          method: 'PUT',
          headers: {
            'Content-Type': slot.mimeType,
            'x-upsert': 'false',
          },
          body: file,
        });

        if (!putRes.ok) {
          setServerError('Direct storage upload failed. Please check your connection and try again.');
          setUploading(false);
          setProgress(0);
          setStatusText(null);
          return;
        }

        const stepProgress = 20 + Math.round(((i + 1) / slots.length) * 55);
        setProgress(stepProgress);
      }

      // 4. Finalize ingestion: server-side magic-byte, SHA-256, malware & durable job creation
      setProgress(85);
      setStatusText('Running security checks and queuing processing job…');

      const ingestRes = await fetch('/api/documents/ingest', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          formId,
          files: slots.map((slot, i) => ({
            fileIndex: slot.fileIndex,
            storagePath: slot.storagePath,
            originalFilename: hashedFiles[i].file.name,
            mimeType: slot.mimeType,
            ...(hashedFiles[i].sha256 ? { expectedSha256: hashedFiles[i].sha256 } : {}),
          })),
        }),
      });

      const ingestPayload = await ingestRes.json().catch(() => ({}));
      if (!ingestRes.ok) {
        setServerError(ingestPayload.error || 'Document security verification failed.');
        setUploading(false);
        setProgress(0);
        setStatusText(null);
        return;
      }

      setProgress(100);
      setStatusText('Queued! Redirecting to processing status…');
      router.push(`/admin/forms/${formId}/status`);
    } catch {
      setServerError('An unexpected network error occurred during upload. Please try again.');
      setUploading(false);
      setProgress(0);
      setStatusText(null);
    }
  }

  return (
    <div className="mx-auto max-w-xl">
      {/* Page header */}
      <div className="mb-8">
        <h1 className="text-2xl font-bold text-gray-900">Upload a Paper Form</h1>
        <p className="mt-1 text-sm text-gray-800">
          Upload a scanned PDF, single photograph, or multiple form pages. Files are verified
          and normalized automatically before AI extraction.
        </p>
      </div>

      {/* Upload card */}
      <div className="rounded-2xl border border-gray-200 bg-white p-6 shadow-sm">
        <FileUploader
          onUploadFiles={handleUploadFiles}
          uploading={uploading}
          progress={progress}
          statusText={statusText}
        />

        {/* Duplicate detection notice */}
        {duplicateNotice && (
          <div
            role="status"
            className="mt-4 rounded-lg border border-amber-200 bg-amber-50 px-4 py-3 text-sm text-amber-900"
          >
            <span className="font-semibold">Duplicate detected:</span> You previously uploaded a file
            with the exact same checksum ({duplicateNotice.filename}). Continuing as a new form, or{' '}
            <Link
              href={`/admin/forms/${duplicateNotice.existingFormId}/review`}
              className="font-semibold underline hover:text-amber-950"
            >
              open the existing form
            </Link>
            .
          </div>
        )}

        {/* Server-side error */}
        {serverError && (
          <div
            role="alert"
            className="mt-4 rounded-lg border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700"
          >
            <span className="font-medium">Upload failed:</span> {serverError}
          </div>
        )}
      </div>

      {/* Back link */}
      <div className="mt-4 text-center">
        <Link
          href="/admin"
          className="text-sm text-indigo-600 hover:text-indigo-500 hover:underline"
        >
          ← Back to dashboard
        </Link>
      </div>
    </div>
  );
}
