import { describe, expect, it } from 'vitest';
import { nextPayoutWindow, payoutWindow, type PayoutCycle } from '../../../src/modules/ledger/payouts/calendar';

const zone = 'America/New_York';
const policy: PayoutCycle = {
  plan: 'basic', cadence: 'fortnightly', anchor: '2026-03-04',
  cutoffDaysBefore: 0, cutoffTime: '00:00', runTime: '09:00', minimumMinor: 1,
};

describe('market-local payout calendar', () => {
  it('uses a local anchor, an exclusive cutoff and wall times over the spring transition', () => {
    expect(payoutWindow(zone, policy, '2026-03-04')).toEqual({
      runDate: '2026-03-04', cutoffAt: new Date('2026-03-04T05:00Z'), runAt: new Date('2026-03-04T14:00Z'),
    });
    expect(nextPayoutWindow(zone, policy, new Date('2026-03-04T04:59:59.999Z')).runDate).toBe('2026-03-04');
    expect(nextPayoutWindow(zone, policy, new Date('2026-03-04T05:00Z'))).toEqual({
      runDate: '2026-03-18', cutoffAt: new Date('2026-03-18T04:00Z'), runAt: new Date('2026-03-18T13:00Z'),
    });
    expect(() => payoutWindow(zone, policy, '2026-03-11')).toThrow(/cycle/);
    expect(() => payoutWindow(zone, policy, '2026-02-18')).toThrow(/cycle/);
  });

  it('handles weekly cutoffs on a different local day and the extra hour at fall-back', () => {
    const weekly = { ...policy, plan: 'premium', cadence: 'weekly', cutoffDaysBefore: 1, cutoffTime: '18:30' } as const;
    expect(nextPayoutWindow(zone, weekly, new Date('2026-10-27T22:30Z'))).toEqual({
      runDate: '2026-11-04', cutoffAt: new Date('2026-11-03T23:30Z'), runAt: new Date('2026-11-04T14:00Z'),
    });
    expect(nextPayoutWindow(zone, weekly, new Date('2025-12-04T00:00Z')).runDate).toBe(policy.anchor);
  });

  it('leaves ambiguous policy choices and invalid input for review', () => {
    for (const [anchor, runTime] of [['2026-03-08', '02:30'], ['2026-11-01', '01:30']]) {
      expect(() => payoutWindow(zone, { ...policy, anchor, runTime }, anchor)).toThrow(/wall time/);
    }
    for (const patch of [
      { minimumMinor: -1 }, { minimumMinor: NaN }, { runTime: '00:00' }, { cutoffDaysBefore: 14 },
      { runTime: '24:00' }, { anchor: '2026-02-29' }, { cadence: 'monthly' },
    ]) expect(() => payoutWindow(zone, { ...policy, ...patch } as PayoutCycle, policy.anchor)).toThrow();
    expect(() => payoutWindow('Invalid/Zone', policy, policy.anchor)).toThrow();
  });
});
