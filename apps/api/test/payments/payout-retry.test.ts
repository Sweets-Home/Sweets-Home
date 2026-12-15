import { describe, expect, it } from 'vitest';
import { replayPayout, type PayoutEvent } from '../../src/modules/ledger/payout-retry';

const allocation = { allocationId: 'a1', currency: 'USD', amountMinor: 4160 };
const original = { ...allocation, attemptId: 'po1' };
const next = { ...allocation, attemptId: 'po2' };
const send = { ...original, kind: 'sent', id: 's1', actor: 'worker', destination: 'bank1', replaces: null } as const;
const failed = { ...original, kind: 'failed', id: 'f', actor: 'provider' } as const;
const returned = { ...original, kind: 'returned', id: 'r', actor: 'provider', balanceRef: 'txn1' } as const;
const verified = { ...original, kind: 'destinationVerified', id: 'd', actor: 'provider', destination: 'bank2' } as const;
const retry = { ...next, kind: 'sent', id: 's2', actor: 'worker', destination: 'bank2', replaces: 'po1' } as const;
const paid = { ...next, kind: 'paid', id: 'p', actor: 'provider' } as const;
const held = { ...allocation, kind: 'held', id: 'h', actor: 'finance', holdId: 'risk' } as const;
const released = { ...held, kind: 'released', id: 'l' } as const;
const eligible = [send, failed, returned, verified];
const run = (...events: PayoutEvent[]) => replayPayout(allocation, events);

describe('Plan 04 F7 payout replay', () => {
  it('preserves the failed attempt, counts its return once and settles only the replacement', () => {
    const events = [...eligible, retry, paid];
    const result = run(...events, send, returned, retry, paid);
    expect(result.history).toEqual(events);
    expect(result.attempts).toEqual([
      { attemptId: 'po1', replaces: null, destination: 'bank1', status: 'failed', returnRef: 'txn1' },
      { attemptId: 'po2', replaces: 'po1', destination: 'bank2', status: 'paid', returnRef: null },
    ]);
    expect(result).toMatchObject({ settledBy: 'po2', availableMinor: 0, netOutflowMinor: 4160, retryAllowed: false });
    expect(() => run(...events, { ...retry, id: 's3', attemptId: 'po3', replaces: 'po2' })).toThrow();
  });

  it('requires failure and exact return in either order, then fresh provider verification', () => {
    for (const partial of [[send], [send, failed], [send, returned]]) {
      expect(run(...partial)).toMatchObject({ availableMinor: 0, retryAllowed: false });
      expect(() => run(...partial, retry)).toThrow();
      expect(() => run(...partial, verified)).toThrow();
    }
    expect(run(send, returned, failed)).toMatchObject({ availableMinor: 4160, retryAllowed: false, netOutflowMinor: 0 });
    expect(run(...eligible).retryAllowed).toBe(true);
    expect(() => run(send, failed, returned, retry)).toThrow();
  });

  it('keeps independent holds through the return and prevents reuse of a release', () => {
    const second = { ...held, id: 'h2', holdId: 'other' };
    const events = [send, held, second, failed, returned, verified, released];
    expect(run(...events)).toMatchObject({ availableMinor: 0, retryAllowed: false });
    expect(() => run(...events, retry)).toThrow();
    expect(() => run(...events, { ...released, id: 'l2' })).toThrow();
    expect(run(...events, { ...released, id: 'l3', holdId: 'other' }, retry, paid).settledBy).toBe('po2');
    expect(() => run(held, send)).toThrow();
  });

  it('refuses mismatches and conflicting or stale evidence', () => {
    for (const event of [
      { ...returned, amountMinor: 4159 }, { ...returned, currency: 'EUR' },
      { ...returned, allocationId: 'unrelated' }, { ...returned, balanceRef: '' },
      { ...returned, attemptId: 'other' }, { ...returned, id: 'f' },
    ]) expect(() => run(send, failed, event)).toThrow();
    for (const event of [
      { ...retry, replaces: null }, { ...retry, destination: 'unverified' },
      { ...retry, attemptId: 'po1' }, { ...paid, attemptId: 'po1' },
      { ...returned, id: 'r2', balanceRef: 'txn2' },
    ]) expect(() => run(...eligible, event)).toThrow();
    expect(() => run(...eligible, retry, { ...failed, id: 'late' })).toThrow();
    expect(() => run(...eligible, retry, { ...returned, id: 'r2', attemptId: 'po2' })).toThrow();
    expect(() => run(send, returned, { ...paid, attemptId: 'po1' })).toThrow();
    expect(() => run(...eligible, retry, paid, { ...failed, id: 'f2', attemptId: 'po2' })).toThrow();
  });

  it('rejects malformed values before replay and keeps repeated failures linked', () => {
    for (const amountMinor of [0, -1, 1.2, NaN, Number.MAX_SAFE_INTEGER + 1]) {
      expect(() => replayPayout({ ...allocation, amountMinor }, [])).toThrow();
    }
    const second = [...eligible, retry, { ...failed, id: 'f2', attemptId: 'po2' },
      { ...returned, id: 'r2', attemptId: 'po2', balanceRef: 'txn2' }];
    expect(run(...second)).toMatchObject({ retryAllowed: false, availableMinor: 4160 });
    expect(() => run(...second, { ...retry, id: 's3', attemptId: 'po3', replaces: 'po2' })).toThrow();
  });
});
