import { NextRequest, NextResponse } from 'next/server';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { requeueFormDocumentJob } from '@/lib/paper2flow/jobs/supabase-runner';

export const runtime = 'nodejs';

/**
 * POST /api/forms/[formId]/retry
 * Safely requeues a failed retryable document processing job so the user does
 * not lose their uploaded document on transient AI timeouts or provider outages.
 */
export async function POST(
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

  const { data: form, error: formError } = await supabase
    .from('forms')
    .select('id, owner_id, status')
    .eq('id', params.formId)
    .maybeSingle();

  if (formError || !form || form.owner_id !== user.id) {
    return NextResponse.json({ error: 'Form not found' }, { status: 404 });
  }

  const result = await requeueFormDocumentJob(params.formId, user.id);
  if (!result.requeued) {
    return NextResponse.json(
      { error: result.reason ?? 'Retry is not available for this form.' },
      { status: 409 },
    );
  }

  return NextResponse.json({
    status: 'queued',
    jobId: result.job?.id ?? null,
    attemptCount: result.job?.attemptCount ?? 0,
    maxAttempts: result.job?.maxAttempts ?? 3,
  });
}
