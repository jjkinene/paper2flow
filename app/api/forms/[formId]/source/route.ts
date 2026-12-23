import { NextRequest, NextResponse } from 'next/server';
import { createSupabaseServerClient } from '@/lib/supabase/server';
import { createSupabaseServiceClient } from '@/lib/supabase/service';
import { openPdfDocument } from '@/lib/paper2flow/ingestion/pdfjs-loader';
import { API_RATE_LIMITS, isValidUuid, sharedApiRateLimiter } from '@/lib/security/rate-limit';

export const runtime = 'nodejs';
export const maxDuration = 60;

const PREVIEW_DPI = 120;
const MAX_PREVIEW_EDGE_PX = 1400;

interface SourceDescriptor {
  storagePath: string;
  mimeType: string;
  pageCount: number;
}

function inferMimeFromPath(storagePath: string): string {
  const ext = storagePath.split('.').pop()?.toLowerCase() ?? '';
  switch (ext) {
    case 'pdf':
      return 'application/pdf';
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'png':
      return 'image/png';
    case 'webp':
      return 'image/webp';
    default:
      return 'application/octet-stream';
  }
}

async function resolveOwnerSources(formId: string, ownerId: string): Promise<SourceDescriptor[]> {
  const service = createSupabaseServiceClient();

  const { data: docs } = await service
    .from('source_documents')
    .select('storage_path, mime_type, page_count, file_index')
    .eq('form_id', formId)
    .eq('owner_id', ownerId)
    .order('file_index', { ascending: true });

  if (docs && docs.length > 0) {
    return docs.map((d) => ({
      storagePath: String(d.storage_path),
      mimeType: String(d.mime_type || inferMimeFromPath(String(d.storage_path))),
      pageCount: Math.max(1, Number(d.page_count ?? 1)),
    }));
  }

  const { data: form } = await service
    .from('forms')
    .select('source_path')
    .eq('id', formId)
    .eq('owner_id', ownerId)
    .maybeSingle();

  if (form?.source_path) {
    const p = String(form.source_path);
    return [
      {
        storagePath: p,
        mimeType: inferMimeFromPath(p),
        pageCount: 1,
      },
    ];
  }

  return [];
}

/**
 * GET /api/forms/[formId]/source?page=1
 *
 * Owner-only, strictly authorized endpoint that renders a single page of the
 * uploaded source document (PDF or image) for side-by-side human-in-the-loop review.
 * Never exposes storage paths or cross-tenant documents.
 */
export async function GET(
  request: NextRequest,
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

  const rate = sharedApiRateLimiter.check(
    `sourcePreview:${user.id}`,
    API_RATE_LIMITS.sourcePreview.limit,
    API_RATE_LIMITS.sourcePreview.windowMs,
  );
  if (!rate.allowed) {
    return NextResponse.json(
      { error: 'Too many preview requests. Please wait a moment.' },
      { status: 429, headers: { 'Retry-After': String(rate.retryAfterSeconds) } },
    );
  }

  // Strict ownership check via RLS-scoped user client
  const { data: form, error: formError } = await supabase
    .from('forms')
    .select('id, owner_id')
    .eq('id', formId)
    .eq('owner_id', user.id)
    .maybeSingle();

  if (formError || !form) {
    return NextResponse.json({ error: 'Form not found' }, { status: 404 });
  }

  const sources = await resolveOwnerSources(formId, user.id);
  if (sources.length === 0) {
    return NextResponse.json({ error: 'Source document not available' }, { status: 404 });
  }

  const rawPage = Number(request.nextUrl.searchParams.get('page') ?? '1');
  const requestedPage = Number.isInteger(rawPage) && rawPage >= 1 ? rawPage : 1;

  // Map requested global page number across single or multi-file source list
  const service = createSupabaseServiceClient();
  let pageCursor = 1;
  let targetSource = sources[sources.length - 1];
  let localPage = 1;

  for (const src of sources) {
    if (sources.length === 1) {
      targetSource = src;
      localPage = requestedPage;
      break;
    }
    const endPage = pageCursor + src.pageCount - 1;
    if (requestedPage >= pageCursor && requestedPage <= endPage) {
      targetSource = src;
      localPage = requestedPage - pageCursor + 1;
      break;
    }
    pageCursor = endPage + 1;
  }

  const { data: blob, error: downloadError } = await service.storage
    .from('source-documents')
    .download(targetSource.storagePath);

  if (downloadError || !blob) {
    return NextResponse.json({ error: 'Source document unavailable' }, { status: 404 });
  }

  const bytes = new Uint8Array(await blob.arrayBuffer());

  if (targetSource.mimeType !== 'application/pdf') {
    const safeMime =
      targetSource.mimeType === 'image/png' ||
      targetSource.mimeType === 'image/webp' ||
      targetSource.mimeType === 'image/jpeg'
        ? targetSource.mimeType
        : 'image/jpeg';

    return new NextResponse(bytes, {
      status: 200,
      headers: {
        'Content-Type': safeMime,
        'Cache-Control': 'private, max-age=300',
        'X-Content-Type-Options': 'nosniff',
        'X-Paper2Flow-Total-Pages': String(sources.reduce((sum, s) => sum + s.pageCount, 0)),
      },
    });
  }

  try {
    const { createCanvas } = await import('@napi-rs/canvas');
    const loadingTask = await openPdfDocument(bytes);
    const pdf = await loadingTask.promise;

    try {
      const clampedPage = Math.max(1, Math.min(pdf.numPages, localPage));
      const page = await pdf.getPage(clampedPage);
      try {
        const baseViewport = page.getViewport({ scale: PREVIEW_DPI / 72 });
        const longestEdge = Math.max(baseViewport.width, baseViewport.height);
        const scale =
          longestEdge > MAX_PREVIEW_EDGE_PX
            ? (PREVIEW_DPI / 72) * (MAX_PREVIEW_EDGE_PX / longestEdge)
            : PREVIEW_DPI / 72;

        const viewport = page.getViewport({ scale });
        const width = Math.max(1, Math.ceil(viewport.width));
        const height = Math.max(1, Math.ceil(viewport.height));

        const canvas = createCanvas(width, height);
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, width, height);

        await page.render({
          canvas: null,
          canvasContext: ctx as unknown as CanvasRenderingContext2D,
          viewport,
        }).promise;

        const jpeg = canvas.toBuffer('image/jpeg', 82);
        const totalPages =
          sources.length === 1
            ? pdf.numPages
            : sources.reduce((sum, s) => sum + s.pageCount, 0);

        return new NextResponse(new Uint8Array(jpeg), {
          status: 200,
          headers: {
            'Content-Type': 'image/jpeg',
            'Cache-Control': 'private, max-age=300',
            'X-Content-Type-Options': 'nosniff',
            'X-Paper2Flow-Total-Pages': String(totalPages),
            'X-Paper2Flow-Page': String(clampedPage),
          },
        });
      } finally {
        page.cleanup();
      }
    } finally {
      await loadingTask.destroy();
    }
  } catch (err) {
    console.error(
      'Source PDF preview render error:',
      err instanceof Error ? err.name : 'UnknownError',
    );
    return NextResponse.json(
      { error: 'Could not render document preview page.' },
      { status: 500 },
    );
  }
}

/**
 * DELETE /api/forms/[formId]/source
 *
 * Owner-only privacy & retention control: permanently deletes the uploaded original
 * PDF/image files from private Storage while preserving the digital form, fields,
 * published share link, and collected responses.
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

  const rate = sharedApiRateLimiter.check(
    `sourcePurge:${user.id}`,
    20,
    10 * 60_000,
  );
  if (!rate.allowed) {
    return NextResponse.json(
      { error: 'Too many requests. Please try again shortly.' },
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
  const sources = await resolveOwnerSources(formId, user.id);
  const pathsToRemove = Array.from(
    new Set(
      [
        ...sources.map((s) => s.storagePath),
        ...(form.source_path ? [String(form.source_path)] : []),
      ].filter((p) => p.startsWith(`${user.id}/${formId}/`)),
    ),
  );

  if (pathsToRemove.length > 0) {
    const { error: storageErr } = await service.storage
      .from('source-documents')
      .remove(pathsToRemove);
    if (storageErr) {
      console.error('Could not purge source objects:', storageErr.message);
      return NextResponse.json(
        { error: 'Could not delete uploaded source files right now.' },
        { status: 500 },
      );
    }
  }

  await service
    .from('source_documents')
    .delete()
    .eq('form_id', formId)
    .eq('owner_id', user.id);

  await service
    .from('forms')
    .update({ source_path: null, updated_at: new Date().toISOString() })
    .eq('id', formId)
    .eq('owner_id', user.id);

  return NextResponse.json({
    purged: true,
    removedFiles: pathsToRemove.length,
  });
}
