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

/** One of the customer's purchases, as far as buying the same food twice is concerned. */
interface Purchase {
  id: string;
  clientIntentId: string;
  contents: string;
  createdAt: Date;
  /** The purchase that this one revises or repeats. It is never both, so `up` leads to one purchase at most. */
  up: string | null;
  revises: boolean;
  /**
   * It was submitted within the last 30 minutes, is undecided, or has an order the maker has not answered. A purchase is not `complete`
   * before each of its makers is decided (refreshSession).
   */
  inProgress: boolean;
  /**
   * It bought something, or still may. It did not only if it has makers, each of them refused, and no order was ever made for it. Payments
   * belong to orders, so there is none of those then either. A refusal is final (checkout_child_preserve_outcome). Any doubt counts as
   * bought, because this decides whether the same food may be bought again.
   */
  bought: boolean;
  /**
   * The makers whose wanted offer it bought, or still may: its part from that maker was not refused and holds everything in the offer. More
   * of it, other items and other makers make no difference; less of it, another slot or another variant is not the same food.
   */
  food: string[];
  /** Its place in the order in which purchases were taken. Those with the same contents were numbered under a lock, so no clock can turn them round. */
  takenAt: Date;
  generation: number;
}

/** What a purchase bought is judged together with every revision made from it. These are those judgements, by the id of a purchase. */
interface History {
  /** The newest first. */
  purchases: Map<string, Purchase>;
  /** The same in the order in which they were taken, the oldest first. */
  taken: Purchase[];
  inProgress: Map<string, Purchase>;
  /** The last thing bought, the last that was any of the wanted food, and the last that was the wanted food of one maker. */
  bought: Map<string, Purchase>;
  anyFood: Map<string, Purchase>;
  food: Map<string, Map<string, Purchase>>;
}

/**
 * Reads what is in progress for this customer, together with everything that it or `from` revises or repeats, and every revision of those. A
 * customer can make long chains of refused purchases, so each purchase is read once and judged in one pass. Nothing here may walk a chain
 * again for each purchase in it.
 */
async function history(tx: Tx, customerId: string, marketId: string, now: Date, wanted: OfferRow[], from?: string): Promise<History> {
  const { rows } = await tx.query<Purchase & { makers: number }>(
    `WITH RECURSIVE ordered AS MATERIALIZED (
       SELECT session_id AS id, bool_or(status IN ('held', 'maker_pending')) AS open FROM seller_orders WHERE customer_id = $1 GROUP BY session_id
     ), up AS (
       SELECT id, COALESCE(revises_session_id, repeat_of_session_id) AS up FROM checkout_sessions
       WHERE id = $4 OR (customer_id = $1 AND market_id = $2 AND (created_at > $3 OR status <> 'complete' OR id IN (SELECT id FROM ordered WHERE open)))
       UNION SELECT s.id, COALESCE(s.revises_session_id, s.repeat_of_session_id) FROM up JOIN checkout_sessions s ON s.id = up.up
     ), related AS (
       SELECT id FROM up UNION SELECT s.id FROM related r JOIN checkout_sessions s ON s.revises_session_id = r.id
     )
     SELECT s.id, s.client_intent_id AS "clientIntentId", s.basket_contents_digest AS contents, s.created_at AS "createdAt",
       COALESCE(s.revises_session_id, s.repeat_of_session_id) AS up, s.revises_session_id IS NOT NULL AS revises,
       s.market_id = $2 AND (s.created_at > $3 OR s.status <> 'complete' OR COALESCE(o.open, false)) AS "inProgress",
       makers.n AS makers, o.id IS NOT NULL OR makers.bought AS bought, makers.food, COALESCE(claim.generation, 0) AS generation,
       max(s.created_at) OVER (PARTITION BY s.basket_contents_digest ORDER BY claim.generation) AS "takenAt"
     FROM related JOIN checkout_sessions s ON s.id = related.id LEFT JOIN ordered o ON o.id = s.id
     LEFT JOIN purchase_claims claim ON claim.session_id = s.id CROSS JOIN LATERAL (
       SELECT count(*) AS n, COALESCE(bool_or(c.status <> 'rejected' OR c.seller_order_id IS NOT NULL), false) AS bought,
         COALESCE(array_agg(c.maker_id::text) FILTER (WHERE c.status <> 'rejected' AND EXISTS (
           SELECT 1 FROM checkout_offers wanted JOIN checkout_offers got ON got.id = c.offer_id
           WHERE wanted.id = ANY($5) AND wanted.maker_id = c.maker_id AND got.terms->>'slotId' IS NOT DISTINCT FROM wanted.terms->>'slotId'
             AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(wanted.terms->'lines') w WHERE NOT EXISTS (
               SELECT 1 FROM jsonb_array_elements(got.terms->'lines') g WHERE g->>'listingId' = w->>'listingId'
                 AND g->>'optionKey' IS NOT DISTINCT FROM w->>'optionKey' AND (g->>'quantity')::int >= (w->>'quantity')::int)))), '{}') AS food
       -- The index leaves out rows without a maker, so the condition has to say so too. Those rows are always refused.
       FROM checkout_children c WHERE c.session_id = s.id AND c.maker_id IS NOT NULL
     ) makers
     ORDER BY s.created_at DESC, s.id`,
    [customerId, marketId, addMs(now, -ORDER_POLICY.duplicateWindowMs), from ?? null, wanted.map((offer) => offer.id)],
  );
  // Without any maker: refused if it has rows that say so, and in doubt if it has none.
  const without = rows.filter((row) => !row.makers && !row.bought);
  if (without.length) {
    const known = await tx.query<{ id: string }>('SELECT DISTINCT session_id AS id FROM checkout_children WHERE session_id = ANY($1)', [without.map((row) => row.id)]);
    const refused = new Set(known.rows.map((row) => row.id));
    for (const row of without) row.bought = !refused.has(row.id);
  }

  const purchases = new Map<string, Purchase>(rows.map((row) => [row.id, row]));
  /** For each purchase, the first of `found` that is in it or in a revision made from it. It stops where an earlier one already passed. */
  const carried = (found: Purchase[]) => {
    const by = new Map<string, Purchase>();
    for (const one of found) {
      for (let at: Purchase | undefined = one; at && !by.has(at.id); at = at.revises ? purchases.get(at.up!) : undefined) by.set(at.id, one);
    }
    return by;
  };
  const taken: Purchase[] = [];
  const placed = new Set<string>();
  for (const one of [...rows].sort((a, b) => a.takenAt.getTime() - b.takenAt.getTime() || a.generation - b.generation)) {
    // What a purchase revises or repeats was there before it, whatever the clocks say.
    const chain: Purchase[] = [];
    for (let at: Purchase | undefined = one; at && !placed.has(at.id); at = at.up ? purchases.get(at.up) : undefined) {
      placed.add(at.id);
      chain.push(at);
    }
    for (const next of chain.reverse()) taken.push(next);
  }
  const bought = rows.filter((row) => row.bought); // the newest first
  return {
    purchases, taken,
    inProgress: carried(rows.filter((row) => row.inProgress)),
    bought: carried(bought), anyFood: carried(bought.filter((row) => row.food.length)),
    food: new Map(wanted.map(({ makerId }) => [makerId, carried(bought.filter((row) => row.food.includes(makerId)))])),
  };
}

/** For each purchase, where it leads when only links that `follows` accepts are taken. Two purchases meet if they lead to the same one. */
function origins(purchases: Map<string, Purchase>, follows: (link: Purchase) => boolean): Map<string, string> {
  const by = new Map<string, string>();
  for (const start of purchases.values()) {
    const passed: string[] = [];
    let at = start;
    while (!by.has(at.id)) {
      passed.push(at.id);
      const next: Purchase | undefined = at.up && follows(at) ? purchases.get(at.up) : undefined;
      if (!next) break;
      at = next;
    }
    const origin = by.get(at.id) ?? at.id;
    for (const id of passed) by.set(id, origin);
  }
  return by;
}

/**
 * Whether a purchase is the same wish as the one it revises or repeats. A repeat is not, but deliberate, if what it repeats went through
 * itself: the customer has that and wants one more. Repeating a purchase that was wholly refused is the same wish tried again, also when a
 * revision of that was bought. For one maker, a repeat with another basket is deliberate only if the repeated purchase bought that maker's
 * food: the rest is still the old wish.
 */
const triesAgain = (purchases: Map<string, Purchase>, maker?: string) => (link: Purchase) => {
  if (link.revises) return true;
  const repeated = purchases.get(link.up!)!;
  return !repeated.bought || (maker !== undefined && link.contents !== repeated.contents && !repeated.food.includes(maker));
};

/**
 * The wish that each purchase belongs to, named by the purchase it began with. With `maker`, for the wanted food of that maker.
 *
 * One more order is one wish as well, until it is bought. So a deliberate repeat joins the one before it in the same line of purchases if
 * nothing had come of that yet: then the customer is trying again, whichever purchase in the line the repeat names. Once something was
 * bought, the next deliberate repeat asks for one more again.
 */
function wishes({ purchases, taken }: History, maker?: string): Map<string, string> {
  const began = origins(purchases, triesAgain(purchases, maker));
  const line = origins(purchases, () => true);
  const joined = new Map<string, string>();
  /** The last wish in each line, and what was bought for it so far. */
  const last = new Map<string, { wish: string; contents: Set<string>; food: boolean }>();
  for (const { id, contents, bought, food } of taken) {
    const start = began.get(id)!;
    const before = last.get(line.get(id)!);
    if (start === id) {
      const done = before && (maker === undefined ? before.contents.size > 0 : before.food || before.contents.has(contents));
      if (before && !done) joined.set(id, before.wish);
      else last.set(line.get(id)!, { wish: id, contents: new Set(), food: false });
    }
    const current = last.get(line.get(id)!);
    if (bought && current?.wish === (joined.get(start) ?? start)) {
      current.contents.add(contents);
      current.food ||= maker !== undefined && food.includes(maker);
    }
  }
  return new Map([...began].map(([id, start]) => [id, joined.get(start) ?? start]));
}

/**
 * The newest purchase of these contents that still stands in the way of another: something in it, or in a revision made from it, may have
 * bought, and something in it, the same or another, is in progress. So one that was wholly refused never does, and the time of a finished
 * one runs from the last time the customer submitted anything in it. If only a revision bought, that is the answer, because to get the
 * same again on purpose the customer has to repeat what went through.
 */
async function activeFamily(tx: Tx, customerId: string, marketId: string, { purchases, inProgress, bought }: History, contents: string, generation: number) {
  const inTheWay = [...purchases.values()].filter(({ id, contents: its }) => its === contents && inProgress.has(id) && bought.has(id));
  if (!inTheWay.length) return undefined;
  const { rows } = await tx.query<{ id: string }>(
    `SELECT session_id AS id FROM purchase_claims
     WHERE customer_id = $1 AND market_id = $2 AND basket_contents_digest = $3 AND generation <= $4 AND session_id = ANY($5)
     ORDER BY generation DESC LIMIT 1`,
    [customerId, marketId, contents, generation, inTheWay.map(({ id }) => id)],
  );
  if (!rows.length) return undefined;
  const { id } = rows[0];
  return purchases.get(id)!.bought ? id : bought.get(id)!.id;
}

/**
 * What already bought the food of `makers` that is about to be bought from `from`, by accepting its new terms or by repeating it. A wholly
 * refused purchase and everything the customer does from it is one wish, and only one of that may become an order. So this looks at every
 * other purchase in progress, older or newer, that bought the same food from the same maker, or that has the same contents.
 *
 * Purchases on the far side of a deliberate repeat are left out, because there the customer wants both. See `wishes`.
 *
 * For a revision, the rest of its own purchase is left out too: its other makers can still be bought, and its own terms only once.
 */
function boughtElsewhere(known: History, from: Purchase, makers: string[], as: 'revision' | 'repeat'): Purchase | undefined {
  const { purchases, inProgress, bought, food } = known;
  const own = origins(purchases, (link) => link.revises);
  const linked = origins(purchases, () => true);
  // The contents of a purchase that sold something itself say nothing about the makers whose part it did not sell.
  const line = new Set(as === 'revision' || !from.bought ? [from.contents] : []);
  if (as === 'revision') for (let at: Purchase | undefined = from; at; at = at.revises ? purchases.get(at.up!) : undefined) line.add(at.contents);

  const checks = [
    ...makers.map((maker) => ({ found: ({ id }: Purchase) => food.get(maker)!.get(id), same: wishes(known, maker) })),
    { found: ({ id, contents }: Purchase) => line.has(contents) ? bought.get(id) : undefined, same: wishes(known) },
  ];
  for (const purchase of purchases.values()) { // the newest first
    const { id } = purchase;
    if (!inProgress.has(id) || (as === 'revision' && own.get(id) === own.get(from.id))) continue;
    for (const { found, same } of checks) {
      const other = found(purchase);
      if (other && (same.get(id) === same.get(from.id) || linked.get(id) !== linked.get(from.id))) return other;
    }
  }
  return undefined;
}

/**
 * Whether another repeat of `repeated`, which went through, only tries again what a refused repeat already led to. `standing` is the newest
 * purchase of the basket. If that is a deliberate repeat that went through itself, the customer asks for one more after it. But if it was
 * bought from a refused one, by its terms or by repeating it, or afresh after one was refused, then the customer already has that one more.
 * If a repeat was refused after that, nothing has come of the last wish yet, and this may be the one that is bought for it.
 */
function alreadyRetried({ purchases, taken, inProgress }: History, repeated: Purchase, standing: string): boolean {
  const line = origins(purchases, () => true);
  const refused = (some: Purchase[]) => some.filter((one) => !one.bought && one.contents === repeated.contents && line.get(one.id) === line.get(repeated.id));
  const at = taken.findIndex(({ id }) => id === standing);
  if (refused(taken.slice(at + 1)).length) return false;
  if (line.get(standing) !== line.get(repeated.id)) return refused(taken.slice(0, at)).some(({ id }) => inProgress.has(id));
  const began = purchases.get(origins(purchases, triesAgain(purchases)).get(standing)!)!;
  return began.id !== standing && began.up !== null;
}

/**
 * The purchase that has to be repeated instead of `repeated`, if any, to buy this basket on purpose.
 *
 * Whatever this names can itself be repeated at once with this basket, or the customer would be sent from one to the next. So every answer
 * for a basket is the same purchase: one with exactly these contents, else what a fresh purchase of it is told, else the newest that bought
 * any of its food. And that one is never refused here, although it may have sold only a part, because the customer was told of it.
 * `standing` is what a fresh purchase of these contents is told.
 */
function repeatInstead(known: History, repeated: Purchase, standing: string | undefined, contents: string, generation: number, makers: string[]): string | undefined {
  const newest = () => [...known.purchases.values()].filter(({ id }) => known.inProgress.has(id)).map(({ id }) => known.anyFood.get(id)).find((found) => found)?.id;
  if (repeated.contents === contents) {
    if (repeated.bought) return standing && standing !== repeated.id && alreadyRetried(known, repeated, standing) ? standing : undefined;
    const other = boughtElsewhere(known, repeated, makers, 'repeat');
    return other && (standing ?? newest() ?? other.id);
  }
  // Of another basket: only if it bought food in this one, and this one was tried before. That is what the refusals here and above name. It
  // always holds for `standing`, which then is a revision: that sells what its maker was asked for in this basket, with new terms.
  if (!(generation && repeated.food.length)) throw err.conflict('checkout_repeat_mismatch');
  if (standing) return standing === repeated.id ? undefined : standing;
  if (!boughtElsewhere(known, repeated, makers.filter((maker) => !repeated.food.includes(maker)), 'repeat')) return undefined;
  const named = newest();
  return named === repeated.id ? undefined : named;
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

async function inProgress(tx: Tx, existing: SessionRow, differences: Difference[], current: ReturnType<typeof material>) {
  return err.conflict('purchase_in_progress', {
    differs: await detailedDifferences(tx, existing, differences, current), purchase: await intentView(tx, existing),
  });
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

/** The longest that one statement of a registration may take, waiting for a lock included. It holds a connection that other customers need. */
const STATEMENT_LIMIT_MS = 3000;

/** Registers a purchase, or says to try again if that takes too long. Then nothing was registered, so nothing can be bought. */
export async function registerCheckout(context: TxContext, input: SubmitInput) {
  try {
    await context.tx.query(`SET LOCAL statement_timeout = ${STATEMENT_LIMIT_MS}`);
    const result = await register(context, input);
    await context.tx.query('SET LOCAL statement_timeout TO DEFAULT');
    return result;
  } catch (error) {
    if ((error as { code?: string } | null)?.code === '57014') throw err.unavailable('checkout_busy');
    throw error;
  }
}

async function register({ tx, actor, deps }: TxContext, input: SubmitInput) {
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
    if (!current.offers.length) throw err.conflict('checkout_repeat_mismatch');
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
      if (differences.length) throw await inProgress(tx, successor, differences, current);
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
    const known = await history(tx, customerId, input.marketId, now, []);
    const standing = await activeFamily(tx, customerId, input.marketId, known, current.contents, generation);
    if (standing) {
      const existing = await loadSession(tx, standing);
      const differences = compareMaterial(existing, current, input.marketId, paymentMethodRef);
      if (existing.revisesSessionId && !differences.includes('terms')) differences.push('terms');
      if (differences.length) throw await inProgress(tx, existing, differences, current);
      return existingReceipt(tx, existing, { claimedBy: existing.clientIntentId });
    }
  }

  const makers = current.offers.map((offer) => offer.makerId);
  if (parent) {
    const known = await history(tx, customerId, input.marketId, now, current.offers, parent.id);
    const replacement = boughtElsewhere(known, known.purchases.get(parent.id)!, makers, 'revision');
    if (replacement) throw err.conflict('checkout_revision_not_available', { replacedBy: replacement.clientIntentId });
  }
  if (repeat) {
    const known = await history(tx, customerId, input.marketId, now, current.offers, repeat.id);
    const standing = await activeFamily(tx, customerId, input.marketId, known, current.contents, generation);
    const instead = repeatInstead(known, known.purchases.get(repeat.id)!, standing, current.contents, generation, makers);
    if (instead) {
      const existing = await loadSession(tx, instead);
      const differences = compareMaterial(existing, current, input.marketId, paymentMethodRef);
      throw await inProgress(tx, existing, differences.length ? differences : ['terms'], current); // the contract wants at least one
    }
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
