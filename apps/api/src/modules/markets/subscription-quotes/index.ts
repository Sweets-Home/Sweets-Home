import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { Tx } from '../../../db/pool';
import { recordAudit } from '../../../platform/audit';
import type { Clock } from '../../../platform/clock';
import { err } from '../../../platform/errors';
import { runIdempotent } from '../../../platform/idempotency';
import { appendOutbox } from '../../../platform/outbox';
import { getMakerByPerson } from '../../catalog/makers';
import { lockPayoutScope, type PayoutScope } from '../../ledger/payouts/inputs';
import { requireCurrentSubscriptionOffer, resolveSubscriptionOffer } from '../subscription-offers';
import { premiumSchedule, type Offer, type SandboxQuotePolicy } from './schedule';

export { billingAnchor, billingDue, startsWith, type BillingAnchor } from './calendar';
export type { SandboxQuotePolicy } from './schedule';

const action = 'subscription_quote.issued';
const restarted = 'subscription_quote.restarted';
const subject = 'subscription_quote';
const uuid = z.uuid().toLowerCase();
const request = z.strictObject({ locale: z.enum(['en', 'ar']), offerId: uuid.optional() });
const settings = z.strictObject({
  version: z.string().trim().min(1).max(100).refine(v => !v.includes('\0')),
  ttlMs: z.int().positive(), taxBps: z.int().min(0).max(10_000),
});
const refresh = () => err.conflict('refresh_subscription_quote');

function inputs(personId: string, policy: SandboxQuotePolicy) {
  const actor = uuid.safeParse(personId);
  if (!actor.success) throw err.unauthenticated();
  const parsed = settings.safeParse(policy);
  if (!parsed.success) throw err.invalid('invalid_quote_policy');
  return { actorId: actor.data, policy: parsed.data };
}

async function scope(tx: Tx, actorId: string) {
  // Resolve the maker without any row locks. Use the same first lock as settlement and payout.
  const { rows: [initial] } = await tx.query<PayoutScope>(
    `SELECT k.id AS "makerId", k.market_id AS "marketId", m.currency
     FROM makers k JOIN markets m ON m.id=k.market_id WHERE k.person_id=$1`, [actorId]);
  if (!initial) throw err.notFound('maker_not_found');
  const { timezone } = await lockPayoutScope(tx, initial);
  // Recheck ownership after waiting. The market and maker are now locked for share.
  const maker = await getMakerByPerson(tx, actorId);
  if (maker?.id !== initial.makerId) throw err.notFound('maker_not_found');
  await tx.query("SELECT pg_advisory_xact_lock_shared(hashtextextended('subscription_offer_catalog', 0))");
  return { ...initial, timezone };
}

/** Settled paid history follows the maker across offers and markets. A failed attempt does not
 * spend the introductory allowance. A pending attempt cannot fund a second enrollment. */
async function history(tx: Tx, makerId: string, at: Date) {
  const { rows: [facts] } = await tx.query<{ alreadyPaid: boolean; blocked: boolean }>(
    `WITH invoices AS (
       SELECT a.kind AS agreement_kind, i.kind, i.id, i.deadline_at, coalesce(p.closed_at,i.ends_at) AS ends_at,
              EXISTS (SELECT FROM subscription_events e
                WHERE e.invoice_id=i.id AND e.agreement_id=a.id AND e.source='subscription.grace'
                  AND e.kind='closed' AND e.payload->>'reason'='canceled'
                  AND e.occurred_at<=$2 AND e.recorded_at<=$2 AND i.starts_at<$2) AS canceled,
              last.attempt_id, last.outcome, o.terms->>'grantEndsAt' AS grant_end
       FROM subscription_agreements a JOIN subscription_offers o ON o.id=a.offer_id
       LEFT JOIN subscription_invoices i ON i.agreement_id=a.id
       LEFT JOIN subscription_periods p ON p.invoice_id=i.id
       LEFT JOIN LATERAL (
         SELECT t.id AS attempt_id, r.outcome FROM subscription_attempts t LEFT JOIN subscription_results r ON r.attempt_id=t.id
         WHERE t.invoice_id=i.id ORDER BY t.number DESC LIMIT 1
       ) last ON true
       WHERE a.maker_id=$1
     )
     SELECT EXISTS (SELECT FROM invoices WHERE outcome='settled') AS "alreadyPaid",
       EXISTS (SELECT FROM invoices WHERE
         (agreement_kind='grant' AND coalesce(ends_at,grant_end::timestamptz,'infinity')>$2)
         OR (agreement_kind='paid' AND (id IS NULL OR ((kind='first' OR attempt_id IS NOT NULL) AND outcome IS NULL)
           OR (outcome='settled' AND ends_at>$2)
           OR (kind='renewal' AND outcome IS DISTINCT FROM 'settled' AND deadline_at>$2 AND NOT canceled)))) AS blocked`,
    [makerId, at]);
  return facts;
}

type Scope = Awaited<ReturnType<typeof scope>>;
type History = Awaited<ReturnType<typeof history>>;

function build(quoteId: string, issued: Date, locale: 'en' | 'ar', policy: SandboxQuotePolicy,
  context: Scope, facts: History, offer: Offer | null) {
  const premium = !offer || facts.blocked ? null :
    premiumSchedule(offer, issued, context.timezone, policy.taxBps, facts.alreadyPaid);
  const limit = new Date(issued.getTime() + policy.ttlMs);
  if (!Number.isFinite(limit.getTime())) throw err.invalid('invalid_quote_lifetime');
  const expiry = premium
    ? Math.min(limit.getTime(), Date.parse(premium.offerClosesAt), Date.parse(premium.qualifiesUntil),
      Date.parse(premium.coverage.endsAt))
    : limit.getTime();
  return {
    quoteId, version: 1, locale, policy, ...context,
    issuedAt: issued.toISOString(), expiresAt: new Date(expiry).toISOString(),
    basic: { amountMinor: 0, taxMinor: 0, totalMinor: 0, selectable: true }, premium,
  };
}

export type SubscriptionQuote = ReturnType<typeof build>;

function validAt(quote: SubscriptionQuote, at: Date) {
  if (!(Date.parse(quote.issuedAt) <= at.getTime() && at.getTime() < Date.parse(quote.expiresAt))) throw refresh();
}

async function current(tx: Tx, actorId: string, clock: Clock, policy: SandboxQuotePolicy, context: Scope,
  quote: SubscriptionQuote) {
  validAt(quote, clock.now());
  if (quote.makerId !== context.makerId) throw err.notFound();
  const facts = await history(tx, context.makerId, clock.now());
  const offer = quote.premium
    ? await requireCurrentSubscriptionOffer(tx, actorId, clock, quote.premium.offerId)
    : await resolveSubscriptionOffer(tx, actorId, clock.now());
  const regenerated = build(quote.quoteId, new Date(quote.issuedAt), quote.locale, policy, context, facts, offer);
  if (!isDeepStrictEqual(quote, regenerated)) throw refresh();
  validAt(quote, clock.now());
  return regenerated;
}

async function issue(tx: Tx, actorId: string, quote: SubscriptionQuote, at: Date) {
  const { quoteId, marketId } = quote;
  await recordAudit(tx, { actorId, action, subjectType: subject, subjectId: quoteId, marketId, after: quote, at });
  await appendOutbox(tx, { aggregateType: subject, aggregateId: quoteId, aggregateVersion: quote.version,
    eventType: action, marketId, payload: { quoteId }, occurredAt: at });
}

/** Everything the maker read and agreed to. The remaining times all follow from the start. */
function agreed({ quoteId: _q, issuedAt: _i, expiresAt: _e, premium, ...quote }: SubscriptionQuote) {
  const { anchor, coverage: _c, introEndsAt, nextRenewal: _n, firstFullPriceRenewal: _f, schedule, ...terms } = premium!;
  return { ...quote, ...terms, timezone: anchor.timezone, intro: !!introEndsAt, bills: schedule.map(b =>
    [b.dueLocal.slice(0, 10), b.deadlineLocal?.slice(0, 10) ?? null, b.amountMinor, b.taxMinor, b.totalMinor]) };
}

/**
 * The first month starts when the maker pays (D2), not when the offer was shown. In the accepting
 * transaction, issue the same offer again with this moment as its start. If a price or a local calendar
 * date would differ, as just after midnight, refuse so that the maker reviews the new one first.
 * A grant keeps its own dates.
 */
export async function restartSubscriptionQuote(tx: Tx, personId: string, clock: Clock,
  policy: SandboxQuotePolicy, echo: unknown): Promise<SubscriptionQuote> {
  const shown = await requireCurrentSubscriptionQuote(tx, personId, clock, policy, echo);
  const { actorId, policy: validated } = inputs(personId, policy);
  if (shown.premium!.kind === 'grant') return shown;
  const context = await scope(tx, actorId);
  const offer = await requireCurrentSubscriptionOffer(tx, actorId, clock, shown.premium!.offerId);
  const at = clock.now();
  validAt(shown, at);
  if (at.toISOString() === shown.issuedAt) return shown;
  const started = build(randomUUID(), at, shown.locale, validated, context, await history(tx, context.makerId, at), offer);
  if (!started.premium || !isDeepStrictEqual(agreed(shown), agreed(started))) throw refresh();
  await issue(tx, actorId, started, at);
  await recordAudit(tx, { actorId, action: restarted, subjectType: subject, subjectId: shown.quoteId,
    marketId: shown.marketId, after: { quoteId: started.quoteId }, at });
  return started;
}

/** Whether this presentation was already used to start a month. */
export async function quoteRestarted(tx: Tx, quoteId: string) {
  return !!(await tx.query('SELECT FROM audit_events WHERE subject_type=$1 AND subject_id=$2 AND action=$3 LIMIT 1',
    [subject, quoteId, restarted])).rowCount;
}

/** Server-only policy and authenticated identity. No enrollment, collection or active entitlement. */
export async function subscriptionQuote(tx: Tx, personId: string, clock: Clock, policy: SandboxQuotePolicy,
  key: string, body: unknown = { locale: 'en' }): Promise<SubscriptionQuote> {
  const input = inputs(personId, policy);
  const selection = request.safeParse(body);
  if (!selection.success || typeof key !== 'string' || key.trim().length < 8 || key.length > 200 || key.includes('\0')) {
    throw err.invalid('invalid_subscription_quote');
  }
  const { actorId } = input;
  const context = await scope(tx, actorId);
  const { makerId, marketId } = context;
  const result = await runIdempotent(tx, {
    actorId, verb: action, key, body: { ...selection.data, makerId, marketId }, now: clock.now(),
  }, async () => {
    const issued = clock.now();
    const offer = await resolveSubscriptionOffer(tx, actorId, issued);
    if (selection.data.offerId && selection.data.offerId !== offer?.offerId) throw refresh();
    const facts = await history(tx, makerId, issued);
    const quoteId = randomUUID();
    const quote = build(quoteId, issued, selection.data.locale, input.policy, context, facts, offer);
    await issue(tx, actorId, quote, issued);
    return { statusCode: 201, body: quote };
  });
  return current(tx, actorId, clock, input.policy, context, result.body as SubscriptionQuote);
}

/** Rebuild the server-issued preview in the accepting transaction. P06-04 must separately
 * require explicit acceptance and bind the actual funding choice to this exact revision. */
export async function requireCurrentSubscriptionQuote(tx: Tx, personId: string, clock: Clock,
  policy: SandboxQuotePolicy, echo: unknown): Promise<SubscriptionQuote> {
  const { actorId, policy: validated } = inputs(personId, policy);
  const reference = z.object({ quoteId: uuid }).safeParse(echo);
  if (!reference.success) throw err.invalid('invalid_quote_reference');
  const { rows: [record] } = await tx.query<{ after: SubscriptionQuote }>(
    `SELECT after FROM audit_events WHERE subject_type=$1 AND subject_id=$2 AND action=$3 AND actor_id=$4`,
    [subject, reference.data.quoteId, action, actorId]);
  if (!record) throw err.notFound();
  if (!record.after.premium || !isDeepStrictEqual(record.after, echo)) throw refresh();
  return current(tx, actorId, clock, validated, await scope(tx, actorId), record.after);
}
