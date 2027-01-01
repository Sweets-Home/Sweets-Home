import { expect, it, vi } from 'vitest';
import { createApiClient, FinancePayouts, fixturePayoutDesk, MakerPayouts, PayoutRunTarget } from '../../src';

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const { maker, target, hold } = fixturePayoutDesk();
const { timezone, currency, cycle, nextRun } = maker;
const canceled = { ...maker.lines[0], state: 'reversed', reason: 'order_reversed', amountMinor: 0,
  eligibleAt: null, providerRef: null, batchId: null };
const other = { ...canceled, orderId: id(951), payableId: id(952) };
const paid = { ...maker.lines[0], orderId: id(953), payableId: id(954), batchId: null };
const available = { ...paid, state: 'available', nextAction: 'await_run', providerRef: null };
const credit = { orderId: canceled.orderId, adjustmentId: id(955), reason: 'customer_late_cancel_retained',
  amountMinor: 1512, batchId: null, includedInPreview: true };
const retained = { ...credit, standalone: true };
const increase = { ...credit, adjustmentId: id(956), reason: 'order_change', amountMinor: 238 };
const discount = { ...increase, amountMinor: -238 };
const cost = { ...credit, orderId: other.orderId, adjustmentId: id(957), reason: 'unrecovered_processor_cost', amountMinor: -85 };
const second = { ...retained, orderId: other.orderId, adjustmentId: id(958) };
const waiting = { ...credit, includedInPreview: false };
const { includedInPreview: _, ...legacy } = credit;
const run = { runDate: cycle.anchor, cutoffAt: maker.batches[0].cutoffAt, runAt: maker.batches[0].runAt };
const batchId = id(959);

function preview(adjustments: object[], availableMinor: number, lines: object[] = [canceled]) {
  return { ...maker, nextRun: run, lines, adjustments, batches: [], availableMinor,
    scheduleReason: availableMinor > 0 ? null : 'below_minimum' };
}

type Position = Pick<typeof credit, 'adjustmentId' | 'orderId' | 'amountMinor' | 'batchId'>;
function history<T extends Position>(positions: T[], netMinor: number, lines: object[] = [canceled], offsetMinor = 0) {
  const adjustments = positions.map(({ batchId: _, ...a }) => ({ ...a, includedInPreview: false, batchId }));
  const items = adjustments.map(({ adjustmentId, orderId, amountMinor }) => ({ payableId: null, adjustmentId, orderId, amountMinor }));
  const batch = { ...run, batchId, version: cycle.version, scheduledAt: run.cutoffAt, state: 'scheduled',
    reason: null, nextAction: 'await_run', providerRef: null, expectedBankArrivalAt: null, actualBankArrivalAt: null,
    attempts: [], items, netMinor, offsetMinor };
  return { ...preview([], 0, lines), nextRun, adjustments, batches: [batch] };
}

function setup() {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const client = createApiClient({ baseUrl: 'https://example.test', getToken: () => 'synthetic', fetchImpl: fetch });
  const reply = (body: unknown) => fetch.mockResolvedValueOnce(Response.json(body));
  async function read(page: object, safeguards: object[] = []) {
    reply(page);
    expect(await client.makerPayouts(target)).toEqual(page);
    const finance = { ...page, safeguards };
    reply(finance);
    const parsed = await client.ops.payouts(target);
    expect(parsed).toEqual(finance);
    return parsed;
  }
  return { client, fetch, read, reply };
}

function reject(page: object) {
  expect(MakerPayouts.safeParse(page).success, JSON.stringify(page)).toBe(false);
  expect(FinancePayouts.safeParse({ ...page, safeguards: [] }).success, JSON.stringify(page)).toBe(false);
}

it.each([
  ['unchanged', [retained], [canceled], 1512],
  ['increased', [retained, increase], [canceled], 1750],
  ['discounted', [discount, retained], [canceled], 1274],
  ['discounted with a separate cost', [cost, discount, retained], [canceled, other], 1189],
  ['two independent credits', [second, retained], [other, canceled], 3024],
] as const)('reads %s retained earnings in both clients before scheduling and on replay', async (_, entries, lines, netMinor) => {
  const { client, fetch, read, reply } = setup();
  const page = await read(preview([...entries], netMinor, [...lines]));
  const reviewed = PayoutRunTarget.parse({ ...target, timezone, currency, ...page.nextRun, netMinor: page.availableMinor });
  const receipt = { ...target, ...run, batchId, scheduledAt: run.cutoffAt, currency, netMinor, state: 'scheduled' };
  const key = { idempotencyKey: 'synthetic-retained' };
  for (let attempt = 0; attempt < 2; attempt++) {
    reply(receipt);
    expect(await client.ops.schedulePayoutRun(reviewed, key)).toEqual(receipt);
    const [, init] = fetch.mock.calls.at(-1)!;
    expect(new Headers(init?.headers).get('idempotency-key')).toBe(key.idempotencyKey);
    expect(JSON.parse(String(init?.body))).toEqual({ makerId: target.makerId, action: 'schedule', runDate: run.runDate });
    const reserved = history([...entries], netMinor, [...lines]);
    await read(reserved);
    await read(reserved, [fixturePayoutDesk().finance.safeguards[0]]);
  }
  reply({ ...receipt, netMinor: netMinor + 1 });
  await expect(client.ops.schedulePayoutRun(reviewed, key)).rejects.toMatchObject({ code: 'response_identity_mismatch' });
});

async function rejectInBothClients(...pages: object[]) {
  const { client, reply } = setup();
  for (const page of pages) {
    reply(page);
    reply({ ...page, safeguards: [] });
    const results = await Promise.allSettled([client.makerPayouts(target), client.ops.payouts(target)]);
    expect.soft(results).toMatchObject([
      { status: 'rejected', reason: { code: 'invalid_response' } },
      { status: 'rejected', reason: { code: 'invalid_response' } },
    ]);
  }
}

it.each([
  ['early run', { runAt: '2026-12-16T11:00:00.000Z' }],
  ['wrong cutoff', { cutoffAt: '2026-12-16T04:00:00.000Z' }],
  ['off cadence', { runDate: '2026-12-17', cutoffAt: '2026-12-17T05:00:00.000Z', runAt: '2026-12-17T14:00:00.000Z' }],
  ['before anchor', { runDate: '2026-12-02', cutoffAt: '2026-12-02T05:00:00.000Z', runAt: '2026-12-02T14:00:00.000Z' }],
  ['late cutoff', { cutoffAt: '2026-12-16T05:00:59.000Z' }],
  ['fractional cutoff', { cutoffAt: '2026-12-16T05:00:00.001Z' }],
  ['late run', { runAt: '2026-12-16T14:00:01.000Z' }],
  ['fractional run', { runAt: '2026-12-16T14:00:00.001Z' }],
  ['submillisecond drift', { runAt: '2026-12-16T14:00:00.0001Z' }],
] as const)('rejects %s in a retained preview and scheduled batch in both clients', async (_, patch) => {
  const window = { ...run, ...patch };
  const entries = [retained, discount, cost];
  const lines = [canceled, other];
  const page = history(entries, 1189, lines);
  const batch = { ...page.batches[0], ...window, scheduledAt: window.cutoffAt };
  await rejectInBothClients({ ...preview(entries, 1189, lines), nextRun: window }, { ...page, batches: [batch] });
});

it.each([
  ['2027-11-07', '01:30', '05:30'],
  ['2027-11-07', '01:30', '06:30'],
  ['2027-03-14', '02:30', '07:30'],
] as const)('rejects ambiguous or missing New York times on %s at %s (%s UTC)', async (runDate, local, utc) => {
  const page = history([retained], 1512);
  const at = runDate + 'T' + utc + ':00.000Z';
  for (const isCutoff of [true, false]) {
    const rule = { ...cycle, anchor: runDate, cutoffTime: isCutoff ? local : '00:00', runTime: isCutoff ? '09:00' : local };
    const cutoffAt = isCutoff ? at : runDate + (runDate === '2027-11-07' ? 'T04:00:00.000Z' : 'T05:00:00.000Z');
    const runAt = isCutoff ? runDate + (runDate === '2027-11-07' ? 'T14:00:00.000Z' : 'T13:00:00.000Z') : at;
    const window = { runDate, cutoffAt, runAt };
    const batch = { ...page.batches[0], ...window, scheduledAt: cutoffAt };
    await rejectInBothClients({ ...preview([retained], 1512), cycle: rule, nextRun: window },
      { ...page, cycle: rule, batches: [batch], nextRun: null, scheduleReason: 'cycle_review' });
  }
});

it('resolves cutoff and run separately across a weekly daylight saving transition', async () => {
  const { read } = setup();
  const rule = { ...cycle, anchor: '2027-03-07', cadence: 'weekly', cutoffDaysBefore: 1 };
  const window = { runDate: '2027-03-14', cutoffAt: '2027-03-13T05:00:00.000Z', runAt: '2027-03-14T13:00:00.000Z' };
  await read({ ...preview([retained], 1512), cycle: rule, nextRun: window });
  const page = history([retained], 1512);
  const batch = { ...page.batches[0], ...window, scheduledAt: window.runAt };
  await read({ ...page, cycle: rule, batches: [batch],
    nextRun: { runDate: '2027-03-21', cutoffAt: '2027-03-20T04:00:00.000Z', runAt: '2027-03-21T13:00:00.000Z' } });
});

it('binds the version at reservation and keeps a prior batch through a later plan change', async () => {
  const { read } = setup();
  const page = history([retained], 1512);
  const [batch] = page.batches;
  const replacement = { ...cycle, version: 'new', anchor: nextRun.runDate, effectiveAt: '2026-12-16T06:00:00.000Z',
    minimumMinor: 2000, cadence: 'weekly' };
  // A transition after reservation can precede dispatch. The new minimum and anchor are prospective.
  await read({ ...page, cycle: replacement });
  reject({ ...page, cycle: { ...replacement, effectiveAt: '2026-12-15T05:00:00.000Z' } });
  reject({ ...page, cycle: { ...cycle, effectiveAt: '2026-12-16T05:00:00.001Z' } });
  reject({ ...page, nextCycle: { ...replacement, effectiveAt: '2027-01-01T00:00:00.000Z' },
    batches: [{ ...batch, version: replacement.version }] });
});

it('rejects a preview that expired before a displayed reservation', async () => {
  const page = history([retained], 1512, [canceled, other]);
  const batch = { ...page.batches[0], ...nextRun, scheduledAt: nextRun.cutoffAt };
  const expired = { ...page, batches: [batch], nextRun: run };
  const sale = { ...available, batchId, state: 'scheduled' };
  const payable = { orderId: sale.orderId, payableId: sale.payableId, adjustmentId: null, amountMinor: sale.amountMinor };
  await rejectInBothClients(
    { ...expired, adjustments: [...page.adjustments, second], availableMinor: 1512, scheduleReason: null },
    expired,
    { ...preview([retained], 1512, [canceled, sale]), batches: [{ ...batch, items: [payable], netMinor: sale.amountMinor }] },
  );
});

it.each([
  ['sent', 'awaiting_confirmation', 'verify_provider_status'],
  ['failed', 'provider_failed', 'verify_return'],
  ['paid', null, null],
] as const)('bounds a %s batch by the preview expiry and the next cycle in both readers', async (state, reason, nextAction) => {
  const { client, read, reply } = setup();
  const attempt = { ...maker.batches[0].attempts[1], status: state, replaces: null };
  const status = { state, reason, nextAction, providerRef: attempt.providerRef };
  async function checkAttempt<T extends { batches: object[] }>(page: T, valid: boolean) {
    const batch = { ...page.batches[0], ...status };
    const makerPage = { ...page, batches: [{ ...batch, attempts: [attempt] }] };
    const financePage = { ...page, safeguards: [], batches: [{ ...batch, attempts: [{ ...attempt, returnRef: null }] }] };
    reply(makerPage);
    reply(financePage);
    const results = await Promise.allSettled([client.makerPayouts(target), client.ops.payouts(target)]);
    expect.soft(results).toMatchObject(valid ? [
      { status: 'fulfilled', value: makerPage }, { status: 'fulfilled', value: financePage },
    ] : [
      { status: 'rejected', reason: { code: 'invalid_response' } },
      { status: 'rejected', reason: { code: 'invalid_response' } },
    ]);
  }

  // Reserved December 17 under a retired cycle, but dispatch cannot start until December 30.
  const page = history([retained], 1512);
  const cutoffAt = '2026-12-17T05:00:00.000Z';
  const prior = { ...page.batches[0], ...nextRun, cutoffAt, scheduledAt: cutoffAt };
  const current = { ...cycle, version: 'weekly-v2', cadence: 'weekly', anchor: '2026-12-23', effectiveAt: '2026-12-22T05:00:00.000Z' };
  const earlier = { runDate: current.anchor, cutoffAt: '2026-12-23T05:00:00.000Z', runAt: '2026-12-23T14:00:00.000Z' };
  const overlap = { ...page, cycle: current, batches: [prior], nextRun: earlier };
  await read(overlap);
  await checkAttempt(overlap, false);
  await checkAttempt({ ...overlap, nextRun }, true); // Preview expiry is inclusive.

  // The same limit applies to an earned sale displayed beside a standalone preview.
  const sale = { ...paid, ...status, batchId };
  const item = { orderId: sale.orderId, payableId: sale.payableId, adjustmentId: null, amountMinor: sale.amountMinor };
  const mixed = { ...preview([retained], 1512, [canceled, sale]), cycle: current, nextRun: earlier,
    batches: [{ ...prior, items: [item], netMinor: sale.amountMinor }] };
  await checkAttempt(mixed, false);
  await checkAttempt({ ...mixed, nextRun: { runDate: '2027-01-06', cutoffAt: '2027-01-06T05:00:00.000Z',
    runAt: '2027-01-06T14:00:00.000Z' } }, true);

  // No preview is displayed during a transition. The next cycle must still be in the future.
  const transition = { ...page, nextRun: null, scheduleReason: 'cycle_transition',
    nextCycle: { ...current, effectiveAt: '2026-12-16T06:00:00.000Z' } };
  await read(transition);
  await checkAttempt(transition, false);
  await checkAttempt({ ...transition, nextCycle: { ...current, effectiveAt: run.runAt } }, false);
  await checkAttempt({ ...transition, nextCycle: { ...current, effectiveAt: '2026-12-16T14:00:00.001Z' } }, true);
});

it('checks the first cutoff even when only a later window is visible', async () => {
  const late = { ...cycle, effectiveAt: '2026-12-17T05:00:00.000Z' };
  const page = history([retained], 1512);
  const batch = { ...page.batches[0], ...nextRun, scheduledAt: nextRun.cutoffAt };
  await rejectInBothClients(
    { ...preview([retained], 1512), cycle: late, nextRun },
    { ...page, cycle: late, batches: [batch], nextRun: null, scheduleReason: 'cycle_review' },
    { ...preview([retained], 1512), nextCycle: { ...late, version: 'next' } },
  );
});

it('uses the local cutoff day of the anchor for both visible versions', async () => {
  const { read } = setup();
  const rule = { ...cycle, cutoffDaysBefore: 1, effectiveAt: '2026-12-15T05:00:00.000Z' };
  const later = { ...preview([retained], 1512), cycle: rule,
    nextRun: { ...nextRun, cutoffAt: '2026-12-29T05:00:00.000Z' } };
  const upcoming = { ...rule, version: 'next', anchor: nextRun.runDate, effectiveAt: later.nextRun.cutoffAt };
  const earlier = { ...preview([retained], 1512), nextCycle: upcoming };
  await read(later);
  await read(earlier);
  await rejectInBothClients(
    { ...later, cycle: { ...rule, effectiveAt: '2026-12-15T05:00:00.001Z' } },
    { ...earlier, nextCycle: { ...upcoming, effectiveAt: '2026-12-29T05:00:00.000001Z' } },
  );
});

it('preserves exact boundaries but rejects one microsecond beyond cutoff or run', async () => {
  const { read } = setup();
  const page = history([retained], 1512);
  const exact = { ...cycle, effectiveAt: '2026-12-16T05:00:00.000000Z' };
  const late = { ...cycle, effectiveAt: '2026-12-16T05:00:00.000001Z' };
  const batch = { ...page.batches[0], scheduledAt: '2026-12-16T14:00:00.000000Z' };
  await read({ ...page, cycle: exact, batches: [batch] });
  await rejectInBothClients(
    { ...preview([retained], 1512), cycle: late },
    { ...page, cycle: late },
    { ...page, batches: [{ ...batch, scheduledAt: '2026-12-16T14:00:00.000001Z' }] },
  );
});

it('prevents two distinct batches or new retained proceeds claiming one date', () => {
  const page = history([retained], 1512, [canceled, other]);
  const another = history([second], 1512, [other]);
  const otherBatchId = id(966);
  reject({ ...page, adjustments: [...page.adjustments, { ...another.adjustments[0], batchId: otherBatchId }],
    batches: [...page.batches, { ...another.batches[0], batchId: otherBatchId }] });
  reject({ ...page, nextRun: run });
  reject({ ...page, nextRun: run, adjustments: [...page.adjustments, second], availableMinor: 1512, scheduleReason: null });
});

it('keeps a sealed date visible after a shorter cycle starts but refuses a standalone preview for it', async () => {
  const { read } = setup();
  const earlier = history([retained], 1512);
  const cutoffAt = '2026-12-17T05:00:00.000Z';
  const prior = { ...earlier.batches[0], ...nextRun, cutoffAt, scheduledAt: cutoffAt };
  const current = { ...cycle, version: 'weekly-v2', cadence: 'weekly', anchor: '2026-12-23', effectiveAt: '2026-12-22T05:00:00.000Z' };
  const recent = history([second], 1512);
  const recentId = id(967);
  const scheduledAt = '2026-12-23T05:00:00.000Z';
  const batch = { ...recent.batches[0], batchId: recentId, version: current.version, runDate: current.anchor,
    cutoffAt: scheduledAt, scheduledAt, runAt: '2026-12-23T14:00:00.000Z' };
  // The December 30 reservation already exists when December 23 is previewed.
  await read({ ...earlier, cycle: current, lines: [canceled, other], batches: [prior],
    adjustments: [...earlier.adjustments, second], availableMinor: 1512, scheduleReason: null,
    nextRun: { runDate: batch.runDate, cutoffAt: batch.cutoffAt, runAt: batch.runAt } });
  // The desk advances once from December 23. The prior cycle already sealed December 30.
  const page = { ...earlier, cycle: current, lines: [canceled, other], batches: [prior, batch],
    adjustments: [...earlier.adjustments, { ...recent.adjustments[0], batchId: recentId }] };
  await read(page);
  const fresh = { ...canceled, orderId: id(968), payableId: id(969) };
  reject({ ...page, lines: [...page.lines, fresh], scheduleReason: null, availableMinor: 1512,
    adjustments: [...page.adjustments, { ...retained, orderId: fresh.orderId, adjustmentId: id(970) }] });
});

it('keeps shortfalls at zero, carries the cost once and respects minimums and offsets', async () => {
  const { client, fetch, read } = setup();
  const highCost = { ...cost, amountMinor: -1600 };
  const lines = [canceled, other];
  for (const fee of [highCost, { ...cost, amountMinor: -1512 }]) {
    const { availableMinor } = await read(preview([retained, fee], 0, lines));
    const calls = fetch.mock.calls.length;
    await expect(client.ops.schedulePayoutRun({ ...target, timezone, currency: 'USD', ...run, netMinor: availableMinor },
      { idempotencyKey: 'synthetic-zero' })).rejects.toMatchObject({ code: 'invalid_request' });
    expect(fetch).toHaveBeenCalledTimes(calls);
  }
  const later = { ...canceled, orderId: id(961), payableId: id(962) };
  const entries = [retained, highCost, { ...second, orderId: later.orderId }];
  await read({ ...preview(entries, 1424, [...lines, later]), nextRun });
  const below = { ...preview([retained, cost], 1427, lines), cycle: { ...cycle, minimumMinor: 1428 } };
  await read({ ...below, scheduleReason: 'below_minimum' });
  reject(below);
  const sealed = history([retained, cost], 1400, lines, 27);
  await read({ ...sealed, cycle: { ...cycle, minimumMinor: 1400 } });
  reject({ ...sealed, cycle: { ...cycle, minimumMinor: 1401 } });
  reject(history([retained, cost], 1400, lines, 28));
  reject(preview([retained, { ...cost, includedInPreview: false }], 1512, lines));
  reject(preview([retained, highCost], 88, lines));
  const tooSmall = [retained, { ...second, orderId: later.orderId }, { ...cost, amountMinor: -3023 }];
  reject(preview(tooSmall, 1, [...lines, later]));
  reject(history(tooSmall, 1, [...lines, later]));
});

it('preserves old waiting credits, held siblings and unrelated new earnings after reservation', async () => {
  const { read } = setup();
  for (const entry of [waiting, legacy]) await read(preview([entry], 0));
  const held = { ...other, reviewAt: hold.reviewAt };
  await read(preview([retained, { ...waiting, orderId: other.orderId, adjustmentId: second.adjustmentId }], 1512, [canceled, held]),
    [{ ...hold, payableId: held.payableId }]);
  const reserved = history([retained], 1512, [canceled, held]);
  await read({ ...reserved, adjustments: [...reserved.adjustments, { ...waiting, orderId: held.orderId, adjustmentId: second.adjustmentId }] },
    [{ ...hold, payableId: held.payableId }]);
  await read({ ...history([retained], 1512, [canceled, available]), availableMinor: available.amountMinor, scheduleReason: null });
  await read(preview([credit], 1512 + available.amountMinor, [canceled, available]));
  reject(preview([retained], 1512 + available.amountMinor, [canceled, available]));
});

it('blocks a scheduled batch on a later hold and preserves a verified payment', async () => {
  const { read, reply, client } = setup();
  const held = { ...canceled, reviewAt: hold.reviewAt };
  const safeguards = [{ ...hold, payableId: held.payableId }];
  const page = history([retained], 1512, [held]);
  reject(page);
  const [batch] = page.batches;
  const paused = { ...page, batches: [{ ...batch, state: 'held', reason: 'financial_hold', nextAction: 'review_hold' }] };
  await read(paused);
  // This desk hold began December 14 and was still open at the December 16 reservation.
  await rejectInFinance(paused, ...safeguards);
  const attempt = maker.batches[0].attempts[1];
  const settled = { ...batch, providerRef: attempt.providerRef, state: 'paid', nextAction: null };
  reply({ ...page, batches: [{ ...settled, attempts: [{ ...attempt, replaces: null }] }] });
  expect((await client.makerPayouts(target)).batches[0].state).toBe('paid');
  const confirmed = { ...page, batches: [{ ...settled, attempts: [{ ...attempt, replaces: null, returnRef: null }] }] };
  await rejectInFinance(confirmed, ...safeguards);
  reply({ ...confirmed, safeguards: [] });
  expect((await client.ops.payouts(target)).batches[0].state).toBe('paid');
});

async function rejectInFinance(page: object, ...safeguards: object[]) {
  const { client, reply } = setup();
  reply({ ...page, safeguards });
  const result = await client.ops.payouts(target).then(() => 'accepted', error => error.code);
  expect.soft(result).toBe('invalid_response');
}

it.each([
  ['retained credit', canceled.payableId],
  ['mandatory processor cost', other.payableId],
] as const)('requires every Finance hold on the %s to clear in time', async (_, payableId) => {
  const { read } = setup();
  const entries = [retained, discount, cost];
  const lines = [canceled, other];
  const proposed = preview(entries, 1189, lines);
  const reserved = history(entries, 1189, lines);
  const cleared = { ...fixturePayoutDesk().finance.safeguards[0], payableId, reviewAt: '2027-01-15T05:00:00.000Z' };
  const another = { ...cleared, holdId: id(971), evidenceRef: id(972) };

  // The preview expires at the run. A sealed batch already needed a release at reservation.
  await read(proposed, [cleared, { ...another, releasedAt: run.runAt }]);
  await read(reserved, [{ ...cleared, releasedAt: '2026-12-16T05:00:00.000000Z' }, another]);
  for (const releasedAt of ['2026-12-17T05:00:00.000Z', '2026-12-16T14:00:00.000001Z']) {
    await rejectInFinance(proposed, { ...cleared, releasedAt });
    await rejectInFinance(proposed, another, { ...cleared, releasedAt });
  }
  for (const releasedAt of ['2026-12-16T06:00:00.000Z', '2026-12-16T05:00:00.000001Z']) {
    await rejectInFinance(reserved, { ...cleared, releasedAt });
    await rejectInFinance(reserved, { ...cleared, releasedAt }, another);
  }

  const scheduledAt = '2026-12-16T07:00:00.000Z';
  const later = { ...reserved, batches: [{ ...reserved.batches[0], scheduledAt }] };
  const afterCutoff = { ...cleared, releasedAt: '2026-12-16T06:00:00.000Z' };
  await read(later, [afterCutoff, { ...another, releasedAt: scheduledAt }]);
  // A release can follow cutoff. A desk hold cannot start on an already reversed payable.
  for (const createdAt of [run.cutoffAt, '2026-12-16T05:30:00.000Z']) {
    await rejectInFinance(proposed, { ...afterCutoff, createdAt });
    await rejectInFinance(later, { ...afterCutoff, createdAt });
  }
});

it.each([
  ['retained credit', canceled.payableId],
  ['mandatory processor cost', other.payableId],
] as const)('distinguishes later risk from an open desk hold on a claimed %s', async (_, payableId) => {
  const { client, reply } = setup();
  const reviewAt = '2026-12-19T15:00:00.000Z';
  const lines = [canceled, other].map(line => line.payableId === payableId ? { ...line, reviewAt } : line);
  const entries = [retained, discount, cost];
  const page = history(entries, 1189, lines);
  const open = { ...hold, payableId, reviewAt };
  const cleared = { ...fixturePayoutDesk().finance.safeguards[0], payableId, releasedAt: run.cutoffAt,
    holdId: id(973), evidenceRef: id(974) };
  await rejectInFinance(preview(entries, 1189, lines), open);
  await rejectInFinance(page, open);
  reject(page); // A later risk signal alone must pause an unsent batch.

  const [returned, paid] = fixturePayoutDesk().finance.batches[0].attempts;
  const attempt = { ...paid, replaces: null };
  for (const [state, reason, nextAction, attempts] of [
    ['held', 'financial_hold', 'review_hold', []],
    ['sent', 'awaiting_confirmation', 'verify_provider_status', [{ ...attempt, status: 'sent' }]],
    ['failed', 'provider_failed', 'verify_return', [{ ...attempt, status: 'failed' }]],
    ['failed', 'provider_failed', 'review_hold', [returned]],
    ['paid', null, null, [returned, paid]],
  ] as const) {
    const batch = { ...page.batches[0], state, reason, nextAction, attempts, providerRef: attempts.at(-1)?.providerRef ?? null };
    const historyPage = { ...page, batches: [batch] };
    for (const safeguards of [[], [cleared]]) {
      const finance = { ...historyPage, safeguards };
      reply(finance);
      expect(await client.ops.payouts(target)).toEqual(finance);
    }
    await rejectInFinance(historyPage, open);
    await rejectInFinance(historyPage, cleared, open);
    await rejectInFinance(historyPage, open, cleared);
  }
});

it('bounds observed Finance actions on other orders but permits future review deadlines', async () => {
  const { read } = setup();
  const reviewAt = '2027-01-15T05:00:00.000Z';
  const sibling = { ...hold, payableId: other.payableId, reviewAt, createdAt: run.runAt };
  const cleared = { ...fixturePayoutDesk().finance.safeguards[0], payableId: other.payableId, reviewAt };
  const lines = [canceled, { ...other, reviewAt }];
  const proposed = preview([retained], 1512, lines);
  await read(proposed, [sibling]);
  await rejectInFinance(proposed, { ...sibling, createdAt: '2026-12-16T14:00:00.000001Z' });
  await rejectInFinance(proposed, { ...cleared, releasedAt: '2026-12-16T14:00:00.001Z' });

  const nextCycle = { ...cycle, version: 'future', anchor: nextRun.runDate, effectiveAt: '2026-12-16T06:00:00.000Z' };
  const transition = { ...history([retained], 1512, lines), nextRun: null, scheduleReason: 'cycle_transition', nextCycle };
  const before = '2026-12-16T05:59:59.999Z';
  await read(transition, [{ ...sibling, createdAt: before }]);
  await read(transition, [{ ...cleared, releasedAt: before }]);
  await rejectInFinance(transition, { ...sibling, createdAt: nextCycle.effectiveAt });
  await rejectInFinance(transition, { ...cleared, releasedAt: nextCycle.effectiveAt });
});

it('requires an explicit included credit on a reversed, unallocated, zero payable', () => {
  for (const entry of [legacy, credit, { ...legacy, standalone: true }, { ...retained, standalone: false },
    { ...retained, standalone: 'true' }, { ...retained, includedInPreview: false }, { ...retained, amountMinor: -1512 },
    { ...retained, reason: 'unrecovered_processor_cost' }, { ...retained, adjustmentId: canceled.payableId }]) {
    reject(preview([entry], 1512));
  }
  reject(preview([{ ...retained, includedInPreview: false }], 0));
  for (const patch of [{ amountMinor: 1 }, { reviewAt: hold.reviewAt }, { eligibleAt: run.cutoffAt }, { batchId },
    { state: 'paid', providerRef: paid.providerRef, reason: null }, { orderId: paid.orderId }]) {
    reject(preview([retained], 1512, [{ ...canceled, ...patch }]));
  }
  for (const deferredReason of ['held', 'after_cutoff']) {
    reject(preview([{ ...retained, deferredReason }], 1512));
    reject(history([{ ...retained, deferredReason }], 1512));
  }
  reject({ ...preview([retained], 0), scheduleReason: 'finance_review' });
  reject({ ...preview([retained], 0), cycle: null, nextRun: null, scheduleReason: 'cycle_required' });
  reject({ ...preview([retained], 1512), nextRun: { ...run, cutoffAt: run.runAt } });
});

it('rejects unrelated debits, omitted paid corrections and nonpositive or split groups even when totals add up', () => {
  for (const reason of ['tier_correction', 'order_change']) {
    const debit = { ...discount, reason, orderId: paid.orderId };
    reject(preview([retained, { ...debit, includedInPreview: false }], 1512, [canceled, paid]));
    reject(history([retained, debit], 1274, [canceled, paid]));
  }
  for (const reason of ['missing_item', 'other']) {
    const debit = { ...legacy, reason, adjustmentId: id(963), orderId: paid.orderId, amountMinor: -85 };
    reject(preview([retained, debit], 1512, [canceled, paid]));
  }
  for (const entry of [{ ...discount, amountMinor: -1512 }, { ...discount, amountMinor: -1513 }]) {
    reject(preview([retained, entry, second], 3024 + entry.amountMinor, [canceled, other]));
    reject(history([retained, entry, second], 3024 + entry.amountMinor, [canceled, other]));
  }
  reject(preview([retained, { ...discount, includedInPreview: false }], 1512));
  reject(preview([retained, { ...discount, orderId: other.orderId }], 1274, [canceled, other]));
  reject(preview([retained, discount], 1512));
  reject(preview([retained, { ...retained, adjustmentId: id(964) }], 3024));
  reject(preview([retained, { ...increase, standalone: true }], 1750));
});

it('rejects unmarked or mixed funding, duplicate sources and orphan changes in batch history', () => {
  reject(history([credit], 1512));
  reject(history([increase], 238));
  reject(history([retained, { ...credit, adjustmentId: second.adjustmentId, orderId: other.orderId }], 3024, [canceled, other]));
  reject(history([retained, retained], 3024));
  reject(history([retained, { ...retained, adjustmentId: id(965) }], 3024));
  reject(history([retained, { ...increase, orderId: other.orderId }], 1750, [canceled, other]));
  const page = history([retained], 1512);
  const [batch] = page.batches;
  const [item] = batch.items;
  reject({ ...page, adjustments: [{ ...legacy, batchId }] });
  reject({ ...page, adjustments: [...page.adjustments, { ...discount, includedInPreview: false }] });
  reject({ ...page, batches: [{ ...batch, items: [{ ...item, orderId: other.orderId }] }] });
  reject({ ...page, batches: [{ ...batch, items: [item, item], netMinor: 3024 }] });
  reject({ ...page, batches: [{ ...batch, netMinor: 1513 }] });
  reject({ ...page, batches: [{ ...batch, scheduledAt: hold.createdAt }] });
  const sale = { ...available, batchId, state: batch.state };
  const payable = { orderId: sale.orderId, payableId: sale.payableId, adjustmentId: null, amountMinor: sale.amountMinor };
  reject({ ...page, lines: [canceled, sale], batches: [{ ...batch, items: [item, payable], netMinor: 1512 + sale.amountMinor }] });
});
