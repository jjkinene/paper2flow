import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { createSupabaseServiceClient } from '@/lib/supabase/service';
import {
  IngestionValidationError,
  extensionForMime,
  isAllowedUploadMime,
  normalizeDeclaredMime,
  sanitizeStorageFilename,
  validateUploadBatchMetadata,
} from '@/lib/paper2flow/ingestion/validation';
import { createSupabaseDocumentJobStore } from '@/lib/paper2flow/jobs/supabase-runner';
import { API_RATE_LIMITS, sharedApiRateLimiter } from '@/lib/security/rate-limit';

export const runtime = 'nodejs';

const UploadUrlRequestZod = z.object({
  files: z
    .array(
      z.object({
        filename: z.string().min(1).max(255),
        mimeType: z.string().min(1).max(120),
        byteSize: z.number().int().positive(),
        sha256: z
          .string()
          .regex(/^[0-9a-f]{64}$/i)
          .optional(),
      }),
    )
    .min(1)
    .max(10),
});

/**
 * POST /api/documents/upload-url
 * Issues short-lived, tenant-scoped Supabase Storage signed upload URLs so
 * large PDFs and multi-photo mobile uploads bypass serverless body-size limits.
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
    `uploadUrl:${user.id}`,
    API_RATE_LIMITS.uploadUrl.limit,
    API_RATE_LIMITS.uploadUrl.windowMs,
  );
  if (!rate.allowed) {
    return NextResponse.json(
      { error: 'Too many upload requests. Please wait a moment and try again.' },
      { status: 429, headers: { 'Retry-After': String(rate.retryAfterSeconds) } },
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return NextResponse.json({ error: 'Invalid JSON request body.' }, { status: 400 });
  }

  const parsed = UploadUrlRequestZod.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json(
      { error: 'Provide 1 to 10 valid files with filename, mimeType, and byteSize.' },
      { status: 422 },
    );
  }

  try {
    validateUploadBatchMetadata(parsed.data.files);
  } catch (err) {
    if (err instanceof IngestionValidationError) {
      return NextResponse.json({ error: err.message, code: err.code }, { status: 422 });
    }
    return NextResponse.json({ error: 'Invalid upload metadata.' }, { status: 422 });
  }

  const formId = crypto.randomUUID();
  const serviceClient = createSupabaseServiceClient();
  const jobStore = createSupabaseDocumentJobStore();

  const issuedFiles: Array<{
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
  }> = [];

  for (let index = 0; index < parsed.data.files.length; index += 1) {
    const file = parsed.data.files[index];
    const normalizedMime = normalizeDeclaredMime(file.mimeType);
    if (!isAllowedUploadMime(normalizedMime)) {
      return NextResponse.json(
        { error: 'Unsupported file format. Please upload PDF, JPG, PNG, or WebP files.' },
        { status: 422 },
      );
    }

    const ext = extensionForMime(normalizedMime);
    const safeFilename = sanitizeStorageFilename(file.filename, ext);
    const storagePath = `${user.id}/${formId}/files/${index}-${safeFilename}`;

    const { data: signed, error: signError } = await serviceClient.storage
      .from('source-documents')
      .createSignedUploadUrl(storagePath);

    if (signError || !signed) {
      return NextResponse.json(
        { error: 'Could not prepare secure upload URL. Please try again.' },
        { status: 503 },
      );
    }

    let duplicateOf: {
      sourceDocumentId: string;
      formId: string;
      originalFilename: string;
    } | null = null;

    if (file.sha256) {
      const existing = await jobStore.findDuplicateBySha256(
        user.id,
        file.sha256.toLowerCase(),
      );
      if (existing) {
        duplicateOf = {
          sourceDocumentId: existing.id,
          formId: existing.formId,
          originalFilename: existing.originalFilename,
        };
      }
    }

    issuedFiles.push({
      fileIndex: index,
      storagePath,
      signedUrl: signed.signedUrl,
      token: signed.token,
      mimeType: normalizedMime,
      safeFilename,
      duplicateOf,
    });
  }

  return NextResponse.json({
    formId,
    files: issuedFiles,
  });
}
