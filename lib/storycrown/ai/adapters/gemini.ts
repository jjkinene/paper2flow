import 'server-only';

import {
  StoryCrownAiError,
  type AiJsonTaskRequest,
  type AiJsonTaskResponse,
  type AiProviderAdapter,
  type AiTaskComplexity,
  type AiTokenUsage,
} from '../types';

const GEMINI_API_BASE = 'https://generativelanguage.googleapis.com/v1beta';
const MODEL_CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const UNAVAILABLE_MODEL_TTL_MS = 60 * 60 * 1000; // 60 minutes negative cache for 404 models
const OVERLOADED_MODEL_TTL_MS = 90 * 1000; // 90 seconds health-aware demotion for 503 high-demand models
const MAX_CANDIDATE_MODELS = 6;

interface GeminiCandidate {
  finishReason?: string;
  content?: {
    parts?: Array<{ text?: string; thought?: boolean }>;
  };
}

interface GeminiGenerateContentResponse {
  candidates?: GeminiCandidate[];
  promptFeedback?: {
    blockReason?: string;
  };
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
  };
  modelVersion?: string;
}

interface GeminiApiErrorPayload {
  error?: {
    code?: number;
    status?: string;
    message?: string;
    details?: Array<{ reason?: string }>;
  };
}

interface GeminiListModelsResponse {
  models?: Array<{
    name?: string;
    supportedGenerationMethods?: string[];
  }>;
}

export interface GeminiAdapterOptions {
  apiKey?: string;
  baseUrl?: string;
  standardModel?: string;
  complexModel?: string;
  /** Disable dynamic `/v1beta/models` discovery (useful in deterministic unit tests). */
  enableModelDiscovery?: boolean;
  fetchImpl?: typeof fetch;
}

const EXCLUDED_MODEL_SUBSTRINGS = [
  'embedding',
  'imagen',
  'veo',
  'tts',
  'audio',
  'live',
  'robotics',
  'computer-use',
  'aqa',
  'bisection',
  'learnlm',
  'gemma',
  'image-generation',
  'deep-research',
  'nano',
  'customtools',
  'thinking',
];

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

function normalizeMimeType(mimeType: string): string {
  if (mimeType === 'image/jpg') return 'image/jpeg';
  return mimeType;
}

function isSafetyOrRefusalFinishReason(reason: string | undefined): boolean {
  if (!reason) return false;
  return (
    reason === 'SAFETY' ||
    reason === 'RECITATION' ||
    reason === 'PROHIBITED_CONTENT' ||
    reason === 'BLOCKLIST' ||
    reason === 'SPII' ||
    reason === 'IMAGE_SAFETY'
  );
}

/**
 * Filter and rank models returned by Google's live `GET /v1beta/models` endpoint
 * so Paper2Flow always chooses models actually enabled for the project's API key.
 */
export function selectRankedGeminiModels(
  availableModelIds: readonly string[],
  complexity: AiTaskComplexity,
  preferredModel?: string,
  fallbackStandardModel?: string,
  excludedUnavailable?: ReadonlySet<string>,
  demotedOverloaded?: ReadonlySet<string>,
): string[] {
  const eligible = availableModelIds
    .map((name) => name.replace(/^models\//, '').trim())
    .filter((id) => {
      if (!id.startsWith('gemini-')) return false;
      if (excludedUnavailable?.has(id)) return false;
      const lower = id.toLowerCase();
      return !EXCLUDED_MODEL_SUBSTRINGS.some((sub) => lower.includes(sub));
    });

  const uniqueEligible = Array.from(new Set(eligible));
  if (uniqueEligible.length === 0) return [];

  const hasModernGemini3 = uniqueEligible.some((id) => /^gemini-[3-9]\b/.test(id.toLowerCase()));

  const scoreModel = (id: string): number => {
    const lower = id.toLowerCase();
    let score = 0;

    // Extract major.minor version if present (e.g. gemini-3.7-flash -> 3.7, gemini-2.5-flash -> 2.5)
    const verMatch = lower.match(/^gemini-(\d+)(?:\.(\d+))?/);
    if (verMatch) {
      const major = Number(verMatch[1]);
      const minor = Number(verMatch[2] ?? 0);
      score += major * 100 + minor * 10;
      // Strongly demote deprecated 2.5 models when modern Gemini 3+ models are available
      if (hasModernGemini3 && major < 3) {
        score -= 200;
      }
    } else {
      // Named aliases (e.g., gemini-flash-latest, gemini-pro-latest)
      score += 260;
    }

    // Prefer stable aliases over dated/experimental snapshots
    if (lower.includes('-exp') || lower.includes('experimental')) score -= 60;
    if (lower.includes('-preview')) score -= 15;
    if (/\d{2}-\d{4}|\d{4}-\d{2}|-\d{3}$/.test(lower)) score -= 10;
    if (lower.includes('latest')) score += 20;

    // Prefer proven low-latency Flash models first for reliable serverless PDF extraction
    if (complexity === 'complex') {
      if (lower.includes('flash') && !lower.includes('lite')) score += 55;
      else if (lower.includes('lite')) score += 45;
      else if (lower.includes('pro')) score += 25;
    } else {
      if (lower.includes('flash') && !lower.includes('lite')) score += 60;
      else if (lower.includes('lite')) score += 52;
      else if (lower.includes('pro')) score += 15;
    }

    // Slightly favor proven fast 3.7-flash / 3.5-flash-lite over slower reasoning-heavy variants
    if (lower === 'gemini-3.7-flash') score += 25;
    if (lower === 'gemini-3.5-flash-lite') score += 25;

    // Demote models that recently returned HTTP 503 UNAVAILABLE ("experiencing high demand")
    if (demotedOverloaded?.has(id)) {
      score -= 500;
    }

    return score;
  };

  const ranked = [...uniqueEligible].sort((a, b) => scoreModel(b) - scoreModel(a));

  // Partition into healthy vs recently-overloaded (503) models, and within healthy
  // interleave Flash + Flash-Lite + Pro tiers so congested flagship Flash siblings
  // NEVER starve high-capacity Flash-Lite or Pro models out of the candidate pool.
  const healthy = ranked.filter((id) => !demotedOverloaded?.has(id));
  const overloaded = ranked.filter((id) => demotedOverloaded?.has(id));

  const healthyFlash = healthy.filter((id) => {
    const l = id.toLowerCase();
    return l.includes('flash') && !l.includes('lite');
  });
  const healthyLite = healthy.filter((id) => id.toLowerCase().includes('lite'));
  const healthyOther = healthy.filter((id) => {
    const l = id.toLowerCase();
    return !l.includes('flash') && !l.includes('lite');
  });

  const result: string[] = [];
  const pushUnique = (id: string | undefined) => {
    if (!id) return;
    if (!result.includes(id) && result.length < MAX_CANDIDATE_MODELS) {
      result.push(id);
    }
  };

  // Respect explicit non-legacy preferred model first ONLY when healthy (not 503-overloaded)
  for (const preferred of [preferredModel, fallbackStandardModel]) {
    if (!preferred) continue;
    if (hasModernGemini3 && /^gemini-2\./.test(preferred)) continue;
    if (healthy.includes(preferred)) {
      pushUnique(preferred);
      break;
    }
  }

  // Guarantee top Flash AND top Flash-Lite are both right at the front of the chain
  pushUnique(healthyFlash[0]);
  pushUnique(healthyLite[0]);
  pushUnique(healthyFlash[1]);
  pushUnique(healthyLite[1]);
  pushUnique(healthyOther[0]);

  // Fill remaining slots with highest-scored remaining healthy models, then overloaded as last resort
  for (const id of [...healthy, ...overloaded]) {
    pushUnique(id);
    if (result.length >= MAX_CANDIDATE_MODELS) break;
  }

  return result;
}

function sanitizeProviderMessage(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  return raw
    .replace(/AIza[0-9A-Za-z_-]{10,}/g, '[REDACTED]')
    .replace(/sk-[0-9A-Za-z_-]{10,}/g, '[REDACTED]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 220);
}

function extractSafeErrorDiagnostic(
  httpStatus: number,
  rawPayload: GeminiApiErrorPayload | null,
): { httpStatus: number; providerStatus?: string; providerCode?: string; reason?: string; message?: string } {
  const err = rawPayload?.error;
  const reason = err?.details?.find((d) => typeof d.reason === 'string')?.reason;
  return {
    httpStatus,
    providerStatus: typeof err?.status === 'string' ? err.status : undefined,
    providerCode: typeof err?.code === 'number' ? String(err.code) : undefined,
    reason,
    message: sanitizeProviderMessage(typeof err?.message === 'string' ? err.message : undefined),
  };
}

function isSchemaParameterRejection(message: string | undefined): boolean {
  if (!message) return false;
  return /response_?json_?schema|response_?schema|generation_?config|unknown name|invalid json payload|schema/i.test(message);
}

function isThinkingConfigRejection(message: string | undefined): boolean {
  if (!message) return false;
  return /thinking_?config|thinking_?level|thinking_?budget|include_?thoughts|thinking/i.test(message);
}

/**
 * Minimize hidden reasoning ("thinking") latency on Gemini 3.x / 2.5 Flash models
 * for structured JSON form extraction so requests finish in seconds instead of
 * timing out at 30-35s generating hidden thought tokens.
 */
export function buildThinkingConfigForModel(model: string): Record<string, unknown> | undefined {
  const lower = model.toLowerCase();
  if (/^gemini-[3-9]\b/.test(lower)) {
    return { thinkingLevel: 'MINIMAL', includeThoughts: false };
  }
  if (/^gemini-2\.5-flash/.test(lower)) {
    return { thinkingBudget: 0 };
  }
  return undefined;
}

function isApiKeyRejection(reason: string | undefined, message: string | undefined): boolean {
  if (reason && /API_KEY_INVALID|API_KEY_SERVICE_BLOCKED|BILLING/i.test(reason)) return true;
  if (message && /api key not valid|api_key_invalid|permission denied|billing/i.test(message)) {
    return true;
  }
  return false;
}

/**
 * Provider-isolated Google Gemini API adapter.
 * - Uses server-side `x-goog-api-key` header (never in URLs).
 * - Dynamically verifies available models via `GET /v1beta/models` so retired or
 *   project-restricted model IDs automatically cascade to live supported models.
 * - Distinguishes credential errors, model unavailability, quota exhaustion,
 *   schema rejections, and transient provider outages accurately.
 */
export class GeminiProviderAdapter implements AiProviderAdapter {
  readonly id = 'gemini' as const;

  private readonly explicitApiKey?: string;
  private readonly baseUrl: string;
  private readonly standardModel: string;
  private readonly complexModel: string;
  private readonly enableModelDiscovery: boolean;
  private readonly fetchImpl: typeof fetch;
  private discoveredModelsCache: { models: string[]; fetchedAt: number } | null = null;
  private readonly unavailableModels = new Map<string, number>();
  private readonly overloadedModels = new Map<string, number>();

  constructor(options: GeminiAdapterOptions = {}) {
    this.explicitApiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? GEMINI_API_BASE).replace(/\/+$/, '');
    this.standardModel =
      options.standardModel ??
      process.env.STORYCROWN_GEMINI_STANDARD_MODEL ??
      'gemini-3.7-flash';
    this.complexModel =
      options.complexModel ??
      process.env.STORYCROWN_GEMINI_COMPLEX_MODEL ??
      'gemini-3.7-flash';
    this.enableModelDiscovery = options.enableModelDiscovery ?? true;
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private getActiveUnavailableSet(): Set<string> {
    const now = Date.now();
    const active = new Set<string>();
    this.unavailableModels.forEach((expiresAt, model) => {
      if (expiresAt > now) active.add(model);
      else this.unavailableModels.delete(model);
    });
    return active;
  }

  private getActiveOverloadedSet(): Set<string> {
    const now = Date.now();
    const active = new Set<string>();
    this.overloadedModels.forEach((expiresAt, model) => {
      if (expiresAt > now) active.add(model);
      else this.overloadedModels.delete(model);
    });
    return active;
  }

  private getApiKey(): string | undefined {
    return (this.explicitApiKey ?? process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY)?.trim();
  }

  isConfigured(): boolean {
    const key = this.getApiKey();
    return typeof key === 'string' && key.length > 0;
  }

  defaultModelFor(complexity: AiTaskComplexity): string {
    return complexity === 'complex' ? this.complexModel : this.standardModel;
  }

  /**
   * Discover live models enabled for this exact Gemini API key via `GET /v1beta/models`.
   * Caches results in memory for 10 minutes.
   */
  async listAvailableModels(signal?: AbortSignal): Promise<string[]> {
    const now = Date.now();
    if (
      this.discoveredModelsCache &&
      now - this.discoveredModelsCache.fetchedAt < MODEL_CACHE_TTL_MS
    ) {
      return this.discoveredModelsCache.models;
    }

    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw new StoryCrownAiError('CONFIGURATION_ERROR', {
        provider: this.id,
        retryable: false,
        diagnostic: { reason: 'MISSING_API_KEY' },
      });
    }

    const url = `${this.baseUrl}/models?pageSize=100`;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'GET',
        headers: { 'x-goog-api-key': apiKey },
        signal,
      });
    } catch {
      return [];
    }

    if (!response.ok) {
      let errPayload: GeminiApiErrorPayload | null = null;
      try {
        errPayload = (await response.json()) as GeminiApiErrorPayload;
      } catch {
        errPayload = null;
      }
      const diag = extractSafeErrorDiagnostic(response.status, errPayload);
      if (
        response.status === 401 ||
        response.status === 403 ||
        isApiKeyRejection(diag.reason, diag.message)
      ) {
        console.error('StoryCrown Gemini model discovery auth error:', {
          httpStatus: diag.httpStatus,
          providerStatus: diag.providerStatus,
          reason: diag.reason,
        });
        throw new StoryCrownAiError('CONFIGURATION_ERROR', {
          provider: this.id,
          retryable: false,
          diagnostic: {
            httpStatus: diag.httpStatus,
            providerStatus: diag.providerStatus,
            reason: diag.reason,
          },
        });
      }
      return [];
    }

    let payload: GeminiListModelsResponse;
    try {
      payload = (await response.json()) as GeminiListModelsResponse;
    } catch {
      return [];
    }

    const models = (payload.models ?? [])
      .filter((m) => m.name && (m.supportedGenerationMethods ?? []).includes('generateContent'))
      .map((m) => String(m.name).replace(/^models\//, ''));

    if (models.length > 0) {
      this.discoveredModelsCache = { models, fetchedAt: now };
    }
    return models;
  }

  /**
   * Return an ordered list of up to 3 candidate Gemini models verified against
   * this project's live `/v1beta/models` endpoint (falling back gracefully to
   * configured defaults if discovery is disabled or unreachable).
   */
  async resolveCandidateModels(
    complexity: AiTaskComplexity,
    signal?: AbortSignal,
  ): Promise<string[]> {
    const fallbackChain =
      complexity === 'complex'
        ? Array.from(new Set([this.complexModel, this.standardModel]))
        : Array.from(new Set([this.standardModel, this.complexModel]));

    if (!this.enableModelDiscovery) {
      return fallbackChain;
    }

    const discovered = await this.listAvailableModels(signal);
    if (discovered.length === 0) {
      return fallbackChain;
    }

    const ranked = selectRankedGeminiModels(
      discovered,
      complexity,
      complexity === 'complex' ? this.complexModel : this.standardModel,
      this.standardModel,
      this.getActiveUnavailableSet(),
      this.getActiveOverloadedSet(),
    );

    return ranked.length > 0 ? ranked : fallbackChain;
  }

  private async sendGenerateContent(
    request: AiJsonTaskRequest,
    apiKey: string,
    options: { includeJsonSchema: boolean; includeThinkingConfig: boolean },
  ): Promise<{ response: Response }> {
    const parts: Array<Record<string, unknown>> = [{ text: request.userPrompt }];
    for (const file of request.files ?? []) {
      parts.push({
        inlineData: {
          mimeType: normalizeMimeType(file.mimeType),
          data: toBase64(file.bytes),
        },
      });
    }

    const generationConfig: Record<string, unknown> = {
      responseMimeType: 'application/json',
      maxOutputTokens: request.maxOutputTokens,
      temperature: request.temperature ?? 0.1,
    };
    if (options.includeJsonSchema && request.jsonSchema) {
      generationConfig.responseJsonSchema = request.jsonSchema;
    }
    if (options.includeThinkingConfig) {
      const thinkingConfig = buildThinkingConfigForModel(request.model);
      if (thinkingConfig) {
        generationConfig.thinkingConfig = thinkingConfig;
      }
    }

    const body = {
      systemInstruction: {
        parts: [{ text: request.systemPrompt }],
      },
      contents: [
        {
          role: 'user',
          parts,
        },
      ],
      generationConfig,
    };

    const url = `${this.baseUrl}/models/${encodeURIComponent(request.model)}:generateContent`;

    try {
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify(body),
        signal: request.signal,
      });
      return { response };
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      if (name === 'AbortError' || name === 'TimeoutError') {
        throw new StoryCrownAiError('TIMEOUT', {
          provider: this.id,
          model: request.model,
          retryable: true,
          diagnostic: { reason: 'REQUEST_TIMEOUT' },
        });
      }
      throw new StoryCrownAiError('PROVIDER_UNAVAILABLE', {
        provider: this.id,
        model: request.model,
        retryable: true,
        diagnostic: { reason: 'NETWORK_ERROR' },
      });
    }
  }

  async executeJsonTask(request: AiJsonTaskRequest): Promise<AiJsonTaskResponse> {
    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw new StoryCrownAiError('CONFIGURATION_ERROR', {
        provider: this.id,
        model: request.model,
        retryable: false,
        diagnostic: { reason: 'MISSING_API_KEY' },
      });
    }

    let includeJsonSchema = Boolean(request.jsonSchema);
    let includeThinkingConfig = Boolean(buildThinkingConfigForModel(request.model));
    let { response } = await this.sendGenerateContent(request, apiKey, {
      includeJsonSchema,
      includeThinkingConfig,
    });

    // If a specific Gemini model rejects `thinkingConfig` or `responseJsonSchema` with
    // 400 INVALID_ARGUMENT, degrade gracefully (up to 2 times) while preserving strict Zod validation.
    for (let compatRetry = 0; compatRetry < 2 && !response.ok && response.status === 400; compatRetry += 1) {
      let errPayload: GeminiApiErrorPayload | null = null;
      try {
        errPayload = (await response.json()) as GeminiApiErrorPayload;
      } catch {
        errPayload = null;
      }
      const diag = extractSafeErrorDiagnostic(response.status, errPayload);
      if (includeThinkingConfig && isThinkingConfigRejection(diag.message)) {
        console.warn('StoryCrown Gemini thinkingConfig rejected; retrying with model default thinking:', {
          model: request.model,
          httpStatus: diag.httpStatus,
          providerStatus: diag.providerStatus,
        });
        includeThinkingConfig = false;
        ({ response } = await this.sendGenerateContent(request, apiKey, {
          includeJsonSchema,
          includeThinkingConfig,
        }));
      } else if (includeJsonSchema && isSchemaParameterRejection(diag.message)) {
        console.warn('StoryCrown Gemini schema param rejected; retrying with JSON MIME mode:', {
          model: request.model,
          httpStatus: diag.httpStatus,
          providerStatus: diag.providerStatus,
        });
        includeJsonSchema = false;
        ({ response } = await this.sendGenerateContent(request, apiKey, {
          includeJsonSchema,
          includeThinkingConfig,
        }));
      } else {
        this.throwClassifiedHttpError(request.model, diag);
      }
    }

    if (!response.ok) {
      let errPayload: GeminiApiErrorPayload | null = null;
      try {
        errPayload = (await response.json()) as GeminiApiErrorPayload;
      } catch {
        errPayload = null;
      }
      const diag = extractSafeErrorDiagnostic(response.status, errPayload);
      this.throwClassifiedHttpError(request.model, diag);
    }

    let payload: GeminiGenerateContentResponse;
    try {
      payload = (await response.json()) as GeminiGenerateContentResponse;
    } catch {
      throw new StoryCrownAiError('INVALID_SCHEMA', {
        provider: this.id,
        model: request.model,
        retryable: false,
      });
    }

    if (payload.promptFeedback?.blockReason) {
      throw new StoryCrownAiError('REFUSED', {
        provider: this.id,
        model: request.model,
        retryable: false,
        diagnostic: { reason: payload.promptFeedback.blockReason },
      });
    }

    const candidate = payload.candidates?.[0];
    if (!candidate) {
      throw new StoryCrownAiError('PROVIDER_UNAVAILABLE', {
        provider: this.id,
        model: request.model,
        retryable: true,
        diagnostic: { reason: 'EMPTY_CANDIDATES' },
      });
    }

    if (isSafetyOrRefusalFinishReason(candidate.finishReason)) {
      throw new StoryCrownAiError('REFUSED', {
        provider: this.id,
        model: request.model,
        retryable: false,
        diagnostic: { reason: candidate.finishReason },
      });
    }
    if (candidate.finishReason === 'MAX_TOKENS') {
      throw new StoryCrownAiError('INCOMPLETE', {
        provider: this.id,
        model: request.model,
        retryable: true,
        diagnostic: { reason: 'MAX_TOKENS' },
      });
    }

    const rawText = (candidate.content?.parts ?? [])
      .filter((part) => !part.thought)
      .map((part) => part.text ?? '')
      .join('')
      .trim();

    if (!rawText) {
      throw new StoryCrownAiError('PROVIDER_UNAVAILABLE', {
        provider: this.id,
        model: request.model,
        retryable: true,
        diagnostic: { reason: 'EMPTY_TEXT' },
      });
    }

    const meta = payload.usageMetadata;
    const usage: AiTokenUsage | null =
      meta && (typeof meta.promptTokenCount === 'number' || typeof meta.candidatesTokenCount === 'number')
        ? {
            inputTokens: meta.promptTokenCount ?? 0,
            outputTokens: meta.candidatesTokenCount ?? 0,
            totalTokens:
              meta.totalTokenCount ??
              (meta.promptTokenCount ?? 0) + (meta.candidatesTokenCount ?? 0),
            estimated: false,
          }
        : null;

    return {
      rawText,
      usage,
      provider: this.id,
      model: request.model,
      modelVersion: payload.modelVersion ?? null,
      finishReason: candidate.finishReason,
    };
  }

  private throwClassifiedHttpError(
    model: string,
    diag: { httpStatus: number; providerStatus?: string; providerCode?: string; reason?: string; message?: string },
  ): never {
    // Log strictly non-secret HTTP/provider diagnostic metadata for Vercel observability.
    console.error('StoryCrown Gemini HTTP error:', {
      model,
      httpStatus: diag.httpStatus,
      providerStatus: diag.providerStatus,
      providerCode: diag.providerCode,
      reason: diag.reason,
    });

    const safeDiag = {
      httpStatus: diag.httpStatus,
      providerStatus: diag.providerStatus,
      providerCode: diag.providerCode,
      reason: diag.reason,
      providerMessage: diag.message,
    };

    if (diag.httpStatus === 404 || diag.providerStatus === 'NOT_FOUND') {
      // Negatively cache unavailable/deprecated model so future requests never waste time on it
      this.unavailableModels.set(model, Date.now() + UNAVAILABLE_MODEL_TTL_MS);
      this.discoveredModelsCache = null;
      throw new StoryCrownAiError('MODEL_UNAVAILABLE', {
        provider: this.id,
        model,
        retryable: true,
        diagnostic: safeDiag,
      });
    }

    if (diag.httpStatus === 429 || diag.providerStatus === 'RESOURCE_EXHAUSTED') {
      throw new StoryCrownAiError('RATE_LIMITED', {
        provider: this.id,
        model,
        retryable: true,
        diagnostic: safeDiag,
      });
    }

    if (
      diag.httpStatus === 401 ||
      diag.httpStatus === 403 ||
      isApiKeyRejection(diag.reason, diag.message)
    ) {
      throw new StoryCrownAiError('CONFIGURATION_ERROR', {
        provider: this.id,
        model,
        retryable: false,
        diagnostic: safeDiag,
      });
    }

    if (diag.httpStatus === 400 || diag.httpStatus === 422) {
      throw new StoryCrownAiError('INVALID_DOCUMENT', {
        provider: this.id,
        model,
        retryable: false,
        diagnostic: safeDiag,
      });
    }

    if (diag.httpStatus === 503 || diag.providerStatus === 'UNAVAILABLE') {
      // Health-aware demotion: move congested 503 model to the back of the chain for 90s
      // so subsequent pages in a multi-page job route immediately to healthy models.
      this.overloadedModels.set(model, Date.now() + OVERLOADED_MODEL_TTL_MS);
    }

    throw new StoryCrownAiError('PROVIDER_UNAVAILABLE', {
      provider: this.id,
      model,
      retryable: true,
      diagnostic: safeDiag,
    });
  }
}
