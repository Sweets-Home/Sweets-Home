import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx } from '../../../src/db/pool';
import { handoffCodeFor } from '../../../src/modules/handoff/code';
import { moveCredit } from '../../../src/modules/operations/credit';
import { accept, api, checkoutOne, drain, getOrderAs, placeConfirmedOrder, releaseToMaker, setupPayment,
  type Sandbox } from '../../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS as S } from '../../../src/sandbox/seed';
import { freshWorld } from '../../helpers/sandbox';

const { people: P, markets: M } = S;
const market = { marketId: M.pilot, currency: 'USD' as const };
const query = '?' + new URLSearchParams(market);
const purchase = { makerId: C.makers.a, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 };
const election = { ...market, amountMinor: 500, tender: 'mixed' };
const empty = { currency: 'USD', issuedMinor: 0, heldMinor: 0, spentMinor: 0, availableMinor: 0 };
const uuid = expect.stringMatching(/^[0-9a-f-]{36}$/);

describe('sandbox credit over HTTP', () => {
  let sb: Sandbox;
  let orderId: string;
  const path = () => '/v1/orders/' + orderId + '/credit';
  const balance = (who: string | null = P.buyer1) => api(sb, who, 'GET', '/v1/credit/balance' + query);
  const lookup = (who: string | null = P.buyer1) => api(sb, who, 'GET', path() + query);
  const reserve = (key: string = randomUUID(), body: object = election) =>
    api(sb, P.buyer1, 'POST', path() + '/reserve', body, { idempotencyKey: key });
  const release = (reservationId: string, key: string = randomUUID(), who: string = P.buyer1) =>
    api(sb, who, 'POST', path() + '/release', { ...market, reservationId }, { idempotencyKey: key });
  const apply = (reservationId: string, key: string = randomUUID(), who: string = P.founderA) =>
    api(sb, who, 'POST', '/v1/ops/orders/' + orderId + '/credit/apply', { ...market, reservationId }, { idempotencyKey: key });
  const accepted = async () => {
    await releaseToMaker(sb);
    expect((await accept(sb, P.makerA, orderId)).status).toBe(202);
    await drain(sb);
  };
  const propose = async () => {
    const source = await placeConfirmedOrder(sb, P.buyer1, { ...purchase, makerPersonId: P.makerA,
      listingVersionId: C.versions.maamoul, quantity: 2, expectedTotalMinor: 3816 });
    const code = handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, source);
    expect((await api(sb, P.makerA, 'POST', '/v1/orders/' + source + '/handoffs/code', { code })).status).toBe(200);
    const proposal = await api(sb, P.support, 'POST', '/v1/ops/approvals/goodwill-credits',
      { orderId: source, amountMinor: 2300, reason: 'Synthetic allowance' });
    expect(proposal.status).toBe(201);
    return proposal.body;
  };
  const approve = async ({ requestId, termsHash }: { requestId: string; termsHash: string }) => {
    const decision = await api(sb, P.founderB, 'POST', '/v1/ops/approvals/' + requestId + '/decisions',
      { termsHash, decision: 'approve' });
    expect(decision.body.status).toBe('approved');
    await drain(sb);
  };
  const checkout = async () => {
    const result = await checkoutOne(sb, P.buyer1, purchase);
    expect(result.status).toBe(201);
    orderId = result.body.orders[0].sellerOrderId;
  };
  const fundedOrder = async () => {
    await approve(await propose());
    await checkout();
  };

  beforeEach(async () => {
    ({ sb } = await freshWorld());
    await setupPayment(sb, P.buyer1);
  });
  afterEach(async () => { await sb?.app.close(); });

  it('uses only executed goodwill, replays one reservation and resumes one net charge after Finance applies it', async () => {
    const proposal = await propose();
    await checkout();
    expect(await balance()).toMatchObject({ status: 200, body: empty, headers: { 'cache-control': 'no-store' } });
    const key = randomUUID();
    expect(await reserve(key)).toMatchObject({ status: 409, body: { error: { code: 'insufficient_credit' } } });
    await approve(proposal);
    expect((await balance()).body).toEqual({ ...empty, issuedMinor: 2300, availableMinor: 2300 });
    expect((await balance(P.buyer2)).body).toEqual(empty);
    const pair = await Promise.all([reserve(key), reserve(key)]);
    expect(pair.map(r => r.headers['idempotent-replayed']).sort()).toEqual(['false', 'true']);
    const { id } = pair[0].body;
    const receipt = { id, kind: 'reserve', reservationId: id, amountMinor: 500, cashDueMinor: 1620 };
    expect(id).toEqual(uuid);
    for (const result of pair) {
      expect(result.status).toBe(200);
      expect(result.body).toEqual(receipt);
      expect(result.headers['cache-control']).toBe('no-store');
    }
    expect(await reserve(key, { ...election, amountMinor: 499 })).toMatchObject({
      status: 409, body: { error: { code: 'idempotency_key_reused' } },
    });
    const held = { reservationId: id, status: 'reserved', amountMinor: 500, cashDueMinor: 1620, restoredMinor: 0 };
    for (const actor of [P.buyer1, P.founderA]) {
      const result = await lookup(actor);
      expect(result.headers['cache-control']).toBe('no-store');
      expect(result.body).toEqual({ ...market, orderId, reservation: held });
    }
    expect((await balance()).body).toEqual({ ...empty, issuedMinor: 2300, heldMinor: 500, availableMinor: 1800 });
    const applyKey = randomUUID();
    expect((await apply(id, applyKey)).status).toBe(409);
    await accepted();
    expect(sb.fake.chargeCount()).toBe(1);
    const result = await apply(id, applyKey);
    expect(result.body).toEqual({ id: uuid, kind: 'apply', reservationId: id, amountMinor: 500, cashDueMinor: 1620 });
    expect((await release(id)).status).toBe(409);
    await drain(sb);
    expect((await lookup()).body.reservation).toEqual({ ...held, status: 'applied' });
    expect((await balance()).body).toEqual({ ...empty, issuedMinor: 2300, spentMinor: 500, availableMinor: 1800 });
    expect((await reserve(key)).body).toEqual(receipt);
    expect(await apply(id, applyKey)).toMatchObject({
      status: 200, body: result.body, headers: { 'idempotent-replayed': 'true' },
    });
    expect(sb.fake.calls.createCharge.map(c => c.amountMinor)).toEqual([3816, 1620]);
    const { version } = (await getOrderAs(sb, P.makerA, orderId)).body;
    expect((await api(sb, P.makerA, 'POST', '/v1/orders/' + orderId + '/maker-cancel',
      { expectedVersion: version, reason: 'Synthetic outage', disposition: 'waste' })).status).toBe(200);
    await drain(sb);
    expect((await lookup()).body.reservation).toEqual({ ...held, status: 'restored', restoredMinor: 500 });
    expect((await balance()).body.availableMinor).toBe(2300);
  });

  it('recovers the current hold after a new election, then shows only the settled credit part of a partial refund', async () => {
    await fundedOrder();
    const oldKey = randomUUID();
    const first = (await reserve(oldKey)).body;
    expect((await release(first.id)).status).toBe(200);
    const { id } = (await reserve()).body;
    expect(id).not.toBe(first.id);
    expect((await reserve(oldKey)).body).toEqual(first);
    expect((await lookup()).body.reservation.reservationId).toBe(id);
    await accepted();
    expect((await apply(first.id)).status).toBe(409);
    expect((await apply(id)).status).toBe(200);
    await drain(sb);
    const code = handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, orderId);
    expect((await api(sb, P.makerA, 'POST', '/v1/orders/' + orderId + '/handoffs/code', { code })).status).toBe(200);
    const proposal = await api(sb, P.support, 'POST', '/v1/ops/approvals/manual-refunds',
      { orderId, amountMinor: 1700, reason: 'Synthetic partial remedy' });
    expect(proposal.status).toBe(201);
    await approve(proposal.body);
    expect(sb.fake.calls.createRefund.map(r => r.amountMinor)).toEqual([1620]);
    expect((await lookup(P.founderA)).body).toEqual({ ...market, orderId, reservation: {
      reservationId: id, status: 'partially_restored', amountMinor: 500, cashDueMinor: 1620, restoredMinor: 80,
    } });
    expect((await balance()).body).toEqual({ ...empty, issuedMinor: 2300, availableMinor: 1880, spentMinor: 420 });
  });

  it('requires explicit mixed tender, a positive card remainder, exact market, and the signed-in buyer', async () => {
    await fundedOrder();
    expect((await balance(null)).status).toBe(401);
    expect((await lookup(null)).status).toBe(401);
    expect((await api(sb, null, 'POST', path() + '/reserve', election)).status).toBe(401);
    expect((await api(sb, P.buyer1, 'GET', '/v1/credit/balance' + query + '&personId=' + P.buyer2)).status).toBe(422);
    expect((await api(sb, P.buyer1, 'GET', path() + query + '&marketId=' + M.london)).status).toBe(422);
    expect((await api(sb, P.buyer1, 'GET', path() + query.replace(M.pilot, M.london))).status).toBe(404);
    expect((await reserve('short')).status).toBe(422);
    for (const body of [
      { ...market, amountMinor: 500 }, { ...election, tender: 'card' }, { ...election, customerId: P.buyer2 },
      { ...election, actorId: P.founderA }, { ...election, id: randomUUID() }, { ...election, kind: 'refund' },
      { ...election, currency: 'GBP' }, ...[0, -1, 1.5, '50', 2147483648].map(amountMinor => ({ ...election, amountMinor })),
    ]) expect((await reserve(randomUUID(), body)).status).toBe(422);
    expect((await reserve(randomUUID(), { ...election, marketId: M.london })).status).toBe(404);
    expect((await reserve(randomUUID(), { ...election, amountMinor: 2120 })).status).toBe(409);
    for (const who of [P.buyer2, P.makerA, P.support, P.founderB]) {
      expect((await lookup(who)).status).toBe(404);
      expect((await api(sb, who, 'POST', path() + '/reserve', election)).status).toBe(404);
    }
    expect((await lookup()).body).toEqual({ ...market, orderId, reservation: null });
    await accepted();
    expect(sb.fake.calls.createCharge.map(c => c.amountMinor)).toEqual([3816, 2120]);
    expect((await balance()).body.availableMinor).toBe(2300);
  });

  it('only lets the buyer release the exact hold and resumes the original full card charge once', async () => {
    await fundedOrder();
    const { id } = (await reserve()).body;
    expect((await release(id, randomUUID(), P.buyer2)).status).toBe(404);
    expect((await release(id, randomUUID(), P.founderA)).status).toBe(404);
    expect((await release(randomUUID())).status).toBe(409);
    await accepted();
    expect(sb.fake.chargeCount()).toBe(1);
    const key = randomUUID();
    const result = await release(id, key);
    expect(result.body).toEqual({ id: uuid, kind: 'release', reservationId: id, amountMinor: 500, cashDueMinor: 2120 });
    expect((await release(id, key)).body).toEqual(result.body);
    expect((await release(id)).status).toBe(409);
    expect((await apply(id)).status).toBe(409);
    expect((await lookup()).body.reservation).toBeNull();
    await drain(sb);
    expect(sb.fake.calls.createCharge.map(c => c.amountMinor)).toEqual([3816, 2120]);
    expect((await balance()).body.availableMinor).toBe(2300);
  });

  it('keeps legacy holds private and cannot release or apply them through mixed routes', async () => {
    await fundedOrder();
    const id = randomUUID();
    await withTx(sb.deps.pool, tx => moveCredit(tx, sb.deps, P.buyer1,
      { ...market, id, orderId, kind: 'reserve', amountMinor: 500 }));
    await accepted();
    expect((await lookup(P.founderA)).body.reservation).toBeNull();
    expect((await release(id)).status).toBe(409);
    expect((await apply(id)).status).toBe(409);
    expect((await balance()).body.heldMinor).toBe(500);
    expect(sb.fake.chargeCount()).toBe(1);
  });

  it('binds the application to a separate current Finance grant even on an idempotent replay after waiting', async () => {
    await fundedOrder();
    const { id } = (await reserve()).body;
    await accepted();
    const grant = (who: string, marketId: string) => sb.deps.pool.query(
      "INSERT INTO role_grants (person_id,role,market_id,granted_at) VALUES ($1,'FIN',$2,$3)",
      [who, marketId, sb.clock.now()]);
    await grant(P.buyer2, M.london);
    await grant(P.makerA, M.pilot);
    await grant(P.buyer1, M.pilot);
    for (const who of [P.support, P.buyer2, P.founderB]) expect((await apply(id, randomUUID(), who)).status).toBe(403);
    for (const who of [P.buyer1, P.makerA]) expect((await apply(id, randomUUID(), who)).status).toBe(404);
    expect((await lookup(P.makerA)).status).toBe(404);
    expect((await lookup(P.buyer2)).status).toBe(404);
    const key = randomUUID();
    expect((await apply(id, key)).status).toBe(200);
    const other = await sb.deps.pool.connect();
    try {
      await other.query('BEGIN');
      const { rows: [{ pid }] } = await other.query('SELECT pg_backend_pid() AS pid');
      await other.query(`UPDATE role_grants SET revoked_at=$1,revoked_by=$2,revoke_reason='Synthetic rotation'
        WHERE role='FIN' AND person_id=$3`, [sb.clock.now(), P.founderB, P.founderA]);
      const replay = apply(id, key);
      const reading = lookup(P.founderA);
      await vi.waitFor(async () => {
        const blocked = await sb.deps.pool.query('SELECT 1 FROM pg_stat_activity WHERE $1=ANY(pg_blocking_pids(pid))', [pid]);
        expect(blocked.rowCount).toBe(2);
      }, { timeout: 5000 });
      await other.query('COMMIT');
      expect((await replay).status).toBe(403);
      expect((await reading).status).toBe(404);
    } finally { await other.query('ROLLBACK'); other.release(); }
    expect((await lookup(P.founderA)).status).toBe(404);
    await grant(P.founderA, M.pilot);
    expect((await apply(id, key)).status).toBe(403);
    expect((await lookup(P.founderA)).body.reservation.status).toBe('applied');
    await drain(sb);
    expect(sb.fake.calls.createCharge.map(c => c.amountMinor)).toEqual([3816, 1620]);
  });

  it('checks the supplied market Finance scope before looking up any order', async () => {
    await checkout();
    for (const target of [orderId, randomUUID()]) {
      const result = await api(sb, P.support, 'POST', '/v1/ops/orders/' + target + '/credit/apply',
        { ...market, reservationId: randomUUID() });
      expect(result).toMatchObject({ status: 403, body: { error: { code: 'missing_grant' } } });
    }
  });

  it('fences new work, lookups and cached receipts when the sandbox or provider scope changes', async () => {
    await fundedOrder();
    const key = randomUUID();
    const { id } = (await reserve(key)).body;
    sb.deps.config.RESTORE_FENCE = '1';
    expect((await reserve(key)).status).toBe(503);
    expect((await balance()).status).toBe(503);
    expect((await lookup()).status).toBe(503);
    sb.deps.config.RESTORE_FENCE = '0';
    sb.deps.config.PAYMENT_PROVIDER = 'stripe';
    expect((await reserve(key)).status).toBe(503);
    expect((await release(id)).status).toBe(503);
    expect((await balance()).status).toBe(503);
    expect((await lookup()).status).toBe(503);
    sb.deps.config.PAYMENT_PROVIDER = 'fake';
    Object.assign(sb.fake, { account: 'another-sandbox-account' });
    expect((await reserve(key)).status).toBe(409);
    expect((await lookup()).status).toBe(409);
    expect((await release(id)).status).toBe(409);
    expect((await balance()).body.heldMinor).toBe(500);
  });
});
