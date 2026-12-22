/**
 * Story Crown Core — AI Pricing Catalog & Cost Estimator
 *
 * Provides deterministic pre-request token/cost estimation, post-request cost
 * calculation from actual provider usage, and cross-provider cost comparison
 * so subscriptions, credits, or per-page billing can be added later without
 * changing the AI layer.
 */

import type { AiFilePart, AiProviderId } from './types';

export interface ModelPricingRate {
  provider: AiProviderId;
  model: string;
  /** USD per 1,000,000 input tokens. */
  inputPerMillionUsd: number;
  /** USD per 1,000,000 output tokens. */
  outputPerMillionUsd: number;
}

/**
 * Reference USD pricing table per 1M tokens (configurable/overrideable at runtime).
 * Keep conservative, up-to-date list pricing for cost visibility and budgeting.
 */
export const DEFAULT_MODEL_PRICING: Readonly<Record<string, ModelPricingRate>> = Object.freeze({
  'gemini-2.5-flash': {
    provider: 'gemini',
    model: 'gemini-2.5-flash',
    inputPerMillionUsd: 0.30,
    outputPerMillionUsd: 2.50,
  },
  'gemini-2.5-flash-lite': {
    provider: 'gemini',
    model: 'gemini-2.5-flash-lite',
    inputPerMillionUsd: 0.10,
    outputPerMillionUsd: 0.40,
  },
  'gemini-2.5-pro': {
    provider: 'gemini',
    model: 'gemini-2.5-pro',
    inputPerMillionUsd: 1.25,
    outputPerMillionUsd: 10.00,
  },
  'gemini-2.0-flash': {
    provider: 'gemini',
    model: 'gemini-2.0-flash',
    inputPerMillionUsd: 0.10,
    outputPerMillionUsd: 0.40,
  },
  'gemini-3': {
    provider: 'gemini',
    model: 'gemini-3',
    inputPerMillionUsd: 0.50,
    outputPerMillionUsd: 3.00,
  },
  'gpt-4o': {
    provider: 'openai',
    model: 'gpt-4o',
    inputPerMillionUsd: 2.50,
    outputPerMillionUsd: 10.00,
  },
  'gpt-4o-mini': {
    provider: 'openai',
    model: 'gpt-4o-mini',
    inputPerMillionUsd: 0.15,
    outputPerMillionUsd: 0.60,
  },
});

const FALLBACK_RATE: ModelPricingRate = {
  provider: 'unknown',
  model: 'unknown',
  inputPerMillionUsd: 2.50,
  outputPerMillionUsd: 10.00,
};

export function getModelPricingRate(
  model: string,
  catalog: Readonly<Record<string, ModelPricingRate>> = DEFAULT_MODEL_PRICING,
): ModelPricingRate {
  if (catalog[model]) return catalog[model];
  const prefixMatch = Object.keys(catalog)
    .sort((a, b) => b.length - a.length)
    .find((key) => model.startsWith(key));
  if (prefixMatch) return catalog[prefixMatch];
  if (model.startsWith('gemini-')) {
    return model.includes('pro')
      ? { provider: 'gemini', model, inputPerMillionUsd: 1.25, outputPerMillionUsd: 10.00 }
      : { provider: 'gemini', model, inputPerMillionUsd: 0.30, outputPerMillionUsd: 2.50 };
  }
  return { ...FALLBACK_RATE, model };
}

/**
 * Compute USD cost rounded to 6 decimal places (micro-dollars).
 */
export function calculateCostUsd(
  model: string,
  inputTokens: number,
  outputTokens: number,
  catalog: Readonly<Record<string, ModelPricingRate>> = DEFAULT_MODEL_PRICING,
): number {
  const rate = getModelPricingRate(model, catalog);
  const safeIn = Math.max(0, Number.isFinite(inputTokens) ? inputTokens : 0);
  const safeOut = Math.max(0, Number.isFinite(outputTokens) ? outputTokens : 0);
  const raw =
    (safeIn / 1_000_000) * rate.inputPerMillionUsd +
    (safeOut / 1_000_000) * rate.outputPerMillionUsd;
  return Number(raw.toFixed(6));
}

/**
 * Conservative pre-request token estimator for text + PDF/image documents.
 */
export function estimateRequestTokens(params: {
  promptText?: string;
  files?: AiFilePart[];
  pageCount?: number;
  expectedOutputTokens?: number;
}): { inputTokens: number; outputTokens: number } {
  const promptChars = params.promptText?.length ?? 0;
  const promptTokens = Math.ceil(promptChars / 4) + 300; // system + schema overhead

  let mediaTokens = 0;
  const files = params.files ?? [];
  for (const file of files) {
    if (file.mimeType === 'application/pdf') {
      const estimatedPages = Math.max(
        1,
        params.pageCount ?? Math.ceil(file.bytes.byteLength / (120 * 1024)),
      );
      mediaTokens += estimatedPages * 1_500;
    } else {
      mediaTokens += 1_200;
    }
  }

  const inputTokens = promptTokens + mediaTokens;
  const outputTokens = Math.max(256, params.expectedOutputTokens ?? 1_500);
  return { inputTokens, outputTokens };
}

export interface ProviderCostComparisonItem {
  provider: AiProviderId;
  model: string;
  estimatedCostUsd: number;
}

/**
 * Compare estimated cost across configured models sorted cheapest-first.
 */
export function compareModelCosts(
  inputTokens: number,
  outputTokens: number,
  models: string[] = ['gemini-2.5-flash', 'gemini-2.5-pro', 'gpt-4o-mini', 'gpt-4o'],
  catalog: Readonly<Record<string, ModelPricingRate>> = DEFAULT_MODEL_PRICING,
): ProviderCostComparisonItem[] {
  return models
    .map((model) => {
      const rate = getModelPricingRate(model, catalog);
      return {
        provider: rate.provider,
        model,
        estimatedCostUsd: calculateCostUsd(model, inputTokens, outputTokens, catalog),
      };
    })
    .sort((a, b) => a.estimatedCostUsd - b.estimatedCostUsd);
}
