import { applyBps, type Minor } from './money';

/** DL-46 and DL-48. Keep this version with each decision, separately from the count policy. */
export const MAKER_RATE_SCHEDULE_VERSION = '2026-12-17-v1';
export type MakerPlan = 'basic' | 'premium';

const marketplace: Record<MakerPlan, readonly number[]> = {
  basic: [1600, 1500, 1400],
  premium: [1600, 1400, 1200],
};

function checkPlan(plan: MakerPlan): void {
  if (plan !== 'basic' && plan !== 'premium') throw new RangeError('an explicit maker plan is required');
}

/** The caller supplies the historical policy and the count for its qualifying week. */
export function marketplaceBps(plan: MakerPlan, count: number, thresholds: readonly [number, number]): number {
  checkPlan(plan);
  const [first, second] = thresholds;
  if (thresholds.length !== 2 || !Number.isSafeInteger(first) || !Number.isSafeInteger(second) || first <= 0 || second <= first) {
    throw new RangeError('two strictly increasing positive thresholds are required');
  }
  if (!Number.isSafeInteger(count) || count < 0) throw new RangeError('invalid qualifying count');
  return marketplace[plan][count < first ? 0 : count < second ? 1 : 2];
}

// Basic carryover and same-week Premium can overlap across a plan change. Null means
// explicitly ineligible. P05-09 determines which benefits cover this particular sale.
type EligibleRates = Record<MakerPlan, number | null>;
type RateInput = { plan: MakerPlan; productMinor: Minor } & (
  | { pair: true; year: number }
  | { pair: false; eligibleMarketplaceBps: EligibleRates }
);

function eligibleRate(plan: MakerPlan, bps: number | null): number {
  if (bps === null) return marketplace[plan][0];
  if (!marketplace[plan].includes(bps)) throw new RangeError('invalid marketplace rate for plan');
  return bps;
}

/** One seller order. productMinor is priceSellerOrder's discounted netProductMinor. */
export function rateFor(input: RateInput) {
  checkPlan(input.plan);
  if (input.pair === true) {
    if (!Number.isSafeInteger(input.year) || input.year < 1) throw new RangeError('invalid acquisition year');
    const bps = input.year === 1 || input.plan === 'premium' ? 800 : 1000;
    return { source: 'acquired' as const, bps, commissionMinor: applyBps(input.productMinor, bps) };
  }
  if (input.pair !== false || !input.eligibleMarketplaceBps) throw new RangeError('marketplace eligibility is required');
  const { basic, premium } = input.eligibleMarketplaceBps;
  const bps = Math.min(eligibleRate('basic', basic), eligibleRate('premium', premium));
  return { source: 'marketplace' as const, bps, commissionMinor: applyBps(input.productMinor, bps) };
}
