'use client';

import { useState, useRef, DragEvent, ChangeEvent } from 'react';

const ACCEPTED_MIME_TYPES = ['application/pdf', 'image/jpeg', 'image/jpg', 'image/png', 'image/webp'];
const ACCEPTED_EXTENSIONS = '.pdf,.jpg,.jpeg,.png,.webp';
const MAX_FILE_BYTES = 20 * 1024 * 1024; // 20 MB per file
const MAX_BATCH_FILES = 10;
const MAX_BATCH_BYTES = 50 * 1024 * 1024; // 50 MB total

interface FileUploaderProps {
  /** Legacy single-file FormData callback (preserved for backward compatibility). */
  onUpload?: (formData: FormData) => Promise<void>;
  /** Phase 2 multi-file / direct-upload callback. */
  onUploadFiles?: (files: File[]) => Promise<void>;
  /** Whether an upload is currently in progress (shows progress UI). */
  uploading?: boolean;
  /** Upload progress percentage 0–100. */
  progress?: number;
  /** Optional status caption shown under the progress bar. */
  statusText?: string | null;
}

export default function FileUploader({
  onUpload,
  onUploadFiles,
  uploading = false,
  progress = 0,
  statusText = null,
}: FileUploaderProps) {
  const [selectedFiles, setSelectedFiles] = useState<File[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const cameraInputRef = useRef<HTMLInputElement>(null);

  function validateCandidates(existing: File[], incoming: File[]): { files: File[]; error: string | null } {
    const combined = [...existing, ...incoming];
    if (combined.length > MAX_BATCH_FILES) {
      return {
        files: existing,
        error: `You can upload at most ${MAX_BATCH_FILES} files per form.`,
      };
    }

    let totalBytes = 0;
    for (const file of combined) {
      const normalizedType = file.type.toLowerCase();
      if (!ACCEPTED_MIME_TYPES.includes(normalizedType)) {
        return {
          files: existing,
          error: `Unsupported format for "${file.name}". Please upload PDF, JPG, PNG, or WebP files.`,
        };
      }
      if (file.size === 0) {
        return {
          files: existing,
          error: `"${file.name}" is empty. Please choose a valid file.`,
        };
      }
      if (file.size > MAX_FILE_BYTES) {
        return {
          files: existing,
          error: `"${file.name}" exceeds the 20 MB per-file limit.`,
        };
      }
      totalBytes += file.size;
    }

    if (totalBytes > MAX_BATCH_BYTES) {
      return {
        files: existing,
        error: 'Total upload size exceeds the 50 MB batch limit.',
      };
    }

    return { files: combined, error: null };
  }

  function addIncomingFiles(fileList: FileList | null) {
    if (!fileList || fileList.length === 0) return;
    const incoming = Array.from(fileList);
    // Single-file legacy mode if only `onUpload` is supplied
    const base = onUploadFiles ? selectedFiles : [];
    const result = validateCandidates(base, incoming);
    setError(result.error);
    setSelectedFiles(result.files);
  }

  function onInputChange(e: ChangeEvent<HTMLInputElement>) {
    addIncomingFiles(e.target.files);
    e.target.value = '';
  }

  function onDragOver(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setIsDragging(true);
  }

  function onDragLeave(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setIsDragging(false);
  }

  function onDrop(e: DragEvent<HTMLDivElement>) {
    e.preventDefault();
    setIsDragging(false);
    addIncomingFiles(e.dataTransfer.files);
  }

  function removeFile(index: number) {
    setError(null);
    setSelectedFiles((prev) => prev.filter((_, i) => i !== index));
  }

  function moveFile(index: number, direction: -1 | 1) {
    const target = index + direction;
    if (target < 0 || target >= selectedFiles.length) return;
    setSelectedFiles((prev) => {
      const next = [...prev];
      const [item] = next.splice(index, 1);
      next.splice(target, 0, item);
      return next;
    });
  }

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if (selectedFiles.length === 0) return;

    if (onUploadFiles) {
      await onUploadFiles(selectedFiles);
      return;
    }
    if (onUpload) {
      const formData = new FormData();
      formData.append('file', selectedFiles[0]);
      await onUpload(formData);
    }
  }

  function formatBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  }

  const totalBytes = selectedFiles.reduce((sum, f) => sum + f.size, 0);

  return (
    <form onSubmit={handleSubmit} className="w-full space-y-4">
      {/* Drop zone */}
      <div
        role="button"
        tabIndex={0}
        aria-label="File upload area. Click or drag and drop PDF or image files here."
        onDragOver={onDragOver}
        onDragLeave={onDragLeave}
        onDrop={onDrop}
        onClick={() => inputRef.current?.click()}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') inputRef.current?.click();
        }}
        className={[
          'flex flex-col items-center justify-center rounded-xl border-2 border-dashed px-6 py-10 text-center transition-colors cursor-pointer',
          isDragging
            ? 'border-indigo-500 bg-indigo-50'
            : 'border-gray-300 bg-white hover:border-indigo-400 hover:bg-gray-50',
          uploading ? 'pointer-events-none opacity-60' : '',
        ]
          .filter(Boolean)
          .join(' ')}
      >
        <svg
          className="mb-3 h-10 w-10 text-gray-400"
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
            d="M3 16.5v2.25A2.25 2.25 0 0 0 5.25 21h13.5A2.25 2.25 0 0 0 21 18.75V16.5m-13.5-9L12 3m0 0 4.5 4.5M12 3v13.5"
          />
        </svg>

        <div className="space-y-1">
          <p className="text-sm font-medium text-gray-700">
            Drag &amp; drop your form pages here, or{' '}
            <span className="text-indigo-600 underline">browse files</span>
          </p>
          <p className="text-xs text-gray-700">
            PDF, JPG, PNG, or WebP · Up to {MAX_BATCH_FILES} files · Max 20 MB each (50 MB total)
          </p>
        </div>
      </div>

      {/* Mobile camera photo capture helper */}
      {onUploadFiles && (
        <div className="flex items-center justify-between gap-2">
          <button
            type="button"
            disabled={uploading || selectedFiles.length >= MAX_BATCH_FILES}
            onClick={() => cameraInputRef.current?.click()}
            className="inline-flex items-center gap-1.5 rounded-lg border border-gray-300 bg-white px-3 py-2 text-xs font-medium text-gray-800 shadow-sm hover:bg-gray-50 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 disabled:cursor-not-allowed disabled:opacity-50"
          >
            Add Photo from Camera
          </button>
          {selectedFiles.length > 0 && (
            <span className="text-xs text-gray-700">
              {selectedFiles.length} {selectedFiles.length === 1 ? 'file' : 'files'} · {formatBytes(totalBytes)}
            </span>
          )}
        </div>
      )}

      {/* Selected file list (ordered for multi-page photo uploads) */}
      {selectedFiles.length > 0 && (
        <ul className="divide-y divide-gray-200 rounded-lg border border-gray-200 bg-gray-50">
          {selectedFiles.map((file, index) => (
            <li
              key={`${file.name}-${file.size}-${index}`}
              className="flex items-center justify-between gap-2 px-3 py-2 text-sm"
            >
              <div className="min-w-0 flex-1">
                <p className="truncate font-medium text-gray-900">
                  {index + 1}. {file.name}
                </p>
                <p className="text-xs text-gray-700">{formatBytes(file.size)}</p>
              </div>
              <div className="flex items-center gap-1">
                {selectedFiles.length > 1 && (
                  <>
                    <button
                      type="button"
                      disabled={uploading || index === 0}
                      onClick={() => moveFile(index, -1)}
                      aria-label={`Move ${file.name} up`}
                      className="rounded border border-gray-300 bg-white px-2 py-1 text-xs font-medium text-gray-700 hover:bg-gray-100 disabled:opacity-40"
                    >
                      ↑
                    </button>
                    <button
                      type="button"
                      disabled={uploading || index === selectedFiles.length - 1}
                      onClick={() => moveFile(index, 1)}
                      aria-label={`Move ${file.name} down`}
                      className="rounded border border-gray-300 bg-white px-2 py-1 text-xs font-medium text-gray-700 hover:bg-gray-100 disabled:opacity-40"
                    >
                      ↓
                    </button>
                  </>
                )}
                <button
                  type="button"
                  disabled={uploading}
                  onClick={() => removeFile(index)}
                  aria-label={`Remove ${file.name}`}
                  className="rounded border border-gray-300 bg-white px-2 py-1 text-xs font-medium text-red-700 hover:bg-red-50 disabled:opacity-40"
                >
                  Remove
                </button>
              </div>
            </li>
          ))}
        </ul>
      )}

      {/* Hidden standard file input */}
      <input
        ref={inputRef}
        type="file"
        accept={ACCEPTED_EXTENSIONS}
        multiple={Boolean(onUploadFiles)}
        className="sr-only"
        onChange={onInputChange}
        aria-hidden="true"
        tabIndex={-1}
      />

      {/* Hidden mobile camera capture input */}
      <input
        ref={cameraInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        className="sr-only"
        onChange={onInputChange}
        aria-hidden="true"
        tabIndex={-1}
      />

      {/* Validation error */}
      {error && (
        <p role="alert" className="text-sm text-red-600">
          {error}
        </p>
      )}

      {/* Progress bar */}
      {uploading && (
        <div aria-label={`Upload progress: ${progress}%`} className="space-y-1">
          <div className="h-2 w-full overflow-hidden rounded-full bg-gray-200">
            <div
              className="h-2 rounded-full bg-indigo-600 transition-all duration-300"
              style={{ width: `${progress}%` }}
            />
          </div>
          <div className="flex items-center justify-between text-xs text-gray-700">
            <span>{statusText ?? 'Uploading…'}</span>
            <span>{progress}%</span>
          </div>
        </div>
      )}

      {/* Submit button */}
      <button
        type="submit"
        disabled={selectedFiles.length === 0 || !!error || uploading}
        className="w-full rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-indigo-500 focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500 disabled:cursor-not-allowed disabled:opacity-50"
      >
        {uploading
          ? 'Uploading…'
          : selectedFiles.length > 1
            ? `Upload ${selectedFiles.length} Pages`
            : 'Upload Document'}
      </button>
    </form>
  );
}
