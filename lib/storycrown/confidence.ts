/**
 * Story Crown Core — Central Confidence Policy Engine
 *
 * Reusable across Story Crown Technologies products (Paper2Flow, Agri Sense Africa,
 * Bible Kingdoms, and future AI-assisted workflows).
 *
 * Rules:
 * - Thresholds are centrally configured and validated; never hard-code cutoffs
 *   throughout UI or business logic.
 * - Confidence is NEVER treated as standalone proof of correctness: automatic
 *   acceptance requires BOTH confidence >= autoAcceptMin AND validationState === 'valid'.
 */

export type ConfidenceBand =
  | 'auto_accept_eligible'
  | 'normal_review'
  | 'flag_for_verification'
  | 'high_risk';

export type FieldValidationState = 'valid' | 'warning' | 'invalid' | 'pending';

export type FieldReviewState =
  | 'pending'
  | 'auto_accepted'
  | 'human_confirmed'
  | 'human_corrected'
  | 'rejected';

export interface ConfidenceThresholds {
  /** Minimum score eligible for automatic acceptance when validation passes (default 0.98). */
  autoAcceptMin: number;
  /** Minimum score for normal human review; below this is flagged for verification (default 0.82). */
  normalReviewMin: number;
  /** Maximum score treated as high-risk requiring explicit human confirmation (default 0.55). */
  highRiskMax: number;
}

export const DEFAULT_CONFIDENCE_THRESHOLDS: Readonly<ConfidenceThresholds> = Object.freeze({
  autoAcceptMin: 0.98,
  normalReviewMin: 0.82,
  highRiskMax: 0.55,
});

function parseEnvThreshold(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed) || parsed < 0 || parsed > 1) return fallback;
  return parsed;
}

/**
 * Validate and resolve confidence thresholds from optional runtime overrides
 * and optional environment variables (`STORYCROWN_CONFIDENCE_*`).
 */
export function resolveConfidenceThresholds(
  overrides?: Partial<ConfidenceThresholds>,
  env: Record<string, string | undefined> = typeof process !== 'undefined' ? process.env : {},
): ConfidenceThresholds {
  const autoAcceptMin =
    overrides?.autoAcceptMin ??
    parseEnvThreshold(env.STORYCROWN_CONFIDENCE_AUTO_ACCEPT_MIN, DEFAULT_CONFIDENCE_THRESHOLDS.autoAcceptMin);
  const normalReviewMin =
    overrides?.normalReviewMin ??
    parseEnvThreshold(env.STORYCROWN_CONFIDENCE_NORMAL_REVIEW_MIN, DEFAULT_CONFIDENCE_THRESHOLDS.normalReviewMin);
  const highRiskMax =
    overrides?.highRiskMax ??
    parseEnvThreshold(env.STORYCROWN_CONFIDENCE_HIGH_RISK_MAX, DEFAULT_CONFIDENCE_THRESHOLDS.highRiskMax);

  if (
    !Number.isFinite(autoAcceptMin) ||
    !Number.isFinite(normalReviewMin) ||
    !Number.isFinite(highRiskMax) ||
    highRiskMax < 0 ||
    highRiskMax >= normalReviewMin ||
    normalReviewMin >= autoAcceptMin ||
    autoAcceptMin > 1
  ) {
    throw new Error(
      `Invalid confidence thresholds: expected 0 <= highRiskMax (${highRiskMax}) < normalReviewMin (${normalReviewMin}) < autoAcceptMin (${autoAcceptMin}) <= 1.`,
    );
  }

  return { autoAcceptMin, normalReviewMin, highRiskMax };
}

export interface ConfidenceEvaluationInput {
  confidence: number | null;
  validationState: FieldValidationState;
  reviewState?: FieldReviewState;
  confirmed?: boolean;
}

export interface ConfidenceEvaluation {
  band: ConfidenceBand;
  /** True only when confidence >= autoAcceptMin AND deterministic validation passed. */
  autoAcceptEligible: boolean;
  /** True when the field should be prominently flagged for human verification. */
  flaggedForVerification: boolean;
  /** True when explicit human confirmation is required before publishing/finalizing. */
  requiresExplicitConfirmation: boolean;
  /** Recommended initial review state if the field has not yet been reviewed by a human. */
  recommendedReviewState: FieldReviewState;
}

export function clampConfidence(value: number): number {
  if (!Number.isFinite(value)) return 0;
  if (value < 0) return 0;
  if (value > 1) return 1;
  return value;
}

/**
 * Evaluate a single extracted field's confidence together with its deterministic
 * validation state.
 */
export function evaluateConfidence(
  input: ConfidenceEvaluationInput,
  thresholds: ConfidenceThresholds = DEFAULT_CONFIDENCE_THRESHOLDS,
): ConfidenceEvaluation {
  const humanResolved =
    input.confirmed === true ||
    input.reviewState === 'human_confirmed' ||
    input.reviewState === 'human_corrected';

  // Manually added fields (confidence === null) do not originate from AI extraction.
  if (input.confidence === null) {
    return {
      band: 'normal_review',
      autoAcceptEligible: false,
      flaggedForVerification: false,
      requiresExplicitConfirmation: false,
      recommendedReviewState: humanResolved ? 'human_confirmed' : 'pending',
    };
  }

  const score = clampConfidence(input.confidence);
  const validationPassed = input.validationState === 'valid';

  if (score <= thresholds.highRiskMax) {
    return {
      band: 'high_risk',
      autoAcceptEligible: false,
      flaggedForVerification: !humanResolved,
      requiresExplicitConfirmation: !humanResolved,
      recommendedReviewState: humanResolved ? (input.reviewState ?? 'human_confirmed') : 'pending',
    };
  }

  if (score < thresholds.normalReviewMin) {
    return {
      band: 'flag_for_verification',
      autoAcceptEligible: false,
      flaggedForVerification: !humanResolved,
      requiresExplicitConfirmation: false,
      recommendedReviewState: humanResolved ? (input.reviewState ?? 'human_confirmed') : 'pending',
    };
  }

  if (score >= thresholds.autoAcceptMin) {
    // High confidence NEVER overrides failed or warning validation checks.
    const autoAcceptEligible = validationPassed;
    return {
      band: 'auto_accept_eligible',
      autoAcceptEligible,
      flaggedForVerification: !validationPassed && !humanResolved,
      requiresExplicitConfirmation: input.validationState === 'invalid' && !humanResolved,
      recommendedReviewState: humanResolved
        ? (input.reviewState ?? 'human_confirmed')
        : autoAcceptEligible
          ? 'auto_accepted'
          : 'pending',
    };
  }

  return {
    band: 'normal_review',
    autoAcceptEligible: false,
    flaggedForVerification: input.validationState === 'invalid' && !humanResolved,
    requiresExplicitConfirmation: input.validationState === 'invalid' && !humanResolved,
    recommendedReviewState: humanResolved ? (input.reviewState ?? 'human_confirmed') : 'pending',
  };
}

export interface ConfidenceSummary {
  totalFields: number;
  scoredFields: number;
  averageConfidence: number | null;
  minConfidence: number | null;
  autoAcceptEligibleCount: number;
  normalReviewCount: number;
  flaggedCount: number;
  highRiskCount: number;
  unresolvedHighRiskCount: number;
  thresholds: ConfidenceThresholds;
}

export function summarizeConfidence(
  items: readonly ConfidenceEvaluationInput[],
  thresholds: ConfidenceThresholds = DEFAULT_CONFIDENCE_THRESHOLDS,
): ConfidenceSummary {
  let scoredFields = 0;
  let scoreSum = 0;
  let minConfidence: number | null = null;
  let autoAcceptEligibleCount = 0;
  let normalReviewCount = 0;
  let flaggedCount = 0;
  let highRiskCount = 0;
  let unresolvedHighRiskCount = 0;

  for (const item of items) {
    const evalResult = evaluateConfidence(item, thresholds);
    if (item.confidence !== null && Number.isFinite(item.confidence)) {
      const clamped = clampConfidence(item.confidence);
      scoredFields += 1;
      scoreSum += clamped;
      minConfidence = minConfidence === null ? clamped : Math.min(minConfidence, clamped);
    }

    switch (evalResult.band) {
      case 'auto_accept_eligible':
        if (evalResult.autoAcceptEligible) autoAcceptEligibleCount += 1;
        else normalReviewCount += 1;
        break;
      case 'normal_review':
        normalReviewCount += 1;
        break;
      case 'flag_for_verification':
        flaggedCount += 1;
        break;
      case 'high_risk':
        highRiskCount += 1;
        if (evalResult.requiresExplicitConfirmation) {
          unresolvedHighRiskCount += 1;
        }
        break;
    }
  }

  return {
    totalFields: items.length,
    scoredFields,
    averageConfidence: scoredFields > 0 ? Number((scoreSum / scoredFields).toFixed(4)) : null,
    minConfidence: minConfidence !== null ? Number(minConfidence.toFixed(4)) : null,
    autoAcceptEligibleCount,
    normalReviewCount,
    flaggedCount,
    highRiskCount,
    unresolvedHighRiskCount,
    thresholds,
  };
}
