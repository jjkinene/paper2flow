/**
 * Paper2Flow — Canonical Authentication Origin & Safe Redirect Helpers
 *
 * Guarantees that authentication links (email confirmation, password reset,
 * and OAuth callbacks) ALWAYS return production users to the official
 * Paper2Flow domain (`paper2flow.storycrowntechnologies.com`) rather than
 * Vercel preview/deployment hostnames (`*.vercel.app`), while still working
 * seamlessly on `http://localhost:3000` during local development.
 */

export const DEFAULT_PRODUCTION_SITE_URL = 'https://paper2flow.storycrowntechnologies.com';

const ALLOWED_EXACT_NEXT_PATHS = new Set(['/admin', '/signup', '/login', '/reset-password']);

function stripTrailingSlash(url: string): string {
  return url.replace(/\/+$/, '');
}

function parseOrigin(raw: string | undefined | null): string | null {
  if (!raw) return null;
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    return stripTrailingSlash(parsed.origin);
  } catch {
    return null;
  }
}

export function isLocalhostOrigin(origin: string): boolean {
  try {
    const { hostname } = new URL(origin);
    return hostname === 'localhost' || hostname === '127.0.0.1' || hostname === '::1';
  } catch {
    return false;
  }
}

export function isVercelHostname(origin: string): boolean {
  try {
    const { hostname } = new URL(origin);
    return hostname === 'vercel.app' || hostname.endsWith('.vercel.app');
  } catch {
    return false;
  }
}

export interface OriginResolutionInput {
  browserOrigin?: string | null;
  requestUrl?: string | null;
  forwardedHost?: string | null;
  forwardedProto?: string | null;
  configuredSiteUrl?: string | null;
}

/**
 * Resolve the canonical Paper2Flow origin for auth redirects and email links.
 *
 * Precedence:
 * 1. Localhost origins (`localhost` / `127.0.0.1`) are preserved for local dev.
 * 2. Configured `NEXT_PUBLIC_SITE_URL` (if valid and not a `*.vercel.app` host).
 * 3. Request forwarded host / browser origin when it is a non-Vercel custom domain.
 * 4. `DEFAULT_PRODUCTION_SITE_URL` (`https://paper2flow.storycrowntechnologies.com`)
 *    whenever the detected host is `*.vercel.app` or unavailable.
 */
export function resolveCanonicalAuthOrigin(input: OriginResolutionInput = {}): string {
  const configured = parseOrigin(
    input.configuredSiteUrl !== undefined
      ? input.configuredSiteUrl
      : typeof process !== 'undefined'
        ? process.env.NEXT_PUBLIC_SITE_URL
        : undefined,
  );

  // Determine runtime candidate origin from forwarded headers, browser, or request URL
  let runtimeOrigin: string | null = null;
  if (input.forwardedHost) {
    const host = input.forwardedHost.split(',')[0]?.trim();
    const proto = (input.forwardedProto?.split(',')[0]?.trim() || 'https').replace(/:$/, '');
    if (host) {
      runtimeOrigin = parseOrigin(`${proto}://${host}`);
    }
  }
  if (!runtimeOrigin && input.browserOrigin) {
    runtimeOrigin = parseOrigin(input.browserOrigin);
  }
  if (!runtimeOrigin && input.requestUrl) {
    runtimeOrigin = parseOrigin(input.requestUrl);
  }

  // Keep local development working on http://localhost:3000 (or custom local port)
  if (runtimeOrigin && isLocalhostOrigin(runtimeOrigin)) {
    return runtimeOrigin;
  }

  // Prefer explicit configured production site URL (never a vercel.app alias)
  if (configured && !isVercelHostname(configured) && !isLocalhostOrigin(configured)) {
    return configured;
  }

  // Never bounce production auth flows to a *.vercel.app deployment URL
  if (runtimeOrigin && !isVercelHostname(runtimeOrigin)) {
    return runtimeOrigin;
  }

  return DEFAULT_PRODUCTION_SITE_URL;
}

/**
 * Validate and sanitize an internal post-authentication destination path.
 * Blocks protocol-relative URLs (`//evil.com`) and arbitrary external redirects.
 */
export function sanitizeAuthNextPath(
  next: string | null | undefined,
  fallback: string = '/admin',
): string {
  if (!next || typeof next !== 'string') return fallback;
  const trimmed = next.trim();
  if (!trimmed.startsWith('/') || trimmed.startsWith('//') || trimmed.includes('\\')) {
    return fallback;
  }

  // Strip query/hash only to inspect the path prefix safely
  const pathOnly = trimmed.split(/[?#]/)[0] ?? '';
  if (ALLOWED_EXACT_NEXT_PATHS.has(pathOnly) || pathOnly.startsWith('/admin/')) {
    return trimmed;
  }

  return fallback;
}

/**
 * Build the canonical `/auth/callback` URL for Supabase `emailRedirectTo` / `redirectTo`.
 */
export function buildAuthCallbackUrl(
  origin: string,
  nextPath?: string,
): string {
  const cleanOrigin = stripTrailingSlash(origin);
  if (!nextPath || nextPath === '/admin') {
    return `${cleanOrigin}/auth/callback`;
  }
  const safeNext = sanitizeAuthNextPath(nextPath, '/admin');
  return `${cleanOrigin}/auth/callback?next=${encodeURIComponent(safeNext)}`;
}
