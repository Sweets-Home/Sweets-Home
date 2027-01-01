import type { Tx } from '../../../db/pool';
import { stale, type Owner } from '../../payments/subscriptions/acceptance';
import { reconcile } from '../../reconciliation/subscriptions';
import type { Invoice } from './records';

type Reconciliation = Awaited<ReturnType<typeof reconcile>>;

function verifyClaims(bill: Invoice, claims: Reconciliation['claims']) {
  const last = claims.at(-1);
  for (const [index, claim] of claims.entries()) {
    if (!claim.validClaim || !claim.validConsent || !claim.validResult || !claim.validJournal ||
        !claim.matched || !claim.consentVersion || claim.number !== index + 1 ||
        claim.started < bill.due || (bill.deadline && claim.started >= bill.deadline) ||
        (claim !== last && claim.outcome !== 'failed') ||
        (index && claim.consentVersion <= claims[index - 1].consentVersion!)) throw stale();
  }
  if ((bill.kind === 'first' && (claims.length !== 1 || last?.route !== 'website')) ||
      (bill.kind === 'grant' && last) ||
      (last?.outcome === 'settled' ? last.resultId : null) !== bill.settlementId) throw stale();
  return last;
}

/** Check the whole chain supporting this invoice. Verifying the selected
 * attempt alone would permit a renewal on an unbalanced prior payment. */
export async function collectionHistory(tx: Tx, who: Owner, invoiceId: string, now: Date) {
  const history = await reconcile(tx, who, now);
  const bill = history.bills.find(b => b.invoiceId === invoiceId);
  if (!bill || !history.spans) throw stale();
  const chain = new Map(history.bills.filter(b => b.agreementId === bill.agreementId && b.due <= bill.due)
    .map(b => [b.invoiceId, b]));
  const byInvoice = new Map<string, Reconciliation['claims']>();
  for (const t of history.claims) {
    const list = byInvoice.get(t.invoiceId) ?? [];
    list.push(t);
    byInvoice.set(t.invoiceId, list);
  }
  for (const prior of chain.values()) {
    if (prior !== bill && verifyClaims(prior, byInvoice.get(prior.invoiceId) ?? [])?.outcome !== 'settled') {
      throw stale();
    }
  }
  const findings = history.findings.filter(f => chain.has(f.invoiceId));
  if (findings.some(f => !f.durable && f.reason !== 'expired_uncertainty')) throw stale();
  const claims = byInvoice.get(invoiceId) ?? [];
  const last = verifyClaims(bill, claims);
  const review = bill.review || findings.length > 0;
  const collection = last ? {
    attemptId: last.attemptId, invoiceId, number: last.number, route: last.route,
    consentId: last.consentId, consentVersion: last.consentVersion!,
    status: last.outcome ?? (review ? 'review' : 'pending'), settlementId: bill.settlementId,
  } : null;
  const decisions = claims.filter(t => t.outcome).length;
  return { bill, collection, review, attemptsAndResults: claims.length + decisions };
}

// The recurring election proves issuance. It never grants permission to charge
// the website. A one-off instruction is superseded only by a newer instruction
// for this invoice or a revocation, independently of next month's preference.
export async function instruction(
  tx: Tx, who: Owner, bill: Invoice, now: Date, route: 'website' | 'earnings', expectedAttempt: number,
) {
  const { rows: [choice] } = await tx.query<{ consentId: string; version: number; verified: boolean }>(`
    SELECT c.id AS "consentId", c.version,
      c.route=$2 AND c.actor_id=$3 AND c.maker_id=i.maker_id AND c.recorded_at<=$4 AND c.effective_at<=$4
      AND c.terms->>'consentId'=c.id::text AND c.terms->>'version'=c.version::text
      AND c.terms->>'route'=c.route AND c.terms#>>'{choice,route}'=c.route
      AND c.terms#>>'{choice,agreementId}'=i.agreement_id::text
      AND c.terms->>'acceptanceId'=i.terms->>'id' AND c.terms->>'quoteId'=i.terms#>>'{quote,quoteId}'
      AND c.terms->>'agreementVersion'=i.terms->>'agreementVersion'
      AND EXISTS (SELECT FROM audit_events e WHERE e.subject_type='subscription_consent'
        AND e.subject_id=c.id AND e.action='subscription_funding.confirmed' AND e.actor_id=c.actor_id
        AND e.market_id=i.market_id AND e.at=c.recorded_at AND e.after=c.terms)
      AND CASE WHEN c.invoice_id IS NULL THEN c.route='earnings' AND $5::int=0
        AND c.terms#>>'{choice,action}'='future'
      ELSE c.invoice_id=i.id AND c.recorded_at=c.effective_at AND c.recorded_at>=i.due_at
        AND c.terms#>>'{choice,action}'='invoice' AND c.terms#>>'{choice,invoiceId}'=i.id::text
        AND c.terms->>'expectedAttempt'=($5::int)::text AND c.terms#>>'{period,totalMinor}'=i.amount_minor::text
        AND c.terms#>>'{period,taxMinor}'=i.tax_minor::text AND c.terms#>>'{period,currency}'=i.currency
      END AS verified
    FROM subscription_invoices i JOIN subscription_consents c ON c.agreement_id=i.agreement_id
    WHERE i.id=$1 AND (c.invoice_id=i.id OR c.route='cancel' OR
      (c.invoice_id IS NULL AND c.recorded_at<i.due_at AND c.effective_at<=i.due_at))
    ORDER BY c.version DESC LIMIT 1`, [bill.invoiceId, route, who.actorId, now, expectedAttempt]);
  if (!choice?.verified) throw stale();
  return route === 'website' ? {
    consentId: choice.consentId, version: choice.version, invoiceId: bill.invoiceId, route, expectedAttempt,
  } : null;
}
