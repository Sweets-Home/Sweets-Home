import { expect, it, vi } from 'vitest';
import { CaseAction, CaseDetails, MoneyTrail, Order, createApiClient, fixtureCaseExecution, fixtureMoneyTrail } from '../src';

const call = { idempotencyKey: 'synthetic-case-execution' };

it('binds the execution to its case, successor version, supplied key and verifying receipt', async () => {
  const request = { type: 'execute', expectedVersion: 3, reason: 'Verified the packing record' } as const;
  expect(CaseAction.safeParse(request).success).toBe(true);
  const { receipt } = fixtureCaseExecution();
  const fetch = vi.fn<typeof globalThis.fetch>();
  const client = createApiClient({ baseUrl: 'https://example.test', getToken: () => 'synthetic', fetchImpl: fetch });
  for (const invalid of [{ ...request, amountMinor: 5 }, { ...request, authority: 'FIN' }, { ...request, reason: ' ' }]) {
    await expect(client.caseAction(receipt.caseId, invalid, call)).rejects.toMatchObject({ code: 'invalid_request' });
  }
  expect(fetch).not.toHaveBeenCalled();
  fetch.mockResolvedValueOnce(Response.json(receipt));
  await expect(client.caseAction(receipt.caseId, request, call)).resolves.toEqual(receipt);
  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe('https://example.test/v1/cases/' + receipt.caseId + '/actions');
  expect(JSON.parse(String(init?.body))).toEqual(request);
  expect(new Headers(init?.headers).get('idempotency-key')).toBe(call.idempotencyKey);
  for (const mismatch of [{ version: 3 }, { status: 'closed' }, { caseId: '00000000-0000-4000-8000-000000000999' }]) {
    fetch.mockResolvedValueOnce(Response.json({ ...receipt, ...mismatch }));
    await expect(client.caseAction(receipt.caseId, request, call)).rejects.toMatchObject({ code: 'response_identity_mismatch' });
  }
  fetch.mockResolvedValueOnce(Response.json({ error: { code: 'case_execution_unavailable' } }, { status: 503 }));
  await expect(client.caseAction(receipt.caseId, request, call)).rejects.toMatchObject({ status: 503, code: 'case_execution_unavailable' });
});

it('preserves the guarded Finance view and validates a single independent execution and refund linkage', () => {
  const { finance, staff, maker, customer } = fixtureCaseExecution();
  expect(CaseDetails.finance.parse(finance)).toEqual(finance);
  for (const [role, view] of [['staff', staff], ['maker', maker], ['customer', customer]] as const) {
    expect(CaseDetails[role].parse(view)).toEqual(view);
    for (const settlement of ['due','processing','failed','settled']) {
      const pendingMinor = settlement === 'settled' ? 0 : 1060;
      const record = { ...view, pendingMinor, decision: { ...view.decision, settlement } };
      expect(CaseDetails[role].parse(record)).toEqual(record);
      expect(CaseDetails[role].safeParse({ ...record, pendingMinor: 1060 - pendingMinor }).success).toBe(false);
    }
  }
  const last = staff.events[3];
  for (const change of [
    { role: 'OWN' }, { actorId: staff.events[1].actorId }, { details: { ...last.details, expectedVersion: 2 } },
    { actorId: staff.events[0].actorId }, { actorId: staff.events[2].actorId },
    { details: { ...last.details, amountMinor: 1060 } },
  ]) expect(CaseDetails.staff.safeParse({ ...staff, events: [...staff.events.slice(0, 3), { ...last, ...change }] }).success).toBe(false);
  for (const invalid of [
    { decision: { ...staff.decision, settlement: undefined } }, { decision: { ...staff.decision, amountMinor: 1061 }, pendingMinor: 1061 },
    { decision: { ...staff.decision, aggregateMinor: 1059 } },
    { status: 'awaiting_execution' }, { status: 'closed' }, { status: 'reversed' },
    { version: 3, events: staff.events.slice(0, 3) }, { version: 5, events: [...staff.events, {
      ...last, version: 5, details: { ...last.details, expectedVersion: 4 } }] },
  ]) expect(CaseDetails.staff.safeParse({ ...staff, ...invalid }).success).toBe(false);
  expect(CaseDetails.customer.safeParse(staff).success).toBe(false);
  expect(CaseDetails.maker.safeParse({ ...maker, events: [...maker.events.slice(0, 3), { ...maker.events[3], details: last.details }] }).success).toBe(false);
  expect(CaseDetails.finance.safeParse({ ...finance, events: staff.events.slice(0, 3) }).success).toBe(false);
  expect(CaseDetails.finance.safeParse({ ...finance, status: 'verifying' }).success).toBe(false);
});

it('requires a single release or maker response and the upheld review on a contested debit', () => {
  const { finance, staff } = fixtureCaseExecution();
  const released = { ...finance, decision: { ...finance.decision, makerResponse: undefined },
    events: [...finance.events.slice(0, 2), { ...finance.events[2], action: 'release', role: 'FIN',
      at: finance.decision.objectionDeadline }] };
  expect(CaseDetails.finance.parse(released)).toEqual(released);
  expect(CaseDetails.finance.safeParse({ ...released, decision: { ...released.decision, aggregateMinor: undefined } }).success).toBe(false);
  const contested = { ...finance, decision: { ...finance.decision, makerResponse: 'objected' },
    events: [...finance.events.slice(0, 2), { ...finance.events[2], action: 'object' }] };
  expect(CaseDetails.finance.safeParse(contested).success).toBe(false);
  const review = { version: 4, role: 'OWN', action: 'review', outcome: 'uphold', at: staff.events[3].at };
  const reviewed = { ...contested, version: 4, reviewMode: 'independent', events: [...contested.events, review] };
  expect(CaseDetails.finance.parse(reviewed)).toEqual(reviewed);
  expect(CaseDetails.finance.safeParse({ ...reviewed, events: [...contested.events, { ...review, outcome: 'reverse' }] }).success).toBe(false);
  expect(CaseDetails.finance.safeParse({ ...reviewed, events: [...contested.events, { ...released.events[2], version: 4 }, { ...review, version: 5 }], version: 5 }).success).toBe(false);
});

it('preserves mixed and credit-only order and Finance refunds without changing card-only records', () => {
  const refund = { amountMinor: 2120, reason: 'maker_canceled', status: 'settled', settledAt: '2026-12-07T15:10:00.000Z' };
  const schema = Order.shape.payment.shape.refunds;
  expect(schema.parse([refund])).toEqual([refund]);
  const trail = fixtureMoneyTrail();
  expect(MoneyTrail.parse(trail)).toEqual(trail);
  for (const cardMinor of [1620, 0]) {
    const creditMinor = refund.amountMinor - cardMinor;
    const split = { ...refund, creditMinor, cardMinor };
    expect(schema.parse([split])).toEqual([split]);
    for (const bad of [{ creditMinor: 0 }, { cardMinor: undefined }, { cardMinor: -1 }, { amountMinor: 2121 }]) {
      expect(schema.safeParse([{ ...split, ...bad }]).success).toBe(false);
    }
    const finance = { status: 'settled', amountMinor: cardMinor, creditMinor, obligationMinor: 2120,
      providerRefundId: cardMinor ? 'synthetic_refund' : null };
    const result = { ...trail, refunds: [finance] };
    expect(MoneyTrail.parse(result)).toEqual(result);
    for (const bad of [{ creditMinor: undefined }, { obligationMinor: 2119 }, { amountMinor: -1 },
      ...(!cardMinor ? [{ providerRefundId: 'unexpected' }] : [])]) {
      expect(MoneyTrail.safeParse({ ...trail, refunds: [{ ...finance, ...bad }] }).success).toBe(false);
    }
  }
});
