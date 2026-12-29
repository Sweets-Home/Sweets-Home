import { randomUUID } from 'node:crypto';
import { basketDigest } from '@sah/domain';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { withTx } from '../../../src/db/pool';
import { addStock } from '../../../src/modules/inventory/stock';
import { accountBalance, ACCOUNTS, postJournal } from '../../../src/modules/ledger/journals';
import type { ProviderTransaction } from '../../../src/modules/payments/provider';
import { reconcileBankBatch, reviewBankBatch } from '../../../src/modules/reconciliation/bank';
import { accept, api, drain, getOrderAs, placeConfirmedOrder, releaseToMaker, setupPayment, type Sandbox } from '../../../src/sandbox/driver';
import { CATALOG_IDS as C, SANDBOX_IDS } from '../../../src/sandbox/seed';
import { freshWorld } from '../../helpers/sandbox';

const { people: P, markets: M } = SANDBOX_IDS;
const brownies = { makerId: C.makers.a, makerPersonId: P.makerA, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 };
const marketId = M.pilot;
let sb: Sandbox;
beforeEach(async () => { ({ sb } = await freshWorld()); });
afterEach(async () => { vi.restoreAllMocks(); await sb?.app.close(); });

const run = () => api(sb, P.founderA, 'POST', '/v1/ops/reconciliation/runs', { marketId, localDate: '2026-12-07' });
const report = () => sb.fake.listTransactions({ from: new Date('2026-12-07T00:00Z'), to: new Date('2026-12-08T00:00Z') });
const submit = (input: unknown, person: string = P.founderA) => reconcileBankBatch(sb.deps, person, input);
const review = (batchId: string, person: string = P.founderA) => reviewBankBatch(sb.deps, person, { marketId, batchId });
const line = (orderId: string, t: ProviderTransaction) => ({
  orderId, kind: t.kind, objectId: t.objectId, transactionId: t.transactionId, createdAt: t.createdAt.toISOString(),
});
function fixture(lines: ReturnType<typeof line>[], amountMinor: number) {
  return { marketId, currency: 'USD', batchRef: 'synthetic-group-1', processorBatchMinor: amountMinor, lines,
    bank: { reference: 'synthetic-bank-1', amountMinor, currency: 'USD', postedAt: sb.clock.now().toISOString() } };
}
async function one() {
  await setupPayment(sb, P.buyer1);
  const id = await placeConfirmedOrder(sb, P.buyer1, brownies);
  const [charge] = await report();
  return fixture([line(id, charge)], charge.netMinor);
}

/** The buyer asks, the maker prices it and both approve (P03-07). */
async function agreeChange(orderId: string, deltaMinor: number) {
  const at = '/v1/orders/' + orderId;
  const change = await api(sb, P.buyer1, 'POST', at + '/changes', { expectedVersion: 1, note: 'Synthetic change' });
  const revision = await api(sb, P.makerA, 'POST', at + '/revisions', { expectedVersion: 1, changeId: change.body.changeId, deltaMinor });
  expect(revision.status, JSON.stringify(revision.body)).toBe(201);
  for (const person of [P.buyer1, P.makerA]) {
    expect((await api(sb, person, 'POST', at + '/revisions/' + revision.body.revisionId + '/votes',
      { expectedVersion: revision.body.version, decision: 'approve' })).status).toBe(200);
  }
  return at + '/revisions/' + revision.body.revisionId + '/settlement';
}

// Full synthetic checkout exercises the real split, journal, payable and provider reporting paths.
async function f8() {
  sb.fake.feeBps = 0;
  sb.fake.feeFixedMinor = 150;
  await withTx(sb.deps.pool, (tx) => addStock(tx, { personId: P.makerA, grants: [] }, {
    listingId: C.listings.brownies, quantity: 1, reason: 'Synthetic F8 order', now: sb.clock.now(),
  }));
  const settings = { enabled: true, listingIds: [C.listings.brownies], postalCodes: ['21236'], feeMinor: 800, etaMinutes: 45 };
  expect((await api(sb, P.makerA, 'PUT', '/v1/maker/fulfillment', settings)).status).toBe(200);
  const address = { line1: '1 Synthetic Street', city: 'Nottingham', region: 'MD', postalCode: '21236' };
  const quote = await api(sb, P.buyer1, 'POST', '/v1/checkout/preview', {
    marketId, sellers: [{ makerId: C.makers.a, fulfillment: { method: 'delivery', address },
      lines: [{ listingVersionId: C.versions.brownies, quantity: 2 }] }],
  });
  const offers = quote.body.offers;
  const placed = await api(sb, P.buyer1, 'POST', '/v1/checkouts', {
    marketId, clientIntentId: randomUUID(), basketDigest: basketDigest(offers), paymentMethodRef: await setupPayment(sb, P.buyer1),
    offers: offers.map((o: { offerId: string; digest: string }) => ({ offerId: o.offerId, digest: o.digest })),
  });
  expect(placed.status).toBe(201);
  const orderId = placed.body.orders[0].sellerOrderId;
  await releaseToMaker(sb);
  expect((await accept(sb, P.makerA, orderId)).status).toBe(202);
  await drain(sb);
  const [charge] = await report();
  expect(charge).toMatchObject({ amountMinor: 5040, feeMinor: 150, netMinor: 4890 });
  sb.fake.setFee(charge.transactionId, 180);
  return fixture([line(orderId, charge)], 4860);
}

describe('R20.04 synthetic bank settlement', () => {
  it('F8 quarantines the $0.30 until the existing verified adjustment posts once and preserves the $41.60 maker split', async () => {
    const evidence = await f8();
    const { body: { openExceptions: [exception] } } = await run();
    expect(exception).toMatchObject({ kind: 'net_mismatch', expectedMinor: 4890, actualMinor: 4860 });
    const opened = await submit(evidence);
    expect(opened).toMatchObject({ status: 'quarantined', ownerRole: 'FIN', ownerId: P.founderA,
      internalNetMinor: 4890, processorNetMinor: 4860, bankMinor: 4860,
      lines: [{ issues: expect.arrayContaining(['fee_mismatch']), internalFeeMinor: 150, processorFeeMinor: 180 }] });
    const explain = (feeCorrectionMinor: number) => api(sb, P.founderA, 'POST',
      `/v1/ops/reconciliation/exceptions/${exception.id}/explain`, { explanation: 'Verified provider fee and settlement', feeCorrectionMinor });
    expect((await explain(31)).status).toBe(422);
    expect(await review(opened.batchId)).toEqual(opened);
    const corrected = await explain(30);
    expect(corrected.status).toBe(200);
    const [a, b] = await Promise.all([review(opened.batchId), submit(evidence)]);
    expect(a).toEqual(b);
    expect(a).toMatchObject({ status: 'matched', revision: 2, internalNetMinor: 4860, issues: [], lines: [{
      makerPayableMinor: 4160, payableId: expect.any(String), internalFeeMinor: 180, platformContributionMinor: 700,
      journalIds: expect.arrayContaining([corrected.body.correctionJournalId]), issues: [],
    }] });
    expect(await accountBalance(sb.deps.pool, ACCOUNTS.makerPayable, C.makers.a, 'USD')).toBe(-4160);
    expect(await accountBalance(sb.deps.pool, ACCOUNTS.processingExpense, undefined, 'USD')).toBe(180);
    expect((await run()).body.matched).toBe(1);
    expect(await review(a.batchId)).toEqual(a);
    expect((await sb.deps.pool.query('SELECT status FROM bank_batch_reviews ORDER BY revision')).rows)
      .toEqual([{ status: 'quarantined' }, { status: 'matched' }]);
    await expect(sb.deps.pool.query('DELETE FROM bank_batch_reviews')).rejects.toThrow();
  });

  it('never nets offsetting movement discrepancies and refuses an explanation without a financial correction', async () => {
    const first = await one();
    await setupPayment(sb, P.buyer2);
    const orderId = await placeConfirmedOrder(sb, P.buyer2, {
      makerId: C.makers.b, makerPersonId: P.makerB, listingVersionId: C.versions.ghorayeba, expectedTotalMinor: 1590,
    });
    const charges = await report();
    const a = charges.find((t) => t.transactionId === first.lines[0].transactionId)!;
    const b = charges.find((t) => t !== a)!;
    sb.fake.setFee(a.transactionId, a.feeMinor - 20);
    sb.fake.setFee(b.transactionId, b.feeMinor + 20);
    const { body: { openExceptions } } = await run();
    expect(openExceptions).toHaveLength(2);
    for (const e of openExceptions) {
      expect((await api(sb, P.founderA, 'POST', `/v1/ops/reconciliation/exceptions/${e.id}/explain`,
        { explanation: 'Investigating the provider report' })).status).toBe(200);
    }
    const evidence = fixture([...first.lines, line(orderId, b)], a.netMinor + b.netMinor);
    const result = await submit(evidence);
    expect(result.status).toBe('quarantined');
    expect(result.internalNetMinor).toBe(result.bankMinor);
    expect(result.processorNetMinor).toBe(result.bankMinor);
    expect(result.lines.map((item) => item.issues)).toEqual([['fee_mismatch'], ['fee_mismatch']]);
    expect(await submit({ ...evidence, lines: [...evidence.lines].reverse() })).toEqual(result);
  });

  it('matches signed charge and settled refund journals against one negative bank movement', async () => {
    const first = await one();
    const id = first.lines[0].orderId;
    const { body: { version } } = await getOrderAs(sb, P.makerA, id);
    expect((await api(sb, P.makerA, 'POST', `/v1/orders/${id}/maker-cancel`, {
      expectedVersion: version, reason: 'Unable to prepare', disposition: 'waste',
    })).status).toBe(200);
    await drain(sb);
    const entries = await report();
    expect((await run()).body.matched).toBe(2);
    const result = await submit(fixture(entries.map((t) => line(id, t)), -91));
    expect(result).toMatchObject({ status: 'matched', processorNetMinor: -91, bankMinor: -91, internalNetMinor: -91 });
    expect(result.lines.find((item) => item.kind === 'refund')).toMatchObject({ internalGrossMinor: -2120, issues: [] });
  });

  it('matches the extra payment and the reduction of agreed changes as their own movements', async () => {
    const more = await one();
    const orderId = more.lines[0].orderId;
    await agreeChange(orderId, 300);
    await drain(sb);
    const entries = await report();
    expect(entries.map((t) => t.amountMinor)).toEqual([2120, 300]);
    expect((await run()).body).toMatchObject({ matched: 2, openExceptions: [] });
    const total = entries.reduce((sum, t) => sum + t.netMinor, 0);
    const result = await submit(fixture(entries.map((t) => line(orderId, t)), total));
    expect(result).toMatchObject({ status: 'matched', bankMinor: total, internalNetMinor: total });
    expect(result.lines.map((item) => [item.internalGrossMinor, item.issues])).toEqual([[2120, []], [300, []]]);
    // The change is in force: the maker is owed 1680 for the order and 238 of the extra 300, and never pays the bank's cost of the extra payment.
    expect(await accountBalance(sb.deps.pool, ACCOUNTS.makerPayable, C.makers.a, 'USD')).toBe(-1918);
  });

  it('matches the refund of an agreed reduction', async () => {
    const orderId = (await one()).lines[0].orderId;
    await agreeChange(orderId, -300);
    await drain(sb);
    const entries = await report();
    expect((await run()).body).toMatchObject({ matched: 2, openExceptions: [] });
    const total = entries.reduce((sum, t) => sum + t.netMinor, 0);
    const result = await submit(fixture(entries.map((t) => line(orderId, t)), total));
    expect(result).toMatchObject({ status: 'matched', internalNetMinor: total });
    expect(result.lines.find((item) => item.kind === 'refund')).toMatchObject({ internalGrossMinor: -300, issues: [] });
  });

  it('persists missing evidence, permits late proof once and reopens on a newer conflicting report', async () => {
    const evidence = await one();
    const omitted = { ...evidence, bank: null };
    const pending = await submit(omitted);
    expect(pending).toMatchObject({ status: 'quarantined', issues: expect.arrayContaining(['missing_bank']),
      processorNetMinor: null, lines: [{ issues: expect.arrayContaining(['missing_processor']) }] });
    await run();
    expect(await review(pending.batchId)).toMatchObject({ revision: 2, status: 'quarantined', issues: ['missing_bank'] });
    const [a, b] = await Promise.all([submit(evidence), submit(evidence)]);
    expect(a).toEqual(b);
    expect(a).toMatchObject({ revision: 3, status: 'matched' });
    expect(await submit(omitted)).toEqual(a);
    sb.fake.setFee(evidence.lines[0].transactionId, 100);
    await run();
    expect(await review(a.batchId)).toMatchObject({ status: 'quarantined', revision: 4,
      issues: expect.arrayContaining(['group_mismatch']), processorNetMinor: 2020 });
    expect((await sb.deps.pool.query("SELECT count(*) AS n FROM journals WHERE kind='reconciliation_correction'")).rows[0].n).toBe(0);
  });

  it('rejects duplicate, reassigned, malformed and conflicting proof even under concurrent submissions', async () => {
    const evidence = await one();
    await run();
    await expect(submit({ ...evidence, lines: [...evidence.lines, ...evidence.lines] })).rejects.toMatchObject({ httpStatus: 422 });
    await expect(submit({ ...evidence, bank: { ...evidence.bank, amountMinor: 0.25 } })).rejects.toMatchObject({ httpStatus: 422 });
    await expect(submit({ ...evidence, bank: { ...evidence.bank, currency: 'GBP' } })).rejects.toMatchObject({ httpStatus: 422 });
    const outcomes = await Promise.allSettled([submit(evidence), submit({ ...evidence, bank: { ...evidence.bank, amountMinor: 100 } })]);
    expect(outcomes.map((o) => o.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(outcomes).toContainEqual(expect.objectContaining({ status: 'rejected', reason: expect.objectContaining({ httpStatus: 409 }) }));
    await expect(submit({ ...evidence, batchRef: 'another-group', bank: null })).rejects.toMatchObject({ httpStatus: 409 });
    await expect(submit({ ...evidence, processorBatchMinor: 100 })).rejects.toMatchObject({ httpStatus: 409 });
    expect((await sb.deps.pool.query('SELECT count(*) AS n FROM bank_batch_reviews')).rows[0].n).toBe(1);
  });

  it('never clears a bank shortfall or reuses the same receipt for a second group', async () => {
    const evidence = await one();
    await run();
    const result = await submit({ ...evidence, bank: { ...evidence.bank, amountMinor: 2028 } });
    expect(result).toMatchObject({ status: 'quarantined', issues: ['bank_mismatch'], bankMinor: 2028, processorNetMinor: 2029 });
    await setupPayment(sb, P.buyer2);
    const id = await placeConfirmedOrder(sb, P.buyer2, {
      makerId: C.makers.b, makerPersonId: P.makerB, listingVersionId: C.versions.ghorayeba, expectedTotalMinor: 1590,
    });
    const b = (await report()).find((t) => t.transactionId !== evidence.lines[0].transactionId)!;
    await run();
    await expect(submit({ ...fixture([line(id, b)], b.netMinor), batchRef: 'another-group' })).rejects.toMatchObject({ httpStatus: 409 });
    expect(await review(result.batchId)).toEqual(result);
  });

  it('scopes intake, order lookup and rechecks to current Finance and test-only fake evidence', async () => {
    const evidence = await one();
    await run();
    await expect(submit(evidence, P.founderB)).rejects.toMatchObject({ httpStatus: 403 });
    await expect(submit({ ...evidence, marketId: M.london, currency: 'GBP', bank: null })).rejects.toMatchObject({ httpStatus: 404 });
    await expect(reconcileBankBatch({ ...sb.deps, config: { ...sb.deps.config, APP_ENV: 'sandbox' } },
      P.founderA, evidence)).rejects.toMatchObject({ httpStatus: 403 });
    await sb.deps.pool.query("INSERT INTO role_grants(person_id, role, market_id, granted_at) VALUES ($1,'FIN',$2,$3)",
      [P.support, marketId, sb.clock.now()]);
    const result = await submit(evidence, P.support);
    await expect(reviewBankBatch(sb.deps, P.support, { marketId: M.london, batchId: result.batchId })).rejects.toMatchObject({ httpStatus: 403 });
    await sb.deps.pool.query("UPDATE role_grants SET revoked_at=$2, revoked_by=$3, revoke_reason='synthetic' WHERE person_id=$1 AND role='FIN'",
      [P.support, sb.clock.now(), P.founderA]);
    await expect(submit(evidence, P.support)).rejects.toMatchObject({ httpStatus: 403 });
    await expect(review(result.batchId, P.support)).rejects.toMatchObject({ httpStatus: 403 });
  });

  it('quarantines a mismatched provider timestamp and a later missing statement even if totals agree', async () => {
    const evidence = await one();
    await run();
    const result = await submit({ ...evidence, lines: [{ ...evidence.lines[0], createdAt: '2026-12-07T14:59:59.000Z' }] });
    expect(result).toMatchObject({ status: 'quarantined', lines: [{ issues: ['timestamp_mismatch'] }] });
    vi.spyOn(sb.fake, 'listTransactions').mockResolvedValueOnce([]);
    await run();
    expect(await review(result.batchId)).toMatchObject({ status: 'quarantined',
      lines: [{ issues: expect.arrayContaining(['missing_processor']) }] });
  });

  it('keeps an unlinked clearing entry open even when the statement and expected journal line match', async () => {
    const evidence = await one();
    await run();
    const original = await submit(evidence);
    expect(original.status).toBe('matched');
    const { journalId } = await withTx(sb.deps.pool, (tx) => postJournal(tx, {
      economicEventKey: 'synthetic-unlinked-entry', kind: 'processing_fee', sellerOrderId: evidence.lines[0].orderId,
      currency: 'USD', now: sb.clock.now(), postings: [
        { account: ACCOUNTS.processorClearing, amountMinor: -1 }, { account: ACCOUNTS.processingExpense, amountMinor: 1 },
      ],
    }));
    expect(await review(original.batchId)).toMatchObject({ status: 'quarantined',
      lines: [{ issues: ['unallocated_journal'], unallocatedJournalIds: [journalId] }] });
  });

  it('cannot borrow the balance ID from another order or clear a second provider ID for the same charge', async () => {
    const first = await one();
    await setupPayment(sb, P.buyer2);
    const id = await placeConfirmedOrder(sb, P.buyer2, {
      makerId: C.makers.b, makerPersonId: P.makerB, listingVersionId: C.versions.ghorayeba, expectedTotalMinor: 1590,
    });
    const entries = await report();
    const second = entries.find((t) => t.transactionId !== first.lines[0].transactionId)!;
    await run();
    await expect(submit({ ...first, lines: [{ ...first.lines[0], transactionId: second.transactionId }] }))
      .rejects.toMatchObject({ httpStatus: 404 });
    const original = await submit(first);
    expect(original.status).toBe('matched');
    vi.spyOn(sb.fake, 'listTransactions').mockResolvedValueOnce([...entries, { ...second, transactionId: 'txn_synthetic_competing' }]);
    await run();
    const rival = await submit({ ...fixture([line(id, second)], second.netMinor), batchRef: 'synthetic-group-2', bank: null });
    expect(rival).toMatchObject({ status: 'quarantined', lines: [{ issues: expect.arrayContaining(['ambiguous_processor']) }] });
    expect(await review(original.batchId)).toEqual(original);
  });
});
