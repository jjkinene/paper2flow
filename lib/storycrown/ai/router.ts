/**
 * Story Crown Core — AI Task Classifier & Model Router
 *
 * Keeps provider and model selection completely outside application code.
 * Chooses primary provider/model and ordered fallbacks based on task complexity,
 * configured adapters, and environment policy.
 */

import type {
  AiCapability,
  AiFilePart,
  AiProviderAdapter,
  AiProviderId,
  AiTaskComplexity,
} from './types';

export interface TaskClassification {
  complexity: AiTaskComplexity;
  reason: string;
}

export interface RouteCandidate {
  provider: AiProviderId;
  model: string;
  adapter: AiProviderAdapter;
}

const COMPLEX_PDF_BYTES_THRESHOLD = 2 * 1024 * 1024; // 2 MB
const COMPLEX_PAGE_THRESHOLD = 4;

/**
 * Classify request complexity so simple tasks use fast/low-cost models
 * (e.g. Gemini 2.5 Flash) while multi-page/heavy documents can escalate
 * to higher-reasoning models (e.g. Gemini 2.5 Pro).
 */
export function classifyAiTask(params: {
  capability: AiCapability;
  files?: AiFilePart[];
  pageCount?: number;
  forceComplex?: boolean;
}): TaskClassification {
  if (params.forceComplex) {
    return { complexity: 'complex', reason: 'explicit_escalation' };
  }

  const files = params.files ?? [];
  const totalBytes = files.reduce((sum, f) => sum + f.bytes.byteLength, 0);
  const pageCount = params.pageCount ?? files.length;

  if (files.length > 3) {
    return { complexity: 'complex', reason: 'multi_file_submission' };
  }
  if (pageCount >= COMPLEX_PAGE_THRESHOLD) {
    return { complexity: 'complex', reason: 'multi_page_document' };
  }
  if (totalBytes >= COMPLEX_PDF_BYTES_THRESHOLD) {
    return { complexity: 'complex', reason: 'large_document_payload' };
  }
  if (params.capability === 'validateExtraction') {
    return { complexity: 'standard', reason: 'structured_validation' };
  }

  return { complexity: 'standard', reason: 'standard_document_task' };
}

export interface RoutingPreferences {
  defaultProvider?: AiProviderId;
  preferredProvider?: AiProviderId;
  preferredModel?: string;
  enableFallback?: boolean;
}

/**
 * Build an ordered execution plan of configured provider adapters.
 * Gemini is preferred by default when configured; OpenAI serves seamlessly as
 * fallback or primary when only OPENAI_API_KEY is present.
 */
export function resolveRoutePlan(
  complexity: AiTaskComplexity,
  adapters: readonly AiProviderAdapter[],
  preferences: RoutingPreferences = {},
): RouteCandidate[] {
  const configured = adapters.filter((adapter) => adapter.isConfigured());
  if (configured.length === 0) return [];

  const envDefault =
    typeof process !== 'undefined'
      ? (process.env.STORYCROWN_AI_DEFAULT_PROVIDER as AiProviderId | undefined)
      : undefined;

  const primaryProvider: AiProviderId =
    preferences.preferredProvider ??
    preferences.defaultProvider ??
    envDefault ??
    'gemini';

  const orderedAdapters = [...configured].sort((a, b) => {
    if (a.id === primaryProvider) return -1;
    if (b.id === primaryProvider) return 1;
    if (a.id === 'gemini') return -1;
    if (b.id === 'gemini') return 1;
    return 0;
  });

  const allowFallback = preferences.enableFallback ?? true;
  const selected = allowFallback ? orderedAdapters : orderedAdapters.slice(0, 1);

  return selected.map((adapter, index) => ({
    provider: adapter.id,
    model:
      index === 0 && preferences.preferredModel
        ? preferences.preferredModel
        : adapter.defaultModelFor(complexity),
    adapter,
  }));
}
