import { NextRequest, NextResponse } from 'next/server';
import { createServerClient, type CookieOptions } from '@supabase/ssr';
import type { EmailOtpType } from '@supabase/supabase-js';
import { resolveCanonicalAuthOrigin, sanitizeAuthNextPath } from '@/lib/auth/origin';

const ALLOWED_OTP_TYPES = new Set<EmailOtpType>([
  'signup',
  'recovery',
  'invite',
  'magiclink',
  'email',
  'email_change',
]);

/**
 * GET /auth/callback
 *
 * Handles ALL Supabase authentication redirects on the canonical Paper2Flow
 * domain (never bouncing users to `*.vercel.app`):
 * 1. PKCE `?code=...` exchange (signup confirmation, password recovery, OAuth)
 * 2. SSR email template `?token_hash=...&type=...` verification (works across
 *    different browsers/devices without requiring a PKCE code_verifier cookie!)
 * 3. Attaches every session `Set-Cookie` directly onto the returned
 *    `NextResponse.redirect(...)` so Next.js 14 Route Handlers never drop cookies.
 */
export async function GET(request: NextRequest) {
  const searchParams = request.nextUrl.searchParams;
  const code = searchParams.get('code');
  const tokenHash = searchParams.get('token_hash');
  const rawType = searchParams.get('type');
  const errorParam = searchParams.get('error') ?? searchParams.get('error_code');
  const nextParam = searchParams.get('next');

  const origin = resolveCanonicalAuthOrigin({
    requestUrl: request.url,
    forwardedHost: request.headers.get('x-forwarded-host'),
    forwardedProto: request.headers.get('x-forwarded-proto'),
  });

  const isRecovery = rawType === 'recovery' || nextParam === '/reset-password';
  const defaultDest = isRecovery ? '/reset-password' : '/admin';
  const destination = sanitizeAuthNextPath(nextParam, defaultDest);

  // Surface explicit provider/Supabase error parameters clearly
  if (errorParam) {
    if (isRecovery) {
      const recoveryErrorUrl = new URL('/forgot-password', origin);
      recoveryErrorUrl.searchParams.set('error', 'expired');
      return NextResponse.redirect(recoveryErrorUrl);
    }
    const loginErrorUrl = new URL(destination === '/signup' ? '/signup' : '/login', origin);
    loginErrorUrl.searchParams.set(destination === '/signup' ? 'oauth' : 'verification', 'failed');
    loginErrorUrl.searchParams.set('reason', errorParam);
    return NextResponse.redirect(loginErrorUrl);
  }

  // Collect session cookies written by Supabase so we attach them directly to
  // the redirect response (critical in Next.js 14 Route Handlers).
  const cookiesToApply: Array<{ name: string; value: string; options: CookieOptions }> = [];

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach((cookie) => cookiesToApply.push(cookie));
        },
      },
    },
  );

  const buildRedirectWithCookies = (targetPath: string) => {
    const redirectResponse = NextResponse.redirect(new URL(targetPath, origin));
    for (const { name, value, options } of cookiesToApply) {
      redirectResponse.cookies.set(name, value, options);
    }
    return redirectResponse;
  };

  // Path 1: Cross-device token_hash + type verification (recommended for email links)
  if (tokenHash && rawType && ALLOWED_OTP_TYPES.has(rawType as EmailOtpType)) {
    const { error } = await supabase.auth.verifyOtp({
      type: rawType as EmailOtpType,
      token_hash: tokenHash,
    });
    if (!error) {
      return buildRedirectWithCookies(destination);
    }

    if (isRecovery) {
      const recoveryErrorUrl = new URL('/forgot-password', origin);
      recoveryErrorUrl.searchParams.set('error', 'expired');
      return NextResponse.redirect(recoveryErrorUrl);
    }
    const failUrl = new URL('/login', origin);
    failUrl.searchParams.set('verification', 'failed');
    failUrl.searchParams.set('reason', error.code ?? 'otp_invalid');
    return NextResponse.redirect(failUrl);
  }

  // Path 2: PKCE code exchange
  if (code) {
    const { error } = await supabase.auth.exchangeCodeForSession(code);
    if (!error) {
      return buildRedirectWithCookies(destination);
    }

    if (isRecovery) {
      const recoveryErrorUrl = new URL('/forgot-password', origin);
      recoveryErrorUrl.searchParams.set('error', 'expired');
      return NextResponse.redirect(recoveryErrorUrl);
    }

    const reason =
      error.message?.toLowerCase().includes('code verifier')
        ? 'different_browser'
        : (error.code ?? 'exchange_failed');
    const failUrl = new URL(destination === '/signup' ? '/signup' : '/login', origin);
    failUrl.searchParams.set(destination === '/signup' ? 'oauth' : 'verification', 'failed');
    failUrl.searchParams.set('reason', reason);
    return NextResponse.redirect(failUrl);
  }

  // Path 3: Recovery link landed without query params (e.g. implicit #access_token hash fragment).
  // Forward to `/reset-password` so client-side recovery can read any hash fragment or prompt a retry.
  if (isRecovery) {
    return NextResponse.redirect(new URL('/reset-password', origin));
  }

  const url = new URL(destination === '/signup' ? '/signup' : '/login', origin);
  url.searchParams.set(destination === '/signup' ? 'oauth' : 'verification', 'failed');
  return NextResponse.redirect(url);
}
