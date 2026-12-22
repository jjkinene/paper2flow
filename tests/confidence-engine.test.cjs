const assert = require('node:assert/strict');
const { test } = require('node:test');
const { registerTsLoader } = require('./_ts-loader.cjs');

registerTsLoader();

const {
  DEFAULT_CONFIDENCE_THRESHOLDS,
  resolveConfidenceThresholds,
  evaluateConfidence,
  summarizeConfidence,
} = require('../lib/storycrown/confidence.ts');

test('classifies >= 98% confidence as auto-accept eligible ONLY when validation passes', () => {
  const valid = evaluateConfidence({ confidence: 0.99, validationState: 'valid' });
  assert.equal(valid.band, 'auto_accept_eligible');
  assert.equal(valid.autoAcceptEligible, true);
  assert.equal(valid.flaggedForVerification, false);
  assert.equal(valid.recommendedReviewState, 'auto_accepted');

  // High confidence must NEVER override failed or warning deterministic validation.
  const invalid = evaluateConfidence({ confidence: 0.99, validationState: 'invalid' });
  assert.equal(invalid.band, 'auto_accept_eligible');
  assert.equal(invalid.autoAcceptEligible, false);
  assert.equal(invalid.flaggedForVerification, true);
  assert.equal(invalid.requiresExplicitConfirmation, true);
  assert.equal(invalid.recommendedReviewState, 'pending');

  const warning = evaluateConfidence({ confidence: 0.985, validationState: 'warning' });
  assert.equal(warning.autoAcceptEligible, false);
  assert.equal(warning.flaggedForVerification, true);
});

test('classifies 82%–97% as normal review, <82% as verification flag, and <=55% as high-risk', () => {
  const normal = evaluateConfidence({ confidence: 0.90, validationState: 'valid' });
  assert.equal(normal.band, 'normal_review');
  assert.equal(normal.autoAcceptEligible, false);
  assert.equal(normal.flaggedForVerification, false);
  assert.equal(normal.requiresExplicitConfirmation, false);

  const flagged = evaluateConfidence({ confidence: 0.72, validationState: 'valid' });
  assert.equal(flagged.band, 'flag_for_verification');
  assert.equal(flagged.flaggedForVerification, true);
  assert.equal(flagged.requiresExplicitConfirmation, false);

  const highRisk = evaluateConfidence({ confidence: 0.55, validationState: 'valid' });
  assert.equal(highRisk.band, 'high_risk');
  assert.equal(highRisk.flaggedForVerification, true);
  assert.equal(highRisk.requiresExplicitConfirmation, true);

  const confirmedHighRisk = evaluateConfidence({
    confidence: 0.40,
    validationState: 'valid',
    confirmed: true,
  });
  assert.equal(confirmedHighRisk.band, 'high_risk');
  assert.equal(confirmedHighRisk.requiresExplicitConfirmation, false);
  assert.equal(confirmedHighRisk.flaggedForVerification, false);
});

test('supports centrally configurable thresholds and rejects invalid ordering', () => {
  const custom = resolveConfidenceThresholds(
    { autoAcceptMin: 0.95, normalReviewMin: 0.80, highRiskMax: 0.50 },
    {},
  );
  assert.deepEqual(custom, { autoAcceptMin: 0.95, normalReviewMin: 0.80, highRiskMax: 0.50 });

  const evaluated = evaluateConfidence({ confidence: 0.96, validationState: 'valid' }, custom);
  assert.equal(evaluated.autoAcceptEligible, true);

  assert.throws(
    () => resolveConfidenceThresholds({ highRiskMax: 0.85, normalReviewMin: 0.80 }, {}),
    /Invalid confidence thresholds/,
  );
});

test('summarizes confidence distribution across extracted and manual fields', () => {
  const summary = summarizeConfidence([
    { confidence: 0.99, validationState: 'valid' },
    { confidence: 0.88, validationState: 'valid' },
    { confidence: 0.70, validationState: 'valid' },
    { confidence: 0.42, validationState: 'valid' },
    { confidence: null, validationState: 'valid' },
  ]);

  assert.equal(summary.totalFields, 5);
  assert.equal(summary.scoredFields, 4);
  assert.equal(summary.autoAcceptEligibleCount, 1);
  assert.equal(summary.normalReviewCount, 2); // 0.88 + manual field
  assert.equal(summary.flaggedCount, 1);
  assert.equal(summary.highRiskCount, 1);
  assert.equal(summary.unresolvedHighRiskCount, 1);
  assert.equal(summary.minConfidence, 0.42);
  assert.deepEqual(summary.thresholds, DEFAULT_CONFIDENCE_THRESHOLDS);
});
