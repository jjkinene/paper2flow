import { NextRequest, NextResponse } from 'next/server';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { createSupabaseServiceClient } from '@/lib/supabase/service';
import { isValidUuid, sharedApiRateLimiter } from '@/lib/security/rate-limit';

export const runtime = 'nodejs';

/**
 * DELETE /api/forms/[formId]
 *
 * Owner-only complete form & data deletion control:
 * 1. Verifies authenticated ownership via RLS-scoped user client.
 * 2. Deletes all tenant-owned uploaded source files from private Storage.
 * 3. Deletes associated responses and the form record (cascading fields,
 *    source_documents, document_jobs, and public_submit_limits).
 */
export async function DELETE(
  _request: NextRequest,
  { params }: { params: { formId: string } },
) {
  const supabase = createSupabaseServerClient();
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  const { formId } = params;
  if (!isValidUuid(formId)) {
    return NextResponse.json({ error: 'Form not found' }, { status: 404 });
  }

  const rate = sharedApiRateLimiter.check(`deleteForm:${user.id}`, 20, 10 * 60_000);
  if (!rate.allowed) {
    return NextResponse.json(
      { error: 'Too many deletion requests. Please wait a moment.' },
      { status: 429, headers: { 'Retry-After': String(rate.retryAfterSeconds) } },
    );
  }

  const { data: form, error: formError } = await supabase
    .from('forms')
    .select('id, owner_id, source_path')
    .eq('id', formId)
    .eq('owner_id', user.id)
    .maybeSingle();

  if (formError || !form) {
    return NextResponse.json({ error: 'Form not found' }, { status: 404 });
  }

  const service = createSupabaseServiceClient();

  // 1. Collect all owner-scoped storage paths and remove source files from private Storage
  const { data: sourceDocs } = await service
    .from('source_documents')
    .select('storage_path')
    .eq('form_id', formId)
    .eq('owner_id', user.id);

  const storagePaths = Array.from(
    new Set(
      [
        ...((sourceDocs ?? []).map((d) => String(d.storage_path))),
        ...(form.source_path ? [String(form.source_path)] : []),
      ].filter((p) => p.startsWith(`${user.id}/${formId}/`)),
    ),
  );

  if (storagePaths.length > 0) {
    await service.storage.from('source-documents').remove(storagePaths);
  }

  // 2. Delete responses referencing this form (FK on responses.form_id has no ON DELETE CASCADE)
  const { error: respErr } = await service
    .from('responses')
    .delete()
    .eq('form_id', formId);

  if (respErr) {
    console.error('Could not delete form responses:', respErr.code ?? 'unknown');
    return NextResponse.json({ error: 'Could not delete form responses.' }, { status: 500 });
  }

  // 3. Delete the form row itself (owner-scoped; cascades fields, source_documents, document_jobs)
  const { error: deleteErr } = await service
    .from('forms')
    .delete()
    .eq('id', formId)
    .eq('owner_id', user.id);

  if (deleteErr) {
    console.error('Could not delete form:', deleteErr.code ?? 'unknown');
    return NextResponse.json({ error: 'Could not delete form.' }, { status: 500 });
  }

  return NextResponse.json({ deleted: true, removedSourceFiles: storagePaths.length });
}
