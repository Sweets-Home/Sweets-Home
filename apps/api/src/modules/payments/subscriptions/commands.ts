import type { FastifyRequest } from 'fastify';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { withTx, type Tx } from '../../../db/pool';
import { DomainError, err } from '../../../platform/errors';
import { runIdempotent } from '../../../platform/idempotency';
import type { Worker } from '../../../platform/subscriptions';
import { commandKey, type SubscriptionCall } from '../../../platform/subscriptions/access';
import { makerInvoiceDetail } from '../../ledger/subscription-statement';
import { subscriptionQuote, type SubscriptionQuote } from '../../markets/subscription-quotes';
import { acceptSubscriptionQuote, owner, stale, uuid } from './acceptance';
import { enrollSubscription } from './enrollment';
import { parseChoice } from './funding';
import { confirmSubscriptionFunding, previewSubscriptionFunding } from './index';
import { paySubscriptionWebsite } from './website';

interface Visit { personId: string; deps: Worker; req: FastifyRequest }
const disabled = { body: { outcome: 'disabled' } };
const count = z.int().positive();
const label = z.string().min(1).max(100);

/** Version one sells one currency. The maker lock is held from here, so a
 * replay rechecks ownership before it can return an earlier receipt. */
async function seller(tx: Tx, personId: string) {
  const who = await owner(tx, personId);
  return who.currency === 'USD' ? who : null;
}

/** What the maker was shown. The request names it, and the terms come from here. */
async function shown<T>(tx: Tx, actorId: string, marketId: string, subject: string, action: string, id: string) {
  const { rows: [row] } = await tx.query<{ after: T }>(
    `SELECT after FROM audit_events WHERE subject_type=$1 AND action=$2 AND subject_id=$3 AND actor_id=$4 AND market_id=$5`,
    [subject, action, id, actorId, marketId]);
  if (!row) throw err.notFound();
  return row.after;
}

export async function quote({ tx, personId, deps, req }: SubscriptionCall) {
  const who = await seller(tx, personId);
  if (!who) return disabled;
  const { clock, subscriptionWorker: { policy } } = deps;
  const issued = await subscriptionQuote(tx, personId, clock, policy.quote, commandKey(req), req.body);
  return { statusCode: 201, body: { owner: who, asOf: clock.now().toISOString(), quote: issued, agreementVersion: policy.agreementVersion } };
}

const enrollment = z.strictObject({
  quoteId: uuid, expectedVersion: count, agreementVersion: label, accepted: z.literal(true), route: z.enum(['website', 'grant']),
});

/** The invoice as it stands after a payment step. The step is already committed,
 * so an unverifiable record must ask for a check, never look like a refusal. */
async function afterwards<T extends object>(deps: Worker, personId: string, invoiceId: string,
  shape: (tx: Tx, view: Awaited<ReturnType<typeof makerInvoiceDetail>>) => Promise<T> | T) {
  try {
    const body = await withTx(deps.pool, async tx => shape(tx, await makerInvoiceDetail(
      tx, personId, deps.clock, deps.subscriptionWorker.policy, deps.payments.account, invoiceId)));
    return { statusCode: 201, body };
  } catch (error) {
    if (error instanceof DomainError && error.httpStatus === 409) return { body: { outcome: 'reconcile' } };
    throw error;
  }
}

export async function enroll({ personId, deps, req }: Visit) {
  const key = commandKey(req);
  const { quoteId, expectedVersion, ...consent } = enrollment.parse(req.body);
  const { pool, clock, subscriptionWorker: { policy, gateway } } = deps;
  const acceptance = await withTx(pool, async tx => {
    const who = await seller(tx, personId);
    if (!who) return null;
    const stored = await shown<SubscriptionQuote>(tx, who.actorId, who.marketId, 'subscription_quote', 'subscription_quote.issued', quoteId);
    if (stored.version !== expectedVersion) throw stale();
    return acceptSubscriptionQuote(tx, personId, clock, policy, key, { ...consent, quote: stored });
  });
  if (!acceptance) return disabled;
  const { agreementId, invoiceId } = await enrollSubscription(pool, personId, clock, policy, key,
    { acceptanceId: acceptance.id }, gateway.enrollment);
  // The outcome can settle between the charge and this read. Report one state, not two.
  return afterwards(deps, personId, invoiceId, (_tx, view) => {
    const { kind, status } = view.invoice;
    const outcome = kind === 'grant' ? 'granted' : status === 'paid' ? 'settled' : status === 'pending' ? 'reconcile' : 'failed';
    return { ...view, receipt: { agreementId, invoiceId, status: outcome } };
  });
}

const versioned = z.looseObject({ expectedVersion: count });

export async function preview({ tx, personId, deps, req }: SubscriptionCall) {
  const who = await seller(tx, personId);
  if (!who) return disabled;
  const { expectedVersion, ...rest } = versioned.parse(req.body);
  const choice = parseChoice(rest);
  const { clock, subscriptionWorker: { policy } } = deps;
  const result = await runIdempotent(tx, { actorId: who.actorId, verb: 'subscription_funding.preview', key: commandKey(req),
    body: { who, choice, expectedVersion }, now: clock.now() }, async () => {
    const saved = await previewSubscriptionFunding(tx, personId, clock, policy, choice);
    if (saved.expectedVersion !== expectedVersion) throw stale();
    return { statusCode: 201, body: { owner: who, asOf: clock.now().toISOString(), preview: saved } };
  });
  const { validUntil } = (result.body as { preview: { validUntil: string } }).preview;
  return +clock.now() < Date.parse(validUntil) ? result : { body: { outcome: 'expired' } };
}

const confirmation = z.looseObject({
  previewId: uuid, expectedVersion: count, agreementVersion: label, accepted: z.literal(true),
  coverageEndsAt: z.string().nullable(), effective: z.string(),
});
type Preview = Awaited<ReturnType<typeof previewSubscriptionFunding>>;

export async function confirm({ tx, personId, deps, req }: SubscriptionCall, actions: Preview['choice']['action'][]) {
  const who = await seller(tx, personId);
  if (!who) return disabled;
  const { previewId, expectedVersion, agreementVersion, coverageEndsAt, effective, accepted, ...rest } = confirmation.parse(req.body);
  const choice = parseChoice(rest);
  if (!actions.includes(choice.action)) throw err.invalid('invalid_funding_choice');
  const saved = await shown<Preview>(tx, who.actorId, who.marketId, 'subscription_consent', 'subscription_funding.previewed', previewId);
  // The maker confirms what the screen said, so every field it repeated must still be what was shown.
  if (!isDeepStrictEqual([choice, expectedVersion, agreementVersion, coverageEndsAt, effective],
    [saved.choice, saved.expectedVersion, saved.agreementVersion, saved.transition.coverageEndsAt, saved.effective])) throw stale();
  const receipt = await confirmSubscriptionFunding(tx, personId, deps.clock, deps.subscriptionWorker.policy, commandKey(req),
    { accepted, preview: saved });
  return { statusCode: 201, body: { owner: who, receipt } };
}

const payment = z.strictObject({ expectedVersion: count, consentId: uuid, consentVersion: count });

interface Attempt {
  attemptId: string; invoiceId: string; number: number; route: 'website' | 'earnings';
  consentId: string; consentVersion: number; status: string; settlementId: string | null;
}
async function attempt(tx: Tx, attemptId: string) {
  const { rows: [row] } = await tx.query<Attempt>(`
    SELECT t.id AS "attemptId",t.invoice_id AS "invoiceId",t.number,t.route,t.consent_id AS "consentId",
      c.version AS "consentVersion",coalesce(r.outcome,'pending') AS status,
      CASE WHEN r.outcome='settled' THEN r.id END AS "settlementId"
    FROM subscription_attempts t JOIN subscription_consents c ON c.id=t.consent_id
    LEFT JOIN subscription_results r ON r.attempt_id=t.id WHERE t.id=$1`, [attemptId]);
  return row;
}

export async function payWebsite({ personId, deps, req }: Visit) {
  const key = commandKey(req);
  const ref = uuid.safeParse((req.params as { invoiceId: string }).invoiceId);
  if (!ref.success) throw err.notFound();
  const invoiceId = ref.data;
  const input = payment.parse(req.body);
  const { pool, clock, payments, subscriptionWorker: { policy, gateway } } = deps;
  // Bind the revision on screen to this command before any claim. The payment
  // service then checks the consent again, under its own locks, and claims once.
  const open = await withTx(pool, async tx => {
    const who = await seller(tx, personId);
    if (!who) return false;
    await runIdempotent(tx, { actorId: who.actorId, verb: 'subscription.web_payment', key, body: { who, invoiceId, input }, now: clock.now() },
      async () => {
        const { invoice: { version, websiteConsent, actions } } = await makerInvoiceDetail(tx, personId, clock, policy, payments.account, invoiceId);
        if (version !== input.expectedVersion || !actions.includes('web-payment') ||
            websiteConsent?.consentId !== input.consentId || websiteConsent.version !== input.consentVersion) throw stale();
        return { statusCode: 200, body: { invoiceId } };
      });
    return true;
  });
  if (!open) return disabled;
  const { attemptId } = await paySubscriptionWebsite(pool, personId, clock, policy, key, { invoiceId, consentId: input.consentId }, gateway);
  return afterwards(deps, personId, invoiceId, async (tx, view) => {
    const latest = view.invoice.collection;
    const current = latest?.attemptId === attemptId;
    const mine = current ? latest : await attempt(tx, attemptId);
    return { ...view, expectedVersion: input.expectedVersion, receipt: { invoiceId, attemptId, status: mine.status },
      // A later attempt replaced this one. Show both, so an old reply cannot be read as today's balance.
      ...(!current && { originalAttempt: mine }) };
  });
}
