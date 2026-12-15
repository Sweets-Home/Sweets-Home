import { expect, it, vi } from 'vitest';
import { createApiClient, FinancePayouts, fixturePayoutDesk, MakerPayouts, PayoutCycle, PayoutHold } from '../src';

const key = { idempotencyKey: 'synthetic-payout-command' };
const other = '00000000-0000-4000-8000-000000000999';
function setup(token: string | null = 'synthetic') {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const client = createApiClient({ baseUrl: 'https://example.test', getToken: () => token, fetchImpl: fetch });
  const reply = (body: unknown) => fetch.mockResolvedValueOnce(Response.json(body));
  return { fetch, client, reply };
}

it('binds both authenticated payout reads and independent review to their expected identities', async () => {
  const { maker, finance, target, hold } = fixturePayoutDesk();
  const { client, reply, fetch } = setup();
  const base = 'https://example.test/v1/ops/markets/' + target.marketId + '/makers/' + target.makerId + '/payouts';
  reply(maker);
  expect(await client.makerPayouts(target)).toEqual(maker);
  reply(finance);
  expect(await client.ops.payouts(target)).toEqual(finance);
  reply(hold);
  expect(await client.ops.payoutSafeguard(target, hold.holdId)).toEqual(hold);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(['https://example.test/v1/maker/payouts', base, base + '/safeguards/' + hold.holdId]);
  for (const [, init] of fetch.mock.calls) {
    expect(init?.method).toBe('GET');
    expect(new Headers(init?.headers).get('authorization')).toBe('Bearer synthetic');
  }
  for (const wrong of [{ marketId: other }, { makerId: other }]) {
    reply({ ...maker, ...wrong });
    await expect(client.makerPayouts(target)).rejects.toMatchObject({ code: 'response_identity_mismatch' });
    reply({ ...finance, ...wrong });
    await expect(client.ops.payouts(target)).rejects.toMatchObject({ code: 'response_identity_mismatch' });
  }
  reply(hold);
  await expect(client.ops.payoutSafeguard(target, other)).rejects.toMatchObject({ code: 'response_identity_mismatch' });
  reply(finance);
  await expect(client.makerPayouts(target)).rejects.toMatchObject({ code: 'invalid_response' });
  reply(maker);
  await expect(client.ops.payouts(target)).rejects.toMatchObject({ code: 'invalid_response' });
  await expect(setup(null).client.makerPayouts(target)).rejects.toMatchObject({ status: 401 });
});

it('uses exact commands, scoped URLs and keys, and rejects contradictory or unbound receipts', async () => {
  const { target, cycle, safeguard, release, hold, released } = fixturePayoutDesk();
  const { client, reply, fetch } = setup();
  const { ops } = client;
  const base = 'https://example.test/v1/ops/markets/' + target.marketId + '/makers/' + target.makerId + '/payouts';
  const created = { actionId: hold.holdId, holdId: hold.holdId };
  const configured = { actionId: other, version: cycle.version };
  reply(configured);
  expect(await ops.setPayoutCycle(target, cycle, key)).toEqual(configured);
  reply(created);
  expect(await ops.holdPayout(target, safeguard, key)).toEqual(created);
  reply(released);
  expect(await ops.releasePayout(target, hold.holdId, release, key)).toEqual(released);
  expect(fetch.mock.calls.map(([url, init]) => ({
    url, method: init?.method, body: JSON.parse(String(init?.body)), key: new Headers(init?.headers).get('idempotency-key'),
  }))).toEqual([
    { url: base + '/cycles', method: 'POST', body: cycle, key: key.idempotencyKey },
    { url: base + '/safeguards', method: 'POST', body: safeguard, key: key.idempotencyKey },
    { url: base + '/safeguards/' + hold.holdId + '/release', method: 'POST', body: release, key: key.idempotencyKey },
  ]);
  reply({ ...configured, version: 'other' });
  await expect(ops.setPayoutCycle(target, cycle, key)).rejects.toMatchObject({ code: 'response_identity_mismatch' });
  reply(released);
  await expect(ops.holdPayout(target, safeguard, key)).rejects.toMatchObject({ code: 'invalid_response' });
  reply(created);
  await expect(ops.releasePayout(target, hold.holdId, release, key)).rejects.toMatchObject({ code: 'invalid_response' });
  reply(released);
  await expect(ops.releasePayout(target, other, release, key)).rejects.toMatchObject({ code: 'response_identity_mismatch' });
});

it('validates schedule, policy, request shape and key before dispatch', async () => {
  const { target, cycle, safeguard, release, hold } = fixturePayoutDesk();
  const { client: { ops }, fetch } = setup();
  for (const bad of [{ cadence: 'weekly', cutoffDaysBefore: 7 }, { runTime: '00:00' }, { cutoffTime: '24:00' },
    { effectiveAt: 'last Tuesday' }, { anchor: '2026-02-29' }, { version: 'a/b' }, { minimumMinor: 1.5 }]) {
    expect(PayoutCycle.safeParse({ ...cycle, ...bad }).success).toBe(false);
  }
  const unsafe = { ...safeguard, grantId: other };
  for (const request of [
    ops.setPayoutCycle({ ...target, makerId: 'not-an-id' }, cycle, key),
    ops.holdPayout(target, unsafe, key), ops.holdPayout(target, { ...safeguard, reason: ' ' }, key),
    ops.releasePayout(target, hold.holdId, release, { idempotencyKey: 'short' }),
    ops.releasePayout(target, '../payouts', release, key),
  ]) await expect(request).rejects.toMatchObject({ status: 422 });
  expect(fetch).not.toHaveBeenCalled();
});

it('checks the held amount, schedule reason, available balance, and account-aware exclusions', () => {
  const { maker } = fixturePayoutDesk();
  const paid = maker.lines[0];
  const line = { ...paid, batchId: null, providerRef: null, state: 'available', reason: null, nextAction: 'await_run' };
  const available = { ...maker, scheduleReason: null, lines: [line], batches: [], adjustments: [], availableMinor: line.amountMinor };
  expect(MakerPayouts.parse(available)).toEqual(available);
  const adjustment = { adjustmentId: other, orderId: line.orderId, amountMinor: -840, reason: 'missing_item', batchId: null };
  const corrected = { ...available, adjustments: [adjustment], availableMinor: 840 };
  expect(MakerPayouts.parse(corrected)).toEqual(corrected);
  expect(MakerPayouts.safeParse({ ...corrected, availableMinor: 1680 }).success).toBe(false);
  expect(MakerPayouts.safeParse({ ...corrected, adjustments: [{ ...adjustment, amountMinor: 840 }], availableMinor: 2520 }).success).toBe(false);
  expect(MakerPayouts.safeParse({ ...corrected, adjustments: [{ ...adjustment, amountMinor: -1680 }], availableMinor: 0,
    scheduleReason: 'below_minimum' }).success).toBe(false);
  for (const bad of [{ availableMinor: 0 }, { availableMinor: line.amountMinor + 1 }, { nextRun: null },
    { lines: [line, line] }, { lines: [{ ...line, eligibleAt: null }] }, { scheduleReason: 'finance_review' }]) {
    expect(MakerPayouts.safeParse({ ...available, ...bad }).success).toBe(false);
  }
  for (const reason of ['reconciliation', 'no_proceeds', 'adjustment_review']) {
    const held = { ...available, availableMinor: 0, scheduleReason: 'below_minimum',
      lines: [{ ...line, state: 'held', reason, nextAction: 'finance_review' }] };
    expect(MakerPayouts.parse(held)).toEqual(held);
    expect(MakerPayouts.safeParse({ ...held, availableMinor: 1 }).success).toBe(false);
  }
});

it('rejects stale attempt references, inconsistent money, duplicate identities, invented arrivals and private evidence', () => {
  const { maker, finance } = fixturePayoutDesk();
  const batch = maker.batches[0];
  const [failed, paid] = batch.attempts;
  expect(MakerPayouts.parse(maker)).toEqual(maker);
  expect(FinancePayouts.parse(finance)).toEqual(finance);
  for (const change of [
    { netMinor: batch.netMinor + 1 }, { offsetMinor: 10 }, { providerRef: failed.providerRef }, { nextAction: 'verify_return' },
    { scheduledAt: '2001-01-01T00:00:00.000Z' }, { actualBankArrivalAt: batch.runAt }, { attempts: finance.batches[0].attempts },
    { attempts: [failed, { ...paid, replaces: null }] }, { attempts: [{ ...failed, balanceReturned: false }, paid] },
    { items: [{ ...batch.items[0], adjustmentId: other }] }, { items: [{ ...batch.items[0], orderId: other }] },
  ]) expect(MakerPayouts.safeParse({ ...maker, batches: [{ ...batch, ...change }] }).success).toBe(false);
  const line = maker.lines[0];
  for (const bad of [{ batches: [] }, { lines: [{ ...line, batchId: other }] }, { lines: [{ ...line, state: 'sent' }] },
    { lines: [{ ...line, amountMinor: 99999 }] }, { lines: [{ ...line, evidenceRef: other }] }]) {
    expect(MakerPayouts.safeParse({ ...maker, ...bad }).success).toBe(false);
  }
  expect(FinancePayouts.safeParse({ ...finance, batches: maker.batches }).success).toBe(false);
  const attempts = finance.batches[0].attempts;
  expect(FinancePayouts.safeParse({ ...finance, batches: [{
    ...finance.batches[0], attempts: [{ ...attempts[0], returnRef: null }, attempts[1]],
  }] }).success).toBe(false);
});

it('checks independent review identity and complete release fields', () => {
  const { finance, hold } = fixturePayoutDesk();
  expect(PayoutHold.parse(hold)).toEqual(hold);
  for (const patch of [{ reviewAt: hold.createdAt }, { reviewedBy: other }, { releasedAt: hold.createdAt },
    { reviewedBy: hold.raisedBy, releasedAt: hold.createdAt, reviewReason: 'Reviewed' }]) {
    expect(PayoutHold.safeParse({ ...hold, ...patch }).success).toBe(false);
  }
  expect(FinancePayouts.safeParse({ ...finance, safeguards: [{ ...hold, payableId: other }] }).success).toBe(false);
});
