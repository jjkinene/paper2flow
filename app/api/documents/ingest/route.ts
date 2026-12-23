import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { createSupabaseServiceClient } from '@/lib/supabase/service';
import {
  IngestionValidationError,
  validateUploadedFile,
  type ValidatedFileRecord,
} from '@/lib/paper2flow/ingestion/validation';
import { createSupabaseDocumentJobStore } from '@/lib/paper2flow/jobs/supabase-runner';
import { API_RATE_LIMITS, sharedApiRateLimiter } from '@/lib/security/rate-limit';

export const runtime = 'nodejs';
export const maxDuration = 60;

const DEFAULT_RETENTION_DAYS = 30;

const IngestRequestZod = z.object({
  formId: z.string().uuid(),
  idempotencyKey: z.string().min(4).max(128).optional(),
  files: z
    .array(
      z.object({
        fileIndex: z.number().int().min(0).max(9),
        storagePath: z.string().min(1).max(512),
        originalFilename: z.string().min(1).max(255),
        mimeType: z.string().min(1).max(120),
        expectedSha256: z
          .string()
          .regex(/^[0-9a-f]{64}$/i)
          .optional(),
      }),
    )
    .min(1)
    .max(10),
});

function isOwnedStoragePath(storagePath: string, userId: string, formId: string): boolean {
  if (storagePath.includes('..') || storagePath.includes('\\')) return false;
  return storagePath.startsWith(`${userId}/${formId}/`);
}

/**
 * POST /api/documents/ingest
 * Finalizes a direct signed upload: verifies ownership of every storage path,
 * downloads and validates magic bytes, SHA-256 integrity, malware/active-content
 * safety, size/page limits, checks SHA-256 duplicates, persists `forms` +
 * `source_documents`, and enqueues an idempotent durable `document_jobs` record.
 */
export async function POST(request: NextRequest) {
  const serverClient = createSupabaseServerClient();
  const {
    data: { user },
    error: authError,
  } = await serverClient.auth.getUser();

  if (authError || !user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const rate = sharedApiRateLimiter.check(
    `ingest:${user.id}`,
    API_RATE_LIMITS.ingest.limit,
    API_RATE_LIMITS.ingest.windowMs,
  );
  if (!rate.allowed) {
    return NextResponse.json(
      { error: 'Too many ingestion requests. Please wait a moment and try again.' },
      { status: 429, headers: { 'Retry-After': String(rate.retryAfterSeconds) } },
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON request body.' }, { status: 400 });
  }

  const parsed = IngestRequestZod.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Invalid document ingestion payload.' },
      { status: 422 },
    );
  }

  const { formId, files } = parsed.data;
  const orderedFiles = [...files].sort((a, b) => a.fileIndex - b.fileIndex);

  // Strict tenant path isolation check before touching Storage
  for (const file of orderedFiles) {
    if (!isOwnedStoragePath(file.storagePath, user.id, formId)) {
      return NextResponse.json({ error: 'Forbidden storage path.' }, { status: 403 });
    }
  }

  const serviceClient = createSupabaseServiceClient();
  const jobStore = createSupabaseDocumentJobStore();

  // Idempotency check: if this formId already belongs to this user, return existing job safely
  const { data: existingForm } = await serviceClient
    .from('forms')
    .select('id, owner_id')
    .eq('id', formId)
    .maybeSingle();

  if (existingForm) {
    if (existingForm.owner_id !== user.id) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }
    const existingJob = await jobStore.getLatestJobForForm(formId, user.id);
    return NextResponse.json(
      {
        formId,
        jobId: existingJob?.id ?? null,
        duplicateDetected: false,
        duplicates: [],
        fileCount: orderedFiles.length,
      },
      { status: 200 },
    );
  }

  const cleanupUploadedPaths = async () => {
    try {
      await serviceClient.storage
        .from('source-documents')
        .remove(orderedFiles.map((f) => f.storagePath));
    } catch {
      console.error('Could not clean up rejected upload objects for form', formId);
    }
  };

  // Validate every uploaded file's bytes, integrity hash, and security scan
  const verifiedRecords: Array<{
    fileIndex: number;
    storagePath: string;
    originalFilename: string;
    validated: ValidatedFileRecord;
    duplicateOf: { sourceDocumentId: string; formId: string; originalFilename: string } | null;
  }> = [];

  try {
    for (const file of orderedFiles) {
      const { data: blob, error: downloadError } = await serviceClient.storage
        .from('source-documents')
        .download(file.storagePath);

      if (downloadError || !blob) {
        await cleanupUploadedPaths();
        return NextResponse.json(
          { error: 'Uploaded file could not be retrieved for verification. Please retry.' },
          { status: 400 },
        );
      }

      const bytes = new Uint8Array(await blob.arrayBuffer());
      const validated = await validateUploadedFile({
        bytes,
        declaredMimeType: file.mimeType,
        filename: file.originalFilename,
        expectedSha256: file.expectedSha256 ?? null,
      });

      const duplicate = await jobStore.findDuplicateBySha256(user.id, validated.sha256, formId);

      verifiedRecords.push({
        fileIndex: file.fileIndex,
        storagePath: file.storagePath,
        originalFilename: validated.filename,
        validated,
        duplicateOf: duplicate
          ? {
              sourceDocumentId: duplicate.id,
              formId: duplicate.formId,
              originalFilename: duplicate.originalFilename,
            }
          : null,
      });
    }
  } catch (err) {
    await cleanupUploadedPaths();
    if (err instanceof IngestionValidationError) {
      return NextResponse.json(
        { error: err.message, code: err.code },
        { status: 422 },
      );
    }
    return NextResponse.json(
      { error: 'Uploaded file verification failed. Please check your files and try again.' },
      { status: 422 },
    );
  }

  // Persist `forms` row first (keeps backward compatibility with all existing queries/routes)
  const primaryStoragePath = verifiedRecords[0].storagePath;
  const { error: formInsertErr } = await serviceClient.from('forms').insert({
    id: formId,
    owner_id: user.id,
    status: 'draft',
    source_path: primaryStoragePath,
  });

  if (formInsertErr) {
    await cleanupUploadedPaths();
    return NextResponse.json(
      { error: 'Could not register uploaded form. Please try again.' },
      { status: 500 },
    );
  }

  const expiresAt = new Date(
    Date.now() + DEFAULT_RETENTION_DAYS * 24 * 60 * 60 * 1000,
  ).toISOString();

  try {
    await jobStore.saveSourceDocuments(
      verifiedRecords.map((rec) => ({
        formId,
        ownerId: user.id,
        fileIndex: rec.fileIndex,
        storagePath: rec.storagePath,
        originalFilename: rec.originalFilename,
        mimeType: rec.validated.mimeType,
        byteSize: rec.validated.byteSize,
        sha256: rec.validated.sha256,
        pageCount: rec.validated.estimatedPageCount,
        documentKind: rec.validated.mimeType === 'application/pdf' ? null : 'photograph',
        scanStatus: 'clean',
        duplicateOfId: rec.duplicateOf?.sourceDocumentId ?? null,
        expiresAt,
      })),
    );
  } catch (err) {
    console.error('Source document metadata persistence warning:', err instanceof Error ? err.message : 'unknown');
  }

  const idempotencyKey = parsed.data.idempotencyKey ?? `form:${formId}`;
  const { job } = await jobStore.createOrGetJob({
    formId,
    ownerId: user.id,
    idempotencyKey,
  });

  const duplicates = verifiedRecords
    .filter((r) => r.duplicateOf !== null)
    .map((r) => ({
      fileIndex: r.fileIndex,
      filename: r.originalFilename,
      duplicateOf: r.duplicateOf,
    }));

  return NextResponse.json(
    {
      formId,
      jobId: job.id,
      duplicateDetected: duplicates.length > 0,
      duplicates,
      fileCount: verifiedRecords.length,
    },
    { status: 201 },
  );
}
