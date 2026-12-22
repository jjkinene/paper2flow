const assert = require('node:assert/strict');
const { test } = require('node:test');
const { registerTsLoader } = require('./_ts-loader.cjs');

registerTsLoader();

const {
  DEFAULT_PRODUCTION_SITE_URL,
  buildAuthCallbackUrl,
  resolveCanonicalAuthOrigin,
  sanitizeAuthNextPath,
} = require('../lib/auth/origin.ts');
const {
  mapSupabaseAuthError,
  validateNewPassword,
} = require('../lib/auth/password.ts');

test('never returns a *.vercel.app URL for production authentication redirects', () => {
  // Browser visited a Vercel preview/deployment alias
  assert.equal(
    resolveCanonicalAuthOrigin({
      browserOrigin: 'https://paper2flow-abc123.vercel.app',
      configuredSiteUrl: null,
    }),
    DEFAULT_PRODUCTION_SITE_URL,
  );

  // Server request.url is a Vercel internal deployment hostname
  assert.equal(
    resolveCanonicalAuthOrigin({
      requestUrl: 'https://paper2flow-git-main-storycrown.vercel.app/auth/callback?code=123',
      configuredSiteUrl: null,
    }),
    DEFAULT_PRODUCTION_SITE_URL,
  );

  // Even if NEXT_PUBLIC_SITE_URL was accidentally set to a vercel.app URL, ignore it
  assert.equal(
    resolveCanonicalAuthOrigin({
      browserOrigin: 'https://paper2flow.vercel.app',
      configuredSiteUrl: 'https://paper2flow.vercel.app',
    }),
    DEFAULT_PRODUCTION_SITE_URL,
  );

  // Explicit custom production domain via forwarded host or configuredSiteUrl
  assert.equal(
    resolveCanonicalAuthOrigin({
      forwardedHost: 'paper2flow.storycrowntechnologies.com',
      forwardedProto: 'https',
      requestUrl: 'https://internal.vercel.app/auth/callback',
      configuredSiteUrl: 'https://paper2flow.storycrowntechnologies.com',
    }),
    'https://paper2flow.storycrowntechnologies.com',
  );

  // Local development stays on localhost
  assert.equal(
    resolveCanonicalAuthOrigin({
      browserOrigin: 'http://localhost:3000',
      configuredSiteUrl: 'https://paper2flow.storycrowntechnologies.com',
    }),
    'http://localhost:3000',
  );
});

test('sanitizes next paths against open redirects and builds clean callback URLs', () => {
  assert.equal(sanitizeAuthNextPath('/admin'), '/admin');
  assert.equal(sanitizeAuthNextPath('/admin/upload'), '/admin/upload');
  assert.equal(sanitizeAuthNextPath('/reset-password'), '/reset-password');
  assert.equal(sanitizeAuthNextPath('//evil.com/phish'), '/admin');
  assert.equal(sanitizeAuthNextPath('https://evil.com'), '/admin');
  assert.equal(sanitizeAuthNextPath('/\\evil.com'), '/admin');

  assert.equal(
    buildAuthCallbackUrl('https://paper2flow.storycrowntechnologies.com', '/admin'),
    'https://paper2flow.storycrowntechnologies.com/auth/callback',
  );
  assert.equal(
    buildAuthCallbackUrl('https://paper2flow.storycrowntechnologies.com', '/reset-password'),
    'https://paper2flow.storycrowntechnologies.com/auth/callback?next=%2Freset-password',
  );
});

test('enforces clear password requirements and accurately maps Supabase Auth errors', () => {
  assert.equal(validateNewPassword('short1', 'short1').valid, false);
  assert.equal(validateNewPassword('lettersonly', 'lettersonly').valid, false);
  assert.equal(validateNewPassword('12345678', '12345678').valid, false);
  assert.equal(validateNewPassword('PaperFlow2026', 'Mismatch2026').valid, false);
  assert.equal(validateNewPassword('PaperFlow2026', 'PaperFlow2026').valid, true);

  const unconfirmed = mapSupabaseAuthError(
    { code: 'email_not_confirmed', message: 'Email not confirmed' },
    'signin',
  );
  assert.equal(unconfirmed.canResendConfirmation, true);

  // Must NOT falsely tell users the recovery link expired when password matches old password
  const samePw = mapSupabaseAuthError(
    { code: 'same_password', message: 'New password should be different from the old password.' },
    'reset',
  );
  assert.match(samePw.message, /different from your current password/i);
  assert.equal(Boolean(samePw.isExpiredLink), false);

  const expired = mapSupabaseAuthError(
    { code: 'otp_expired', message: 'Email link is invalid or has expired' },
    'reset',
  );
  assert.equal(expired.isExpiredLink, true);

  const rateLimited = mapSupabaseAuthError(
    { code: 'over_email_send_rate_limit', message: 'email rate limit exceeded' },
    'recovery',
  );
  assert.match(rateLimited.message, /wait a minute/i);

  const smtpSignupFail = mapSupabaseAuthError(
    { code: 'unexpected_failure', message: 'Error sending confirmation email' },
    'signup',
  );
  assert.equal(smtpSignupFail.isEmailDeliveryError, true);
  assert.match(smtpSignupFail.message, /email delivery service/i);

  const smtpRecoveryFail = mapSupabaseAuthError(
    { code: 'unexpected_failure', message: 'Error sending recovery email' },
    'recovery',
  );
  assert.equal(smtpRecoveryFail.isEmailDeliveryError, true);
  assert.match(smtpRecoveryFail.message, /password recovery email/i);
});
