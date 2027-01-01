import { isDeepStrictEqual } from 'node:util';
import type { Tx } from '../../../db/pool';
import type { Clock } from '../../../platform/clock';
import { acceptedTerms, stale, type Acceptance, type ConsentPolicy, type Owner } from '../../payments/subscriptions/acceptance';
import { describe, renewalPreference } from '../../payments/subscriptions/funding';
import type { transitionState } from '../../payments/subscriptions/transitions';
import { collectionHistory, instruction } from './collection';
import { invoiceView, type Invoice } from './records';

type Active = Awaited<ReturnType<typeof transitionState>>['activeInvoice'];
type Line = ReturnType<typeof invoiceView> & {
  currentRoute: 'website' | 'earnings' | null;
  eligibleMinor: number | null;
  shortfallMinor: number | null;
};

interface Evidence {
  terms: Acceptance;
  issuance: unknown;
  changes: number;
  ended: boolean;
}

// Coverage has already checked the accepted audit, periods and grant proof.
// Also require today's authenticated actor, the exact agreement and the
// recorded issuance of this renewal at the accepted price and due election.
async function evidence(tx: Tx, who: Owner, bill: Invoice) {
  const { agreementId, invoiceId, due, deadline, ends, dueMinor, taxMinor, month } = bill;
  const { rows: [row] } = await tx.query<Evidence>(`
    SELECT a.terms, issued.payload AS issuance,
      EXISTS (SELECT FROM subscription_events e WHERE e.invoice_id=i.id
        AND e.source='subscription.grace' AND e.kind IN ('closed','fallback')) AS ended,
      (SELECT count(*) FROM subscription_consents c WHERE c.agreement_id=a.id
        AND (c.invoice_id=i.id OR (c.route='cancel' AND c.recorded_at>=i.due_at AND c.recorded_at<i.deadline_at)))
      + (SELECT count(*) FROM subscription_events e WHERE e.invoice_id=i.id)
      + (SELECT count(*) FROM subscription_events e JOIN subscription_exceptions x ON x.event_id=e.id
         JOIN subscription_invoices b ON b.id=e.invoice_id WHERE b.maker_id=i.maker_id
           AND ((b.agreement_id=a.id AND b.due_at<=i.due_at) OR e.source='subscription.website')) AS changes
    FROM subscription_invoices i JOIN subscription_agreements a ON a.id=i.agreement_id
    LEFT JOIN subscription_events issued ON issued.invoice_id=i.id AND issued.agreement_id=a.id
      AND issued.source='subscription.renewal' AND issued.kind='renewal_issued'
      AND issued.event_ref='issued:'||i.id AND issued.occurred_at=i.due_at AND issued.recorded_at=i.recorded_at
      AND EXISTS (SELECT FROM audit_events v WHERE v.subject_type='subscription_invoice'
        AND v.subject_id=i.id AND v.action='subscription.renewal_issued' AND v.actor_id IS NULL
        AND v.market_id=i.market_id AND v.at=i.recorded_at AND v.after=issued.payload)
    WHERE i.id=$1 AND a.id=$2 AND a.actor_id=$3 AND a.terms=i.terms
      AND (a.maker_id,a.market_id,a.currency)=($4,$5,$6)
      AND a.kind=a.terms#>>'{quote,premium,kind}' AND a.locale=a.terms#>>'{quote,locale}'
      AND a.timezone=a.terms#>>'{quote,premium,anchor,timezone}'
      AND to_char(a.anchor_local,'YYYY-MM-DD"T"HH24:MI:SS.MS')=a.terms#>>'{quote,premium,anchor,anchorLocal}'`,
  [invoiceId, agreementId, who.actorId, who.makerId, who.marketId, who.currency]);
  if (!row) throw stale();
  const accepted = await acceptedTerms(tx, who, row.terms.id);
  if (!isDeepStrictEqual(row.terms, accepted) || !accepted.quote.premium ||
      (accepted.quote.premium.kind === 'grant') !== (bill.kind === 'grant') ||
      accepted.route !== (bill.kind === 'grant' ? 'grant' : 'website')) throw stale();
  if (bill.kind === 'renewal') {
    const pref = await renewalPreference(tx, agreementId, due);
    if (!pref || !deadline || !isDeepStrictEqual(row.issuance, {
      agreementId, acceptanceId: accepted.id, consentId: pref.id, consentVersion: pref.version,
      route: pref.route, month, amountMinor: dueMinor, taxMinor, currency: who.currency,
      dueAt: due.toISOString(), deadlineAt: deadline.toISOString(), endsAt: ends.toISOString(),
    })) throw stale();
  }
  return { agreement: { agreementId, ...accepted }, changes: row.changes, ended: row.ended };
}

export async function invoiceDetail(
  tx: Tx, who: Owner, clock: Clock, policy: ConsentPolicy, now: Date, line: Line, active: Active,
) {
  const { invoiceId, agreementId, status } = line;
  const verified = await collectionHistory(tx, who, invoiceId, now);
  const { bill, collection, attemptsAndResults } = verified;
  const { agreement, changes, ended } = await evidence(tx, who, bill);
  const grace = status === 'grace';
  const review = verified.review || active?.status === 'review';
  const currentRoute = grace ? line.currentRoute : status === 'pending' ? collection?.route ?? null : null;
  const eligibleMinor = grace && !review ? line.eligibleMinor : null;
  const shortfallMinor = review && status !== 'paid' ? null : line.shortfallMinor;
  const actions: ('choose-invoice' | 'web-payment')[] = [];
  let websiteConsent = null;
  if (grace && !review) {
    if (ended || active?.status !== 'unpaid' || !currentRoute || active.attempt !== (collection?.number ?? 0)) {
      throw stale();
    }
    // Reuse the read-only command preview guards. No preview, claim or
    // authorization is persisted by this projection.
    await describe(tx, who, { now: () => now }, policy,
      { action: 'invoice', agreementId, invoiceId, route: currentRoute }, now);
    if (active.route) websiteConsent = await instruction(tx, who, bill, now, active.route, active.attempt);
    if (eligibleMinor !== null) actions.push('choose-invoice');
    if (websiteConsent) {
      if (collection && (websiteConsent.consentId === collection.consentId ||
          websiteConsent.version <= collection.consentVersion)) throw stale();
      actions.push('web-payment');
    }
  }
  // Count immutable invoice facts, independently of the agreement's funding
  // version. Include timed transitions even before a worker records fallback.
  const expiry = bill.kind === 'first' ? new Date(agreement.quote.expiresAt) : bill.deadline;
  const boundaries = [bill.due, expiry, bill.closed ?? bill.ends];
  const complete = clock.now();
  if (complete < now || boundaries.some(t => t && now < t && complete >= t)) throw stale();
  const version = 1 + changes + attemptsAndResults + Number(!!bill.closed) +
    boundaries.filter(t => t && now >= t).length;
  if (!Number.isSafeInteger(version) || version < 1) throw stale();
  return {
    owner: who, asOf: now.toISOString(), agreement,
    invoice: { ...line, month: bill.month, version, currentRoute, review, eligibleMinor, shortfallMinor,
      collection, websiteConsent, actions },
  };
}
