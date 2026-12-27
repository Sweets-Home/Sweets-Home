import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { Tx } from '../../../db/pool';
import type { Clock } from '../../../platform/clock';
import { err } from '../../../platform/errors';
import { transitionPreview, transitionState } from './transitions';
import { billingDue } from '../../markets/subscription-quotes';
import { acceptedTerms, stale, uuid, type Acceptance, type ConsentPolicy, type Owner } from './acceptance';

const route = z.enum(['website','earnings']);
const choice = z.discriminatedUnion('action', [
  z.strictObject({ agreementId: uuid, action: z.literal('future'), route }),
  z.strictObject({ agreementId: uuid, action: z.literal('invoice'), route, invoiceId: uuid }),
  z.strictObject({ agreementId: uuid, action: z.enum(['cancel','revoke']) }),
]);

export function parseChoice(value: unknown) {
  const result = choice.safeParse(value);
  if (!result.success) throw err.invalid('invalid_funding_choice');
  return result.data;
}
type Choice = z.infer<typeof choice>;

/** Read only the recurring instruction in force for a given due time. A website preference
 * permits an invoice, not a charge. Collection must separately check live revocations and claims. */
export async function renewalPreference(tx: Tx, agreementId: string, due: Date) {
  const { rows: [pref] } = await tx.query<{ id: string; version: number; route: 'earnings'|'website'|'cancel' }>(
    `SELECT id,version,route FROM subscription_consents
     WHERE agreement_id=$1 AND invoice_id IS NULL AND effective_at<=$2 AND recorded_at<$2
     ORDER BY version DESC LIMIT 1`, [agreementId,due]);
  return !pref || pref.route === 'cancel' ? null : pref;
}

interface Agreement {
  offerId: string;
  terms: Acceptance;
  version: number;
  ends: Date;
  starts: Date;
  anchor: string;
  timezone: string;
  locale: string;
}

async function paidTerm(tx: Tx, who: Owner, id: string) {
  const { rows: [row] } = await tx.query<Agreement>(
    `SELECT a.terms, a.timezone, a.locale, a.offer_id AS "offerId",
      to_char(a.anchor_local,'YYYY-MM-DD"T"HH24:MI:SS.MS') AS anchor,
      coalesce((SELECT max(version) FROM subscription_consents WHERE agreement_id=a.id),0) AS version,
      p.starts_at AS starts, p.ends_at AS ends
     FROM subscription_agreements a LEFT JOIN LATERAL (
       SELECT p.starts_at,p.ends_at,p.closed_at FROM subscription_invoices i
       JOIN subscription_periods p ON p.invoice_id=i.id WHERE i.agreement_id=a.id AND p.settlement_id IS NOT NULL
       ORDER BY p.starts_at DESC LIMIT 1
     ) p ON p.closed_at IS NULL
     WHERE a.id=$1 AND a.maker_id=$2 AND a.actor_id=$3 AND a.market_id=$4 AND a.currency=$5 AND a.kind='paid'
     FOR SHARE OF a`, [id, who.makerId, who.actorId, who.marketId, who.currency]);
  if (!row) throw err.notFound();
  if (!row.ends || !row.terms.id) throw stale();
  const receipt = await acceptedTerms(tx, who, row.terms.id);
  const p = receipt.quote.premium;
  if (!p || p.kind !== 'paid' || p.offerId !== row.offerId || !isDeepStrictEqual(receipt,row.terms) ||
      receipt.quote.locale !== row.locale || row.timezone !== p.anchor.timezone || row.anchor !== p.anchor.anchorLocal) {
    throw stale();
  }
  return { ...row, premium:p };
}

interface Invoice {
  id: string;
  amount: string;
  tax: string;
  ends: Date;
  deadline: Date;
  terms: unknown;
  blocked: boolean;
  attempt: number;
}

async function openInvoice(tx: Tx, agreementId: string, due: Date) {
  const { rows: [invoice] } = await tx.query<Invoice>(
    `SELECT i.id,i.amount_minor AS amount,i.tax_minor AS tax,i.ends_at AS ends,i.deadline_at AS deadline,i.terms,
       coalesce((SELECT max(t.number) FROM subscription_attempts t WHERE t.invoice_id=i.id),0) AS attempt,
       EXISTS (SELECT FROM subscription_attempts t LEFT JOIN subscription_results r ON r.attempt_id=t.id
         WHERE t.invoice_id=i.id AND r.outcome IS DISTINCT FROM 'failed') AS blocked
     FROM subscription_invoices i
     WHERE i.agreement_id=$1 AND i.kind='renewal' AND i.due_at=$2 FOR SHARE OF i`, [agreementId,due]);
  return invoice;
}

export async function describe(tx: Tx, who: Owner, clock: Clock, policy: ConsentPolicy, input: Choice,
  previewedAt: Date) {
  const { agreementId, action } = input;
  const term = await paidTerm(tx, who, agreementId);
  const { premium, terms, ends: due } = term;
  const current = await openInvoice(tx, agreementId, due);
  const preference = await renewalPreference(tx, agreementId, due);
  const stopped = (await tx.query(
    `SELECT 1 FROM subscription_consents WHERE agreement_id=$1 AND route='cancel'
     AND terms->'choice'->>'action'='cancel' AND recorded_at >= $2 LIMIT 1`, [agreementId, due])).rowCount;
  const state = await transitionState(tx, who, clock, agreementId);
  const now = clock.now();
  if (now < term.starts) throw stale();
  const grace = now >= due;
  const deadline = new Date(due.getTime() + 72 * 3600_000);
  const authorizing = action === 'future' || action === 'invoice';
  // An on-time payment can be verified after grace. A maker must still be able to
  // stop future renewal while that claim is outstanding, without opening collection.
  const pendingStop = !authorizing && now >= deadline && state.canStillSettle==='reconcile';
  if (grace && (!preference || stopped || (now >= deadline && !pendingStop))) throw stale();
  const validUntil = pendingStop ? new Date(previewedAt.getTime()+policy.quote.ttlMs) : grace ? deadline : due;
  if (authorizing && (terms.agreementVersion !== policy.agreementVersion ||
      !isDeepStrictEqual(terms.quote.policy, policy.quote))) throw stale();
  if (action === 'invoice') {
    if (!current || current.id !== input.invoiceId) throw err.notFound();
    if (!grace || current.blocked) throw stale();
  }

  // Use the original local anchor. An offset or a skipped day can shift the UTC month by one.
  const anchor = premium.anchor;
  const origin = new Date(anchor.startsAt);
  const estimate = (due.getUTCFullYear()-origin.getUTCFullYear())*12 + due.getUTCMonth()-origin.getUTCMonth();
  const index = [estimate,estimate-1,estimate+1].find(n => n>0 && billingDue(anchor,n).getTime()===due.getTime());
  if (!index || term.starts.getTime() !== billingDue(anchor,index-1).getTime()) throw stale();
  const month = grace && action === 'future' ? index + 1 : index;
  const amount = premium.schedule[Math.min(month,premium.schedule.length-1)];
  const ends = billingDue(anchor,month+1);
  if (action === 'invoice' && (current.ends.getTime() !== ends.getTime() ||
      current.deadline.getTime() !== deadline.getTime() || Number(current.amount) !== amount.totalMinor ||
      Number(current.tax) !== amount.taxMinor || !isDeepStrictEqual(current.terms,terms))) throw stale();
  const period = {
    startsAt: billingDue(anchor,month).toISOString(), endsAt: ends.toISOString(),
    currency: who.currency, amountMinor:amount.amountMinor, taxMinor:amount.taxMinor, totalMinor:amount.totalMinor,
  };
  const effective=action==='future' ? period.startsAt : 'immediate';
  const transition=transitionPreview(state,action,'route' in input ? input.route : null,effective);
  return {
    transition, choice:input, expectedVersion: term.version, agreementVersion:terms.agreementVersion,
    acceptanceId:terms.id, locale:terms.quote.locale, quoteId:terms.quote.quoteId, frequency:premium.frequency,
    period, grace, expectedAttempt: action === 'invoice' ? current.attempt : null,
    affectedInvoiceId:grace && action !== 'future' ? current?.id ?? null : null,
    deadlineAt:grace ? deadline.toISOString() : null, validUntil:validUntil.toISOString(),
    effective,
    route:'route' in input ? input.route : 'cancel' as const,
  };
}
