import 'server-only';
import { createSupabaseServiceClient } from '@/lib/supabase/service';
import {
  canonicalV1ToDraftSchema,
  type Paper2FlowDocumentV1,
} from '@/lib/paper2flow/schema/v1';
import { createStoryCrownAiGateway } from '@/lib/storycrown/ai/gateway';
import {
  StoryCrownAiError,
  type AiOperationRecord,
  type AiProviderId,
} from '@/lib/storycrown/ai/types';
import type { SupabaseTelemetryClient } from '@/lib/storycrown/ai/usage-meter';
import { ExtractionError, type DraftSchema } from './schema';

export type { DraftField, DraftSchema } from './schema';
export type { Paper2FlowDocumentV1 } from '@/lib/paper2flow/schema/v1';

export interface ExtractionExecutionContext {
  userId?: string;
  organizationId?: string | null;
  documentId?: string | null;
  jobId?: string | null;
  requestId?: string;
  pageCount?: number;
  hintLanguage?: string;
  preferredProvider?: AiProviderId;
}

const gateway = createStoryCrownAiGateway({
  getSupabaseClient: () => createSupabaseServiceClient() as unknown as SupabaseTelemetryClient,
});

function mapAiErrorToExtractionError(error: unknown): ExtractionError {
  if (error instanceof ExtractionError) return error;
  if (error instanceof StoryCrownAiError) {
    switch (error.category) {
      case 'REFUSED':
        return new ExtractionError('REFUSED');
      case 'INCOMPLETE':
        return new ExtractionError('INCOMPLETE');
      case 'INVALID_DOCUMENT':
        return new ExtractionError('INVALID_DOCUMENT');
      case 'INVALID_SCHEMA':
        return new ExtractionError('INVALID_SCHEMA');
      case 'QUOTA_EXCEEDED':
      case 'ABNORMAL_USAGE':
      case 'UNAUTHORIZED':
      case 'TIMEOUT':
      case 'RATE_LIMITED':
      case 'MODEL_UNAVAILABLE':
      case 'PROVIDER_UNAVAILABLE':
      case 'CONFIGURATION_ERROR':
      case 'INTERNAL_ERROR':
      default:
        return new ExtractionError('MODEL_UNAVAILABLE');
    }
  }
  return new ExtractionError('MODEL_UNAVAILABLE');
}

/**
 * Extract a canonical versioned Paper2Flow Document v1 via Story Crown AI Gateway.
 * Application code never couples directly to a specific AI vendor or model.
 */
export async function extractBytesToCanonicalDocument(
  fileBytes: Uint8Array,
  mimeType: string,
  signal?: AbortSignal,
  context?: ExtractionExecutionContext,
): Promise<{ document: Paper2FlowDocumentV1; telemetry: AiOperationRecord }> {
  if (!fileBytes.byteLength) throw new ExtractionError('INVALID_DOCUMENT');
  if (
    mimeType !== 'application/pdf' &&
    mimeType !== 'image/jpeg' &&
    mimeType !== 'image/jpg' &&
    mimeType !== 'image/png'
  ) {
    throw new ExtractionError('INVALID_DOCUMENT');
  }

  try {
    const result = await gateway.extractDocument(
      {
        files: [{ bytes: fileBytes, mimeType }],
        pageCount: context?.pageCount,
        hintLanguage: context?.hintLanguage,
      },
      {
        userId: context?.userId ?? 'system',
        allowSystemExecution: !context?.userId,
        organizationId: context?.organizationId ?? null,
        product: 'paper2flow',
        documentId: context?.documentId ?? null,
        jobId: context?.jobId ?? null,
        requestId: context?.requestId,
        fileCount: 1,
        pageCount: context?.pageCount ?? 1,
        preferredProvider: context?.preferredProvider,
        signal,
      },
    );

    return {
      document: result.data,
      telemetry: result.telemetry,
    };
  } catch (error) {
    throw mapAiErrorToExtractionError(error);
  }
}

/**
 * Extracts a schema from already-downloaded bytes.
 * Preserves backward compatibility with existing callers while routing through
 * Story Crown AI Gateway and Canonical Schema v1.
 */
export async function extractBytesToSchema(
  fileBytes: Uint8Array,
  mimeType: string,
  signal?: AbortSignal,
  context?: ExtractionExecutionContext,
): Promise<DraftSchema> {
  const { document } = await extractBytesToCanonicalDocument(fileBytes, mimeType, signal, context);
  return canonicalV1ToDraftSchema(document);
}

/** Download an uploaded document from Storage, then extract a validated schema. */
export async function extractFormSchema(
  storagePath: string,
  mimeType: string,
  signal?: AbortSignal,
  context?: ExtractionExecutionContext,
): Promise<DraftSchema> {
  const supabase = createSupabaseServiceClient();
  const { data: blob, error: downloadError } = await supabase.storage
    .from('source-documents')
    .download(storagePath);

  if (downloadError || !blob) throw new ExtractionError('SOURCE_UNAVAILABLE');

  try {
    return await extractBytesToSchema(
      new Uint8Array(await blob.arrayBuffer()),
      mimeType,
      signal,
      context,
    );
  } catch (error) {
    if (error instanceof ExtractionError) throw error;
    // Do not persist provider messages, response text, or document contents.
    throw mapAiErrorToExtractionError(error);
  }
}
