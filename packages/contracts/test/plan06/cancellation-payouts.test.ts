import { expect, it, vi } from 'vitest';
import { createApiClient, FinancePayouts, fixturePayoutDesk, MakerPayouts, PayoutRunTarget } from '../../src';

// P03-12B §6 and P06-12AA. All values are synthetic cents. The cancellation
// reason and the processor account are intentionally absent from both reads.
const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const { target, maker, hold } = fixturePayoutDesk();
const scope = { ...target, currency: 'USD', timezone: maker.timezone };
const cycle = { ...maker.cycle, version: 'basic1', anchor: '2027-02-01', cutoffDaysBefore: 1,
  effectiveAt: '2027-01-01T05:00:00.000Z' };
const first = { runDate: cycle.anchor, cutoffAt: '2027-01-31T05:00:00.000Z', runAt: '2027-02-01T14:00:00.000Z' };
const second = { runDate: '2027-02-15', cutoffAt: '2027-02-14T05:00:00.000Z', runAt: '2027-02-15T14:00:00.000Z' };
const third = { runDate: '2027-03-01', cutoffAt: '2027-02-28T05:00:00.000Z', runAt: '2027-03-01T14:00:00.000Z' };
const sale = { ...maker.lines[0], state: 'available', nextAction: 'await_run', batchId: null, providerRef: null,
  eligibleAt: '2027-01-03T06:00:00.000Z', amountMinor: 1512 };
const canceled = { ...sale, orderId: id(921), payableId: id(922), amountMinor: 0, state: 'reversed',
  reason: 'order_reversed', nextAction: null, eligibleAt: null };
const later = { ...sale, orderId: id(923), payableId: id(924), eligibleAt: '2027-02-03T06:00:00.000Z' };
const base = { orderId: canceled.orderId, batchId: null };
const fee = { ...base, adjustmentId: id(931), amountMinor: -85, reason: 'unrecovered_processor_cost', includedInPreview: true };
const kept = { ...base, adjustmentId: id(932), amountMinor: 1512, reason: 'customer_late_cancel_retained', includedInPreview: true };
const price = { ...base, adjustmentId: id(933), amountMinor: -238, reason: 'order_change', includedInPreview: true };
const neutral = { ...price, includedInPreview: false };
const reversal = { ...base, adjustmentId: id(934), amountMinor: 238, reason: 'order_change_reversed' };
type Position = typeof fee | typeof reversal;

function preview(adjustments: Position[], availableMinor: number, lines: object[] = [canceled, sale]) {
  return { ...scope, cycle, nextCycle: null, nextRun: first, lines, adjustments, batches: [],
    availableMinor, scheduleReason: availableMinor ? null : 'below_minimum' };
}

function seal(positions: Position[], netMinor: number, batchId = id(941), window = first, companion = sale) {
  const status = { batchId, state: 'scheduled', reason: null, nextAction: 'await_run', providerRef: null,
    expectedBankArrivalAt: null, actualBankArrivalAt: null };
  const adjustments = positions.map(a => 'includedInPreview' in a && a.includedInPreview
    ? { ...a, batchId, includedInPreview: false } : a);
  const items = [
    { payableId: companion.payableId, adjustmentId: null, orderId: companion.orderId, amountMinor: companion.amountMinor },
    ...adjustments.filter(a => a.batchId).map(({ adjustmentId, orderId, amountMinor }) =>
      ({ payableId: null, adjustmentId, orderId, amountMinor })),
  ];
  const batch = { ...window, ...status, scheduledAt: window.cutoffAt, version: cycle.version, attempts: [],
    netMinor, offsetMinor: 0, items };
  return { ...preview([], 0), nextRun: second, lines: [canceled, { ...companion, ...status }], adjustments, batches: [batch] };
}

function setup() {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const reply = (body: unknown) => fetch.mockResolvedValueOnce(Response.json(body));
  const client = createApiClient({ baseUrl: 'https://example.test', getToken: () => 'synthetic', fetchImpl: fetch });
  async function read(page: object, safeguards: object[] = []) {
    reply(page);
    expect(await client.makerPayouts(target)).toEqual(page);
    const finance = { ...page, safeguards };
    reply(finance);
    const parsed = await client.ops.payouts(target);
    expect(parsed).toEqual(finance);
    return parsed;
  }
  return { client, fetch, reply, read };
}

it.each([
  ['maker with fee', [fee], 1427],
  ['maker with fee after discount', [neutral, reversal, fee], 1427],
  ['support for maker with fee', [fee], 1427],
  ['free right with fee', [fee], 1427],
  ['refunded discount without a provider account', [neutral, reversal], 1512],
  ['late pickup', [kept], 3024],
  ['delivery before departure', [kept], 3024],
  ['late pickup after increase', [kept, { ...price, amountMinor: 238 }], 3262],
  ['late pickup after discount', [price, kept], 2786],
] as const)('reads both statements before and after scheduling and replay for %s', async (_, entries, netMinor) => {
  const { client, fetch, read, reply } = setup();
  const page = await read(preview([...entries], netMinor));
  const reviewed = PayoutRunTarget.parse({ ...scope, ...page.nextRun, netMinor: page.availableMinor });
  const history = seal([...entries], netMinor);
  const [{ batchId, scheduledAt }] = history.batches;
  const scheduled = { ...target, ...first, batchId, scheduledAt, netMinor, currency: 'USD', state: 'scheduled' };
  const key = { idempotencyKey: 'synthetic-schedule-one' };
  for (let request = 0; request < 2; request++) {
    reply(scheduled);
    expect(await client.ops.schedulePayoutRun(reviewed, key)).toEqual(scheduled);
    const [, init] = fetch.mock.calls.at(-1)!;
    expect(new Headers(init?.headers).get('idempotency-key')).toBe(key.idempotencyKey);
    expect(JSON.parse(String(init?.body))).toEqual({ makerId: target.makerId, action: 'schedule', runDate: first.runDate });
    await read(history);
  }
  reply({ ...scheduled, netMinor: netMinor + 1 });
  await expect(client.ops.schedulePayoutRun(reviewed, key)).rejects.toMatchObject({ code: 'response_identity_mismatch' });
});

it.each([
  ['held', 3024, [kept]],
  ['after_cutoff', 3024, [kept]],
  ['held', 2786, [price, kept]],
  ['after_cutoff', 3262, [kept, { ...price, amountMinor: 238 }]],
] as const)('defers credit (%s), then includes it with a fresh sale for %i cents', async (deferredReason, net, entries) => {
  const { read, reply, client } = setup();
  const waiting = entries.map(a => ({ ...a, includedInPreview: false }));
  const deferred = waiting.map(a => a.reason === kept.reason ? { ...a, deferredReason } : a);
  const current = await read(preview(deferred, 1512));
  const initial = seal(waiting, 1512);
  const next = seal([...entries], net, id(942), second, later);
  async function schedule(page: FinancePayouts, batch: typeof initial.batches[number]) {
    const { runDate, cutoffAt, runAt, scheduledAt, batchId, netMinor } = batch;
    const receipt = { ...target, currency: 'USD', runDate, cutoffAt, runAt, scheduledAt, batchId, netMinor, state: 'scheduled' };
    const reviewed = PayoutRunTarget.parse({ ...scope, ...page.nextRun, netMinor: page.availableMinor });
    for (let attempt = 0; attempt < 2; attempt++) {
      reply(receipt);
      expect(await client.ops.schedulePayoutRun(reviewed, { idempotencyKey: 'synthetic-' + runDate })).toEqual(receipt);
    }
  }
  await schedule(current, initial.batches[0]);
  // No marker while the last companion is reserved. The first batch never takes any part of the credit.
  await read(initial);
  const released = await read({ ...initial, adjustments: entries, availableMinor: net, scheduleReason: null,
    lines: [...initial.lines, later] });
  await schedule(released, next.batches[0]);
  await read({ ...next, nextRun: third, lines: [...initial.lines, next.lines[1]], batches: [...initial.batches, ...next.batches] });
});

it('shows a dated hold below minimum, then omits the marker when no sale remains or Finance must review', async () => {
  const { read } = setup();
  const waiting = { ...kept, includedInPreview: false };
  const deferred = { ...waiting, deferredReason: 'held' };
  const held = { ...canceled, reviewAt: hold.reviewAt };
  const safeguards = [{ ...hold, payableId: held.payableId }];
  await read({ ...preview([neutral, deferred], 1512, [held, sale]), cycle: { ...cycle, minimumMinor: 1513 },
    scheduleReason: 'below_minimum' }, safeguards);
  await read(preview([neutral, waiting], 0, [held]), safeguards);
  await read({ ...preview([neutral, waiting], 0, [held, { ...sale, nextAction: 'finance_review' }]),
    scheduleReason: 'finance_review' }, safeguards);
});

it('deducts a separate mandatory fee while a positive credit and its entire discount wait', async () => {
  const { read } = setup();
  const other = { ...canceled, orderId: id(983), payableId: id(984) };
  const cost = { ...fee, orderId: other.orderId };
  const deferred = { ...kept, includedInPreview: false, deferredReason: 'after_cutoff' };
  const page = preview([neutral, deferred, cost], 1427, [canceled, other, sale]);
  await read(page);
  reject({ ...page, availableMinor: 1512, adjustments: [neutral, deferred, { ...cost, includedInPreview: false }] });
  reject({ ...page, availableMinor: 1512, adjustments: [neutral, deferred,
    { ...cost, includedInPreview: false, deferredReason: 'held' }] });
});

it('shows mandatory fees even without a companion and carries a shortfall once into the next run', async () => {
  const { read, fetch, client } = setup();
  const highFee = { ...fee, amountMinor: -1600 };
  const waiting = [price, kept].map(a => ({ ...a, includedInPreview: false }));
  for (const page of [preview([fee], 0, [canceled]), preview(waiting, 0, [canceled]),
    preview([{ ...fee, amountMinor: -1512 }], 0), preview([highFee], 0)]) {
    const { nextRun, availableMinor } = await read(page);
    const calls = fetch.mock.calls.length;
    await expect(client.ops.schedulePayoutRun({ ...scope, currency: 'USD', ...nextRun!, netMinor: availableMinor },
      { idempotencyKey: 'synthetic-shortfall' })).rejects.toMatchObject({ code: 'invalid_request' });
    expect(fetch).toHaveBeenCalledTimes(calls);
  }
  await read({ ...preview([fee], 1427), cycle: { ...cycle, minimumMinor: 1512 }, scheduleReason: 'below_minimum' });
  await read({ ...preview([highFee], 1424, [later, canceled, sale]), nextRun: second });
  const history = seal([highFee], 1424, id(942), second);
  const [batch] = history.batches;
  await read({ ...history, nextRun: third,
    lines: [...history.lines, { ...history.lines[1], orderId: later.orderId, payableId: later.payableId, eligibleAt: later.eligibleAt }],
    batches: [{ ...batch, items: [batch.items[0], { ...batch.items[0], orderId: later.orderId, payableId: later.payableId }, batch.items[1]] }] });
});

it('keeps legacy history and deferred or held statements readable without treating them as a new preview', async () => {
  const { read } = setup();
  const { includedInPreview: _, ...legacy } = kept;
  await read(preview([legacy], 1512));
  for (const entry of [fee, kept]) {
    const out = { ...entry, includedInPreview: false };
    const review = { ...preview([out], 0), scheduleReason: 'finance_review',
      lines: [{ ...canceled, reviewAt: hold.reviewAt }, { ...sale, nextAction: 'finance_review' }] };
    await read(review);
    await read({ ...review, cycle: null, nextRun: null, scheduleReason: 'cycle_required', lines: [canceled] });
    const history = seal([entry], sale.amountMinor + entry.amountMinor);
    const paused = { state: 'held', reason: 'financial_hold', nextAction: 'review_hold' };
    await read({ ...history, lines: [review.lines[0], { ...history.lines[1], ...paused }],
      batches: [{ ...history.batches[0], ...paused }] });
  }
});

it('keeps a verified payment visible under a later hold and binds both authenticated reads', async () => {
  const { client, reply } = setup();
  const history = seal([kept, price], 2786);
  const attempt = { attemptId: id(948), providerRef: 'fake_payout:' + id(948), replaces: null, status: 'paid', balanceReturned: false };
  const paid = { providerRef: attempt.providerRef, state: 'paid', nextAction: null };
  const page = { ...history, lines: [{ ...canceled, reviewAt: hold.reviewAt }, { ...history.lines[1], ...paid }],
    batches: [{ ...history.batches[0], ...paid, attempts: [attempt] }] };
  const finance = { ...page, safeguards: [{ ...hold, payableId: canceled.payableId }],
    batches: [{ ...page.batches[0], attempts: [{ ...attempt, returnRef: null }] }] };
  reply(page);
  expect(await client.makerPayouts(target)).toEqual(page);
  reply(finance);
  expect(await client.ops.payouts(target)).toEqual(finance);
  reply({ ...page, makerId: id(949) });
  await expect(client.makerPayouts(target)).rejects.toMatchObject({ code: 'response_identity_mismatch' });
  reply({ ...finance, marketId: id(950) });
  await expect(client.ops.payouts(target)).rejects.toMatchObject({ code: 'response_identity_mismatch' });
});

function reject(page: object) {
  expect(MakerPayouts.safeParse(page).success, JSON.stringify(page)).toBe(false);
  expect(FinancePayouts.safeParse({ ...page, safeguards: [] }).success, JSON.stringify(page)).toBe(false);
}

it.each(['held', 'after_cutoff'])('rejects an invalid %s marker or a split, nonpositive or unrelated adjustment', deferredReason => {
  const deferred = { ...kept, includedInPreview: false, deferredReason };
  const page = preview([deferred, neutral], 1512);
  for (const patch of [{ deferredReason: null }, { deferredReason: 'unknown' }, { includedInPreview: false, amountMinor: -1512 },
    { reason: 'unrecovered_processor_cost', amountMinor: -85 }, { orderId: sale.orderId }]) {
    reject({ ...page, adjustments: [{ ...deferred, ...patch }] });
  }
  const { includedInPreview: _, ...legacy } = deferred;
  reject({ ...page, adjustments: [legacy] });
  reject({ ...page, adjustments: [{ ...kept, deferredReason }], availableMinor: 3024 });
  reject({ ...page, adjustments: [deferred, { ...neutral, deferredReason }] });
  reject({ ...page, adjustments: [deferred, { ...neutral, orderId: sale.orderId }] });
  reject({ ...page, adjustments: [deferred, neutral, { ...reversal, reason: 'other', orderId: id(990), amountMinor: -50 }] });
  reject({ ...page, adjustments: [deferred, price], availableMinor: 1274 });
  reject({ ...page, adjustments: [deferred, neutral, reversal] });
  for (const amountMinor of [-1512, -1513]) reject(preview([deferred, { ...neutral, amountMinor }], 1512));
  for (const availableMinor of [1274, 1513, 2786, 3024]) reject({ ...page, availableMinor });
  reject(preview([deferred], 0, [canceled]));
  reject(preview([deferred], 1512, [{ ...canceled, eligibleAt: sale.eligibleAt }, sale]));
  reject({ ...preview([deferred], 0, [canceled]), nextRun: null, cycle: null, scheduleReason: 'cycle_required' });
  reject({ ...preview([deferred], 0, [canceled, { ...sale, nextAction: 'finance_review' }]), scheduleReason: 'finance_review' });
  const history = seal([kept, price], 2786);
  reject({ ...history, adjustments: [{ ...history.adjustments[0], deferredReason }, history.adjustments[1]] });
  const split = seal([price], 1274);
  reject({ ...split, adjustments: [...split.adjustments, deferred], lines: [...split.lines, { ...later, eligibleAt: sale.eligibleAt }],
    availableMinor: 1512, scheduleReason: null });
});

it('requires the held reason when the reversed payable has an active review date', () => {
  const credit = { ...kept, includedInPreview: false, deferredReason: 'after_cutoff' };
  reject(preview([credit], 1512, [{ ...canceled, reviewAt: hold.reviewAt }, sale]));
});

it('rejects wrong signs, omitted costs, extra positions, conflicting histories and reused IDs', () => {
  for (const entry of [kept, fee]) {
    const net = 1512 + entry.amountMinor;
    for (const patch of [{ orderId: null }, { orderId: sale.orderId }, { orderId: id(980) },
      { adjustmentId: canceled.payableId }, { adjustmentId: sale.payableId }, { includedInPreview: 'true' },
      { reason: 'processor_cost_correction' }, { evidenceRef: id(981) }]) {
      reject({ ...preview([], net), adjustments: [{ ...entry, ...patch }] });
    }
    for (const amountMinor of [0, -entry.amountMinor]) reject(preview([{ ...entry, amountMinor }], 1512 + amountMinor));
    for (const amount of [net - 1, net + 1, 1512]) reject(preview([entry], amount));
    reject(preview([{ ...entry, includedInPreview: false }], 1512));
    reject(preview([entry, entry], net + entry.amountMinor));
    reject(preview([entry, { ...entry, adjustmentId: id(982) }], net + entry.amountMinor));
    reject(preview([entry, { ...reversal, amountMinor: -5, reason: 'other' }], net));
    reject(preview([entry], net, [{ ...canceled, reviewAt: hold.reviewAt }, sale]));
    reject(preview([entry], net, [canceled, { ...sale, eligibleAt: first.cutoffAt }]));
    reject(preview([entry], net, [{ ...canceled, amountMinor: 1 }, sale]));
    reject({ ...preview([entry], 0), scheduleReason: 'finance_review', lines: [canceled] });
  }
  reject(preview([kept, fee], 2939));
  reject(preview([kept, neutral, reversal], 3024));
  reject(preview([kept, neutral], 3024));
  reject(preview([{ ...kept, includedInPreview: false }, price], 1274));
  reject(preview([fee, neutral], 1427));
  reject(preview([fee, neutral, { ...reversal, amountMinor: 239 }], 1427));
  reject(preview([fee, price, reversal], 1189));
  reject(preview([kept], 1512, [canceled]));
  reject(preview([{ ...fee, includedInPreview: false }], 0, [canceled]));
  reject(preview([{ ...fee, amountMinor: -1600 }], 88));
  reject(preview([{ ...fee, amountMinor: -3023 }], 1, [sale, canceled, { ...later, eligibleAt: sale.eligibleAt }]));
});

it('rejects split batches even when every item, source and net balances on its own', () => {
  const a = seal([kept], 3024);
  const b = seal([price], 1274, id(942), second, later);
  const split = { ...a, lines: [...a.lines, b.lines[1]], adjustments: [...a.adjustments, ...b.adjustments],
    batches: [...a.batches, ...b.batches] };
  reject(split);
  reject({ ...split, nextRun: null, cycle: null, scheduleReason: 'cycle_required' });
  reject({ ...split, scheduleReason: 'finance_review' });
  reject({ ...a, adjustments: [...a.adjustments, neutral] });
  reject({ ...a, adjustments: [{ ...a.adjustments[0], includedInPreview: true }] });
  reject({ ...a, lines: [{ ...canceled, reviewAt: hold.reviewAt }, a.lines[1]] });
  reject({ ...a, lines: [canceled, { ...a.lines[1], eligibleAt: first.cutoffAt }] });
  const [batch] = a.batches;
  const [payable, credit] = batch.items;
  reject({ ...a, batches: [{ ...batch, items: [payable, { ...credit, orderId: sale.orderId }] }] });
  reject({ ...a, batches: [{ ...batch, items: [credit], netMinor: 1512 }] });
  reject({ ...a, batches: [{ ...batch, items: [payable, credit, credit], netMinor: 4536 }] });
});

it('keeps separate canceled orders independent and rejects a debit unrelated to either one', async () => {
  const other = { ...canceled, orderId: id(983), payableId: id(984) };
  const cost = { ...fee, orderId: other.orderId };
  const page = preview([price, cost, kept], 2701, [canceled, other, sale]);
  const { read } = setup();
  await read(page);
  const history = seal([price, cost, kept], 2701);
  await read({ ...history, lines: [other, ...history.lines] });
  reject({ ...page, adjustments: [{ ...price, orderId: other.orderId }, cost, kept] });
  reject({ ...page, adjustments: [{ ...price, amountMinor: -1512 }, cost, kept], availableMinor: 1427 });
  const unknown = { ...reversal, orderId: id(985), reason: 'unrelated_debit', amountMinor: -50 };
  reject({ ...page, adjustments: [...page.adjustments, unknown] });
});

it('refuses an unrelated batch debit even when it lowers the net by the right amount', () => {
  const history = seal([fee], 1427);
  const [batch] = history.batches;
  const extra = { ...reversal, orderId: id(985), reason: 'unrelated_debit', amountMinor: -50, batchId: batch.batchId };
  const item = { adjustmentId: extra.adjustmentId, orderId: extra.orderId, payableId: null, amountMinor: extra.amountMinor };
  reject({ ...history, adjustments: [...history.adjustments, extra],
    batches: [{ ...batch, items: [...batch.items, item], netMinor: 1377 }] });
});

it('does not use the shortfall rule to hide a failed per-sale or paid correction check', () => {
  const item = { ...reversal, orderId: sale.orderId, reason: 'missing_item', amountMinor: -1512 };
  reject(preview([fee, item], 0));
  const tier = { ...price, orderId: sale.orderId, reason: 'tier_correction', amountMinor: -1427 };
  reject(preview([fee, tier], 0));
  const imported = { ...maker.lines[0], orderId: id(986), payableId: id(987), batchId: null };
  reject(preview([fee, { ...price, orderId: imported.orderId, amountMinor: -1427 }], 0, [imported, sale, canceled]));
});
