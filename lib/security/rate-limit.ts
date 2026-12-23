/**
 * Paper2Flow — Lightweight Sliding-Window Rate Limiter & UUID Guard
 *
 * Provides per-user / per-route abuse protection for authenticated upload,
 * extraction, retry, preview, and export endpoints without exposing secrets
 * or slowing down normal interactive use.
 */

export interface RateLimitDecision {
  allowed: boolean;
  remaining: number;
  retryAfterSeconds: number;
}

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(value: string | null | undefined): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

export class SlidingWindowRateLimiter {
  private readonly buckets = new Map<string, number[]>();
  private readonly maxEntries: number;

  constructor(maxEntries = 5_000) {
    this.maxEntries = maxEntries;
  }

  check(
    key: string,
    limit: number,
    windowMs: number,
    nowMs = Date.now(),
  ): RateLimitDecision {
    const cutoff = nowMs - windowMs;
    const existing = this.buckets.get(key) ?? [];
    const recent = existing.filter((ts) => ts > cutoff);

    if (recent.length >= limit) {
      this.buckets.set(key, recent);
      const oldest = recent[0] ?? nowMs;
      const retryAfterSeconds = Math.max(1, Math.ceil((oldest + windowMs - nowMs) / 1000));
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds,
      };
    }

    recent.push(nowMs);
    this.buckets.set(key, recent);

    // Opportunistic bounded eviction so long-lived instances never leak memory
    if (this.buckets.size > this.maxEntries) {
      const oldestKey = this.buckets.keys().next().value;
      if (oldestKey !== undefined) {
        this.buckets.delete(oldestKey);
      }
    }

    return {
      allowed: true,
      remaining: Math.max(0, limit - recent.length),
      retryAfterSeconds: 0,
    };
  }

  clear(): void {
    this.buckets.clear();
  }
}

export const sharedApiRateLimiter = new SlidingWindowRateLimiter();

export const API_RATE_LIMITS = Object.freeze({
  uploadUrl: { limit: 40, windowMs: 10 * 60_000 },
  ingest: { limit: 30, windowMs: 10 * 60_000 },
  extract: { limit: 25, windowMs: 10 * 60_000 },
  retry: { limit: 20, windowMs: 10 * 60_000 },
  export: { limit: 60, windowMs: 10 * 60_000 },
  sourcePreview: { limit: 180, windowMs: 10 * 60_000 },
});
