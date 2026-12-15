import { expect, it, vi } from 'vitest';
import { CreditBalance, CreditReceipt, OrderCredit, createApiClient, fixtureMixedCredit } from '../src';

const key = { idempotencyKey: 'synthetic-credit' };
const other = '00000000-0000-4000-8000-000000000999';
function harness(token: string | null = 'synthetic') {
  const fetch = vi.fn<typeof globalThis.fetch>();
  const client = createApiClient({ baseUrl: 'https://example.test', getToken: () => token, fetchImpl: fetch });
  const reply = (body: unknown) => fetch.mockResolvedValueOnce(Response.json(body));
  return { fetch, client, reply };
}

it('uses authenticated market and currency scopes and keeps Finance apply separate from buyer commands', async () => {
  const { orderId, scope, balance, order, reserve, reserved, applied, released, selection } = fixtureMixedCredit();
  const { fetch, client, reply } = harness();
  const query = '?marketId=' + scope.marketId + '&currency=USD';
  const path = '/orders/' + orderId + '/credit';
  reply(balance);
  expect(await client.creditBalance(scope)).toEqual(balance);
  reply(order);
  expect(await client.orderCredit(orderId, scope)).toEqual(order);
  reply({ ...order, reservation: null });
  expect((await client.orderCredit(orderId, scope)).reservation).toBeNull();
  reply(reserved);
  expect(await client.reserveCredit(orderId, reserve, key)).toEqual(reserved);
  reply(released);
  expect(await client.releaseCredit(orderId, selection, key)).toEqual(released);
  reply(applied);
  expect(await client.ops.applyCredit(orderId, selection, key)).toEqual(applied);
  expect(fetch.mock.calls.map(([url]) => url)).toEqual(['/credit/balance' + query, path + query, path + query,
    path + '/reserve', path + '/release', '/ops' + path + '/apply'].map(p => 'https://example.test/v1' + p));
  for (const [, init] of fetch.mock.calls) expect(new Headers(init?.headers).get('authorization')).toBe('Bearer synthetic');
  expect(fetch.mock.calls.slice(3).map(([, init]) => ({
    body: JSON.parse(String(init?.body)), key: new Headers(init?.headers).get('idempotency-key'), method: init?.method,
  }))).toEqual([reserve, selection, selection].map(body => ({ body, key: key.idempotencyKey, method: 'POST' })));
});

it('validates amount conservation, the reservation state and all credit projections', () => {
  const { order, balance, reserved, applied, released } = fixtureMixedCredit();
  expect(CreditBalance.parse(balance)).toEqual(balance);
  for (const bad of [{ availableMinor: 123 }, { issuedMinor: -1 }, { spentMinor: 1.5 }, { actorId: other }]) {
    expect(CreditBalance.safeParse({ ...balance, ...bad }).success).toBe(false);
  }
  for (const [status, restoredMinor] of [['reserved', 0], ['applied', 0], ['partially_restored', 1], ['restored', 500]]) {
    const reservation = { ...order.reservation, status, restoredMinor };
    expect(OrderCredit.parse({ ...order, reservation })).toEqual({ ...order, reservation });
    for (const patch of [{ restoredMinor: 501 }, { restoredMinor: restoredMinor ? 0 : 1 }, { cashDueMinor: 0 },
      { actorId: other }, { financeGrantId: other }]) {
      expect(OrderCredit.safeParse({ ...order, reservation: { ...reservation, ...patch } }).success).toBe(false);
    }
  }
  for (const bad of [{ ...reserved, id: other }, { ...applied, id: applied.reservationId }, { ...applied, cashDueMinor: 0 },
    { ...released, cashDueMinor: released.amountMinor }, { ...applied, availableMinor: 1000 }]) {
    expect(CreditReceipt.safeParse(bad).success).toBe(false);
  }
});

it('rejects wrong market, order, amount, operation, and reservation identities', async () => {
  const { orderId, scope, order, reserve, reserved, released, applied, selection } = fixtureMixedCredit();
  const { client, reply } = harness();
  const bad = { code: 'response_identity_mismatch' };
  for (const patch of [{ marketId: other }, { orderId: other }]) {
    reply({ ...order, ...patch });
    await expect(client.orderCredit(orderId, scope)).rejects.toMatchObject(bad);
  }
  reply({ ...reserved, amountMinor: 501 });
  await expect(client.reserveCredit(orderId, reserve, key)).rejects.toMatchObject(bad);
  reply(applied);
  await expect(client.releaseCredit(orderId, selection, key)).rejects.toMatchObject(bad);
  reply(released);
  await expect(client.ops.applyCredit(orderId, selection, key)).rejects.toMatchObject(bad);
  reply({ ...applied, reservationId: other });
  await expect(client.ops.applyCredit(orderId, selection, key)).rejects.toMatchObject(bad);
});

it('rejects an invalid or unauthenticated request before dispatch', async () => {
  const { orderId, scope, reserve, selection } = fixtureMixedCredit();
  const { client, fetch } = harness();
  const wrong = { ...scope, grantId: other };
  const extra = { ...reserve, actorId: other };
  for (const request of [
    client.creditBalance(wrong), client.orderCredit('not-an-id', scope),
    client.reserveCredit(orderId, extra, key), client.reserveCredit(orderId, { ...reserve, amountMinor: 0 }, key),
    client.releaseCredit(orderId, selection, { idempotencyKey: 'bad' }),
    client.ops.applyCredit(orderId, { ...selection, reservationId: 'invalid' }, key),
  ]) await expect(request).rejects.toMatchObject({ status: 422 });
  expect(fetch).not.toHaveBeenCalled();
  await expect(harness(null).client.creditBalance(scope)).rejects.toMatchObject({ status: 401 });
});
