'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { createSupabaseBrowserClient } from '@/lib/supabase/client';
import {
  MIN_PASSWORD_LENGTH,
  mapSupabaseAuthError,
  validateNewPassword,
} from '@/lib/auth/password';

export default function ResetPasswordPage() {
  const [password, setPassword] = useState('');
  const [confirmPassword, setConfirmPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [checking, setChecking] = useState(true);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    let active = true;
    const supabase = createSupabaseBrowserClient();

    const {
      data: { subscription },
    } = supabase.auth.onAuthStateChange((event, session) => {
      if (!active) return;
      if ((event === 'PASSWORD_RECOVERY' || event === 'SIGNED_IN') && session) {
        setReady(true);
        setChecking(false);
      }
    });

    async function establishRecoverySession() {
      try {
        const search = new URLSearchParams(window.location.search);
        const hash = new URLSearchParams(window.location.hash.replace(/^#/, ''));

        // 1. Check explicit error parameters from Supabase redirect
        const hashError = hash.get('error') ?? hash.get('error_code');
        const queryError = search.get('error') ?? search.get('error_code');
        if (hashError || queryError) {
          if (!active) return;
          setReady(false);
          setChecking(false);
          return;
        }

        // 2. Cross-device token_hash recovery link landed directly on /reset-password
        const tokenHash = search.get('token_hash');
        const type = search.get('type');
        if (tokenHash && type === 'recovery') {
          const { error: otpError } = await supabase.auth.verifyOtp({
            type: 'recovery',
            token_hash: tokenHash,
          });
          if (!active) return;
          if (!otpError) {
            window.history.replaceState({}, '', '/reset-password');
            setReady(true);
            setChecking(false);
            return;
          }
        }

        // 3. PKCE code landed directly on /reset-password
        const code = search.get('code');
        if (code) {
          const { error: exchangeError } = await supabase.auth.exchangeCodeForSession(code);
          if (!active) return;
          if (!exchangeError) {
            window.history.replaceState({}, '', '/reset-password');
            setReady(true);
            setChecking(false);
            return;
          }
        }

        // 4. Implicit hash fragment (#access_token=...&refresh_token=...)
        const accessToken = hash.get('access_token');
        const refreshToken = hash.get('refresh_token');
        if (accessToken && refreshToken) {
          const { error: setSessionError } = await supabase.auth.setSession({
            access_token: accessToken,
            refresh_token: refreshToken,
          });
          if (!active) return;
          if (!setSessionError) {
            window.history.replaceState({}, '', '/reset-password');
            setReady(true);
            setChecking(false);
            return;
          }
        }

        // 5. Cookie-backed session already set by `/auth/callback`
        const {
          data: { user },
          error: userError,
        } = await supabase.auth.getUser();
        if (!active) return;
        if (!userError && user) {
          setReady(true);
        }
      } finally {
        if (active) setChecking(false);
      }
    }

    void establishRecoverySession();

    return () => {
      active = false;
      subscription.unsubscribe();
    };
  }, []);

  async function handleSubmit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault();
    setError(null);

    const passwordCheck = validateNewPassword(password, confirmPassword);
    if (!passwordCheck.valid) {
      setError(passwordCheck.error);
      return;
    }

    setSaving(true);
    try {
      const supabase = createSupabaseBrowserClient();
      const {
        data: { user },
        error: userError,
      } = await supabase.auth.getUser();
      if (userError || !user) {
        setReady(false);
        setError('This recovery link is expired or invalid. Request a new password recovery link.');
        return;
      }

      const { error: updateError } = await supabase.auth.updateUser({ password });
      if (updateError) {
        const mapped = mapSupabaseAuthError(updateError, 'reset');
        setError(mapped.message);
        if (mapped.isExpiredLink) setReady(false);
        return;
      }

      setSaved(true);
      await supabase.auth.signOut();
    } catch {
      setError('The password could not be changed right now. Please try again.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <main className="flex min-h-screen items-center justify-center bg-gray-50 px-4 py-12">
      <div className="w-full max-w-sm">
        <Link href="/login" className="mb-6 inline-flex text-sm font-semibold text-indigo-700 hover:underline">
          ← Back to sign in
        </Link>
        <div className="rounded-xl border border-gray-200 bg-white px-8 py-8 shadow-sm">
          <h1 className="text-2xl font-semibold text-gray-900">Choose a new password</h1>
          {saved ? (
            <div className="mt-5 space-y-4">
              <p role="status" className="rounded-lg border border-green-200 bg-green-50 px-3 py-2 text-sm text-green-900">
                Your password was changed. Sign in with your new password.
              </p>
              <Link
                href="/login?reset=success"
                className="inline-flex font-semibold text-indigo-700 hover:underline"
              >
                Continue to sign in
              </Link>
            </div>
          ) : checking ? (
            <p className="mt-3 text-sm text-gray-700">Verifying your recovery link…</p>
          ) : !ready ? (
            <div className="mt-5 space-y-4">
              <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
                This recovery link is expired or invalid. Request a new link and open it in the same browser.
              </p>
              <Link
                href="/forgot-password"
                className="inline-flex font-semibold text-indigo-700 hover:underline"
              >
                Request another recovery link
              </Link>
            </div>
          ) : (
            <form onSubmit={handleSubmit} className="mt-5 space-y-4">
              <div>
                <label htmlFor="new-password" className="mb-1 block text-sm font-medium text-gray-800">
                  New password
                </label>
                <input
                  id="new-password"
                  type="password"
                  autoComplete="new-password"
                  minLength={MIN_PASSWORD_LENGTH}
                  required
                  value={password}
                  onChange={(event) => setPassword(event.target.value)}
                  className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-900 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
                <p className="mt-1 text-xs text-gray-700">
                  Minimum {MIN_PASSWORD_LENGTH} characters, including at least one letter and one number.
                </p>
              </div>
              <div>
                <label htmlFor="confirm-password" className="mb-1 block text-sm font-medium text-gray-800">
                  Confirm new password
                </label>
                <input
                  id="confirm-password"
                  type="password"
                  autoComplete="new-password"
                  minLength={MIN_PASSWORD_LENGTH}
                  required
                  value={confirmPassword}
                  onChange={(event) => setConfirmPassword(event.target.value)}
                  className="w-full rounded-lg border border-gray-300 px-3 py-2 text-sm text-gray-900 focus:border-indigo-500 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                />
              </div>
              {error && (
                <p role="alert" className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-sm text-red-800">
                  {error}
                </p>
              )}
              <button
                type="submit"
                disabled={saving}
                className="w-full rounded-lg bg-indigo-600 px-4 py-2.5 text-sm font-semibold text-white hover:bg-indigo-700 disabled:cursor-wait disabled:opacity-60"
              >
                {saving ? 'Updating…' : 'Update password'}
              </button>
            </form>
          )}
        </div>
      </div>
    </main>
  );
}
