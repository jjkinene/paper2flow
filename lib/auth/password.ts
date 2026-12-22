/**
 * Paper2Flow — Shared Password Validation & Auth Error Normalization
 */

export const MIN_PASSWORD_LENGTH = 8;

export interface PasswordValidationResult {
  valid: boolean;
  error: string | null;
}

/**
 * Validate a new password and confirmation against Paper2Flow's requirements:
 * - At least 8 characters
 * - At least one letter and one number
 * - Exact match with confirmation field
 */
export function validateNewPassword(
  password: string,
  confirmPassword: string,
): PasswordValidationResult {
  if (password.length < MIN_PASSWORD_LENGTH) {
    return {
      valid: false,
      error: `Use a password with at least ${MIN_PASSWORD_LENGTH} characters.`,
    };
  }
  if (!/[A-Za-z]/.test(password) || !/[0-9]/.test(password)) {
    return {
      valid: false,
      error: 'Include at least one letter and one number in your password.',
    };
  }
  if (password !== confirmPassword) {
    return {
      valid: false,
      error: 'The passwords do not match.',
    };
  }
  return { valid: true, error: null };
}

export type AuthErrorContext = 'signin' | 'signup' | 'recovery' | 'reset';

export interface NormalizedAuthError {
  message: string;
  canResendConfirmation?: boolean;
  isExpiredLink?: boolean;
  isEmailDeliveryError?: boolean;
}

/**
 * Map Supabase Auth errors into accurate, actionable user-facing messages
 * without exposing internal tokens or falsely blaming expired links for
 * password-policy errors.
 */
export function mapSupabaseAuthError(
  error: { message?: string; code?: string } | null | undefined,
  context: AuthErrorContext,
): NormalizedAuthError {
  const rawMessage = (error?.message ?? '').trim();
  const code = (error?.code ?? '').trim().toLowerCase();
  const lower = rawMessage.toLowerCase();

  if (
    code === 'email_not_confirmed' ||
    lower.includes('email not confirmed') ||
    lower.includes('not confirmed')
  ) {
    return {
      message: 'Please confirm your email address using the link we sent before signing in.',
      canResendConfirmation: true,
    };
  }

  if (
    code === 'invalid_credentials' ||
    lower.includes('invalid login credentials')
  ) {
    return {
      message: 'The email or password is incorrect. Check your details or use "Forgot password?" below.',
    };
  }

  if (
    code === 'user_already_exists' ||
    lower.includes('already registered') ||
    lower.includes('already exists')
  ) {
    return {
      message: 'An account with this email already exists. Please sign in or reset your password.',
    };
  }

  if (
    code === 'same_password' ||
    lower.includes('different from the old password')
  ) {
    return {
      message: 'Choose a new password that is different from your current password.',
    };
  }

  if (
    code === 'weak_password' ||
    lower.includes('password should be at least') ||
    lower.includes('password should contain') ||
    lower.includes('weak password')
  ) {
    return {
      message: rawMessage || `Choose a stronger password (at least ${MIN_PASSWORD_LENGTH} characters with letters and numbers).`,
    };
  }

  if (
    code === 'over_email_send_rate_limit' ||
    code === 'over_request_rate_limit' ||
    lower.includes('rate limit') ||
    lower.includes('for security purposes, you can only request this after')
  ) {
    return {
      message: 'Too many authentication emails were requested recently. Please wait a minute and try again.',
    };
  }

  if (
    code === 'otp_expired' ||
    code === 'flow_state_expired' ||
    lower.includes('expired') ||
    lower.includes('invalid flow state')
  ) {
    return {
      message: 'This verification or recovery link has expired. Request a new link and open it in the same browser.',
      isExpiredLink: true,
    };
  }

  if (
    code === 'unexpected_failure' ||
    lower.includes('error sending confirmation email') ||
    lower.includes('error sending recovery email') ||
    lower.includes('error sending magic link')
  ) {
    return {
      message:
        context === 'recovery'
          ? 'We could not send the password recovery email because the email delivery service returned an error. Please try again shortly or contact support.'
          : 'We could not send your confirmation email because the email delivery service returned an error. Please try again shortly or contact support.',
      isEmailDeliveryError: true,
    };
  }

  if (code === 'email_address_invalid' || lower.includes('unable to validate email')) {
    return {
      message: 'Please enter a valid email address.',
    };
  }

  switch (context) {
    case 'signin':
      return { message: rawMessage || 'We could not sign you in right now. Please try again.' };
    case 'signup':
      return { message: rawMessage || 'Could not create your account. Please try again.' };
    case 'recovery':
      return { message: 'We could not send a recovery email right now. Please wait a moment and try again.' };
    case 'reset':
      return { message: rawMessage || 'Could not update your password. Please try again or request a new recovery link.' };
  }
}
