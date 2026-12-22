import 'server-only';
import { createSupabaseServiceClient } from '@/lib/supabase/service';
import { executeFormDocumentJob } from '@/lib/paper2flow/jobs/supabase-runner';

/**
 * Orchestrate the full extraction pipeline for a given form.
 *
 * Delegates to the Phase 2 durable `DocumentJobRunner` (validation ->
 * normalization -> Story Crown AI Gateway -> canonical schema v1 ->
 * idempotent persistence), preserving backward compatibility for any caller
 * invoking `runExtractionPipeline(formId)` directly.
 */
export async function runExtractionPipeline(formId: string): Promise<void> {
  const supabase = createSupabaseServiceClient();
  const { data: form, error: fetchError } = await supabase
    .from('forms')
    .select('owner_id')
    .eq('id', formId)
    .single();

  if (fetchError || !form) {
    throw new Error(
      `Could not fetch form "${formId}": ${fetchError?.message ?? 'row not found'}`,
    );
  }

  await executeFormDocumentJob(formId, String(form.owner_id));
}
