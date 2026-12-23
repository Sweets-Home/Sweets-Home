import { addMs, basketContentsDigest, basketDigest } from '@sah/domain';
import { z } from 'zod';
import type { Tx } from '../../db/pool';
import type { TxContext } from '../../http/command';
import { ORDER_POLICY } from '../../policy';
import { err } from '../../platform/errors';
import { digest } from '../../platform/idempotency';
import { enqueueJob } from '../../platform/jobs';
import { assertCheckoutOpen, getMarket } from '../markets/markets';
import type { ProviderName } from '../payments/provider';
import { findIntent, intentView, loadSession, SESSION_COLUMNS, type IntentView, type Revision, type SessionRow } from './intents';
import { OFFER_SELECT, termChanges, type OfferRow } from './offers';
import { hexDigest, uuid } from './validation';

const revision = z.strictObject({ clientIntentId: uuid, makerId: uuid, offerDigest: hexDigest });
export const SubmitBody = z.strictObject({
  marketId: uuid,
  clientIntentId: uuid,
  paymentMethodRef: z.string().trim().min(3).max(255).optional(),
  basketDigest: hexDigest,
  offers: z.array(z.strictObject({ offerId: uuid, digest: hexDigest })).min(1).max(10),
  repeatOf: uuid.optional(),
  revises: revision.optional(),
}).refine((input) => !input.repeatOf || !input.revises, { message: 'A request can repeat or revise one purchase' });
export type SubmitInput = z.infer<typeof SubmitBody>;

type Difference = 'payment_method' | 'contents' | 'terms' | 'allergens' | 'pickup' | 'price' | 'schedule';
interface Candidate {
  chosenId: string;
  suppliedDigest: string;
  offer?: OfferRow;
  rejection?: 'offer_not_found' | 'offer_digest_mismatch' | 'duplicate_maker';
  rejectedGroupDigest?: string;
}
export interface RegisteredCheckout {
  receipt: IntentView;
  childIds: string[];
  equivalent?: true;
  claimedBy?: string;
}

async function lockIdentity(tx: Tx, key: string) {
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`checkout:${key}`]);
}

async function resolveCard(tx: Tx, customerId: string, provider: ProviderName, explicit?: string): Promise<string> {
  const { rows } = await tx.query<{ reference: string | null }>(
    `SELECT COALESCE($3::text, default_payment_method_ref) AS reference FROM payment_customers
     WHERE person_id = $1 AND provider = $2`,
    [customerId, provider, explicit ?? null],
  );
  const reference = rows[0]?.reference;
  if (!reference) throw err.invalid('payment_method_required');
  const known = await tx.query('SELECT 1 FROM payment_methods WHERE person_id = $1 AND payment_method_ref = $2', [customerId, reference]);
  if (!known.rowCount) throw err.invalid('payment_method_not_owned');
  return reference;
}

async function ownedCandidates(tx: Tx, customerId: string, input: SubmitInput): Promise<Candidate[]> {
  const seen = new Set<string>();
  for (const { offerId } of input.offers) {
    if (seen.has(offerId)) throw err.invalid('duplicate_offer', { offerId });
    seen.add(offerId);
  }
  const { rows } = await tx.query<OfferRow>(
    `${OFFER_SELECT} WHERE id = ANY($1::uuid[]) AND customer_id = $2 AND market_id = $3`,
    [[...seen], customerId, input.marketId],
  );
  const offers = new Map(rows.map((row) => [row.id, row]));
  const groups = new Map<string, Candidate[]>();
  const candidates: Candidate[] = [];
  for (const { offerId, digest: suppliedDigest } of input.offers) {
    const offer = offers.get(offerId);
    const candidate: Candidate = { chosenId: offerId, suppliedDigest, offer };
    if (!offer) {
      candidates.push({ ...candidate, rejection: 'offer_not_found' });
      continue;
    }
    if (offer.digest !== suppliedDigest) candidate.rejection = 'offer_digest_mismatch';
    const group = groups.get(offer.makerId);
    if (group) group.push(candidate);
    else groups.set(offer.makerId, [candidate]);
  }
  for (const group of groups.values()) {
    if (group.length === 1) {
      candidates.push(group[0]);
      continue;
    }
    group.sort((a, b) => a.chosenId < b.chosenId ? -1 : 1);
    candidates.push({ ...group[0], rejection: 'duplicate_maker',
      rejectedGroupDigest: digest(group.map(({ chosenId, suppliedDigest }) => ({ chosenId, suppliedDigest }))) });
  }
  return candidates;
}

function material(candidates: Candidate[]) {
  // An ambiguous duplicate group has no authoritative quantity, and an unknown offer has no owned terms.
  const offers = candidates.flatMap(({ offer, rejection }) => offer && rejection !== 'duplicate_maker' ? [offer] : []);
  const version = basketDigest(offers.map((offer) => offer.terms));
  const contents = basketContentsDigest(offers.map((offer) => offer.terms));
  const terms = candidates.map((c) => c.rejection
    ? `${c.rejection}:${c.rejectedGroupDigest ?? `${c.chosenId}:${c.suppliedDigest}`}`
    : c.offer!.digest).sort();
  return { version, contents, terms, offers };
}

function compareMaterial(prior: SessionRow, current: ReturnType<typeof material>, marketId: string, paymentMethodRef: string) {
  const differences: Difference[] = [];
  if (prior.paymentMethodRef !== paymentMethodRef) differences.push('payment_method');
  if (prior.marketId !== marketId || prior.basketContentsDigest !== current.contents) differences.push('contents');
  else if (prior.basketDigest !== current.version || digest(prior.termsDigests) !== digest(current.terms)) differences.push('terms');
  return differences;
}

/** Session `s` and every revision made from it, each as `t`. */
const TREE = `WITH RECURSIVE tree AS (
  SELECT s.id UNION SELECT r.id FROM checkout_sessions r JOIN tree ON r.revises_session_id = tree.id
)`;
const FROM_TREE = 'FROM tree JOIN checkout_sessions t ON t.id = tree.id';
/** The makers of `t`. The index on them leaves out rows without a maker, which are always refused, so the condition has to say so too. */
const MAKERS = 'c.session_id = t.id AND c.maker_id IS NOT NULL';
/** The purchases of `customer` that have an order, or one with this `status`. Read once for the customer, not once for each purchase. */
const ORDERED = (customer: string, status = '') => `(SELECT o.session_id FROM seller_orders o WHERE o.customer_id = ${customer}${status})`;
/**
 * `t` was submitted since `since`, is undecided, or has an order the maker has not answered. A purchase is not `complete` before each of its
 * makers is decided (refreshSession).
 */
const IN_PROGRESS = (since: string, customer: string) => `(t.created_at > ${since} OR t.status <> 'complete'
  OR t.id IN ${ORDERED(customer, " AND o.status IN ('held', 'maker_pending')")})`;
/**
 * `t` bought something, or still may. It did not only if it has makers, each of them refused, and no order was ever made for it. Payments
 * belong to orders, so there is none of those then either. A refusal is final (checkout_child_preserve_outcome). Any doubt counts as
 * bought, because this decides whether the same food may be bought again.
 */
const MAY_HAVE_BOUGHT = (customer: string) => `(EXISTS (
    SELECT 1 FROM checkout_children c WHERE ${MAKERS} AND (c.status <> 'rejected' OR c.seller_order_id IS NOT NULL))
  OR t.id IN ${ORDERED(customer)}
  OR (NOT EXISTS (SELECT 1 FROM checkout_children c WHERE ${MAKERS}) AND NOT EXISTS (SELECT 1 FROM checkout_children c WHERE c.session_id = t.id)))`;
/**
 * Purchase `s` stands in the way of buying the same again. It is judged together with every revision made from it: something in it may have
 * bought, and something in it, the same or another, is in progress. So one that was wholly refused never does, and the time of a finished
 * one runs from the last time the customer submitted anything in it.
 */
const IN_THE_WAY = (since: string, customer: string) =>
  `(${TREE} SELECT bool_or(${MAY_HAVE_BOUGHT(customer)}) AND bool_or(${IN_PROGRESS(since, customer)}) ${FROM_TREE})`;

/** The newest purchase of these contents that still stands in the way of another. One that was wholly refused does not. */
async function activeFamily(tx: Tx, customerId: string, marketId: string, contents: string, generation: number, now: Date) {
  const { rows } = await tx.query<SessionRow>(
    `SELECT ${SESSION_COLUMNS}
     FROM purchase_claims pc JOIN checkout_sessions s ON s.id = pc.session_id
     WHERE pc.customer_id = $1 AND pc.market_id = $2 AND pc.basket_contents_digest = $3 AND pc.generation <= $4
       AND ${IN_THE_WAY('$5', '$1')} ORDER BY pc.generation DESC LIMIT 1`,
    [customerId, marketId, contents, generation, addMs(now, -ORDER_POLICY.duplicateWindowMs)],
  );
  return rows[0];
}

/**
 * What already bought the food that a revision is about to buy. Since a wholly refused purchase no longer blocks the next one, a customer can
 * hold several refusals of the same food, each offering new terms, or have bought it afresh beside one. So this looks at every other purchase,
 * older or newer, of two kinds, each judged with the revisions made from it:
 * - `food`: its part from this maker holds everything in the revision's offer (`offerId`), and that part was not refused. More of it, other
 *   items and other makers make no difference; less of it, another slot or another variant is not the same food.
 * - `line`: it has the same contents as the basket the revision comes from.
 *
 * Two kinds of purchase are left out. This one's own revisions are the caller's business. And a deliberate repeat says that the customer
 * wants both, but only if what it repeats had gone through by then: repeating a purchase that was wholly refused is the same wish tried
 * again, and just one of the two may become an order.
 * `walk` goes from a session to everything it revises or repeats. On the way, `own` stays true along revisions only, and `wish` along
 * revisions and repeats of refused purchases. So two sessions belong to one purchase when their `own` parts meet, to one wish when their
 * `wish` parts meet, and to purchases that were deliberately repeated when only the rest meets.
 */
async function boughtElsewhere(tx: Tx, parent: SessionRow, offerId: string, now: Date): Promise<{ clientIntentId: string } | undefined> {
  const walk = (name: string, from: string) => `${name} AS (
       SELECT id, revises_session_id, repeat_of_session_id, created_at, true AS own, true AS wish FROM checkout_sessions WHERE id = ${from}
       UNION SELECT s.id, s.revises_session_id, s.repeat_of_session_id, s.created_at, l.own AND l.revises_session_id IS NOT NULL,
         l.wish AND (l.revises_session_id IS NOT NULL
           OR NOT EXISTS (${TREE} SELECT 1 ${FROM_TREE} WHERE t.created_at < l.created_at AND ${MAY_HAVE_BOUGHT('$3')}))
       FROM checkout_sessions s JOIN ${name} l ON s.id IN (l.revises_session_id, l.repeat_of_session_id)
     )`;
  // Maker, slot, listing and variant are the identity of food in basketContentsDigest too.
  const food = `EXISTS (
       SELECT 1 FROM checkout_offers wanted JOIN checkout_children c ON c.session_id = t.id AND c.maker_id = wanted.maker_id
         AND c.status <> 'rejected' JOIN checkout_offers got ON got.id = c.offer_id
       WHERE wanted.id = $5 AND got.terms->>'slotId' IS NOT DISTINCT FROM wanted.terms->>'slotId'
         AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(wanted.terms->'lines') w WHERE NOT EXISTS (
           SELECT 1 FROM jsonb_array_elements(got.terms->'lines') g WHERE g->>'listingId' = w->>'listingId'
             AND g->>'optionKey' IS NOT DISTINCT FROM w->>'optionKey' AND (g->>'quantity')::int >= (w->>'quantity')::int)))`;
  // `live` comes first and is small: whatever is in progress, and what it revises. Only those few are then compared, however many the
  // customer has bought before.
  const { rows } = await tx.query<{ clientIntentId: string }>(
    `WITH RECURSIVE line AS (
       SELECT id, revises_session_id, basket_contents_digest FROM checkout_sessions WHERE id = $1
       UNION SELECT a.id, a.revises_session_id, a.basket_contents_digest FROM checkout_sessions a JOIN line l ON a.id = l.revises_session_id
     ), ${walk('mine', '$1')}, live AS (
       SELECT t.id, t.revises_session_id, t.basket_contents_digest, t.created_at FROM checkout_sessions t
         WHERE t.customer_id = $3 AND t.market_id = $4 AND ${IN_PROGRESS('$2', '$3')}
       UNION SELECT p.id, p.revises_session_id, p.basket_contents_digest, p.created_at FROM live l CROSS JOIN LATERAL (
         SELECT * FROM checkout_sessions WHERE id = l.revises_session_id LIMIT 1) p
     )
     SELECT bought.client_intent_id AS "clientIntentId"
     FROM live s CROSS JOIN LATERAL (${TREE} SELECT t.client_intent_id, ${food} AS food ${FROM_TREE} WHERE ${MAY_HAVE_BOUGHT('$3')}
         ORDER BY food DESC, t.created_at DESC, t.id LIMIT 1) bought
     WHERE (bought.food OR s.basket_contents_digest IN (SELECT basket_contents_digest FROM line))
       AND (WITH RECURSIVE ${walk('theirs', 's.id')}
         SELECT count(*) = 0 OR (bool_or(mine.wish AND theirs.wish) AND NOT bool_or(mine.own AND theirs.own)) FROM theirs JOIN mine ON mine.id = theirs.id)
     ORDER BY s.created_at DESC, s.id LIMIT 1`,
    [parent.id, addMs(now, -ORDER_POLICY.duplicateWindowMs), parent.customerId, parent.marketId, offerId],
  );
  return rows[0];
}

async function detailedDifferences(tx: Tx, prior: SessionRow, differences: Difference[], current: ReturnType<typeof material>) {
  if (!differences.includes('terms')) return differences;
  const { rows } = await tx.query<{ terms: OfferRow['terms'] }>(
    `SELECT o.terms FROM checkout_children c JOIN checkout_offers o ON o.id = c.offer_id WHERE c.session_id = $1`,
    [prior.id],
  );
  const terms = new Map(rows.map((row) => [row.terms.makerId, row.terms]));
  const detailed = new Set<Difference>(differences.filter((difference) => difference !== 'terms'));
  let hasSpecificChange = false;
  for (const offer of current.offers) {
    const before = terms.get(offer.makerId);
    if (!before) continue;
    for (const change of termChanges(before, offer.terms)) {
      hasSpecificChange = true;
      detailed.add(change.kind === 'item_details' ? 'terms' : change.kind);
    }
  }
  if (!hasSpecificChange) detailed.add('terms');
  return [...detailed];
}

async function existingReceipt(tx: Tx, session: SessionRow, flags: Omit<RegisteredCheckout, 'receipt' | 'childIds'> = {}) {
  const childIds = (await tx.query<{ id: string }>(
    "SELECT id FROM checkout_children WHERE session_id = $1 AND status = 'pending' ORDER BY maker_id, id", [session.id],
  )).rows.map((child) => child.id);
  // The registered receipt is the durable fallback. A pre-existing settled/partially settled intent
  // can use the authoritative view already available inside this short transaction.
  const receipt = await intentView(tx, session);
  return { statusCode: 202, body: { receipt, childIds, ...flags } satisfies RegisteredCheckout };
}

async function revisionParent(tx: Tx, customerId: string, input: SubmitInput, candidates: Candidate[]): Promise<SessionRow> {
  const revision = input.revises!;
  const parent = await findIntent(tx, customerId, revision.clientIntentId);
  if (!parent || parent.marketId !== input.marketId) throw err.notFound('intent_not_found');
  await lockIdentity(tx, `revision:${parent.id}:${revision.makerId}`);
  const { rows } = await tx.query<{ offer: { offerId: string; digest: string } | null }>(
    `SELECT outcome->'offer' AS offer FROM checkout_children WHERE session_id = $1 AND maker_id = $2 AND status = 'rejected'`,
    [parent.id, revision.makerId],
  );
  if (candidates.length !== 1 || candidates[0].rejection || candidates[0].offer?.makerId !== revision.makerId
    || !rows.some(({ offer }) => offer?.offerId === candidates[0].chosenId && offer.digest === revision.offerDigest
      && offer.digest === candidates[0].suppliedDigest)) {
    throw err.conflict('checkout_revision_not_available');
  }
  return parent;
}

async function familyGeneration(tx: Tx, customerId: string, marketId: string, contents: string): Promise<number> {
  await tx.query(
    `INSERT INTO purchase_claim_heads (customer_id, market_id, basket_contents_digest)
     VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [customerId, marketId, contents],
  );
  const { rows } = await tx.query<{ generation: number }>(
    `SELECT generation FROM purchase_claim_heads WHERE customer_id = $1 AND market_id = $2
     AND basket_contents_digest = $3 FOR UPDATE`, [customerId, marketId, contents],
  );
  return rows[0].generation;
}

export async function registerCheckout({ tx, actor, deps }: TxContext, input: SubmitInput) {
  const customerId = actor.personId;
  const candidates = await ownedCandidates(tx, customerId, input);
  const current = material(candidates);
  if (candidates.every((candidate) => !candidate.rejection) && input.basketDigest !== current.version) {
    throw err.invalid('basket_digest_mismatch');
  }

  await lockIdentity(tx, `intent:${customerId}:${input.clientIntentId}`);
  const prior = await findIntent(tx, customerId, input.clientIntentId);
  const priorParent = prior?.revisesSessionId ? await loadSession(tx, prior.revisesSessionId) : undefined;
  const parent = !prior && input.revises ? await revisionParent(tx, customerId, input, candidates) : undefined;
  const revisionCard = input.revises ? (parent ?? priorParent)?.paymentMethodRef : undefined;
  const paymentMethodRef = await resolveCard(tx, customerId, deps.payments.name, input.paymentMethodRef ?? revisionCard);
  const requestDigest = digest({
    marketId: input.marketId, paymentMethodRef, offers: [...input.offers].sort((a, b) => a.offerId < b.offerId ? -1 : 1),
    repeatOf: input.repeatOf, revises: input.revises,
  });
  if (prior) {
    const differences = compareMaterial(prior, current, input.marketId, paymentMethodRef);
    const priorRevision = priorParent?.clientIntentId;
    const priorRepeat = prior.repeatOfSessionId ? (await loadSession(tx, prior.repeatOfSessionId)).clientIntentId : undefined;
    if (input.repeatOf !== priorRepeat || input.revises?.clientIntentId !== priorRevision
      || (input.revises?.makerId ?? null) !== prior.revisesMakerId || (input.revises?.offerDigest ?? null) !== prior.revisesOfferDigest) {
      if (!differences.includes('terms')) differences.push('terms');
    }
    if (differences.length) throw err.conflict('intent_body_changed', { clientIntentId: prior.clientIntentId, differs: differences });
    return existingReceipt(tx, prior, requestDigest === prior.bodyDigest ? {} : { equivalent: true });
  }

  assertCheckoutOpen(await getMarket(tx, input.marketId));
  let repeat: SessionRow | undefined;
  if (input.repeatOf) {
    repeat = await findIntent(tx, customerId, input.repeatOf);
    if (!repeat || repeat.marketId !== input.marketId) throw err.notFound('intent_not_found');
    if (repeat.basketContentsDigest !== current.contents || !current.offers.length) throw err.conflict('checkout_repeat_mismatch');
  }
  if (parent && input.revises) {
    const { rows } = await tx.query<SessionRow>(
      `SELECT ${SESSION_COLUMNS} FROM checkout_sessions s
       WHERE revises_session_id = $1 AND revises_maker_id = $2`,
      [parent.id, input.revises.makerId],
    );
    const successor = rows[0];
    if (successor) {
      const differences = compareMaterial(successor, current, input.marketId, paymentMethodRef);
      if (differences.length) throw err.conflict('purchase_in_progress', {
        differs: await detailedDifferences(tx, successor, differences, current), purchase: await intentView(tx, successor),
      });
      return existingReceipt(tx, successor, { claimedBy: successor.clientIntentId });
    }
    if (paymentMethodRef !== parent.paymentMethodRef) {
      throw err.conflict('checkout_revision_payment_method_changed', {
        clientIntentId: parent.clientIntentId, differs: ['payment_method'],
      });
    }
  }

  // A revision has its own contents, so its family lock does not hold back a fresh purchase of the whole basket. This one does.
  await lockIdentity(tx, `purchases:${customerId}:${input.marketId}`);
  const generation = current.offers.length ? await familyGeneration(tx, customerId, input.marketId, current.contents) : 0;
  const now = deps.clock.now();
  if (generation && !repeat && !parent) {
    const existing = await activeFamily(tx, customerId, input.marketId, current.contents, generation, now);
    if (existing) {
      const differences = compareMaterial(existing, current, input.marketId, paymentMethodRef);
      if (existing.revisesSessionId && !differences.includes('terms')) differences.push('terms');
      if (differences.length) throw err.conflict('purchase_in_progress', {
        differs: await detailedDifferences(tx, existing, differences, current), purchase: await intentView(tx, existing),
      });
      return existingReceipt(tx, existing, { claimedBy: existing.clientIntentId });
    }
  }

  if (parent) {
    const replacement = await boughtElsewhere(tx, parent, current.offers[0].id, now);
    if (replacement) throw err.conflict('checkout_revision_not_available', { replacedBy: replacement.clientIntentId });
  }

  const pending = candidates.some((candidate) => !candidate.rejection);
  const { rows } = await tx.query<{ id: string }>(
    `INSERT INTO checkout_sessions (customer_id, market_id, client_intent_id, body_digest, payment_method_ref,
       basket_digest, basket_contents_digest, terms_digests, status, created_at, revises_session_id, revises_maker_id,
       revises_offer_digest, repeat_of_session_id)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14) RETURNING id`,
    [customerId, input.marketId, input.clientIntentId, requestDigest, paymentMethodRef, current.version, current.contents,
      current.terms, pending ? 'processing' : 'complete', now, parent?.id ?? null, input.revises?.makerId ?? null,
      input.revises?.offerDigest ?? null, repeat?.id ?? null],
  );
  const sessionId = rows[0].id;
  if (current.offers.length) {
    await tx.query(
      `UPDATE purchase_claim_heads SET generation = $4
       WHERE customer_id = $1 AND market_id = $2 AND basket_contents_digest = $3`,
      [customerId, input.marketId, current.contents, generation + 1],
    );
    await tx.query(
      `INSERT INTO purchase_claims (customer_id, market_id, basket_contents_digest, generation, session_id, basket_digest, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [customerId, input.marketId, current.contents, generation + 1, sessionId, current.version, now],
    );
  }

  const childIds: string[] = [];
  for (const candidate of candidates) {
    const { rows: children } = await tx.query<{ id: string }>(
      `INSERT INTO checkout_children (session_id, child_key, maker_id, offer_id, status, outcome, created_at, decided_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
      [sessionId, `${customerId}:${input.clientIntentId}:${candidate.chosenId}`, candidate.offer?.makerId ?? null,
        candidate.rejection === 'duplicate_maker' ? null : candidate.offer?.id ?? null,
        candidate.rejection ? 'rejected' : 'pending', candidate.rejection ? JSON.stringify({ code: candidate.rejection }) : null,
        now, candidate.rejection ? now : null],
    );
    if (!candidate.rejection) childIds.push(children[0].id);
  }
  const receipt = await intentView(tx, await loadSession(tx, sessionId));
  await tx.query('UPDATE checkout_sessions SET processing_receipt = $2 WHERE id = $1', [sessionId, JSON.stringify(receipt)]);
  if (pending) {
    await enqueueJob(tx, { kind: 'checkout.admit', operationKey: `checkout.admit:${sessionId}`, payload: { sessionId },
      dueAt: addMs(now, ORDER_POLICY.admitBackstopMs), now, maxAttempts: ORDER_POLICY.admitMaxAttempts });
  }
  return { statusCode: 202, body: { receipt, childIds } satisfies RegisteredCheckout };
}
