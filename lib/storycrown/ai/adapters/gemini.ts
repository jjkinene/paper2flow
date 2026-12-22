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

interface GeminiCandidate {
  finishReason?: string;
  content?: {
    parts?: Array<{ text?: string }>;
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

export interface GeminiAdapterOptions {
  apiKey?: string;
  baseUrl?: string;
  standardModel?: string;
  complexModel?: string;
  fetchImpl?: typeof fetch;
}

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
 * Provider-isolated Google Gemini API adapter.
 * Uses server-side API credentials via `x-goog-api-key` header (never in URLs).
 */
export class GeminiProviderAdapter implements AiProviderAdapter {
  readonly id = 'gemini' as const;

  private readonly explicitApiKey?: string;
  private readonly baseUrl: string;
  private readonly standardModel: string;
  private readonly complexModel: string;
  private readonly fetchImpl: typeof fetch;

  constructor(options: GeminiAdapterOptions = {}) {
    this.explicitApiKey = options.apiKey;
    this.baseUrl = (options.baseUrl ?? GEMINI_API_BASE).replace(/\/+$/, '');
    this.standardModel =
      options.standardModel ??
      process.env.STORYCROWN_GEMINI_STANDARD_MODEL ??
      'gemini-2.5-flash';
    this.complexModel =
      options.complexModel ??
      process.env.STORYCROWN_GEMINI_COMPLEX_MODEL ??
      'gemini-2.5-pro';
    this.fetchImpl = options.fetchImpl ?? fetch;
  }

  private getApiKey(): string | undefined {
    return this.explicitApiKey ?? process.env.GEMINI_API_KEY ?? process.env.GOOGLE_API_KEY;
  }

  isConfigured(): boolean {
    const key = this.getApiKey();
    return typeof key === 'string' && key.trim().length > 0;
  }

  defaultModelFor(complexity: AiTaskComplexity): string {
    return complexity === 'complex' ? this.complexModel : this.standardModel;
  }

  async executeJsonTask(request: AiJsonTaskRequest): Promise<AiJsonTaskResponse> {
    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw new StoryCrownAiError('CONFIGURATION_ERROR', {
        provider: this.id,
        model: request.model,
        retryable: false,
      });
    }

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
    if (request.jsonSchema) {
      generationConfig.responseJsonSchema = request.jsonSchema;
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

    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'x-goog-api-key': apiKey,
        },
        body: JSON.stringify(body),
        signal: request.signal,
      });
    } catch (error) {
      const name = error instanceof Error ? error.name : '';
      if (name === 'AbortError' || name === 'TimeoutError') {
        throw new StoryCrownAiError('TIMEOUT', {
          provider: this.id,
          model: request.model,
          retryable: true,
        });
      }
      throw new StoryCrownAiError('PROVIDER_UNAVAILABLE', {
        provider: this.id,
        model: request.model,
        retryable: true,
      });
    }

    if (!response.ok) {
      if (response.status === 429) {
        throw new StoryCrownAiError('RATE_LIMITED', {
          provider: this.id,
          model: request.model,
          retryable: true,
        });
      }
      if (response.status === 400 || response.status === 422) {
        throw new StoryCrownAiError('INVALID_DOCUMENT', {
          provider: this.id,
          model: request.model,
          retryable: false,
        });
      }
      if (response.status === 401 || response.status === 403) {
        throw new StoryCrownAiError('CONFIGURATION_ERROR', {
          provider: this.id,
          model: request.model,
          retryable: false,
        });
      }
      throw new StoryCrownAiError('PROVIDER_UNAVAILABLE', {
        provider: this.id,
        model: request.model,
        retryable: response.status >= 500,
      });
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
      });
    }

    const candidate = payload.candidates?.[0];
    if (!candidate) {
      throw new StoryCrownAiError('PROVIDER_UNAVAILABLE', {
        provider: this.id,
        model: request.model,
        retryable: true,
      });
    }

    if (isSafetyOrRefusalFinishReason(candidate.finishReason)) {
      throw new StoryCrownAiError('REFUSED', {
        provider: this.id,
        model: request.model,
        retryable: false,
      });
    }
    if (candidate.finishReason === 'MAX_TOKENS') {
      throw new StoryCrownAiError('INCOMPLETE', {
        provider: this.id,
        model: request.model,
        retryable: true,
      });
    }

    const rawText = (candidate.content?.parts ?? [])
      .map((part) => part.text ?? '')
      .join('')
      .trim();

    if (!rawText) {
      throw new StoryCrownAiError('PROVIDER_UNAVAILABLE', {
        provider: this.id,
        model: request.model,
        retryable: true,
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
}
