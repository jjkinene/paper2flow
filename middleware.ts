import { NextRequest, NextResponse } from 'next/server';
import { createServerClient } from '@supabase/ssr';
import { resolveCanonicalAuthOrigin } from '@/lib/auth/origin';

/**
 * Paper2Flow — Supabase SSR Session Refresh & Route Guard Middleware
 *
 * 1. Refreshes expiring Supabase auth cookies on every page navigation so
 *    Server Components always receive a fresh, valid session.
 * 2. Protects `/admin` and `/admin/*`, redirecting unauthenticated visitors to
 *    `/login?next=...` on the canonical Paper2Flow origin.
 * 3. Redirects already signed-in users away from `/login` and `/signup` to
 *    `/admin` (unless an auth feedback/error query param is being displayed).
 * 4. Leaves public form routes (`/f/*`), `/api/*`, `/auth/callback`,
 *    `/forgot-password`, and `/reset-password` accessible without interference.
 */
export async function middleware(request: NextRequest) {
  let response = NextResponse.next({ request });

  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!supabaseUrl || !supabaseAnonKey) {
    return response;
  }

  const supabase = createServerClient(supabaseUrl, supabaseAnonKey, {
    cookies: {
      getAll() {
        return request.cookies.getAll();
      },
      setAll(cookiesToSet) {
        cookiesToSet.forEach(({ name, value }) => {
          request.cookies.set(name, value);
        });
        response = NextResponse.next({ request });
        cookiesToSet.forEach(({ name, value, options }) => {
          response.cookies.set(name, value, options);
        });
      },
    },
  });

  // Always call getUser() (not getSession()) so Supabase validates & refreshes
  // the JWT against Auth servers and updates session cookies when needed.
  const {
    data: { user },
  } = await supabase.auth.getUser();

  const pathname = request.nextUrl.pathname;
  const origin = resolveCanonicalAuthOrigin({
    requestUrl: request.url,
    forwardedHost: request.headers.get('x-forwarded-host'),
    forwardedProto: request.headers.get('x-forwarded-proto'),
  });

  if (pathname === '/admin' || pathname.startsWith('/admin/')) {
    if (!user) {
      const loginUrl = new URL('/login', origin);
      const requestedPath = `${pathname}${request.nextUrl.search}`;
      if (requestedPath !== '/admin') {
        loginUrl.searchParams.set('next', requestedPath);
      }
      const redirectResponse = NextResponse.redirect(loginUrl);
      response.cookies.getAll().forEach((cookie) => {
        redirectResponse.cookies.set(cookie);
      });
      return redirectResponse;
    }
  }

  if ((pathname === '/login' || pathname === '/signup') && user) {
    const hasFeedbackParam =
      request.nextUrl.searchParams.has('verification') ||
      request.nextUrl.searchParams.has('oauth') ||
      request.nextUrl.searchParams.has('reset');
    if (!hasFeedbackParam) {
      const adminUrl = new URL('/admin', origin);
      const redirectResponse = NextResponse.redirect(adminUrl);
      response.cookies.getAll().forEach((cookie) => {
        redirectResponse.cookies.set(cookie);
      });
      return redirectResponse;
    }
  }

  return response;
}

export const config = {
  matcher: [
    /*
     * Run on all application routes except static assets, Next.js internals,
     * and API routes (API routes authenticate explicitly via server client).
     */
    '/((?!api|_next/static|_next/image|favicon.ico|.*\\.(?:svg|png|jpg|jpeg|gif|webp|ico|woff|woff2)$).*)',
  ],
};
