import { NextRequest, NextResponse } from 'next/server';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { formatCsv } from '@/lib/csv';
import { formatResponsesDocx, formatResponsesPdf } from '@/lib/response-export';
import { API_RATE_LIMITS, isValidUuid, sharedApiRateLimiter } from '@/lib/security/rate-limit';
import type { Field, FieldOption, FieldType, Response } from '@/types/schema';

export const runtime = 'nodejs';

function safeDownloadStem(title: string, singleResponse: boolean): string {
  const cleaned = title
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const suffix = singleResponse ? 'response' : 'responses';
  return cleaned ? `${cleaned}-${suffix}` : suffix;
}

export async function GET(
  _request: NextRequest,
  { params }: { params: { formId: string } },
) {
  const supabase = createSupabaseServerClient();
  const { data: { user }, error: authError } = await supabase.auth.getUser();
  if (authError || !user) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });

  const { formId } = params;
  if (!isValidUuid(formId)) {
    return NextResponse.json({ error: 'Form not found' }, { status: 404 });
  }

  const rate = sharedApiRateLimiter.check(
    `export:${user.id}`,
    API_RATE_LIMITS.export.limit,
    API_RATE_LIMITS.export.windowMs,
  );
  if (!rate.allowed) {
    return NextResponse.json(
      { error: 'Too many export requests. Please wait a moment and try again.' },
      { status: 429, headers: { 'Retry-After': String(rate.retryAfterSeconds) } },
    );
  }

  const { data: form, error: formError } = await supabase
    .from('forms').select('id, title').eq('id', formId).eq('owner_id', user.id).single();
  if (formError || !form) return NextResponse.json({ error: 'Form not found' }, { status: 404 });

  const search = _request.nextUrl.searchParams;
  const format = search.get('format') ?? 'csv';
  if (!['csv', 'pdf', 'docx'].includes(format)) {
    return NextResponse.json({ error: 'Unsupported export format' }, { status: 400 });
  }
  const responseId = search.get('responseId');
  if (responseId && !isValidUuid(responseId)) {
    return NextResponse.json({ error: 'Response not found' }, { status: 404 });
  }

  const [{ data: fields, error: fieldsError }, { data: responses, error: responsesError }] = await Promise.all([
    supabase
      .from('fields')
      .select('id, form_id, position, label, field_type, placeholder, required, options, confidence, confirmed')
      .eq('form_id', formId)
      .order('position', { ascending: true }),
    (() => {
      let query = supabase.from('responses').select('id, form_id, submitted_at, payload').eq('form_id', formId).order('submitted_at', { ascending: false });
      if (responseId) query = query.eq('id', responseId);
      return query;
    })(),
  ]);
  if (fieldsError) return NextResponse.json({ error: 'Could not load form fields' }, { status: 500 });
  if (responsesError) return NextResponse.json({ error: 'Could not load responses' }, { status: 500 });
  if (!responses?.length) return NextResponse.json(
    { error: 'No responses available for export' },
    { status: format === 'csv' ? 400 : 404 },
  );

  // Explicitly map Supabase snake_case columns into canonical camelCase Field objects
  const typedFields: Field[] = (
    (fields ?? []) as Array<{
      id: string;
      form_id: string;
      position: number;
      label: string;
      field_type: string;
      placeholder: string | null;
      required: boolean;
      options: FieldOption[] | null;
      confidence: number | null;
      confirmed: boolean;
    }>
  ).map((row) => ({
    id: row.id,
    formId: row.form_id,
    position: row.position,
    label: row.label,
    fieldType: row.field_type as FieldType,
    placeholder: row.placeholder ?? '',
    required: Boolean(row.required),
    options: Array.isArray(row.options) ? row.options : null,
    confidence: row.confidence,
    confirmed: Boolean(row.confirmed),
  }));

  const typedResponses: Response[] = (responses as unknown as Array<{
    id: string; form_id: string; submitted_at: string; payload: Record<string, unknown>;
  }>).map((row) => ({ id: row.id, formId: row.form_id, submittedAt: row.submitted_at, payload: row.payload }));
  const stem = safeDownloadStem(form.title || '', Boolean(responseId));

  if (format === 'pdf') {
    const pdf = formatResponsesPdf(form.title || 'Untitled Form', typedFields, typedResponses);
    return new NextResponse(new Uint8Array(pdf), { headers: {
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="${stem}.pdf"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    } });
  }
  if (format === 'docx') {
    const docx = formatResponsesDocx(form.title || 'Untitled Form', typedFields, typedResponses);
    return new NextResponse(new Uint8Array(docx), { headers: {
      'Content-Type': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'Content-Disposition': `attachment; filename="${stem}.docx"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
    } });
  }

  const csv = formatCsv(typedFields, typedResponses);
  return new NextResponse(csv, { headers: {
    'Content-Type': 'text/csv; charset=utf-8',
    'Content-Disposition': `attachment; filename="${stem}.csv"`,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff',
  } });
}
