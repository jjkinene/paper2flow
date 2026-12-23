import { NextRequest, NextResponse } from 'next/server';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { executeFormDocumentJob } from '@/lib/paper2flow/jobs/supabase-runner';
import { API_RATE_LIMITS, isValidUuid, sharedApiRateLimiter } from '@/lib/security/rate-limit';

// The route needs enough time to finish extraction and store a failure status.
// Deploying platforms must also permit this function duration.
export const runtime = 'nodejs';
export const maxDuration = 180;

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

  if (!isValidUuid(params.formId)) {
    return NextResponse.json({ error: 'Form not found' }, { status: 404 });
  }

  const rate = sharedApiRateLimiter.check(
    `extract:${user.id}`,
    API_RATE_LIMITS.extract.limit,
    API_RATE_LIMITS.extract.windowMs,
  );
  if (!rate.allowed) {
    return NextResponse.json(
      { error: 'Too many extraction requests. Please wait a moment and try again.' },
      { status: 429, headers: { 'Retry-After': String(rate.retryAfterSeconds) } },
    );
  }

  // Atomically claim a newly uploaded (or safely requeued) draft form.
  // Only the first request transitions draft -> processing so multiple tabs
  // or StrictMode effects never trigger duplicate AI charges.
  const { data: claimed, error: claimError } = await supabase
    .from('forms')
    .update({ status: 'processing', error_message: null, updated_at: new Date().toISOString() })
    .eq('id', params.formId)
    .eq('owner_id', user.id)
    .eq('status', 'draft')
    .select('id')
    .maybeSingle();

  if (claimError) {
    console.error('Could not claim extraction:', claimError);
    return NextResponse.json({ error: 'Could not start extraction' }, { status: 500 });
  }

  if (!claimed) {
    const { data: form } = await supabase
      .from('forms')
      .select('status')
      .eq('id', params.formId)
      .eq('owner_id', user.id)
      .maybeSingle();
    if (!form) return NextResponse.json({ error: 'Form not found' }, { status: 404 });
    // Another request may already be processing or extraction may be complete.
    return NextResponse.json({ status: form.status }, { status: 202 });
  }

  try {
    const outcome = await executeFormDocumentJob(params.formId, user.id);
    return NextResponse.json({
      status: 'ready',
      jobId: outcome.job.id,
      jobState: outcome.job.status,
      progress: outcome.job.progress,
    });
  } catch (error) {
    // DocumentJobRunner records `failed`, error category, and safe message in Supabase.
    console.error('Paper2Flow document job error:', error instanceof Error ? error.name : 'unknown');
    return NextResponse.json(
      { error: 'Extraction failed. Please check the status screen for details.' },
      { status: 500 },
    );
  }
}
