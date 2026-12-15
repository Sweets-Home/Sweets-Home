import { z } from 'zod';
import { withTx, type Tx } from '../../../db/pool';
import { recordAudit } from '../../../platform/audit';
import { err } from '../../../platform/errors';
import { digest } from '../../../platform/idempotency';
import type { AppDeps } from '../../../worker-deps';
import { lockActorAuthority, requireAnyRole } from '../../identity/actor';
import { safeMinor } from '../../ledger/journals';
import { getMarket } from '../../markets/markets';
import { lockOrder, type OrderRow } from '../../orders/repo';
import { uuid } from '../../orders/validation';
import { lockReconciliation } from '../reconcile';
import { inspectItem, type Item } from './evidence';

const reference = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,254}$/);
const currency = z.string().regex(/^[A-Z]{3}$/);
const timestamp = z.iso.datetime().transform((iso) => new Date(iso).toISOString());
const receipt = z.strictObject({ reference, currency, amountMinor: z.int(), postedAt: timestamp });
const manifest = z.strictObject({
  marketId: uuid, currency, batchRef: reference, processorBatchMinor: z.int(),
  lines: z.array(z.strictObject({
    orderId: uuid, kind: z.enum(['charge', 'refund']), objectId: reference, transactionId: reference, createdAt: timestamp,
  })).min(1).max(100),
  bank: receipt.nullable(),
});
type Receipt = z.infer<typeof receipt>;
type Manifest = Omit<z.infer<typeof manifest>, 'bank'>;
interface Batch extends Manifest { batchId: string }
interface Context { tx: Tx; account: string; marketId: string; personId: string; now: Date }

async function finance<T>(deps: AppDeps, personId: string, marketId: string, work: (ctx: Context) => Promise<T>) {
  const { config, payments } = deps;
  if (config.APP_ENV !== 'test' || config.RESTORE_FENCE === '1' || config.PAYMENT_PROVIDER !== 'fake'
    || payments.name !== 'fake' || payments.environment !== 'test') throw err.forbidden('synthetic_bank_only');
  return withTx(deps.pool, async (tx) => {
    // Share the existing import/correction lock. Never authorize from a caller-supplied Actor or cached result.
    await lockReconciliation(tx);
    async function check() {
      const { actor, now } = await lockActorAuthority(tx, personId, () => deps.clock.now());
      requireAnyRole(actor, ['FIN'], marketId);
      return now;
    }
    const result = await work({ tx, account: payments.account, marketId, personId, now: await check() });
    await check();
    return result;
  });
}

const byTransaction = (a: Item, b: Item) => a.transactionId < b.transactionId ? -1 : a.transactionId > b.transactionId ? 1 : 0;

async function saveBatch(ctx: Context, input: Manifest): Promise<Batch> {
  const { tx, account, marketId, personId, now } = ctx;
  const market = await getMarket(tx, marketId);
  if (market.currency !== input.currency) throw err.invalid('bank_currency_mismatch');
  const hash = digest(input);
  const { rows: [existing] } = await tx.query<{ id: string; hash: string; marketId: string }>(
    `SELECT id, manifest_digest AS hash, market_id AS "marketId" FROM bank_batches
     WHERE provider_account=$1 AND batch_ref=$2`, [account, input.batchRef]);
  if (existing) {
    if (existing.marketId !== marketId) throw err.notFound('bank_batch_not_found');
    if (existing.hash !== hash) throw err.conflict('bank_manifest_conflict');
    return { ...input, batchId: existing.id };
  }
  const { rows: [batch] } = await tx.query<{ id: string }>(
    `INSERT INTO bank_batches (market_id, provider, provider_account, environment, batch_ref, currency,
       processor_batch_minor, manifest_digest, imported_by, imported_at)
     VALUES ($1, 'fake', $2, 'test', $3, $4, $5, $6, $7, $8) RETURNING id`,
    [marketId, account, input.batchRef, input.currency, input.processorBatchMinor, hash, personId, now]);
  for (const item of input.lines) {
    // Do not claim an existing movement under an unrelated order, even when the amounts coincide.
    const conflict = await tx.query(
      `SELECT 1 FROM provider_balance_movements m LEFT JOIN payment_attempts a ON a.id=m.payment_attempt_id
       LEFT JOIN refunds r ON r.id=m.refund_attempt_id LEFT JOIN refund_reservations rr ON rr.id=r.reservation_id
       WHERE m.provider='fake' AND m.provider_account=$1 AND m.environment='test' AND m.currency=$2 AND m.transaction_id=$3
         AND COALESCE(a.seller_order_id, rr.seller_order_id) <> $4`, [account, input.currency, item.transactionId, item.orderId]);
    if (conflict.rowCount) throw err.notFound('bank_item_not_found');
    const result = await tx.query(
      `INSERT INTO bank_batch_items (batch_id, provider_account, currency, seller_order_id, kind, provider_object_id,
         transaction_id, provider_created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
      [batch.id, account, input.currency, item.orderId, item.kind, item.objectId, item.transactionId, item.createdAt]);
    if (!result.rowCount) throw err.conflict('bank_item_already_allocated');
  }
  return { ...input, batchId: batch.id };
}

async function loadBatch({ tx, account, marketId }: Context, batchId: string): Promise<Batch> {
  const { rows: [batch] } = await tx.query<Omit<Manifest, 'lines'> & { hash: string }>(
    `SELECT market_id AS "marketId", currency, batch_ref AS "batchRef", processor_batch_minor AS "processorBatchMinor",
       manifest_digest AS hash FROM bank_batches WHERE id=$1 AND provider_account=$2 AND market_id=$3`, [batchId, account, marketId]);
  if (!batch) throw err.notFound('bank_batch_not_found');
  const { rows } = await tx.query<Omit<Item, 'createdAt'> & { createdAt: Date }>(
    `SELECT seller_order_id AS "orderId", kind, provider_object_id AS "objectId", transaction_id AS "transactionId",
       provider_created_at AS "createdAt" FROM bank_batch_items WHERE batch_id=$1`, [batchId]);
  const lines = rows.map((item) => ({ ...item, createdAt: item.createdAt.toISOString() })).sort(byTransaction);
  const { hash, ...header } = batch;
  if (digest({ ...header, lines }) !== hash) throw err.conflict('bank_manifest_conflict');
  return { ...header, lines, batchId };
}

async function bankProof(ctx: Context, batchId: string, proof: Receipt | null) {
  const { tx, account, personId, now } = ctx;
  const { rows: [stored] } = await tx.query<Omit<Receipt, 'postedAt'> & { postedAt: Date }>(
    `SELECT reference, currency, amount_minor AS "amountMinor", posted_at AS "postedAt"
     FROM bank_receipts WHERE batch_id=$1`, [batchId]);
  if (stored) {
    const existing = { ...stored, postedAt: stored.postedAt.toISOString() };
    if (proof && digest(proof) !== digest(existing)) throw err.conflict('bank_receipt_conflict');
    return existing;
  }
  if (!proof) return null;
  const result = await tx.query(
    `INSERT INTO bank_receipts (batch_id, provider_account, currency, reference, amount_minor, posted_at, imported_by, imported_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) ON CONFLICT DO NOTHING`,
    [batchId, account, proof.currency, proof.reference, proof.amountMinor, proof.postedAt, personId, now]);
  if (!result.rowCount) throw err.conflict('bank_receipt_conflict');
  return proof;
}

async function lockOrders(tx: Tx, manifest: Manifest) {
  const orders = new Map<string, OrderRow>();
  for (const orderId of [...new Set(manifest.lines.map((l) => l.orderId))].sort()) {
    const order = await lockOrder(tx, orderId);
    if (order.marketId !== manifest.marketId || order.currency !== manifest.currency) throw err.notFound('order_not_found');
    orders.set(order.id, order);
  }
  return orders;
}

function total(amounts: (number | null)[]) {
  let sum = 0n;
  for (const amount of amounts) {
    if (amount === null) return null;
    sum += BigInt(amount);
  }
  return safeMinor(sum);
}

async function evaluate(ctx: Context, batch: Batch, orders: Map<string, OrderRow>, bank: Receipt | null) {
  const { tx, account, marketId, personId, now } = ctx;
  const { batchId, processorBatchMinor } = batch;
  const lines = [];
  for (const item of batch.lines) lines.push(await inspectItem(tx, account, item, orders.get(item.orderId)!));
  const processorNetMinor = total(lines.map((l) => l.processorNetMinor));
  const internalNetMinor = total(lines.map((l) => l.internalNetMinor));
  const issues: string[] = [];
  if (processorNetMinor !== null && processorBatchMinor !== processorNetMinor) issues.push('group_mismatch');
  if (!bank) issues.push('missing_bank');
  else {
    if (bank.amountMinor !== processorBatchMinor) issues.push('bank_mismatch');
    if (lines.some((l) => l.createdAt > bank.postedAt)) issues.push('bank_predates_movement');
  }
  // No netting across lines. Even an explained provider exception cannot stand in for a missing journal.
  const status = issues.length || lines.some((l) => l.issues.length) ? 'quarantined' : 'matched';
  const evidence = { ...batch, lines, bank, bankMinor: bank?.amountMinor ?? null, internalNetMinor, processorNetMinor, issues };
  const { rows: [prior] } = await tx.query<{ revision: number; ownerId: string | null; evidence: unknown }>(
    `SELECT revision, owner_id AS "ownerId", evidence FROM bank_batch_reviews
     WHERE batch_id=$1 ORDER BY revision DESC LIMIT 1`, [batchId]);
  const changed = !prior || digest(prior.evidence) !== digest(evidence);
  const revision = (prior?.revision ?? 0) + Number(changed);
  const ownerId = status === 'quarantined' ? prior?.ownerId ?? personId : null;
  const ownerRole = ownerId ? 'FIN' : null;
  if (changed) {
    await tx.query(
      `INSERT INTO bank_batch_reviews (batch_id, revision, status, owner_role, owner_id, evidence, reviewed_by, reviewed_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`, [batchId, revision, status, ownerRole, ownerId, evidence, personId, now]);
    await recordAudit(tx, { actorId: personId, marketId, action: 'reconciliation.bank_reviewed', subjectType: 'bank_batch',
      subjectId: batchId, after: { revision, status, ownerRole, ownerId }, at: now });
  }
  return { ...evidence, revision, status, ownerRole, ownerId };
}

/** Trusted synthetic adapter only. Batch grouping and bank evidence must never come from an HTTP client. */
export async function reconcileBankBatch(deps: AppDeps, personId: string, input: unknown) {
  const parsed = manifest.safeParse(input);
  if (!parsed.success) throw err.invalid('invalid_bank_evidence');
  const { bank, ...group } = parsed.data;
  const { lines } = group;
  if (new Set(lines.map((l) => l.transactionId)).size !== lines.length
    || new Set(lines.map((l) => `${l.kind}:${l.objectId}`)).size !== lines.length
    || (bank && bank.currency !== group.currency)) throw err.invalid('invalid_bank_evidence');
  lines.sort(byTransaction);
  return finance(deps, personId, group.marketId, async (ctx) => {
    if ((bank && new Date(bank.postedAt) > ctx.now) || lines.some((l) => new Date(l.createdAt) > ctx.now)) {
      throw err.invalid('future_bank_evidence');
    }
    const orders = await lockOrders(ctx.tx, group);
    const batch = await saveBatch(ctx, group);
    return evaluate(ctx, batch, orders, await bankProof(ctx, batch.batchId, bank));
  });
}

/** Re-read effective observations and corrections. A prior review is historical evidence, never a release authorization. */
export async function reviewBankBatch(deps: AppDeps, personId: string, input: unknown) {
  const parsed = z.strictObject({ marketId: uuid, batchId: uuid }).safeParse(input);
  if (!parsed.success) throw err.invalid('invalid_bank_batch');
  const { marketId, batchId } = parsed.data;
  return finance(deps, personId, marketId, async (ctx) => {
    const batch = await loadBatch(ctx, batchId);
    const orders = await lockOrders(ctx.tx, batch);
    return evaluate(ctx, batch, orders, await bankProof(ctx, batchId, null));
  });
}
