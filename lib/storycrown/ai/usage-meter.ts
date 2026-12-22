/**
 * Story Crown Core — Usage Metering, Quotas, Abnormal-Usage Guard & Telemetry Store
 *
 * Tracks per-user, per-organization, per-document, daily, and monthly AI usage
 * and cost. Supports both an in-memory store (tests/local fallback) and a
 * Supabase Postgres store (`public.ai_operations` & `public.ai_usage_quotas`).
 */

import { StoryCrownAiError, type AiOperationRecord } from './types';

export interface AiQuotaPolicy {
  dailyMaxOperations: number;
  monthlyMaxOperations: number;
  dailyMaxCostUsd: number;
  monthlyMaxCostUsd: number;
  /** Rolling short-window abuse/anomaly guard (e.g. max operations per 10 min). */
  burstWindowMinutes: number;
  burstMaxOperations: number;
}

export const DEFAULT_AI_QUOTA_POLICY: Readonly<AiQuotaPolicy> = Object.freeze({
  dailyMaxOperations: 100,
  monthlyMaxOperations: 1_000,
  dailyMaxCostUsd: 10.0,
  monthlyMaxCostUsd: 100.0,
  burstWindowMinutes: 10,
  burstMaxOperations: 20,
});

function parsePositiveNumber(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const num = Number(raw);
  return Number.isFinite(num) && num > 0 ? num : fallback;
}

export function resolveDefaultQuotaPolicy(
  env: Record<string, string | undefined> = typeof process !== 'undefined' ? process.env : {},
): AiQuotaPolicy {
  return {
    dailyMaxOperations: parsePositiveNumber(env.STORYCROWN_AI_DAILY_MAX_OPS, DEFAULT_AI_QUOTA_POLICY.dailyMaxOperations),
    monthlyMaxOperations: parsePositiveNumber(env.STORYCROWN_AI_MONTHLY_MAX_OPS, DEFAULT_AI_QUOTA_POLICY.monthlyMaxOperations),
    dailyMaxCostUsd: parsePositiveNumber(env.STORYCROWN_AI_DAILY_MAX_COST_USD, DEFAULT_AI_QUOTA_POLICY.dailyMaxCostUsd),
    monthlyMaxCostUsd: parsePositiveNumber(env.STORYCROWN_AI_MONTHLY_MAX_COST_USD, DEFAULT_AI_QUOTA_POLICY.monthlyMaxCostUsd),
    burstWindowMinutes: parsePositiveNumber(env.STORYCROWN_AI_BURST_WINDOW_MINUTES, DEFAULT_AI_QUOTA_POLICY.burstWindowMinutes),
    burstMaxOperations: parsePositiveNumber(env.STORYCROWN_AI_BURST_MAX_OPS, DEFAULT_AI_QUOTA_POLICY.burstMaxOperations),
  };
}

export interface AiUsageScope {
  userId: string;
  organizationId?: string | null;
  now?: Date;
  burstWindowMinutes?: number;
}

export interface AiUsageSummary {
  dailyOperations: number;
  monthlyOperations: number;
  dailyCostUsd: number;
  monthlyCostUsd: number;
  burstOperations: number;
}

export interface AiDocumentUsageSummary {
  documentId: string;
  operations: number;
  totalInputTokens: number;
  totalOutputTokens: number;
  totalCostUsd: number;
}

export interface AiTelemetryStore {
  getUsageSummary(scope: AiUsageScope): Promise<AiUsageSummary>;
  getQuotaPolicy(scope: { userId: string; organizationId?: string | null }): Promise<AiQuotaPolicy | null>;
  recordOperation(record: AiOperationRecord): Promise<void>;
  getDocumentUsage?(documentId: string): Promise<AiDocumentUsageSummary>;
}

/**
 * Evaluate quotas and abnormal burst usage BEFORE invoking an external AI provider.
 */
export function enforceUsageAndQuota(params: {
  usage: AiUsageSummary;
  policy: AiQuotaPolicy;
  estimatedRequestCostUsd: number;
}): void {
  const { usage, policy, estimatedRequestCostUsd } = params;

  if (usage.burstOperations >= policy.burstMaxOperations) {
    throw new StoryCrownAiError('ABNORMAL_USAGE', { retryable: false });
  }
  if (usage.dailyOperations >= policy.dailyMaxOperations) {
    throw new StoryCrownAiError('QUOTA_EXCEEDED', { retryable: false });
  }
  if (usage.monthlyOperations >= policy.monthlyMaxOperations) {
    throw new StoryCrownAiError('QUOTA_EXCEEDED', { retryable: false });
  }
  if (usage.dailyCostUsd + estimatedRequestCostUsd > policy.dailyMaxCostUsd) {
    throw new StoryCrownAiError('QUOTA_EXCEEDED', { retryable: false });
  }
  if (usage.monthlyCostUsd + estimatedRequestCostUsd > policy.monthlyMaxCostUsd) {
    throw new StoryCrownAiError('QUOTA_EXCEEDED', { retryable: false });
  }
}

/**
 * Deterministic in-memory telemetry store for unit tests and local fallback.
 */
export class InMemoryAiTelemetryStore implements AiTelemetryStore {
  readonly records: AiOperationRecord[] = [];
  private readonly policies = new Map<string, AiQuotaPolicy>();

  setQuotaPolicy(key: string, policy: AiQuotaPolicy): void {
    this.policies.set(key, policy);
  }

  async getQuotaPolicy(scope: {
    userId: string;
    organizationId?: string | null;
  }): Promise<AiQuotaPolicy | null> {
    if (scope.organizationId && this.policies.has(`org:${scope.organizationId}`)) {
      return this.policies.get(`org:${scope.organizationId}`) ?? null;
    }
    return this.policies.get(`user:${scope.userId}`) ?? null;
  }

  async getUsageSummary(scope: AiUsageScope): Promise<AiUsageSummary> {
    const now = scope.now ?? new Date();
    const startOfDay = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
    const startOfMonth = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
    const burstCutoff = now.getTime() - (scope.burstWindowMinutes ?? 10) * 60_000;

    let dailyOperations = 0;
    let monthlyOperations = 0;
    let dailyCostUsd = 0;
    let monthlyCostUsd = 0;
    let burstOperations = 0;

    for (const rec of this.records) {
      const matchesScope = scope.organizationId
        ? rec.organizationId === scope.organizationId
        : rec.userId === scope.userId;
      if (!matchesScope) continue;

      const ts = new Date(rec.timestamp).getTime();
      if (Number.isNaN(ts)) continue;

      if (ts >= startOfMonth) {
        monthlyOperations += 1;
        monthlyCostUsd += rec.estimatedCostUsd;
      }
      if (ts >= startOfDay) {
        dailyOperations += 1;
        dailyCostUsd += rec.estimatedCostUsd;
      }
      if (ts >= burstCutoff) {
        burstOperations += 1;
      }
    }

    return {
      dailyOperations,
      monthlyOperations,
      dailyCostUsd: Number(dailyCostUsd.toFixed(6)),
      monthlyCostUsd: Number(monthlyCostUsd.toFixed(6)),
      burstOperations,
    };
  }

  async recordOperation(record: AiOperationRecord): Promise<void> {
    this.records.push(record);
  }

  async getDocumentUsage(documentId: string): Promise<AiDocumentUsageSummary> {
    let operations = 0;
    let totalInputTokens = 0;
    let totalOutputTokens = 0;
    let totalCostUsd = 0;

    for (const rec of this.records) {
      if (rec.documentId !== documentId) continue;
      operations += 1;
      totalInputTokens += rec.inputTokens;
      totalOutputTokens += rec.outputTokens;
      totalCostUsd += rec.estimatedCostUsd;
    }

    return {
      documentId,
      operations,
      totalInputTokens,
      totalOutputTokens,
      totalCostUsd: Number(totalCostUsd.toFixed(6)),
    };
  }
}

/**
 * Minimal Supabase client surface required by `SupabaseAiTelemetryStore`
 * (kept decoupled from `@supabase/supabase-js` concrete generics for testability).
 */
export interface SupabaseTelemetryClient {
  from(table: string): {
    select(columns: string): {
      eq(column: string, value: string): {
        gte?(column: string, value: string): Promise<{ data: unknown[] | null; error: { code?: string; message: string } | null }>;
        maybeSingle?(): Promise<{ data: unknown | null; error: { code?: string; message: string } | null }>;
      };
    };
    insert(row: Record<string, unknown>): Promise<{ error: { code?: string; message: string } | null }>;
  };
}

function isMissingTableError(error: { code?: string; message?: string } | null): boolean {
  if (!error) return false;
  return error.code === '42P01' || error.code === 'PGRST205' || /does not exist/i.test(error.message ?? '');
}

/**
 * Supabase-backed telemetry & quota store.
 * Safely degrades (logs a warning, does not break production extraction) if
 * migration `005_storycrown_ai_operations.sql` has not yet been applied.
 */
export class SupabaseAiTelemetryStore implements AiTelemetryStore {
  private readonly getClient: () => SupabaseTelemetryClient;

  constructor(getClient: () => SupabaseTelemetryClient) {
    this.getClient = getClient;
  }

  async getQuotaPolicy(scope: {
    userId: string;
    organizationId?: string | null;
  }): Promise<AiQuotaPolicy | null> {
    try {
      const client = this.getClient();
      const lookupCol = scope.organizationId ? 'organization_id' : 'user_id';
      const lookupVal = scope.organizationId ?? scope.userId;
      const query = client.from('ai_usage_quotas').select('*').eq(lookupCol, lookupVal);
      if (!query.maybeSingle) return null;

      const { data, error } = await query.maybeSingle();
      if (error) {
        if (!isMissingTableError(error)) {
          console.error('StoryCrown AI quota lookup failed:', error.code ?? 'unknown');
        }
        return null;
      }
      if (!data || typeof data !== 'object') return null;

      const row = data as Record<string, unknown>;
      const defaults = resolveDefaultQuotaPolicy();
      return {
        dailyMaxOperations: Number(row.daily_max_operations ?? defaults.dailyMaxOperations),
        monthlyMaxOperations: Number(row.monthly_max_operations ?? defaults.monthlyMaxOperations),
        dailyMaxCostUsd: Number(row.daily_max_cost_usd ?? defaults.dailyMaxCostUsd),
        monthlyMaxCostUsd: Number(row.monthly_max_cost_usd ?? defaults.monthlyMaxCostUsd),
        burstWindowMinutes: Number(row.burst_window_minutes ?? defaults.burstWindowMinutes),
        burstMaxOperations: Number(row.burst_max_operations ?? defaults.burstMaxOperations),
      };
    } catch {
      return null;
    }
  }

  async getUsageSummary(scope: AiUsageScope): Promise<AiUsageSummary> {
    const empty: AiUsageSummary = {
      dailyOperations: 0,
      monthlyOperations: 0,
      dailyCostUsd: 0,
      monthlyCostUsd: 0,
      burstOperations: 0,
    };

    try {
      const client = this.getClient();
      const now = scope.now ?? new Date();
      const startOfMonth = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1));
      const startOfDay = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
      const burstCutoff = now.getTime() - (scope.burstWindowMinutes ?? 10) * 60_000;

      const lookupCol = scope.organizationId ? 'organization_id' : 'user_id';
      const lookupVal = scope.organizationId ?? scope.userId;
      const query = client
        .from('ai_operations')
        .select('created_at, estimated_cost_usd')
        .eq(lookupCol, lookupVal);
      if (!query.gte) return empty;

      const { data, error } = await query.gte('created_at', startOfMonth.toISOString());
      if (error) {
        if (!isMissingTableError(error)) {
          console.error('StoryCrown AI usage query failed:', error.code ?? 'unknown');
        }
        return empty;
      }

      let dailyOperations = 0;
      let monthlyOperations = 0;
      let dailyCostUsd = 0;
      let monthlyCostUsd = 0;
      let burstOperations = 0;

      for (const item of data ?? []) {
        const row = item as { created_at?: string; estimated_cost_usd?: number | string };
        const ts = row.created_at ? new Date(row.created_at).getTime() : NaN;
        const cost = Number(row.estimated_cost_usd ?? 0);
        if (Number.isNaN(ts)) continue;

        monthlyOperations += 1;
        monthlyCostUsd += Number.isFinite(cost) ? cost : 0;
        if (ts >= startOfDay) {
          dailyOperations += 1;
          dailyCostUsd += Number.isFinite(cost) ? cost : 0;
        }
        if (ts >= burstCutoff) {
          burstOperations += 1;
        }
      }

      return {
        dailyOperations,
        monthlyOperations,
        dailyCostUsd: Number(dailyCostUsd.toFixed(6)),
        monthlyCostUsd: Number(monthlyCostUsd.toFixed(6)),
        burstOperations,
      };
    } catch {
      return empty;
    }
  }

  async recordOperation(record: AiOperationRecord): Promise<void> {
    try {
      const client = this.getClient();
      const { error } = await client.from('ai_operations').insert({
        request_id: record.requestId,
        job_id: record.jobId,
        user_id: record.userId,
        organization_id: record.organizationId,
        product: record.product,
        operation: record.operation,
        provider: record.provider,
        model: record.model,
        document_id: record.documentId,
        file_count: record.fileCount,
        page_count: record.pageCount,
        input_tokens: record.inputTokens,
        output_tokens: record.outputTokens,
        estimated_cost_usd: record.estimatedCostUsd,
        duration_ms: record.durationMs,
        retries: record.retries,
        status: record.success ? 'succeeded' : 'failed',
        error_category: record.errorCategory,
        confidence_metrics: record.confidenceMetrics,
        created_at: record.timestamp,
      });

      if (error && !isMissingTableError(error)) {
        console.error('StoryCrown AI telemetry insert failed:', error.code ?? 'unknown');
      }
    } catch {
      // Telemetry failure must never leak secrets or crash user-facing extraction.
      console.error('StoryCrown AI telemetry persistence encountered an unexpected error.');
    }
  }
}
