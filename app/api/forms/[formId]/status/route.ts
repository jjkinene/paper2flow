import { NextRequest, NextResponse } from 'next/server';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { createSupabaseDocumentJobStore } from '@/lib/paper2flow/jobs/supabase-runner';
import { JOB_STATE_LABELS, isActiveJobState, isRetryableJobErrorCategory } from '@/lib/paper2flow/jobs/types';
import { isValidUuid } from '@/lib/security/rate-limit';

type DbStatus = 'draft' | 'processing' | 'review' | 'failed' | 'published' | 'unpublished';
type ApiStatus = 'pending' | 'processing' | 'ready' | 'failed';

function mapStatus(dbStatus: DbStatus): ApiStatus {
  switch (dbStatus) {
    case 'review':
    case 'published':
    case 'unpublished':
      return 'ready';
    case 'processing':
      return 'processing';
    case 'failed':
      return 'failed';
    case 'draft':
    default:
      return 'pending';
  }
}

export async function GET(
  _req: NextRequest,
  { params }: { params: { formId: string } },
) {
  const { formId } = params;

  const supabase = createSupabaseServerClient();

  const {
    data: { user },
    error: userError,
  } = await supabase.auth.getUser();

  if (userError || !user) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
  }

  if (!isValidUuid(formId)) {
    return NextResponse.json({ error: 'Form not found' }, { status: 404 });
  }

  const { data: form, error: formError } = await supabase
    .from('forms')
    .select('id, owner_id, status, error_message, updated_at')
    .eq('id', formId)
    .single();

  if (formError || !form) {
    return NextResponse.json({ error: 'Form not found' }, { status: 404 });
  }

  if (form.owner_id !== user.id) {
    return NextResponse.json({ error: 'Form not found' }, { status: 404 });
  }

  const jobStore = createSupabaseDocumentJobStore();
  let latestJob = await jobStore.getLatestJobForForm(formId, user.id);

  // If the processing request was terminated by the host (for example on a
  // serverless timeout), surface a retryable failure instead of spinning forever.
  // A real extraction is bounded to 120s, so 210s leaves a safety margin.
  const staleBefore = new Date(Date.now() - 210_000).toISOString();
  if (form.status === 'processing' && form.updated_at < staleBefore) {
    const timeoutMessage = 'Extraction timed out. You can safely retry processing.';
    const { data: failed, error: timeoutError } = await supabase
      .from('forms')
      .update({
        status: 'failed',
        error_message: timeoutMessage,
        updated_at: new Date().toISOString(),
      })
      .eq('id', formId)
      .eq('owner_id', user.id)
      .eq('status', 'processing')
      .lt('updated_at', staleBefore)
      .select('id')
      .maybeSingle();

    if (timeoutError) {
      console.error('Failed to expire stale extraction', timeoutError);
    } else if (failed) {
      if (latestJob && isActiveJobState(latestJob.status)) {
        const canRetry = latestJob.attemptCount < latestJob.maxAttempts;
        latestJob =
          (await jobStore.transitionJob(latestJob.id, 'failed', {
            errorCategory: 'TIMEOUT',
            errorMessage: timeoutMessage,
            canRetry,
          })) ?? latestJob;
      }

      return NextResponse.json({
        status: 'failed',
        error: timeoutMessage,
        jobId: latestJob?.id ?? null,
        jobState: 'failed',
        progress: 0,
        stageLabel: JOB_STATE_LABELS.failed,
        attemptCount: latestJob?.attemptCount ?? 1,
        maxAttempts: latestJob?.maxAttempts ?? 3,
        canRetry: latestJob ? latestJob.attemptCount < latestJob.maxAttempts : true,
        errorCategory: 'TIMEOUT',
      });
    }
  }

  const apiStatus = mapStatus(form.status as DbStatus);
  const completedBatchCount =
    typeof latestJob?.resultMetadata?.completedBatchCount === 'number'
      ? latestJob.resultMetadata.completedBatchCount
      : undefined;
  const totalBatchCount =
    typeof latestJob?.resultMetadata?.totalBatchCount === 'number'
      ? latestJob.resultMetadata.totalBatchCount
      : typeof latestJob?.normalizationSummary?.batchCount === 'number'
        ? latestJob.normalizationSummary.batchCount
        : undefined;
  const totalPages =
    typeof latestJob?.normalizationSummary?.totalPages === 'number'
      ? latestJob.normalizationSummary.totalPages
      : undefined;

  const jobMeta = latestJob
    ? {
        jobId: latestJob.id,
        jobState: latestJob.status,
        progress: latestJob.progress,
        stageLabel: JOB_STATE_LABELS[latestJob.status],
        attemptCount: latestJob.attemptCount,
        maxAttempts: latestJob.maxAttempts,
        canRetry:
          (latestJob.canRetry || isRetryableJobErrorCategory(latestJob.errorCategory)) &&
          latestJob.attemptCount < latestJob.maxAttempts,
        errorCategory: latestJob.errorCategory,
        completedBatchCount,
        totalBatchCount,
        totalPages,
      }
    : {
        jobId: null,
        jobState: apiStatus === 'ready' ? 'awaiting_review' : apiStatus === 'failed' ? 'failed' : apiStatus === 'processing' ? 'extracting' : 'queued',
        progress: apiStatus === 'ready' ? 100 : apiStatus === 'processing' ? 50 : apiStatus === 'pending' ? 5 : 0,
        stageLabel:
          apiStatus === 'ready'
            ? JOB_STATE_LABELS.awaiting_review
            : apiStatus === 'failed'
              ? JOB_STATE_LABELS.failed
              : apiStatus === 'processing'
                ? JOB_STATE_LABELS.extracting
                : JOB_STATE_LABELS.queued,
        attemptCount: apiStatus === 'pending' ? 0 : 1,
        maxAttempts: 3,
        canRetry: apiStatus === 'failed',
        errorCategory: null,
      };

  if (apiStatus === 'ready') {
    const { count, error: countError } = await supabase
      .from('fields')
      .select('id', { count: 'exact', head: true })
      .eq('form_id', formId);

    if (countError) {
      return NextResponse.json({ error: 'Failed to count fields' }, { status: 500 });
    }

    return NextResponse.json({ status: apiStatus, fieldCount: count ?? 0, ...jobMeta });
  }

  return NextResponse.json({
    status: apiStatus,
    ...(apiStatus === 'failed' ? { error: form.error_message ?? latestJob?.errorMessage } : {}),
    ...jobMeta,
  });
}
