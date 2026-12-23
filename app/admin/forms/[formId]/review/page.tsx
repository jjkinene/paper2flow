import { redirect } from 'next/navigation';
import Link from 'next/link';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { createSupabaseDocumentJobStore } from '@/lib/paper2flow/jobs/supabase-runner';
import ReviewPageClient, { type FieldSourceInfo } from './ReviewPageClient';
import type { CanonicalReviewSnapshot } from '@/lib/paper2flow/extraction/field-intelligence';
import type { Field } from '@/types/schema';

interface PageProps {
  params: Promise<{ formId: string }>;
}

function parseCanonicalReview(raw: unknown): CanonicalReviewSnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.schemaVersion !== '1.0' || !Array.isArray(obj.fields)) return null;
  return obj as unknown as CanonicalReviewSnapshot;
}

export default async function ReviewPage({ params }: PageProps) {
  // 1. Authenticate the user.
  const supabase = createSupabaseServerClient();
  const {
    data: { user },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !user) {
    redirect('/login');
  }

  // 2. Unwrap params (Next.js 15 async params pattern).
  const { formId } = await params;

  // 3. Load the form.
  const { data: formData, error: formError } = await supabase
    .from('forms')
    .select('id, owner_id, title, description, status, slug, source_path')
    .eq('id', formId)
    .single();

  if (formError || !formData) {
    redirect('/admin');
  }

  // 4. Verify ownership.
  const form = formData as {
    id: string;
    owner_id: string;
    title: string;
    description: string;
    status: string;
    slug: string | null;
    source_path: string | null;
  };
  if (form.owner_id !== user.id) {
    redirect('/admin');
  }

  // 5. Load fields + latest durable job provenance + source document count in parallel.
  const jobStore = createSupabaseDocumentJobStore();
  const [{ data: fieldsData, error: fieldsError }, latestJob, sourceDocs] = await Promise.all([
    supabase
      .from('fields')
      .select('*')
      .eq('form_id', formId)
      .order('position', { ascending: true }),
    jobStore.getLatestJobForForm(formId, user.id).catch(() => null),
    jobStore.listSourceDocuments(formId).catch(() => []),
  ]);

  if (fieldsError) {
    redirect('/admin');
  }

  // 6. Map DB rows to the Field interface.
  const fields: Field[] = (fieldsData ?? []).map((row: {
    id: string;
    form_id: string;
    position: number;
    label: string;
    field_type: string;
    placeholder: string;
    required: boolean;
    options: unknown;
    confidence: number | null;
    confirmed: boolean;
  }) => ({
    id: row.id,
    formId: row.form_id,
    position: row.position,
    label: row.label,
    fieldType: row.field_type as 'text' | 'number' | 'date' | 'checkbox' | 'radio' | 'textarea',
    placeholder: row.placeholder,
    required: row.required,
    options: row.options as { label: string; value: string }[] | null,
    confidence: row.confidence,
    confirmed: row.confirmed,
  }));

  // 7. Resolve side-by-side document preview metadata & per-field source traceability.
  const canonicalReview = parseCanonicalReview(latestJob?.resultMetadata?.canonicalReview);
  const normTotalPages = Number(latestJob?.normalizationSummary?.totalPages ?? 0);
  const docsTotalPages = sourceDocs.reduce((sum, d) => sum + Math.max(1, d.pageCount || 1), 0);
  const totalPages = Math.max(
    1,
    canonicalReview?.totalPages ?? 0,
    Number.isFinite(normTotalPages) ? normTotalPages : 0,
    docsTotalPages,
  );
  const hasSourceDocument = sourceDocs.length > 0 || Boolean(form.source_path);

  const fieldSourceMap: Record<string, FieldSourceInfo> = {};
  if (canonicalReview) {
    const byPosition = new Map(canonicalReview.fields.map((f) => [f.position, f]));
    const byLabel = new Map<string, (typeof canonicalReview.fields)[number]>();
    for (const f of canonicalReview.fields) {
      const k = f.label.trim().toLowerCase();
      if (!byLabel.has(k)) byLabel.set(k, f);
    }

    for (const field of fields) {
      const matched =
        byPosition.get(field.position) ?? byLabel.get(field.label.trim().toLowerCase()) ?? null;
      if (matched) {
        fieldSourceMap[field.id] = {
          pageNumber: Math.max(1, Math.min(totalPages, matched.pageNumber || 1)),
          boundingBox: matched.boundingBox ?? null,
          sourceText: matched.sourceText ?? null,
          sectionHeading: matched.sectionHeading ?? null,
          canonicalFieldType: matched.canonicalFieldType,
          validationState: matched.validationState,
          validationMessages: matched.validationMessages ?? [],
        };
      }
    }
  }

  return (
    <main className="mx-auto max-w-7xl space-y-6 px-4 py-8 text-gray-900">
      <header className="space-y-2">
        <Link href="/admin" className="inline-flex text-sm font-semibold text-indigo-700 hover:underline">← Back to dashboard</Link>
        <h1 className="text-3xl font-bold text-gray-900">Review Form</h1>
        <p className="text-sm text-gray-800">
          Compare extracted fields side-by-side with your original document, verify low-confidence fields, and publish when ready.
        </p>
      </header>

      <ReviewPageClient
        formId={formId}
        initialTitle={form.title}
        initialDescription={form.description}
        initialFields={fields}
        initialSlug={form.slug}
        hasSourceDocument={hasSourceDocument}
        totalPages={totalPages}
        fieldSourceMap={fieldSourceMap}
        extractionSummary={
          canonicalReview
            ? {
                model: canonicalReview.model,
                sourceLanguage: canonicalReview.sourceLanguage,
                tableCount: canonicalReview.tables.length,
                sectionCount: canonicalReview.sections.length,
              }
            : null
        }
      />
    </main>
  );
}
