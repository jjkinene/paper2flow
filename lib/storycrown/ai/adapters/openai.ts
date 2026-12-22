import 'server-only';
import OpenAI from 'openai';

import {
  StoryCrownAiError,
  type AiJsonTaskRequest,
  type AiJsonTaskResponse,
  type AiProviderAdapter,
  type AiTaskComplexity,
  type AiTokenUsage,
} from '../types';

export interface OpenAiAdapterOptions {
  apiKey?: string;
  standardModel?: string;
  complexModel?: string;
  client?: OpenAI;
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64');
}

function imageMediaType(mimeType: string): string {
  if (mimeType === 'image/jpeg' || mimeType === 'image/jpg') return 'image/jpeg';
  return 'image/png';
}

function hasPdfRefusal(response: OpenAI.Responses.Response): boolean {
  return response.output.some(
    (item) =>
      item.type === 'message' &&
      item.content.some((part) => part.type === 'refusal'),
  );
}

/**
 * Provider-isolated OpenAI adapter.
 * Keeps existing OpenAI PDF (Responses API) and Vision (Chat Completions)
 * capabilities intact behind the vendor-neutral Story Crown AI Gateway.
 */
export class OpenAiProviderAdapter implements AiProviderAdapter {
  readonly id = 'openai' as const;

  private readonly explicitApiKey?: string;
  private readonly standardModel: string;
  private readonly complexModel: string;
  private cachedClient?: OpenAI;

  constructor(options: OpenAiAdapterOptions = {}) {
    this.explicitApiKey = options.apiKey;
    this.standardModel =
      options.standardModel ??
      process.env.STORYCROWN_OPENAI_STANDARD_MODEL ??
      'gpt-4o';
    this.complexModel =
      options.complexModel ??
      process.env.STORYCROWN_OPENAI_COMPLEX_MODEL ??
      'gpt-4o';
    this.cachedClient = options.client;
  }

  private getApiKey(): string | undefined {
    return this.explicitApiKey ?? process.env.OPENAI_API_KEY;
  }

  private getClient(): OpenAI {
    if (this.cachedClient) return this.cachedClient;
    const apiKey = this.getApiKey();
    if (!apiKey) {
      throw new StoryCrownAiError('CONFIGURATION_ERROR', {
        provider: this.id,
        retryable: false,
      });
    }
    this.cachedClient = new OpenAI({
      apiKey,
      // Story Crown AI Gateway owns bounded retries and cross-provider fallback.
      maxRetries: 0,
    });
    return this.cachedClient;
  }

  isConfigured(): boolean {
    if (this.cachedClient) return true;
    const key = this.getApiKey();
    return typeof key === 'string' && key.trim().length > 0;
  }

  defaultModelFor(complexity: AiTaskComplexity): string {
    return complexity === 'complex' ? this.complexModel : this.standardModel;
  }

  private normalizeError(error: unknown, model: string): StoryCrownAiError {
    if (error instanceof StoryCrownAiError) return error;
    const status =
      typeof error === 'object' && error !== null && 'status' in error
        ? Number((error as { status?: unknown }).status)
        : undefined;
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? String((error as { code?: unknown }).code)
        : undefined;

    console.error('StoryCrown OpenAI provider error:', {
      model,
      httpStatus: Number.isFinite(status) ? status : undefined,
      providerCode: code,
    });

    const diagnostic = {
      httpStatus: Number.isFinite(status) ? status : undefined,
      providerCode: code,
    };

    if (error instanceof OpenAI.NotFoundError) {
      return new StoryCrownAiError('MODEL_UNAVAILABLE', {
        provider: this.id,
        model,
        retryable: true,
        diagnostic,
      });
    }
    if (error instanceof OpenAI.BadRequestError || error instanceof OpenAI.UnprocessableEntityError) {
      return new StoryCrownAiError('INVALID_DOCUMENT', { provider: this.id, model, retryable: false, diagnostic });
    }
    if (error instanceof OpenAI.AuthenticationError || error instanceof OpenAI.PermissionDeniedError) {
      return new StoryCrownAiError('CONFIGURATION_ERROR', { provider: this.id, model, retryable: false, diagnostic });
    }
    if (error instanceof OpenAI.RateLimitError) {
      return new StoryCrownAiError('RATE_LIMITED', { provider: this.id, model, retryable: true, diagnostic });
    }
    if (error instanceof OpenAI.APIConnectionTimeoutError) {
      return new StoryCrownAiError('TIMEOUT', { provider: this.id, model, retryable: true, diagnostic });
    }
    if (error instanceof OpenAI.APIConnectionError || error instanceof OpenAI.InternalServerError) {
      return new StoryCrownAiError('PROVIDER_UNAVAILABLE', { provider: this.id, model, retryable: true, diagnostic });
    }
    const name = error instanceof Error ? error.name : '';
    if (name === 'AbortError' || name === 'TimeoutError') {
      return new StoryCrownAiError('TIMEOUT', { provider: this.id, model, retryable: true, diagnostic });
    }
    return new StoryCrownAiError('PROVIDER_UNAVAILABLE', { provider: this.id, model, retryable: true, diagnostic });
  }

  async executeJsonTask(request: AiJsonTaskRequest): Promise<AiJsonTaskResponse> {
    const client = this.getClient();
    const files = request.files ?? [];
    const hasPdf = files.some((f) => f.mimeType === 'application/pdf');

    try {
      if (hasPdf) {
        return await this.executePdfResponsesApi(client, request);
      }
      return await this.executeChatCompletionsApi(client, request);
    } catch (error) {
      throw this.normalizeError(error, request.model);
    }
  }

  private async executePdfResponsesApi(
    client: OpenAI,
    request: AiJsonTaskRequest,
  ): Promise<AiJsonTaskResponse> {
    const content: Array<Record<string, unknown>> = [
      { type: 'input_text', text: request.userPrompt },
    ];

    for (const file of request.files ?? []) {
      if (file.mimeType === 'application/pdf') {
        content.push({
          type: 'input_file',
          filename: file.filename ?? 'source.pdf',
          file_data: `data:application/pdf;base64,${toBase64(file.bytes)}`,
        });
      } else {
        content.push({
          type: 'input_image',
          image_url: `data:${imageMediaType(file.mimeType)};base64,${toBase64(file.bytes)}`,
        });
      }
    }

    const format = request.jsonSchema
      ? {
          type: 'json_schema' as const,
          name: request.schemaName ?? 'storycrown_output',
          strict: false,
          schema: request.jsonSchema,
        }
      : { type: 'json_object' as const };

    const response = await client.responses.create(
      {
        model: request.model,
        input: [
          {
            role: 'user',
            content: content as unknown as OpenAI.Responses.ResponseInputContent[],
          },
        ],
        instructions: request.systemPrompt,
        text: { format },
        max_output_tokens: request.maxOutputTokens,
        store: false,
      },
      { signal: request.signal },
    );

    if (hasPdfRefusal(response)) {
      throw new StoryCrownAiError('REFUSED', { provider: this.id, model: request.model, retryable: false });
    }
    if (response.status === 'incomplete') {
      throw new StoryCrownAiError('INCOMPLETE', { provider: this.id, model: request.model, retryable: true });
    }
    if (response.status !== 'completed' || !response.output_text) {
      throw new StoryCrownAiError('PROVIDER_UNAVAILABLE', { provider: this.id, model: request.model, retryable: true });
    }

    const usage: AiTokenUsage | null = response.usage
      ? {
          inputTokens: response.usage.input_tokens ?? 0,
          outputTokens: response.usage.output_tokens ?? 0,
          totalTokens:
            response.usage.total_tokens ??
            (response.usage.input_tokens ?? 0) + (response.usage.output_tokens ?? 0),
          estimated: false,
        }
      : null;

    return {
      rawText: response.output_text,
      usage,
      provider: this.id,
      model: request.model,
      modelVersion: response.model ?? null,
      finishReason: response.status,
    };
  }

  private async executeChatCompletionsApi(
    client: OpenAI,
    request: AiJsonTaskRequest,
  ): Promise<AiJsonTaskResponse> {
    const userParts: OpenAI.Chat.ChatCompletionContentPart[] = [
      { type: 'text', text: request.userPrompt },
      ...(request.files ?? []).map((file) => ({
        type: 'image_url' as const,
        image_url: {
          url: `data:${imageMediaType(file.mimeType)};base64,${toBase64(file.bytes)}`,
        },
      })),
    ];

    const responseFormat: OpenAI.Chat.Completions.ChatCompletionCreateParamsNonStreaming['response_format'] =
      request.jsonSchema
        ? {
            type: 'json_schema',
            json_schema: {
              name: request.schemaName ?? 'storycrown_output',
              strict: false,
              schema: request.jsonSchema,
            },
          }
        : { type: 'json_object' };

    const response = await client.chat.completions.create(
      {
        model: request.model,
        messages: [
          { role: 'system', content: request.systemPrompt },
          { role: 'user', content: userParts },
        ],
        response_format: responseFormat,
        max_tokens: request.maxOutputTokens,
        temperature: request.temperature ?? 0.1,
      },
      { signal: request.signal },
    );

    const choice = response.choices[0];
    const message = choice?.message;
    if (message?.refusal || choice?.finish_reason === 'content_filter') {
      throw new StoryCrownAiError('REFUSED', { provider: this.id, model: request.model, retryable: false });
    }
    if (choice?.finish_reason === 'length') {
      throw new StoryCrownAiError('INCOMPLETE', { provider: this.id, model: request.model, retryable: true });
    }
    if (choice?.finish_reason !== 'stop' || !message?.content) {
      throw new StoryCrownAiError('PROVIDER_UNAVAILABLE', { provider: this.id, model: request.model, retryable: true });
    }

    const usage: AiTokenUsage | null = response.usage
      ? {
          inputTokens: response.usage.prompt_tokens ?? 0,
          outputTokens: response.usage.completion_tokens ?? 0,
          totalTokens:
            response.usage.total_tokens ??
            (response.usage.prompt_tokens ?? 0) + (response.usage.completion_tokens ?? 0),
          estimated: false,
        }
      : null;

    return {
      rawText: message.content,
      usage,
      provider: this.id,
      model: request.model,
      modelVersion: response.model ?? null,
      finishReason: choice.finish_reason,
    };
  }
}
