'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { createSupabaseBrowserClient } from '@/lib/supabase/client';
import {
  buildAuthCallbackUrl,
  resolveCanonicalAuthOrigin,
  sanitizeAuthNextPath,
} from '@/lib/auth/origin';
import { mapSupabaseAuthError } from '@/lib/auth/password';
import SocialAuthButtons from '@/components/auth/SocialAuthButtons';

export default function LoginForm() {
  const searchParams = useSearchParams();
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [canResend, setCanResend] = useState(false);
  const [resending, setResending] = useState(false);
  const [resendMessage, setResendMessage] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const verificationFailed = searchParams.get('verification') === 'failed';
  const verificationReason = searchParams.get('reason');
  const resetSucceeded = searchParams.get('reset') === 'success';
  const nextPath = sanitizeAuthNextPath(searchParams.get('next'), '/admin');

  async function handleSubmit(e: React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    setError(null);
    setCanResend(false);
    setResendMessage(null);
    setLoading(true);

    const normalizedEmail = email.trim();

    try {
      const supabase = createSupabaseBrowserClient();
      const { error: authError } = await supabase.auth.signInWithPassword({
        email: normalizedEmail,
        password,
      });

      if (authError) {
        const mapped = mapSupabaseAuthError(authError, 'signin');
        setError(mapped.message);
        setCanResend(Boolean(mapped.canResendConfirmation));
        return;
      }

      // Full navigation guarantees the browser sends freshly written SSR
      // auth cookies immediately to middleware and /admin Server Components.
      window.location.assign(nextPath);
    } catch {
      setError('Could not sign in. Please check your connection and try again.');
    } finally {
      setLoading(false);
    }
  }

  async function handleResendConfirmation() {
    const normalizedEmail = email.trim();
    if (!normalizedEmail) {
      setError('Enter your email address above first so we can resend your confirmation link.');
      return;
    }

    setResending(true);
    setResendMessage(null);
    try {
      const supabase = createSupabaseBrowserClient();
      const origin = resolveCanonicalAuthOrigin({ browserOrigin: window.location.origin });
      const { error: resendError } = await supabase.auth.resend({
        type: 'signup',
        email: normalizedEmail,
        options: { emailRedirectTo: buildAuthCallbackUrl(origin, '/admin') },
      });

      if (resendError) {
        setError(mapSupabaseAuthError(resendError, 'signup').message);
      } else {
        setError(null);
        setCanResend(false);
        setResendMessage('Confirmation email sent. Check your inbox and spam folder, then open the link in this browser.');
      }
    } catch {
      setError('Could not resend the confirmation email right now. Please try again later.');
    } finally {
      setResending(false);
    }
  }

  const verificationBannerMessage =
    verificationReason === 'different_browser'
      ? 'That confirmation link was opened in a different browser or device than where you signed up. Try signing in below, or request a fresh confirmation link.'
      : 'We could not verify that sign-in link (it may have expired or already been used). Try signing in below or request a new confirmation email.';

  return (
    <main className="flex min-h-screen items-center justify-center bg-gray-50 px-4">
      <div className="w-full max-w-sm">
        <Link
          href="/"
          className="mb-6 inline-flex items-center gap-2 text-sm font-semibold text-indigo-700 hover:underline focus:outline-none focus-visible:ring-2 focus-visible:ring-indigo-500"
        >
          <span aria-hidden="true">←</span> Back to Paper2Flow home
        </Link>
        <div className="mb-8 text-center">
          <h1 className="text-2xl font-semibold text-gray-900">Paper2Flow</h1>
          <p className="mt-1 text-sm text-gray-700">Sign in to your admin account</p>
        </div>

        {resetSucceeded && (
          <p role="status" className="mb-4 rounded-lg border border-green-200 bg-green-50 px-3 py-2 text-sm text-green-900">
            Your password has been updated. Sign in with your new password.
          </p>
        )}

        {verificationFailed && (
          <p role="alert" className="mb-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
            {verificationBannerMessage}
          </p>
        )}

        <form onSubmit={handleSubmit} className="space-y-5 rounded-xl border border-gray-200 bg-white px-8 py-8 shadow-sm">
          <div>
            <label htmlFor="email" className="mb-1 block text-sm font-medium text-gray-700">
              Email
            </label>
            <input
              id="email"
              type="email"
              autoComplete="email"
              required
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-900 placeholder-gray-700 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-blue-500"
              placeholder="you@example.com"
            />
          </div>

          <div>
            <label htmlFor="password" className="mb-1 block text-sm font-medium text-gray-700">
              Password
            </label>
            <input
              id="password"
              type="password"
              autoComplete="current-password"
              required
              value={password}
              onChange={(e) => setPassword(e.target.value)}
              className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-900 placeholder-gray-700 focus:border-transparent focus:outline-none focus:ring-2 focus:ring-blue-500"
              placeholder="••••••••"
            />
            <div className="mt-2 text-right">
              <Link
                href="/forgot-password"
                className="text-sm font-semibold text-indigo-700 underline-offset-2 hover:underline"
              >
                Forgot password?
              </Link>
            </div>
          </div>

          {resendMessage && (
            <p role="status" className="rounded-lg border border-green-200 bg-green-50 px-3 py-2 text-sm text-green-900">
              {resendMessage}
            </p>
          )}

          {error && (
            <div role="alert" className="space-y-2 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-700">
              <p>{error}</p>
              {canResend && (
                <button
                  type="button"
                  onClick={handleResendConfirmation}
                  disabled={resending}
                  className="font-semibold text-indigo-700 underline hover:text-indigo-900 disabled:opacity-50"
                >
                  {resending ? 'Sending confirmation email…' : 'Resend confirmation email'}
                </button>
              )}
            </div>
          )}

          <button
            type="submit"
            disabled={loading}
            className="w-full rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white transition-colors hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-500 focus:ring-offset-2 disabled:cursor-not-allowed disabled:opacity-50"
          >
            {loading ? 'Signing in…' : 'Sign in'}
          </button>
          <SocialAuthButtons />
          <p className="text-center text-sm text-gray-700">
            New to Paper2Flow?{' '}
            <Link href="/signup" className="font-semibold text-indigo-700 hover:underline">
              Create an account
            </Link>
          </p>
        </form>
      </div>
    </main>
  );
}
