import 'server-only';

import { createSupabaseServiceClient } from '@/lib/supabase/service';
import { createStoryCrownAiGateway } from '@/lib/storycrown/ai/gateway';
import type { SupabaseTelemetryClient } from '@/lib/storycrown/ai/usage-meter';
import type { DraftField, DraftSchema } from '@/lib/extraction/schema';
import { SupabaseDocumentJobStore } from './store';
import { DocumentJobRunner, type JobRunOutcome } from './runner';
import { isActiveJobState, isRetryableJobErrorCategory, type DocumentJobRecord } from './types';

export function createSupabaseDocumentJobStore(): SupabaseDocumentJobStore {
  return new SupabaseDocumentJobStore(() => createSupabaseServiceClient());
}

function createProductionRunner(): {
  runner: DocumentJobRunner;
  jobStore: SupabaseDocumentJobStore;
} {
  const jobStore = createSupabaseDocumentJobStore();
  const aiGateway = createStoryCrownAiGateway({
    getSupabaseClient: () => createSupabaseServiceClient() as unknown as SupabaseTelemetryClient,
  });

  const runner = new DocumentJobRunner({
    jobStore,
    aiGateway,
    downloader: {
      async download(storagePath: string): Promise<Uint8Array> {
        const supabase = createSupabaseServiceClient();
        const { data: blob, error } = await supabase.storage
          .from('source-documents')
          .download(storagePath);
        if (error || !blob) {
          throw new Error('Could not download source document.');
        }
        return new Uint8Array(await blob.arrayBuffer());
      },
    },
    formBridge: {
      async getFormSource(formId: string) {
        const supabase = createSupabaseServiceClient();
        const { data, error } = await supabase
          .from('forms')
          .select('owner_id, source_path')
          .eq('id', formId)
          .maybeSingle();
        if (error || !data) return null;
        return {
          ownerId: String(data.owner_id),
          sourcePath: data.source_path ? String(data.source_path) : null,
        };
      },
      async saveExtractedDraft(formId: string, draft: DraftSchema) {
        const supabase = createSupabaseServiceClient();

        // Guard against overwriting an already-published form's fields.
        const { data: existingForm } = await supabase
          .from('forms')
          .select('status')
          .eq('id', formId)
          .single();
        if (existingForm?.status === 'published') {
          return;
        }

        // Idempotent retry cleanup: remove any fields from an earlier incomplete attempt.
        const { error: deleteErr } = await supabase
          .from('fields')
          .delete()
          .eq('form_id', formId);
        if (deleteErr) {
          throw new Error(`Failed to reset partial fields before insert: ${deleteErr.message}`);
        }

        const fieldsToInsert = draft.fields.map((field: DraftField, index: number) => ({
          form_id: formId,
          position: index,
          label: field.label,
          field_type: field.fieldType,
          placeholder: field.placeholder,
          required: field.required,
          options: field.options,
          confidence: field.confidence,
          confirmed: false,
        }));

        if (fieldsToInsert.length > 0) {
          const { error: insertError } = await supabase
            .from('fields')
            .insert(fieldsToInsert);
          if (insertError) {
            throw new Error(`Failed to insert extracted fields: ${insertError.message}`);
          }
        }

        const { error: updateError } = await supabase
          .from('forms')
          .update({
            title: draft.title,
            description: draft.description,
            status: 'review',
            error_message: null,
            updated_at: new Date().toISOString(),
          })
          .eq('id', formId);

        if (updateError) {
          throw new Error(`Failed to update form status to "review": ${updateError.message}`);
        }
      },
      async markFormStatus(formId, status, errorMessage = null) {
        const supabase = createSupabaseServiceClient();
        await supabase
          .from('forms')
          .update({
            status,
            error_message: errorMessage,
            updated_at: new Date().toISOString(),
          })
          .eq('id', formId);
      },
    },
  });

  return { runner, jobStore };
}

/**
 * Create (idempotently) and execute the durable processing job for a form.
 * Preserves compatibility with legacy forms that did not create a `document_jobs` row on upload.
 */
export async function executeFormDocumentJob(
  formId: string,
  ownerId: string,
): Promise<JobRunOutcome> {
  const { runner, jobStore } = createProductionRunner();
  const { job } = await jobStore.createOrGetJob({
    formId,
    ownerId,
    idempotencyKey: `form:${formId}`,
  });

  if (job.status === 'awaiting_review' || job.status === 'completed' || isActiveJobState(job.status)) {
    return { job, skipped: true };
  }

  return runner.executeJob(job.id);
}

/**
 * Safely requeue a failed retryable job for a form (verifying owner and maxAttempts).
 */
export async function requeueFormDocumentJob(
  formId: string,
  ownerId: string,
): Promise<{ requeued: boolean; job: DocumentJobRecord | null; reason?: string }> {
  const jobStore = createSupabaseDocumentJobStore();
  const supabase = createSupabaseServiceClient();

  const latest = await jobStore.getLatestJobForForm(formId, ownerId);

  if (latest) {
    if (latest.status !== 'failed') {
      return { requeued: false, job: latest, reason: 'Job is not in a failed state.' };
    }
    const retryEligible = latest.canRetry || isRetryableJobErrorCategory(latest.errorCategory);
    if (!retryEligible || latest.attemptCount >= latest.maxAttempts) {
      return {
        requeued: false,
        job: latest,
        reason: 'This failure cannot be retried automatically. Please upload a clearer or valid document.',
      };
    }

    const requeued = await jobStore.requeueFailedJob(latest.id, ownerId);
    if (!requeued) {
      return { requeued: false, job: latest, reason: 'Could not requeue job.' };
    }

    await supabase
      .from('forms')
      .update({
        status: 'draft',
        error_message: null,
        updated_at: new Date().toISOString(),
      })
      .eq('id', formId)
      .eq('owner_id', ownerId);

    return { requeued: true, job: requeued };
  }

  // Fallback for environments where migration 006 has not been applied yet:
  // allow resetting a failed legacy form back to `draft` for retry.
  const { data: resetForm, error } = await supabase
    .from('forms')
    .update({
      status: 'draft',
      error_message: null,
      updated_at: new Date().toISOString(),
    })
    .eq('id', formId)
    .eq('owner_id', ownerId)
    .eq('status', 'failed')
    .select('id')
    .maybeSingle();

  if (error || !resetForm) {
    return { requeued: false, job: null, reason: 'Form is not eligible for retry.' };
  }
  return { requeued: true, job: null };
}
