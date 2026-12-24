// Values cite docs/decision-log.md. Change a value only together with its decision-log row.
export const ORDER_POLICY = {
  bufferMs: 5 * 60_000, // DL-01
  readyManualResponseMs: 30 * 60_000, // DL-02
  serviceFeeBps: 600, // DL-08
  marketplaceCommissionBps: 1600, // DL-08
  pricingPolicyVersion: 'sandbox-2026-11-pricing-v1',
  maxQuantityPerLine: 20,
  offerValidityMs: 15 * 60_000, // DL-33: a previewed offer can be accepted for 15 minutes
  inlineAdmissionMs: 2_000, // DL-40: the checkout POST waits at most this long, then answers 202 and finishes in the background
  admitBackstopMs: 30_000, // DL-40: the checkout.admit job runs this long after registration, and again while a maker is pending
  admissionConcurrency: 4,
  admitGiveUpMs: 30 * 60_000,
  admitMaxRetryMs: 5 * 60_000,
  admitMaxAttempts: 64,
  admitLockTimeoutMs: 10_000, // DL-40: an admission that waits longer for a lock is left pending for the backstop
  duplicateWindowMs: 30 * 60_000, // DL-31: an identical basket within this window triggers the warning
} as const;

export const PAYMENT_POLICY = {
  retryWindowMs: 5 * 60_000, // DL-03
  maxRetries: 1, // DL-04
  reconcileMaxAttempts: 20, // DL-05
  reconcileFirstDelayMs: 30_000,
} as const;

/** The extra payment of an agreed change to a paid order (P03-07). */
export const REVISION_PAYMENT_POLICY = {
  windowMs: 5 * 60_000, // DL-50, from the last approval; to be confirmed at the P03-07 sign-off
  maxRetries: 1, // DL-50
  reviewAfterMs: 15 * 60_000, // DL-51
} as const;

/** The smallest payment the bank accepts, by currency (docs.stripe.com/currencies, read 2026-12-24). A market in another currency needs its own line. */
const MINIMUM_CHARGE_MINOR: Readonly<Record<string, number>> = { USD: 50 };
export const minimumChargeMinor = (currency: string): number => MINIMUM_CHARGE_MINOR[currency] ?? 0;

export const HANDOFF_POLICY = { codeMaxFailures: 5, codeLockMs: 15 * 60_000 } as const; // DL-11
export const PAYABLE_POLICY = { eligibilityMs: 48 * 3600_000 } as const; // DL-10
