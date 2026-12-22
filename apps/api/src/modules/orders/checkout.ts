import { addMs, isOpen } from '@sah/domain';
import type { Queryable, Tx } from '../../db/pool';
import { ORDER_POLICY } from '../../policy';
import { recordAudit } from '../../platform/audit';
import type { Deps } from '../../platform/deps';
import { DomainError, err } from '../../platform/errors';
import { digest } from '../../platform/idempotency';
import { enqueueJob, LeaseLost, RetryLater, type JobHandler } from '../../platform/jobs';
import { addressDigest, assertAgreementCurrent, deliveryVersions, recordDeliveryTerms } from '../fulfillment/pricing';
import { getMarket } from '../markets/markets';
import { connectWithin } from './budget';
import { createOffer, createSellerOrder, OFFER_SELECT, repriceOffer, termChanges, type OfferRow } from './offers';
import { lockCustomerPreorders } from './preorder';
import { consumeConsent, lockQuoteForCheckout } from './quotes';

export { PreviewBody, previewCheckout } from './offers';
export { SubmitBody, registerCheckout } from './registration';
export { getIntent, intentViewById, listIntents, recentIntents } from './intents';

type AdmissionDeps = Pick<Deps, 'pool' | 'clock'>;
type ChildStatus = 'pending' | 'admitted' | 'rejected' | 'needs_attention';
interface Child {
  id: string;
  status: ChildStatus;
  sessionId: string;
  makerId: string | null;
  offerId: string | null;
  customerId: string;
  marketId: string;
  createdAt: Date;
}
interface ManualAdmission {
  marketId: string;
  authorize: () => Promise<Date>;
}

export async function lockChild(tx: Tx, id: string): Promise<Child | undefined> {
  const { rows } = await tx.query<Child>(
    `SELECT c.id, c.status, c.session_id AS "sessionId", c.maker_id AS "makerId", c.offer_id AS "offerId",
      s.customer_id AS "customerId", s.market_id AS "marketId", s.created_at AS "createdAt"
     FROM checkout_children c JOIN checkout_sessions s ON s.id = c.session_id WHERE c.id = $1 FOR UPDATE OF c`,
    [id],
  );
  return rows[0];
}

export async function rejectChild(tx: Tx, childId: string, outcome: Record<string, unknown>, now: Date): Promise<void> {
  await tx.query(
    "UPDATE checkout_children SET status = 'rejected', outcome = $2, decided_at = $3 WHERE id = $1",
    [childId, JSON.stringify(outcome), now],
  );
}

async function moveToAttention(tx: Tx, child: Child, now: Date): Promise<void> {
  await tx.query(
    "UPDATE checkout_children SET status = 'needs_attention', decided_at = $2 WHERE id = $1", [child.id, now],
  );
  await recordAudit(tx, { actorId: null, action: 'checkout.needs_attention', subjectType: 'checkout_child',
    subjectId: child.id, marketId: child.marketId, at: now });
}

const deadline = (at: Date) => addMs(at, ORDER_POLICY.admitGiveUpMs);

export async function setAdmissionTimeouts(tx: Tx): Promise<void> {
  await tx.query(`SET LOCAL lock_timeout = '${ORDER_POLICY.admitLockTimeoutMs}ms'`);
  // A single statement can wait on more than one lock. Bound the entire statement as well.
  await tx.query(`SET LOCAL statement_timeout = '${ORDER_POLICY.admitLockTimeoutMs}ms'`);
}

/** A new order takes child, offer, sorted stock, sorted listings, maker and market locks before sampling business time. */
export async function admitChild(tx: Tx, deps: Pick<Deps, 'clock'>, childId: string, manual?: ManualAdmission): Promise<void> {
  await setAdmissionTimeouts(tx);
  const child = await lockChild(tx, childId);
  if (manual && (!child || child.marketId !== manual.marketId)) throw err.notFound('checkout_child_not_found');
  if (manual && child?.status !== 'needs_attention') throw err.conflict('checkout_attention_not_open');
  if (!child || (!manual && child.status !== 'pending')) return;

  const offer = (await tx.query<OfferRow>(`${OFFER_SELECT} WHERE id = $1 FOR UPDATE`, [child.offerId])).rows[0];
  if (!offer || offer.customerId !== child.customerId || offer.makerId !== child.makerId || offer.marketId !== child.marketId) {
    const now = manual ? await manual.authorize() : deps.clock.now();
    await rejectChild(tx, child.id, { code: 'offer_not_found' }, now);
    return;
  }

  // One customer's dated submits take turns, before any stock or slot is locked, so the unpaid limits cannot be raced.
  if (offer.terms.kind === 'preorder') await lockCustomerPreorders(tx, child.customerId);
  // A quoted order then takes its inquiry and consent: a new version, another checkout and this one are decided one after the other.
  const { quote } = offer.terms;
  if (quote) await lockQuoteForCheckout(tx, quote);
  const listingIds = [...new Set(offer.terms.lines.map((line) => line.listingId))].sort();
  // A dated order also takes its slot, so item stock and shared work are decided under one set of locks before the clock is read.
  await tx.query('SELECT id FROM stock_items WHERE listing_id = ANY($1::uuid[]) ORDER BY id FOR UPDATE', [listingIds]);
  if (offer.terms.slotId) {
    // The maker's calendar first, then its slot: the order a calendar save takes them in, so the two queue and cannot deadlock when a
    // full slot sends this transaction looking for alternatives. It also keeps the hours this order is judged by from changing.
    await tx.query('SELECT id FROM maker_calendars WHERE maker_id = $1 FOR SHARE', [offer.makerId]);
    await tx.query('SELECT id FROM capacity_slots WHERE id = $1 FOR UPDATE', [offer.terms.slotId]);
  }
  await tx.query('SELECT id FROM listings WHERE id = ANY($1::uuid[]) ORDER BY id FOR SHARE', [listingIds]);
  await tx.query('SELECT id FROM makers WHERE id = $1 FOR SHARE', [offer.makerId]);
  await tx.query('SELECT id FROM markets WHERE id = $1 FOR SHARE', [child.marketId]);
  const now = manual ? await manual.authorize() : deps.clock.now();

  if (!manual && !isOpen(now, deadline(child.createdAt))) {
    await moveToAttention(tx, child, now);
    return;
  }
  const market = await getMarket(tx, child.marketId);
  if (!market.checkoutEnabled || market.state !== 'active') {
    await rejectChild(tx, child.id, { code: 'market_paused' }, now);
    return;
  }
  if (offer.consumedSessionId) {
    await rejectChild(tx, child.id, { code: 'offer_used', offerId: offer.id }, now);
    return;
  }

  let current: Awaited<ReturnType<typeof repriceOffer>>;
  try {
    current = await repriceOffer(tx, market, offer, now);
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    await rejectChild(tx, child.id, { code: error.code, ...error.details }, now);
    return;
  }
  const expired = !isOpen(now, offer.expiresAt);
  const changes = termChanges(offer.terms, current.terms);
  // The circle the price was made under, or null for none. Only versions are compared: no provider is called under these locks.
  const agreed = offer.terms.fulfillment;
  const zoneVersion = agreed?.zoneVersion ?? null;
  if (agreed) {
    const versions = await deliveryVersions(tx, offer.makerId);
    if (versions.zoneVersion !== zoneVersion) { // a replacement offer would name an unchecked circle, so the buyer previews again
      await rejectChild(tx, child.id, { code: 'zone_revision_stale', ...versions }, now);
      return;
    }
  }
  if (expired || digest(current.terms) !== offer.digest) {
    const fresh = await createOffer(tx, { customerId: child.customerId, terms: current.terms, now, changes });
    await rejectChild(tx, child.id, {
      code: expired ? 'offer_expired' : 'offer_changed', previousTotalMinor: offer.terms.totalMinor, changes, offer: fresh,
    }, now);
    return;
  }

  // A rejected maker's reserve/snapshot/notification writes must roll back even when the rejection commits.
  await tx.query('SAVEPOINT admit_order');
  try {
    // A dated delivery has an agreed window, so its terms are stored as agreed. A ready delivery promises none and stays as it was.
    const dated = current.dated;
    if (agreed && dated) {
      await assertAgreementCurrent(tx, offer.makerId,
        { addressDigest: addressDigest(agreed.address), zoneVersion, settingsVersion: agreed.revision, expiresAt: offer.expiresAt }, current.terms.fulfillment!.address, now);
    }
    const made = await createSellerOrder(tx, {
      sessionId: child.sessionId, market, customerId: child.customerId, makerId: offer.makerId,
      fulfillment: current.terms.fulfillment, offer: { id: offer.id, digest: offer.digest }, lines: current.lines, priced: current.priced, now, dated: current.dated, quote,
    });
    if (quote) await consumeConsent(tx, { consentId: quote.consentId, sessionId: child.sessionId, now });
    if (agreed && dated) {
      await recordDeliveryTerms(tx, {
        orderId: made.orderId, makerId: offer.makerId, marketId: market.id, customerId: child.customerId, zoneVersion, address: agreed.address,
        currency: market.currency, feeMinor: current.terms.deliveryMinor, window: { startsAt: dated.startsAt, endsAt: dated.endsAt },
        policyVersion: quote ? `maker-quote-v${quote.version}` : `maker-delivery-settings-v${agreed.revision}`, now,
      });
    }
    await tx.query('UPDATE checkout_offers SET consumed_session_id = $2 WHERE id = $1', [offer.id, child.sessionId]);
    await tx.query(
      `UPDATE checkout_children SET status = 'admitted', seller_order_id = $2, outcome = $3, decided_at = $4
       WHERE id = $1`,
      [child.id, made.orderId, JSON.stringify({ totalMinor: made.totalMinor, bufferEndsAt: made.bufferEndsAt.toISOString() }), now],
    );
    await tx.query('RELEASE SAVEPOINT admit_order');
  } catch (error) {
    if (!(error instanceof DomainError)) throw error;
    await tx.query('ROLLBACK TO SAVEPOINT admit_order');
    await tx.query('RELEASE SAVEPOINT admit_order');
    await rejectChild(tx, child.id, { code: error.code, ...error.details }, now);
  }
}

/** Every admission connection, including a backstop lease transaction, takes a permit before requesting the pool. */
let permits = ORDER_POLICY.admissionConcurrency as number;
const waiters: (() => void)[] = [];
export async function withAdmissionPermit<T>(work: () => Promise<T>): Promise<T> {
  if (permits > 0) permits -= 1;
  else await new Promise<void>((resolve) => waiters.push(resolve));
  try {
    return await work();
  } finally {
    const waiting = waiters.shift();
    if (waiting) waiting();
    else permits += 1;
  }
}

export async function refreshSession(db: Queryable, sessionId: string): Promise<void> {
  await db.query(
    `UPDATE checkout_sessions s SET status = CASE
       WHEN EXISTS (SELECT 1 FROM checkout_children c WHERE c.session_id = s.id AND c.status = 'pending') THEN 'processing'
       WHEN EXISTS (SELECT 1 FROM checkout_children c WHERE c.session_id = s.id AND c.status = 'needs_attention') THEN 'needs_attention'
       ELSE 'complete' END WHERE s.id = $1`,
    [sessionId],
  );
}

async function pendingChildren(db: Queryable, sessionId: string): Promise<string[]> {
  return (await db.query<{ id: string }>(
    "SELECT id FROM checkout_children WHERE session_id = $1 AND status = 'pending' ORDER BY maker_id, id", [sessionId],
  )).rows.map((row) => row.id);
}

const retryNow = new Set(['40001', '40P01']);
const timeoutCodes = new Set(['55P03', '57014']);

class AdmissionConnectionUnavailable extends Error {}

export function isAdmissionBusy(error: unknown): boolean {
  return error instanceof AdmissionConnectionUnavailable || timeoutCodes.has((error as { code?: string } | null)?.code ?? '');
}

async function withAdmissionConnection<T>(deps: AdmissionDeps, use: (client: Tx) => Promise<T>): Promise<T> {
  return withAdmissionPermit(async () => {
    const client = await connectWithin(deps.pool, ORDER_POLICY.admitLockTimeoutMs);
    if (!client) throw new AdmissionConnectionUnavailable('Checkout admission connection unavailable');
    try {
      return await use(client);
    } finally {
      client.release();
    }
  });
}

export async function withAdmissionTransaction<T>(deps: AdmissionDeps, write: (tx: Tx) => Promise<T>): Promise<T> {
  return withAdmissionConnection(deps, async (tx) => {
    await tx.query('BEGIN');
    try {
      const result = await write(tx);
      await tx.query('COMMIT');
      return result;
    } catch (error) {
      await tx.query('ROLLBACK');
      throw error;
    }
  });
}

async function admitOne(deps: AdmissionDeps, childId: string): Promise<boolean> {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await withAdmissionTransaction(deps, (tx) => admitChild(tx, deps, childId));
      return true;
    } catch (error) {
      const code = (error as { code?: string }).code ?? '';
      if (retryNow.has(code) && attempt < 3) continue;
      if (isAdmissionBusy(error) || retryNow.has(code)) return false;
      throw error;
    }
  }
}

export async function admitCheckout(deps: AdmissionDeps, sessionId: string, knownChildIds?: string[]): Promise<number> {
  const children = knownChildIds ?? await withAdmissionConnection(deps, (db) => pendingChildren(db, sessionId));
  const results = await Promise.allSettled(children.map((id) => admitOne(deps, id)));
  const failed = results.find((result) => result.status === 'rejected');
  if (failed) throw failed.reason;
  await withAdmissionConnection(deps, (db) => refreshSession(db, sessionId));
  return results.filter((result) => result.status === 'fulfilled' && !result.value).length;
}

const inFlight = new Set<Promise<boolean>>();
export async function settleAdmissions(): Promise<void> {
  while (inFlight.size) await Promise.allSettled([...inFlight]);
}

export async function admitWithin(deps: AdmissionDeps, sessionId: string, childIds: string[], ms: number): Promise<boolean> {
  const run = admitCheckout(deps, sessionId, childIds).then((pending) => pending === 0, () => false);
  inFlight.add(run);
  void run.then(() => inFlight.delete(run));
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([run, new Promise<boolean>((resolve) => { timer = setTimeout(() => resolve(false), ms); })]);
  } finally {
    clearTimeout(timer);
  }
}

export function admissionRetryDelay(attempts: number, now: Date, giveUp: Date): number {
  const backoff = Math.min(ORDER_POLICY.admitBackstopMs * 2 ** Math.max(0, attempts - 1), ORDER_POLICY.admitMaxRetryMs);
  const untilDeadline = giveUp.getTime() - now.getTime();
  return untilDeadline > 0 ? Math.min(backoff, untilDeadline) : backoff;
}

export const handleCheckoutAdmit: JobHandler = async (job, deps, lease) => {
  const sessionId = String(job.payload.sessionId);
  const initial = await withAdmissionPermit(() => lease.withLease(async (tx) => {
    const { rows } = await tx.query<{ createdAt: Date }>(
      'SELECT created_at AS "createdAt" FROM checkout_sessions WHERE id = $1', [sessionId],
    );
    if (!rows[0]) return null;
    const giveUp = deadline(rows[0].createdAt);
    const children = await pendingChildren(tx, sessionId);
    const continued = children.length > 0 && job.attempts >= job.maxAttempts;
    if (continued) {
      // Arm one idempotent successor under the current lease before attempting any child lock.
      // This remains durable even if this attempt times out, loses its lease or cannot update its job.
      const now = deps.clock.now();
      await enqueueJob(tx, {
        kind: 'checkout.admit', operationKey: `checkout.admit:${sessionId}:continuation:${job.id}`,
        payload: { sessionId }, dueAt: addMs(now, admissionRetryDelay(job.attempts, now, giveUp)),
        now, maxAttempts: ORDER_POLICY.admitMaxAttempts,
      });
    }
    return { giveUp, children, continued };
  }));
  if (!initial) return;

  for (const childId of initial.children) {
    try {
      await withAdmissionPermit(() => lease.withLease(async (tx) => {
        if (isOpen(deps.clock.now(), initial.giveUp)) {
          await admitChild(tx, deps, childId);
          return;
        }
        await setAdmissionTimeouts(tx);
        const child = await lockChild(tx, childId);
        if (child?.status === 'pending') await moveToAttention(tx, child, deps.clock.now());
      }));
    } catch (error) {
      if (error instanceof LeaseLost) throw error;
      if (!isAdmissionBusy(error) && !retryNow.has((error as { code?: string }).code ?? '')) throw error;
    }
  }

  const remaining = await withAdmissionPermit(() => lease.withLease(async (tx) => {
    await setAdmissionTimeouts(tx);
    await refreshSession(tx, sessionId);
    return (await pendingChildren(tx, sessionId)).length;
  }));
  if (remaining && !initial.continued) {
    throw new RetryLater('Checkout admission is pending', admissionRetryDelay(job.attempts, deps.clock.now(), initial.giveUp));
  }
};
