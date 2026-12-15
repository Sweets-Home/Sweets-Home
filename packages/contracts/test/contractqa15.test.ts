import { expect, it } from 'vitest';
import {
  CaseDetails, createApiClient, FinancePayouts, fixtureCaseExecution, fixtureMoneyTrail, fixturePayoutDesk, MakerPayouts,
} from '../src';

const { finance, staff } = fixtureCaseExecution();

it('distinguishes an expired objection window from premature release', () => {
  const release = { ...finance.events[2], action: 'release', role: 'FIN' };
  const released = { ...finance, decision: { ...finance.decision, makerResponse: undefined },
    events: [...finance.events.slice(0, 2), release] };
  const atDeadline = { ...release, at: finance.decision.objectionDeadline };
  expect(CaseDetails.finance.safeParse({ ...released, events: [...released.events.slice(0, 2), atDeadline] }).success).toBe(true);
  expect(CaseDetails.finance.safeParse(released).success).toBe(false);
});

it('does not label an unresolved appeal as executable', () => {
  const appeal = { action: 'appeal', role: 'customer', version: 4, at: '2026-12-07T15:21:00.000Z' };
  expect(CaseDetails.finance.safeParse({ ...finance, version: 4, reviewMode: 'independent',
    events: [...finance.events, appeal] }).success).toBe(false);
});

it('does not accept an executed debit after only one of two required joint votes', () => {
  const object = { ...staff.events[2], action: 'object', details: { type: 'object', expectedVersion: 2, reason: 'test objection' } };
  const review = { role: 'OWN', actorId: '00000000-0000-4000-8000-000000000001', action: 'review', version: 4,
    at: '2026-12-07T15:21:00.000Z', outcome: 'uphold',
    details: { type: 'review', outcome: 'uphold', reason: 'test uphold', expectedVersion: 3 } };
  const exec = { ...staff.events[3], version: 5, details: { ...staff.events[3].details, expectedVersion: 4 } };
  const data = { ...staff, version: 5, reviewMode: 'joint_reconsideration', decision: { ...staff.decision, makerResponse: 'objected' },
    events: [...staff.events.slice(0, 2), object, review, exec] };
  expect(CaseDetails.staff.safeParse(data).success).toBe(false);
});

it('binds a mixed Finance trail to the requested order (legacy read path)', async () => {
  const refund = { providerRefundId: 'synthetic', amountMinor: 1620, creditMinor: 500, obligationMinor: 2120, status: 'settled' };
  const trail = { ...fixtureMoneyTrail(), refunds: [refund] };
  const client = createApiClient({ baseUrl: 'https://example.test', getToken: () => 'synthetic', fetchImpl: async () => Response.json(trail) });
  await expect(client.ops.moneyTrail('o1')).rejects.toMatchObject({ code: 'response_identity_mismatch' });
  expect(await client.ops.moneyTrail(trail.orderId)).toEqual(trail);
});

it('retains a targeted, still-active safeguard after maker cancellation, with zero available proceeds', () => {
  const { finance: desk, hold } = fixturePayoutDesk();
  const reversed = { ...desk.lines[0], state: 'reversed', amountMinor: 0, batchId: null, providerRef: null,
    reason: 'order_reversed', reviewAt: hold.reviewAt, eligibleAt: null };
  const statement = { ...desk, lines: [reversed], batches: [], safeguards: [hold] };
  expect(FinancePayouts.parse(statement)).toEqual(statement);
  for (const patch of [{ amountMinor: 1680 }, { reviewAt: null }, { state: 'available' }, { nextAction: 'await_run' },
    { providerRef: 'unexpected' }, { reviewAt: '2027-12-15T15:00:00.000Z' }]) {
    expect(FinancePayouts.safeParse({ ...statement, lines: [{ ...reversed, ...patch }] }).success).toBe(false);
  }
  expect(FinancePayouts.safeParse({ ...statement, availableMinor: 1680, scheduleReason: null }).success).toBe(false);
  expect(MakerPayouts.safeParse(statement).success).toBe(false);
});

it('requires Finance review for an unbatched reversal cost while preserving a sealed historical deduction', () => {
  const { maker, finance: desk } = fixturePayoutDesk();
  const id = (n: number) => '00000000-0000-4000-8000-000000000' + n;
  for (const [schema, data] of [[MakerPayouts, maker], [FinancePayouts, desk]] as const) {
    const first = data.lines[0];
    const canceled = { ...first, payableId: id(911), orderId: id(912), amountMinor: 0,
      batchId: null, providerRef: null, state: 'reversed', reason: 'order_reversed', eligibleAt: null };
    const earned = { ...first, state: 'available', batchId: null, providerRef: null, nextAction: 'await_run' };
    const cost = { adjustmentId: id(913), orderId: canceled.orderId, amountMinor: -91,
      reason: 'unrecovered_processor_cost', batchId: null };
    const preview = { ...data, lines: [{ ...earned, nextAction: 'finance_review' }, canceled], adjustments: [cost], batches: [],
      scheduleReason: 'finance_review', availableMinor: 0 };
    expect(schema.parse(preview)).toEqual(preview);
    expect(schema.safeParse({ ...preview, lines: [earned, canceled] }).success).toBe(false);
    for (const amount of [1589, 1680]) {
      expect(schema.safeParse({ ...preview, lines: [earned, canceled], scheduleReason: null, availableMinor: amount }).success).toBe(false);
      expect(schema.safeParse({ ...preview, availableMinor: amount }).success).toBe(false);
    }
    const batch = data.batches[0];
    const adjustment = { ...cost, batchId: batch.batchId };
    const item = { orderId: canceled.orderId, amountMinor: -91, payableId: null, adjustmentId: cost.adjustmentId };
    const historical = { ...data, lines: [first, canceled], adjustments: [adjustment],
      batches: [{ ...batch, netMinor: 1589, items: [...batch.items, item] }] };
    expect(schema.parse(historical)).toEqual(historical);
    expect(schema.safeParse({ ...historical, adjustments: [cost] }).success).toBe(false);
  }
});

it('rejects late maker responses and a reversal after an earlier upheld review', () => {
  const deadline = finance.decision.objectionDeadline;
  expect(CaseDetails.finance.safeParse({ ...finance, events: [
    ...finance.events.slice(0, 2), { ...finance.events[2], at: deadline },
  ] }).success).toBe(false);
  const appeal = { action: 'appeal', role: 'customer', version: 4, at: '2026-12-07T15:21:00.000Z' };
  const vote = { action: 'review', role: 'OWN', version: 5, at: '2026-12-07T15:22:00.000Z', outcome: 'uphold' };
  const upheld = { ...finance, version: 5, reviewMode: 'independent', events: [...finance.events, appeal, vote] };
  expect(CaseDetails.finance.parse(upheld)).toEqual(upheld);
  const again = { ...appeal, version: 6, at: '2026-12-07T15:23:00.000Z' };
  const reverse = { ...vote, version: 7, at: '2026-12-07T15:24:00.000Z', outcome: 'reverse' };
  expect(CaseDetails.finance.safeParse({ ...upheld, version: 7, events: [...upheld.events, again, reverse] }).success).toBe(false);
});

it('requires current matching joint votes by distinct disclosed founders and respects new evidence', () => {
  const uid = (digit: number) => '00000000-0000-4000-8000-00000000000' + digit;
  const object = { ...staff.events[2], action: 'object', details: { type: 'object', expectedVersion: 2, reason: 'Packing review' } };
  const vote = (version: number, digit: number, outcome = 'uphold') => ({
    role: 'OWN', actorId: uid(digit), action: 'review', version, at: '2026-12-07T15:21:00.000Z', outcome,
    details: { type: 'review', expectedVersion: version - 1, reason: 'Verified', outcome },
  });
  const record = (votes: object[]) => {
    const version = votes.length + 4;
    const execution = { ...staff.events[3], version, details: { ...staff.events[3].details, expectedVersion: version - 1 } };
    return { ...staff, version, reviewMode: 'joint_reconsideration', decision: { ...staff.decision, makerResponse: 'objected' },
      events: [...staff.events.slice(0, 2), object, ...votes, execution] };
  };
  const evidence = { role: 'maker', actorId: staff.events[2].actorId, action: 'statement', version: 5,
    at: '2026-12-07T15:21:00.000Z', details: { type: 'statement', expectedVersion: 4, statement: 'New evidence' } };
  for (const votes of [[vote(4, 1), vote(5, 1)], [vote(4, 1), vote(5, 2, 'reverse')],
    [vote(4, 1, 'reverse'), vote(5, 2, 'reverse'), vote(6, 1), vote(7, 2)],
    [vote(4, 1), evidence, vote(6, 2)]]) {
    expect(CaseDetails.staff.safeParse(record(votes)).success).toBe(false);
  }
  for (const votes of [[vote(4, 1), vote(5, 2)], [vote(4, 1), vote(5, 2, 'reverse'), vote(6, 2)],
    [vote(4, 1), vote(5, 1, 'reverse'), vote(6, 1), vote(7, 2)],
    [vote(4, 1), evidence, vote(6, 2), vote(7, 1)]]) {
    expect(CaseDetails.staff.parse(record(votes))).toEqual(record(votes));
  }
});

// rcheck15. A previous independent uphold causes the next appeal to require both founders.
const anonymousReview = (actions: ('uphold' | 'reverse' | 'statement')[]) => {
  const at = '2026-12-07T15:21:00.000Z';
  const appeal = { action: 'appeal', role: 'customer', version: 4, at };
  const uphold = { action: 'review', role: 'OWN', version: 5, at, outcome: 'uphold' };
  const events = [...finance.events, appeal, uphold, { ...appeal, version: 6 },
    ...actions.map((outcome, i) => outcome === 'statement'
      ? { action: 'statement', role: 'maker', version: 7 + i, at }
      : { ...uphold, outcome, version: 7 + i })];
  const base = { ...finance, version: events.length, events, reviewMode: 'joint_reconsideration' };
  const { reason, aggregateMinor, ...decision } = finance.decision;
  return { finance: base, maker: { ...base, decision }, customer: { ...base, decision } };
};

it.each(['customer', 'maker', 'finance'] as const)('preserves replacement votes in the anonymous %s view', audience => {
  const schema = CaseDetails[audience];
  const replaced = anonymousReview(['uphold', 'reverse', 'uphold', 'uphold'])[audience];
  expect(schema.parse(replaced)).toEqual(replaced);
  // A split vote can also end when the dissenting founder changes their vote.
  const reconciled = anonymousReview(['uphold', 'reverse', 'uphold', 'statement'])[audience];
  expect(schema.parse(reconciled)).toEqual(reconciled);
  const fresh = anonymousReview(['uphold', 'reverse', 'uphold', 'statement', 'uphold', 'uphold'])[audience];
  expect(schema.parse(fresh)).toEqual(fresh);
  for (const incomplete of [
    anonymousReview([]), anonymousReview(['uphold']), anonymousReview(['reverse', 'uphold']),
    anonymousReview(['uphold', 'reverse', 'uphold', 'reverse']),
    anonymousReview(['uphold', 'reverse', 'uphold', 'statement', 'uphold']),
  ]) expect(schema.safeParse(incomplete[audience]).success).toBe(false);
});
