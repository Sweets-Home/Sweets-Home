import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { withTx } from '../../../src/db/pool';
import { accountBalance, ACCOUNTS as A } from '../../../src/modules/ledger/journals';
import { confirmMissingItem } from '../../../src/modules/operations/remedies';
import { api, drain, getOrderAs, type Sandbox } from '../../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../../../src/sandbox/seed';
import { freshWorld } from '../../helpers/sandbox';
import { prepare } from './fixture';

const P = SANDBOX_IDS.people;
describe('partial quantity and allocated tax reversals', () => {
  let sb: Sandbox;
  const rows = async (sql: string, args: unknown[] = []) => (await sb.deps.pool.query(sql, args)).rows;
  const balance = (account: string, owner?: string) => accountBalance(sb.deps.pool, account, owner, 'USD');
  const issue = (orderId: string, input: object, actor: string = P.makerA, key?: string) =>
    api(sb, actor, 'POST', `/v1/orders/${orderId}/missing-items`, input, { idempotencyKey: key });
  const part = (lineId: string, quantity = 1) => ({ lineId, quantity, eventId: randomUUID() });

  beforeEach(async () => { ({ sb } = await freshWorld()); });
  afterEach(async () => { await sb?.app.close(); });

  it('preserves the recovery fixture four-argument whole-line call and replay on a zero-tax sale', async () => {
    const { orderId: sellerOrderId, lineId, complete } = await prepare(sb, [
      { unitPriceMinor: 1000, quantity: 1 }, { unitPriceMinor: 3000, quantity: 1 },
    ]);
    await complete();
    const now = sb.clock.now();
    const legacy = () => withTx(sb.deps.pool, tx =>
      confirmMissingItem(tx, P.makerA, () => now, { orderId: sellerOrderId, lineId }));
    const first = await legacy();
    expect(first).toMatchObject({ amountMinor: 1060, alreadyConfirmed: false });
    expect(await legacy()).toEqual({ ...first, alreadyConfirmed: true });
    await drain(sb);
    expect(await rows('SELECT amount_minor FROM maker_adjustments')).toEqual([{ amount_minor: -840 }]);
    expect(await rows('SELECT id, status FROM refunds')).toEqual([{ id: first.refundId, status: 'settled' }]);
  });

  it('requires explicit configuration before a zero-tax partial claim or its replay', async () => {
    const { orderId, lineId, complete } = await prepare(sb, [{ unitPriceMinor: 1000, quantity: 2 }]);
    await complete();
    const claim = { orderId, ...part(lineId) };
    const unconfigured = () => withTx(sb.deps.pool, tx => confirmMissingItem(tx, P.makerA, () => sb.clock.now(), claim));
    await expect(unconfigured()).rejects.toMatchObject({ code: 'missing_refund_configuration', httpStatus: 403 });
    expect(await rows('SELECT id FROM refunds')).toHaveLength(0);
    expect((await issue(orderId, { lineId, quantity: claim.quantity, eventId: claim.eventId })).status).toBe(200);
    await expect(unconfigured()).rejects.toMatchObject({ code: 'missing_refund_configuration', httpStatus: 403 });
    expect(await rows('SELECT amount_minor FROM owed_remedies')).toEqual([{ amount_minor: 1060 }]);
  });

  it('requires explicit configuration before a taxable whole-line claim or its replay even with a valid binding', async () => {
    const { orderId, lineId, complete } = await prepare(sb);
    await complete();
    const unconfigured = () => withTx(sb.deps.pool, tx =>
      confirmMissingItem(tx, P.makerA, () => sb.clock.now(), { orderId, lineId }));
    await expect(unconfigured()).rejects.toMatchObject({ code: 'missing_refund_configuration', httpStatus: 403 });
    expect(await rows('SELECT id FROM refunds')).toHaveLength(0);
    expect((await issue(orderId, { lineId })).status).toBe(200);
    await expect(unconfigured()).rejects.toMatchObject({ code: 'missing_refund_configuration', httpStatus: 403 });
    expect(await rows('SELECT amount_minor FROM owed_remedies')).toEqual([{ amount_minor: 4480 }]);
  });

  it('settles F2 once and preserves the captured receipt, earned delivery, tax liability and processing cost', async () => {
    const { orderId, lineId, complete } = await prepare(sb);
    await complete();
    const before = (await getOrderAs(sb, P.buyer1, orderId)).body;
    expect(before.totals).toEqual({ netProductMinor: 4000, serviceFeeMinor: 240, deliveryMinor: 800, taxMinor: 240, totalMinor: 5280 });
    const fee = await balance(A.processingExpense);
    const input = part(lineId);
    const [a, b] = await Promise.all([issue(orderId, input), issue(orderId, input)]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect([a.body.alreadyConfirmed, b.body.alreadyConfirmed].sort()).toEqual([false, true]);
    expect(a.body).toMatchObject({ amountMinor: 1120, refundId: b.body.refundId, owedRemedyId: b.body.owedRemedyId,
      allocation: { quantity: 1, productMinor: 1000, discountMinor: 0, serviceFeeMinor: 60, taxMinor: 60, commissionMinor: 160 } });
    expect(await balance(A.refundObligation)).toBe(-1120);
    await drain(sb);
    expect((await issue(orderId, input)).body.refundId).toBe(a.body.refundId);
    expect(await rows('SELECT r.status, rr.amount_minor FROM refunds r JOIN refund_reservations rr ON rr.id=r.reservation_id'))
      .toEqual([{ status: 'settled', amount_minor: 1120 }]);
    const after = (await getOrderAs(sb, P.buyer1, orderId)).body;
    expect(after).toMatchObject({ status: 'completed', totals: before.totals, items: before.items });
    expect(await balance(A.makerPayable, C.makers.a)).toBe(-3320);
    expect(await balance(A.serviceFeeRevenue)).toBe(-180);
    expect(await balance(A.commissionRevenue)).toBe(-480);
    expect(await balance(A.taxPayable)).toBe(-180);
    expect(await balance(A.refundObligation)).toBe(0);
    expect(await balance(A.processingExpense)).toBe(fee);
    expect(await balance(A.processorClearing) + fee).toBe(4160);
    expect(await rows('SELECT amount_minor FROM maker_adjustments')).toEqual([{ amount_minor: -840 }]);
    expect(await rows('SELECT status, amount_minor FROM payables')).toEqual([{ status: 'earned', amount_minor: 4160 }]);
    expect(sb.fake.calls.createRefund).toHaveLength(1);
  });

  it('requires pre-capture, exact test-only tax terms and never trusts amounts from the request', async () => {
    const { bind, tax, lineId, orderId, complete } = await prepare(sb);
    await expect(bind(tax, { ...sb.deps.config, APP_ENV: 'sandbox' })).rejects.toThrow(/test/);
    await expect(bind(tax, { ...sb.deps.config, PAYMENT_PROVIDER: 'stripe' })).rejects.toThrow(/test/);
    await expect(bind({ ...tax, deliveryTaxMinor: 1 })).rejects.toThrow(/tax/);
    await expect(bind({ ...tax, lines: [{ ...tax.lines[0], lineId: randomUUID() }] })).rejects.toThrow(/tax/);
    await expect(bind({ ...tax, lines: [tax.lines[0], tax.lines[0]] })).rejects.toThrow();
    await bind();
    await bind();
    await expect(bind({ ...tax, policyVersion: 'changed' })).rejects.toThrow(/tax/);
    await complete(false);
    const input = part(lineId);
    for (const extra of [{ taxMinor: 60 }, { amountMinor: 1120 }, { quantity: 0 }, { quantity: 1.1 }]) {
      expect((await issue(orderId, { ...input, ...extra })).status).toBe(422);
    }
    expect((await issue(orderId, { lineId, quantity: 1 })).status).toBe(422);
    expect((await issue(orderId, { lineId, eventId: randomUUID() })).status).toBe(422);
    expect((await issue(orderId, part(randomUUID()))).status).toBe(404);
    expect((await issue(orderId, input, P.buyer1)).status).toBe(404);
    expect((await issue(orderId, input, P.makerB)).status).toBe(404);
    expect(await rows('SELECT id FROM refunds')).toHaveLength(0);
    await expect(rows('DELETE FROM synthetic_order_taxes')).rejects.toThrow(/append-only/);
  });

  it('rejects unallocated tax even on a verified capture and refuses to invent terms afterwards', async () => {
    const { bind, orderId, lineId, complete } = await prepare(sb);
    await complete(false);
    await expect(bind()).rejects.toThrow(/tax/);
    expect((await issue(orderId, part(lineId))).status).toBe(422);
    expect((await issue(orderId, { lineId })).status).toBe(422);
    expect(await rows('SELECT id FROM refunds')).toHaveLength(0);
  });

  it('serializes excess quantities and event replay and includes every obligation in the approval total', async () => {
    const { orderId, lineId, complete } = await prepare(sb);
    await complete();
    const first = part(lineId);
    const key = randomUUID();
    expect((await issue(orderId, first, P.makerA, key)).status).toBe(200);
    expect((await issue(orderId, first, P.makerA, key)).headers['idempotent-replayed']).toBe('true');
    expect((await issue(orderId, { ...first, quantity: 2 })).status).toBe(409);
    const results = await Promise.all([issue(orderId, part(lineId, 2)), issue(orderId, part(lineId, 2))]);
    expect(results.map(r => r.status).sort()).toEqual([200, 409]);
    expect((await issue(orderId, { lineId })).status).toBe(409);
    expect((await issue(orderId, part(lineId))).status).toBe(200);
    expect((await issue(orderId, part(lineId))).status).toBe(409);
    expect(await rows('SELECT sum(quantity) AS units,sum(amount_minor) AS amount FROM owed_remedies'))
      .toEqual([{ units: 4, amount: 4480 }]);
    const proposal = await api(sb, P.support, 'POST', '/v1/ops/approvals/goodwill-credits',
      { orderId, amountMinor: 100, reason: 'Additional goodwill' });
    expect(proposal.body).toMatchObject({ aggregateMinor: 4580, requiredSlots: [['LEAD', 'OWN']] });
    expect(await balance(A.makerPayable, C.makers.a)).toBe(-800);
    expect(await balance(A.taxPayable)).toBe(0);
  });

  it('never mixes whole-line and repeated partial claims on the same line', async () => {
    const { orderId, lineId, complete } = await prepare(sb, [{ unitPriceMinor: 101, quantity: 3 }]);
    await complete();
    const [whole, slice] = await Promise.all([issue(orderId, { lineId }), issue(orderId, part(lineId))]);
    expect([whole.status, slice.status].sort()).toEqual([200, 409]);
    expect(await rows('SELECT id FROM owed_remedies')).toHaveLength(1);
    if (whole.status === 200) expect((await issue(orderId, { lineId })).body.alreadyConfirmed).toBe(true);
    else expect((await issue(orderId, { lineId })).status).toBe(409);
  });

  it('recomputes retained commission, reconciles discount and residual cents, and leaves delivery tax intact', async () => {
    const { orderId, lineId, complete } = await prepare(sb,
      [{ unitPriceMinor: 101, quantity: 3, productTaxMinor: 17, feeTaxMinor: 2 }], 2, 3);
    await complete();
    const amounts = [];
    for (const retained of [201, 101, 0]) {
      const response = await issue(orderId, part(lineId));
      expect(response.status).toBe(200);
      amounts.push(response.body.amountMinor);
      expect(await balance(A.commissionRevenue)).toBe(-Math.round(retained * 0.16) || 0);
    }
    expect(amounts.reduce((n, v) => n + v, 0)).toBe(338);
    expect(await balance(A.makerPayable, C.makers.a)).toBe(-800);
    expect(await balance(A.taxPayable)).toBe(-3);
    expect(await balance(A.serviceFeeRevenue)).toBe(0);
    expect(await rows('SELECT sum(discount_minor) AS discount FROM owed_remedies')).toEqual([{ discount: 2 }]);
  });

  it('refunds F10 original per-line fee allocations and rejects event reuse across lines', async () => {
    const { orderId, lines, price, complete } = await prepare(sb,
      [{ unitPriceMinor: 2500, quantity: 1 }, { unitPriceMinor: 1500, quantity: 1 }], 333, 0, 0);
    await complete();
    const first = part(lines[0].lineId);
    const r = await issue(orderId, first);
    expect(r.body).toMatchObject({ amountMinor: 2292 + price.lines[0].serviceFeeMinor,
      allocation: { productMinor: 2292, discountMinor: 208, taxMinor: 0 } });
    expect((await issue(orderId, { ...first, lineId: lines[1].lineId })).status).toBe(409);
    expect((await issue(orderId, { lineId: lines[1].lineId })).body.amountMinor).toBe(1375 + price.lines[1].serviceFeeMinor);
    expect(await rows('SELECT sum(amount_minor) AS total FROM refund_reservations')).toEqual([{ total: 3887 }]);
    expect(await balance(A.commissionRevenue)).toBe(0);
    expect(await balance(A.serviceFeeRevenue)).toBe(0);
    expect(await balance(A.makerPayable, C.makers.a)).toBe(0);
  });

  it('migrates an existing whole-line remedy without replacing its identity or reopening quantity', async () => {
    const { orderId, lineId, complete } = await prepare(sb, [{ unitPriceMinor: 350, quantity: 3 }]);
    await complete();
    const whole = (await issue(orderId, { lineId })).body;
    const migration = (name: string) => readFile(new URL(`../../../src/db/migrations/${name}.sql`, import.meta.url), 'utf8');
    await withTx(sb.deps.pool, async tx => {
      // Shadow only the remedy tables in this owned test database. Use real public order and refund FKs.
      await tx.query('SAVEPOINT before_upgrade');
      await tx.query('CREATE SCHEMA tax_upgrade');
      await tx.query('SET LOCAL search_path TO tax_upgrade, public');
      await tx.query(await migration('012_remedies'));
      await tx.query(`INSERT INTO owed_remedies
        SELECT id, remedy_key, seller_order_id, line_id, kind, amount_minor, confirmed_by, reservation_id, refund_id, created_at
          FROM public.owed_remedies`);
      await tx.query(await migration('018_partial_refunds'));
      const missing = (claim: { lineId: string; quantity?: number; eventId?: string }) =>
        confirmMissingItem(tx, P.makerA, () => sb.clock.now(), { orderId, ...claim }, sb.deps.config);
      expect(await missing({ lineId })).toEqual({ ...whole, alreadyConfirmed: true });
      await expect(missing(part(lineId))).rejects.toThrow(/quantity/);
      expect((await tx.query('SELECT id, quantity FROM owed_remedies')).rows).toEqual([{ id: whole.owedRemedyId, quantity: null }]);
      await tx.query('ROLLBACK TO before_upgrade');
    });
  });

  it('retains the right commission when allocated rounding pennies differ from the new order rate', async () => {
    const { orderId, price, complete } = await prepare(sb, [
      { unitPriceMinor: 3, quantity: 1 }, { unitPriceMinor: 3, quantity: 1 },
    ]);
    await complete();
    const line = price.lines.find(l => l.commissionMinor === 0)!;
    expect(price.commissionMinor).toBe(1);
    const result = await issue(orderId, part(line.lineId));
    expect(result.body).toMatchObject({ amountMinor: 3, allocation: { commissionMinor: 1 } });
    expect(await balance(A.commissionRevenue)).toBe(0);
    expect(await balance(A.makerPayable, C.makers.a)).toBe(-803);
  });

  it('keeps exempt lines tax-free and refreshes an existing goodwill proposal after a partial claim', async () => {
    const { orderId, lines, complete } = await prepare(sb, [
      { unitPriceMinor: 1000, quantity: 2 }, { unitPriceMinor: 1000, quantity: 1, productTaxMinor: 60, feeTaxMinor: 4 },
    ], 0, 5);
    await complete();
    const proposal = await api(sb, P.support, 'POST', '/v1/ops/approvals/goodwill-credits',
      { orderId, amountMinor: 500, reason: 'Pending goodwill' });
    expect(proposal.body.aggregateMinor).toBe(500);
    expect((await issue(orderId, part(lines[0].lineId))).body).toMatchObject({ amountMinor: 1060, allocation: { taxMinor: 0 } });
    const stale = await api(sb, P.support, 'POST', `/v1/ops/approvals/${proposal.body.requestId}/decisions`,
      { termsHash: proposal.body.termsHash, decision: 'approve' });
    expect(stale).toMatchObject({ status: 409, body: { error: { code: 'terms_changed', aggregateMinor: 1560 } } });
    expect((await issue(orderId, { lineId: lines[1].lineId })).body.amountMinor).toBe(1124);
    expect(await balance(A.taxPayable)).toBe(-5);
    expect(await rows('SELECT id FROM customer_credits')).toHaveLength(0);
  });

  it('keeps failed partial cash reserved, respects approved promises, then settles on the existing reservation', async () => {
    const { orderId, lineId, complete } = await prepare(sb);
    await complete();
    sb.fake.scriptRefunds('fail');
    const first = part(lineId);
    const receipt = (await issue(orderId, first)).body;
    await drain(sb);
    const [failed] = await rows('SELECT id, status FROM refunds');
    expect(failed.status).toBe('failed');
    expect((await issue(orderId, first)).body.refundId).toBe(receipt.refundId);
    const proposal = await api(sb, P.founderB, 'POST', '/v1/ops/approvals/manual-refunds',
      { orderId, amountMinor: 3500, reason: 'Separate covered remedy' });
    const approve = await api(sb, P.founderB, 'POST', `/v1/ops/approvals/${proposal.body.requestId}/decisions`,
      { termsHash: proposal.body.termsHash, decision: 'approve' });
    expect(approve.body.status).toBe('approved');
    expect(await issue(orderId, part(lineId))).toMatchObject({ status: 409, body: { error: { code: 'exceeds_refundable', refundableMinor: 660 } } });
    expect((await api(sb, P.founderA, 'POST', `/v1/ops/refunds/${failed.id}/retry`, { reason: 'Verified failure' })).status).toBe(201);
    await drain(sb);
    expect(await rows(`SELECT rr.amount_minor,r.status FROM refund_reservations rr JOIN refunds r ON r.reservation_id=rr.id
      WHERE rr.reason='missing_item' AND r.status='settled'`)).toEqual([{ amount_minor: 1120, status: 'settled' }]);
    expect(await rows('SELECT id FROM owed_remedies')).toHaveLength(1);
    expect(await rows('SELECT amount_minor FROM maker_adjustments')).toEqual([{ amount_minor: -840 }]);
  });
});
