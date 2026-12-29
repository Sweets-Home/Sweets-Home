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

function tierPreview() {
  const { maker, finance, target } = fixturePayoutDesk();
  const paid = maker.lines[0];
  const available = { ...paid, batchId: null, providerRef: null, state: 'available', nextAction: 'await_run',
    payableId: '00000000-0000-4000-8000-000000000971', orderId: '00000000-0000-4000-8000-000000000972', amountMinor: 4200 };
  const tier = { adjustmentId: other, orderId: paid.orderId, reason: 'tier_correction',
    amountMinor: -200, batchId: null, includedInPreview: true };
  const preview = { lines: [paid, available], adjustments: [tier], availableMinor: 4000, scheduleReason: null };
  return { paid, available, tier, target, maker: { ...maker, ...preview }, finance: { ...finance, ...preview } };
}

it('binds a paid sale tier debit to a funded preview for maker and Finance', async () => {
  const { maker, finance, target } = tierPreview();
  const { client, reply } = setup();
  reply(maker);
  expect(await client.makerPayouts(target)).toEqual(maker);
  reply(finance);
  expect(await client.ops.payouts(target)).toEqual(finance);
  reply({ ...maker, marketId: other });
  await expect(client.makerPayouts(target)).rejects.toMatchObject({ code: 'response_identity_mismatch' });
  reply({ ...finance, makerId: other });
  await expect(client.ops.payouts(target)).rejects.toMatchObject({ code: 'response_identity_mismatch' });
});

it('adds signed tier adjustments and missing item debits exactly once, including below the minimum', () => {
  const { maker, available, tier } = tierPreview();
  const credit = { ...tier, adjustmentId: '00000000-0000-4000-8000-000000000973', orderId: available.orderId, amountMinor: 120 };
  const missing = { adjustmentId: '00000000-0000-4000-8000-000000000974', orderId: available.orderId,
    amountMinor: -840, reason: 'missing_item', batchId: null };
  const combined = { ...maker, adjustments: [credit, missing, tier], availableMinor: 3280 };
  expect(MakerPayouts.parse(combined)).toEqual(combined);
  const below = { ...combined, cycle: { ...maker.cycle, minimumMinor: 3300 }, scheduleReason: 'below_minimum' };
  expect(MakerPayouts.parse(below)).toEqual(below);
  for (const wrong of [0, 3160, 3279, 3281, 3480, 4120]) {
    expect(MakerPayouts.safeParse({ ...combined, availableMinor: wrong }).success).toBe(false);
  }
  for (const amountMinor of [-4200, -4201]) {
    const invalid = { ...maker, availableMinor: 0, scheduleReason: 'below_minimum', adjustments: [{ ...tier, amountMinor }] };
    expect(MakerPayouts.safeParse(invalid).success).toBe(false);
    expect(MakerPayouts.safeParse({ ...invalid, adjustments: [{ ...tier, orderId: available.orderId, amountMinor }] }).success).toBe(false);
  }
});

it('requires a scoped, nonzero tier correction and reserves the preview flag for that reason only', () => {
  const { maker, finance, tier } = tierPreview();
  const { includedInPreview, ...missingFlag } = tier;
  expect(includedInPreview).toBe(true);
  for (const a of [missingFlag, { ...tier, includedInPreview: null }, { ...tier, includedInPreview: 'true' },
    { ...tier, amountMinor: 0, includedInPreview: false }, { ...tier, amountMinor: 1.5 },
    { ...tier, orderId: null }, { ...tier, orderId: other }, { ...tier, orderId: other, includedInPreview: false },
    { ...tier, evidenceRef: other }, { ...tier, reason: 'missing_item', includedInPreview: false },
    { ...tier, reason: 'processor_cost_correction', includedInPreview: false }]) {
    for (const availableMinor of [4000, 4200]) {
      const patch = { adjustments: [a], availableMinor };
      expect(MakerPayouts.safeParse({ ...maker, ...patch }).success).toBe(false);
      expect(FinancePayouts.safeParse({ ...finance, ...patch }).success).toBe(false);
    }
  }
  expect(MakerPayouts.safeParse({ ...maker, adjustments: [tier, tier], availableMinor: 3800 }).success).toBe(false);
  expect(MakerPayouts.safeParse({ ...maker, adjustments: [{ ...tier, includedInPreview: false }] }).success).toBe(false);
});

it('excludes tier history when a run has no funder, is under review or has no schedule', () => {
  const { maker, tier, paid, available } = tierPreview();
  const deferred = { ...tier, includedInPreview: false };
  const unpaid = { ...maker, lines: [paid], adjustments: [deferred], availableMinor: 0, scheduleReason: 'below_minimum' };
  const review = { ...maker, lines: [paid, { ...available, nextAction: 'finance_review' }], adjustments: [deferred],
    scheduleReason: 'finance_review', availableMinor: 0 };
  const unscheduled = { ...unpaid, cycle: null, nextRun: null, scheduleReason: 'cycle_required' };
  for (const statement of [unpaid, review, unscheduled]) {
    expect(MakerPayouts.parse(statement)).toEqual(statement);
    expect(MakerPayouts.safeParse({ ...statement, adjustments: [tier] }).success).toBe(false);
  }
  expect(MakerPayouts.safeParse({ ...unpaid, adjustments: [{ ...tier, amountMinor: 200 }],
    scheduleReason: null, availableMinor: 200 }).success).toBe(false);
  const held = { ...available, payableId: '00000000-0000-4000-8000-000000000975',
    orderId: '00000000-0000-4000-8000-000000000976', state: 'held', reason: 'financial_hold', nextAction: 'review_hold' };
  const excluded = { ...maker, lines: [paid, available, held], availableMinor: 4200,
    adjustments: [{ ...deferred, orderId: held.orderId }] };
  expect(MakerPayouts.parse(excluded)).toEqual(excluded);
  expect(MakerPayouts.safeParse({ ...excluded, adjustments: [{ ...tier, orderId: held.orderId }], availableMinor: 4000 }).success).toBe(false);
  expect(MakerPayouts.safeParse({ ...maker, lines: [{ ...paid, reviewAt: paid.eligibleAt }, available] }).success).toBe(false);
});

it('reconciles a sealed tier correction with its own or a previously paid order and excludes it from the preview', () => {
  const { maker, paid, available, tier } = tierPreview();
  const status = { batchId: '00000000-0000-4000-8000-000000000977', state: 'scheduled', reason: null,
    nextAction: 'await_run', providerRef: null, expectedBankArrivalAt: null, actualBankArrivalAt: null };
  const scheduled = { ...available, ...status };
  for (const orderId of [paid.orderId, available.orderId]) {
    const correction = { ...tier, orderId, batchId: status.batchId, includedInPreview: false };
    const batch = { ...maker.nextRun, ...status, scheduledAt: maker.nextRun.cutoffAt, version: maker.cycle.version,
      attempts: [], netMinor: 4000, offsetMinor: 0, items: [
        { payableId: scheduled.payableId, adjustmentId: null, orderId: scheduled.orderId, amountMinor: 4200 },
        { payableId: null, adjustmentId: correction.adjustmentId, orderId, amountMinor: -200 },
      ] };
    const history = { ...maker, lines: [paid, scheduled], adjustments: [correction], batches: [...maker.batches, batch],
      scheduleReason: 'below_minimum', availableMinor: 0 };
    expect(MakerPayouts.parse(history)).toEqual(history);
    for (const change of [{ includedInPreview: true }, { batchId: null }, { amountMinor: -199 }]) {
      expect(MakerPayouts.safeParse({ ...history, adjustments: [{ ...correction, ...change }] }).success).toBe(false);
    }
  }
});

it('checks paid imports and refuses unsettled or contradictory carry evidence', () => {
  const { maker, tier, paid, available } = tierPreview();
  const imported = { ...paid, batchId: null };
  const carried = { ...maker, lines: [imported, available], batches: [] };
  expect(MakerPayouts.parse(carried)).toEqual(carried);
  for (const change of [{ providerRef: null }, { amountMinor: 0 }, { eligibleAt: null }]) {
    expect(MakerPayouts.safeParse({ ...carried, lines: [{ ...imported, ...change }, available] }).success).toBe(false);
  }

  const failed = maker.batches[0].attempts[0];
  const status = { providerRef: failed.providerRef, state: 'failed', reason: 'provider_failed', nextAction: 'verify_destination' };
  const failedSale = { ...maker, lines: [{ ...paid, ...status }, available],
    batches: [{ ...maker.batches[0], ...status, attempts: [failed] }] };
  expect(MakerPayouts.safeParse(failedSale).success).toBe(false);
  const deferred = { ...failedSale, availableMinor: 4200, adjustments: [{ ...tier, includedInPreview: false }] };
  expect(MakerPayouts.parse(deferred)).toEqual(deferred);
});

const payoutSchemas = [['maker', MakerPayouts], ['finance', FinancePayouts]] as const;

function tierRun(view: 'maker' | 'finance') {
  const fixture = tierPreview();
  const statement = fixture[view];
  const { available, paid, tier } = fixture;
  const first = { ...available, amountMinor: 100 };
  const second = { ...available, amountMinor: 101, payableId: '00000000-0000-4000-8000-000000000983',
    orderId: '00000000-0000-4000-8000-000000000984' };
  function preview(amountMinor: number) {
    return { ...statement, lines: [paid, first, second], adjustments: [{ ...tier, amountMinor }],
      availableMinor: 201 + amountMinor };
  }
  function sealed(orderId: string, amountMinor: number, offsetMinor = 0) {
    const status = { batchId: '00000000-0000-4000-8000-000000000977', state: 'scheduled', reason: null,
      nextAction: 'await_run', providerRef: null, expectedBankArrivalAt: null, actualBankArrivalAt: null };
    const correction = { ...tier, orderId, batchId: status.batchId, amountMinor, includedInPreview: false };
    const items = [first, second].map(l => ({ orderId: l.orderId, payableId: l.payableId,
      adjustmentId: null, amountMinor: l.amountMinor }));
    const batch = { ...statement.nextRun, ...status, scheduledAt: statement.nextRun.cutoffAt, version: statement.cycle.version,
      attempts: [], netMinor: 201 + amountMinor - offsetMinor, offsetMinor,
      items: [...items, { payableId: null, adjustmentId: correction.adjustmentId, orderId, amountMinor }] };
    return { ...statement, lines: [paid, { ...first, ...status }, { ...second, ...status }], adjustments: [correction],
      batches: [...statement.batches, batch], scheduleReason: 'below_minimum', availableMinor: 0 };
  }
  return { paid, first, preview, sealed };
}

it.each(payoutSchemas)('%s preview reserves at least one cent per available payable after a carried debit', (view, schema) => {
  const { preview } = tierRun(view);
  expect(schema.parse(preview(-199))).toEqual(preview(-199));
  expect(schema.safeParse(preview(-200)).success).toBe(false);
});

it.each(payoutSchemas)('%s tier batch reserves one cent per payable before applying offsets', (view, schema) => {
  const { paid, sealed } = tierRun(view);
  const valid = sealed(paid.orderId, -199, 1);
  expect(schema.parse(valid)).toEqual(valid);
  expect(schema.safeParse(sealed(paid.orderId, -200)).success).toBe(false);
});

it.each(payoutSchemas)('%s tier batch rejects nonpositive proceeds hidden by a second funded order', (view, schema) => {
  const { first, sealed } = tierRun(view);
  const valid = sealed(first.orderId, -99);
  expect(schema.parse(valid)).toEqual(valid);
  for (const debit of [-100, -200]) expect(schema.safeParse(sealed(first.orderId, debit)).success).toBe(false);
});

it.each(payoutSchemas)('%s requires a paid carry source to be eligible strictly before the target cutoff', (view, schema) => {
  const { paid, preview, sealed } = tierRun(view);
  for (const statement of [preview(-199), sealed(paid.orderId, -199)]) {
    const cutoff = Date.parse(statement.nextRun.cutoffAt);
    const imported = (delta: number) => ({ ...statement, batches: statement.batches.slice(1),
      lines: [{ ...paid, batchId: null, eligibleAt: new Date(cutoff + delta).toISOString() }, ...statement.lines.slice(1)] });
    expect(schema.parse(imported(-1))).toEqual(imported(-1));
    for (const delta of [0, 1]) expect(schema.safeParse(imported(delta)).success).toBe(false);
  }
});

const oid = (n: number) => '00000000-0000-4000-8000-000000000' + n;
/** The fixture's paid sale, one sale that can be paid out now, and the difference of an agreed price change on either. */
function changeRun(view: 'maker' | 'finance') {
  const fixture = tierPreview();
  const { paid, available, tier } = fixture;
  const change = { ...tier, reason: 'order_change', orderId: available.orderId, amountMinor: 238 };
  const show = (adjustments: object[], availableMinor: number, patch: object = {}) =>
    ({ ...fixture[view], adjustments, availableMinor, ...patch });
  const status = { batchId: oid(977), state: 'scheduled', reason: null, nextAction: 'await_run', providerRef: null,
    expectedBankArrivalAt: null, actualBankArrivalAt: null };
  function sealed(orderId: string, amountMinor: number) {
    const { nextRun, cycle, batches } = fixture[view];
    const batch = { ...nextRun, ...status, scheduledAt: nextRun.cutoffAt, version: cycle.version, attempts: [],
      netMinor: 4200 + amountMinor, offsetMinor: 0, items: [
        { payableId: available.payableId, adjustmentId: null, orderId: available.orderId, amountMinor: 4200 },
        { payableId: null, adjustmentId: change.adjustmentId, orderId, amountMinor }] };
    return show([{ ...change, orderId, amountMinor, batchId: status.batchId, includedInPreview: false }], 0,
      { lines: [paid, { ...available, ...status }], batches: [...batches, batch], scheduleReason: 'below_minimum' });
  }
  return { paid, available, tier, change, show, sealed };
}

it.each(payoutSchemas)('%s adds a price change of either sign to its own sale or to a later payout, and refuses a wrong total', (view, schema) => {
  const { paid, available, change, show } = changeRun(view);
  for (const { orderId } of [available, paid]) {
    for (const amountMinor of [238, -238]) {
      const adjustments = [{ ...change, orderId, amountMinor }];
      const valid = show(adjustments, 4200 + amountMinor);
      expect(schema.parse(valid)).toEqual(valid);
      for (const wrong of [0, 4200, 4200 - amountMinor, 4200 + amountMinor + 1]) {
        expect(schema.safeParse(show(adjustments, wrong)).success).toBe(false);
      }
    }
  }
  // A discount cannot take a sale, or the whole payout, down to nothing.
  for (const { orderId } of [available, paid]) {
    expect(schema.safeParse(show([{ ...change, orderId, amountMinor: -4200 }], 0, { scheduleReason: 'below_minimum' })).success).toBe(false);
  }
});

it.each(payoutSchemas)('%s adds a price change, a missing item and weekly bonuses exactly once', (view, schema) => {
  const { paid, available, tier, change, show } = changeRun(view);
  const adjustments = [change, { ...change, adjustmentId: oid(981), orderId: paid.orderId, amountMinor: -100 },
    { ...tier, adjustmentId: oid(982), orderId: available.orderId, amountMinor: 120 }, { ...tier, adjustmentId: oid(983) },
    { adjustmentId: oid(984), orderId: available.orderId, amountMinor: -840, reason: 'missing_item', batchId: null }];
  const valid = show(adjustments, 3418);
  expect(schema.parse(valid)).toEqual(valid);
  for (const wrong of [3180, 3298, 3417, 3419, 3518, 3618, 4258]) expect(schema.safeParse(show(adjustments, wrong)).success).toBe(false);
});

it.each(payoutSchemas)('%s ties a price change to a sale and an amount, and does not let one be left out unseen', (view, schema) => {
  const { paid, available, change, show } = changeRun(view);
  const { includedInPreview, ...unflagged } = change;
  expect(includedInPreview).toBe(true);
  for (const bad of [unflagged, { ...change, orderId: null }, { ...change, orderId: other }, { ...change, amountMinor: 0 },
    { ...change, amountMinor: 1.5 }, { ...change, includedInPreview: null }, { ...change, revisionId: other }]) {
    for (const total of [4200, 4438]) expect(schema.safeParse(show([bad], total)).success).toBe(false);
  }
  // Left out of the total without a Finance review: only a paid sale's increase can wait for a later run.
  const out = { ...change, includedInPreview: false };
  for (const [orderId, amountMinor, accepted] of [[available.orderId, 238, false], [available.orderId, -238, false],
    [paid.orderId, -238, false], [paid.orderId, 238, true]] as const) {
    expect(schema.safeParse(show([{ ...out, orderId, amountMinor }], 4200)).success).toBe(accepted);
  }
  const review = show([{ ...out, amountMinor: -238 }], 0, { scheduleReason: 'finance_review',
    lines: [paid, { ...available, nextAction: 'finance_review' }] });
  expect(schema.parse(review)).toEqual(review);
  // Nothing else to pay yet: the difference waits and is not a payout of its own.
  for (const amountMinor of [238, -238]) {
    const waiting = show([{ ...out, orderId: paid.orderId, amountMinor }], 0, { lines: [paid], scheduleReason: 'below_minimum' });
    expect(schema.parse(waiting)).toEqual(waiting);
  }
  expect(schema.safeParse(show([{ ...change, orderId: paid.orderId }], 238, { lines: [paid], scheduleReason: null })).success).toBe(false);
});

it.each(payoutSchemas)('%s lets a price change wait with a sale that is not ready, but not a debit on a reversed sale', (view, schema) => {
  const { paid, available, change, show } = changeRun(view);
  const waiting = { ...available, payableId: oid(985), orderId: oid(986) };
  const out = { ...change, orderId: waiting.orderId, amountMinor: -238, includedInPreview: false };
  for (const state of [{ state: 'pending', reason: 'not_earned', nextAction: 'await_eligibility' },
    { state: 'held', reason: 'reconciliation', nextAction: 'finance_review' }]) {
    const lines = [paid, available, { ...waiting, ...state }];
    expect(schema.safeParse(show([out], 4200, { lines })).success).toBe(true);
    expect(schema.safeParse(show([{ ...out, includedInPreview: true }], 3962, { lines })).success).toBe(false);
  }
  const lines = [paid, available, { ...waiting, amountMinor: 0, state: 'reversed', reason: 'order_reversed', nextAction: null }];
  expect(schema.safeParse(show([out], 4200, { lines })).success).toBe(false);
  expect(schema.safeParse(show([out], 0, { scheduleReason: 'finance_review',
    lines: [paid, { ...available, nextAction: 'finance_review' }, lines[2]] })).success).toBe(true);
});

it.each(payoutSchemas)('%s reconciles a sealed price change with its own sale or an earlier paid one', (view, schema) => {
  const { paid, available, sealed } = changeRun(view);
  for (const { orderId } of [paid, available]) {
    for (const amountMinor of [238, -238]) {
      const history = sealed(orderId, amountMinor);
      expect(schema.parse(history)).toEqual(history);
      for (const wrong of [{ includedInPreview: true }, { batchId: null }, { amountMinor: amountMinor + 1 }]) {
        expect(schema.safeParse({ ...history, adjustments: [{ ...history.adjustments[0], ...wrong }] }).success).toBe(false);
      }
    }
    expect(schema.safeParse(sealed(orderId, -4200)).success).toBe(false);
  }
});

it.each(payoutSchemas)('%s accepts a price change that is already in a payout, or has no schedule yet', (view, schema) => {
  const { paid, available, change, show, sealed } = changeRun(view);
  const history = sealed(paid.orderId, -238);
  const next = { ...history, lines: [...history.lines, { ...available, payableId: oid(987), orderId: oid(988) }],
    availableMinor: 4200, scheduleReason: null };
  expect(schema.parse(next)).toEqual(next);
  const reversed = { ...available, amountMinor: 0, state: 'reversed', reason: 'order_reversed', nextAction: null };
  const unscheduled = show([{ ...change, amountMinor: -238, includedInPreview: false }], 0,
    { lines: [paid, reversed], cycle: null, nextRun: null, scheduleReason: 'cycle_required' });
  expect(schema.parse(unscheduled)).toEqual(unscheduled);
});

function canceledChangeRun(view: 'maker' | 'finance') {
  const { paid, available, change, show } = changeRun(view);
  const canceled = { ...available, payableId: oid(985), orderId: oid(986), amountMinor: 0, eligibleAt: null,
    state: 'reversed', reason: 'order_reversed', nextAction: null };
  const price = { ...change, orderId: canceled.orderId, includedInPreview: false };
  const reversal = { adjustmentId: oid(987), orderId: canceled.orderId, amountMinor: -238,
    reason: 'order_change_reversed', batchId: null };
  const run = (adjustments: object[], availableMinor = 4200) => show(adjustments, availableMinor, { lines: [paid, available, canceled] });
  return { paid, available, canceled, price, reversal, run, show };
}

it.each(payoutSchemas)('%s keeps canceled price changes out of a later payout for another sale', (view, schema) => {
  const { paid, available, canceled, price, reversal, run, show } = canceledChangeRun(view);
  for (const sign of [1, -1]) {
    const first = { ...price, amountMinor: 238 * sign };
    const second = { ...price, adjustmentId: oid(988), amountMinor: -100 * sign };
    for (const adjustments of [[first, { ...reversal, amountMinor: -238 * sign }],
      [second, { ...reversal, amountMinor: -138 * sign }, first]]) {
      expect(schema.parse(run(adjustments))).toEqual(run(adjustments));
      for (const wrong of [3962, 4062, 4338, 4438]) expect(schema.safeParse(run(adjustments, wrong)).success).toBe(false);
      const unfunded = show(adjustments, 0, { lines: [paid, canceled], scheduleReason: 'below_minimum' });
      expect(schema.parse(unfunded)).toEqual(unfunded);
    }
  }
  const otherSale = { ...canceled, payableId: oid(989), orderId: oid(990) };
  const adjustments = [price, { ...price, orderId: otherSale.orderId, adjustmentId: oid(991), amountMinor: -138 },
    reversal, { ...reversal, orderId: otherSale.orderId, adjustmentId: oid(992), amountMinor: 138 }];
  const lines = [paid, available, canceled, otherSale];
  expect(schema.parse(show(adjustments, 4200, { lines }))).toEqual(show(adjustments, 4200, { lines }));
  const swapped = [price, adjustments[1], { ...reversal, orderId: otherSale.orderId }, { ...adjustments[3], orderId: canceled.orderId }];
  expect(schema.safeParse(show(swapped, 4200, { lines })).success).toBe(false);
});

it.each(payoutSchemas)('%s requires one exact, unallocated reversal of the same canceled order', (view, schema) => {
  const { paid, available, canceled, price, reversal, run } = canceledChangeRun(view);
  const discount = { ...price, adjustmentId: oid(988), amountMinor: -238 };
  for (const bad of [
    [price], [price, discount], [price, discount, { ...reversal, amountMinor: 0 }], [{ ...reversal, amountMinor: 238 }],
    [price, { ...reversal, amountMinor: -237 }], [price, { ...reversal, amountMinor: -239 }],
    [price, { ...reversal, amountMinor: -119 }, { ...reversal, adjustmentId: oid(989), amountMinor: -119 }],
    [price, { ...reversal, adjustmentId: price.adjustmentId }], [price, { ...reversal, adjustmentId: available.payableId }],
    [{ ...price, adjustmentId: canceled.payableId }, reversal], [price, { ...reversal, orderId: null }],
    [price, { ...reversal, orderId: oid(990) }], [price, { ...reversal, orderId: available.orderId }],
    [{ ...price, orderId: paid.orderId }, { ...reversal, orderId: paid.orderId }],
    [price, { ...reversal, includedInPreview: false }], [{ ...price, includedInPreview: true }, reversal],
    [price, { ...reversal, batchId: paid.batchId }], [{ ...price, batchId: paid.batchId }, reversal],
  ]) expect(schema.safeParse(run(bad)).success, JSON.stringify(bad)).toBe(false);
  const history = run([price, reversal]);
  const batch = history.batches[0];
  const item = { orderId: canceled.orderId, amountMinor: -238, payableId: null, adjustmentId: reversal.adjustmentId };
  expect(schema.safeParse({ ...history, adjustments: [price, { ...reversal, batchId: batch.batchId }],
    batches: [{ ...batch, items: [...batch.items, item], netMinor: batch.netMinor - 238 }] }).success).toBe(false);
});

it.each(payoutSchemas)('%s still requires review for real debits alongside a canceled change', (view, schema) => {
  const { paid, available, canceled, price, reversal, run, show } = canceledChangeRun(view);
  const fee = { ...reversal, adjustmentId: oid(988), amountMinor: -91, reason: 'unrecovered_processor_cost' };
  for (const debit of [fee, { ...fee, reason: 'processor_cost_correction' }, { ...fee, reason: 'missing_item' },
    { ...fee, reason: 'tier_correction', includedInPreview: false }, { ...fee, reason: 'unknown_debit' }]) {
    for (const total of [4109, 4200]) expect(schema.safeParse(run([price, reversal, debit], total)).success).toBe(false);
  }
  const adjustments = [price, reversal, fee];
  const review = show(adjustments, 0, { scheduleReason: 'finance_review',
    lines: [paid, { ...available, nextAction: 'finance_review' }, canceled] });
  const unscheduled = show(adjustments, 0, { lines: [paid, canceled], cycle: null, nextRun: null, scheduleReason: 'cycle_required' });
  for (const history of [review, unscheduled]) expect(schema.parse(history)).toEqual(history);
});
