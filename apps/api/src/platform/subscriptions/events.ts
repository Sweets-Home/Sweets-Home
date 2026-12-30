import type { Tx } from '../../db/pool';
import { lockPayoutScope, type PayoutScope } from '../../modules/ledger/payouts/inputs';
import { recheckRequested } from '../../modules/ledger/tiers/subscription-evidence';
import type { Acceptance } from '../../modules/payments/subscriptions';
import type { Worker } from './index';
import { enqueue } from './schedule';

export interface Source extends PayoutScope {
  type: string;
  eventId: string;
  recipient: string;
  locale: 'en' | 'ar';
  timezone: string;
  agreementId: string;
  terms: Acceptance;
  invoiceId: string | null;
  kind: 'first' | 'grant' | 'renewal' | null;
  starts: Date;
  ends: Date;
  deadline: Date | null;
  amount: number;
  attemptId: string | null;
  reason: string | null;
  route: string | null;
  effective: Date;
}

// Queue payloads carry a UUID only. Resolve recipient, dates and amount from
// the immutable agreement, audited intent and signed-in maker's current scope.
export async function source(tx: Tx, worker: Worker, id: string) {
  const { rows } = await tx.query<Source>(`
    SELECT o.event_type AS type,coalesce(e.id,c.id) AS "eventId",a.id AS "agreementId",
      a.maker_id AS "makerId",a.market_id AS "marketId",a.currency,a.actor_id AS recipient,
      a.locale,a.timezone,a.terms,i.id AS "invoiceId",i.kind,i.starts_at AS starts,i.ends_at AS ends,
      i.deadline_at AS deadline,i.amount_minor AS amount,t.id AS "attemptId",
      coalesce(e.payload->>'reason',c.terms#>>'{choice,action}') AS reason,c.route,
      coalesce(c.effective_at,e.occurred_at) AS effective
    FROM outbox o
    LEFT JOIN subscription_events e ON (o.aggregate_type='subscription_event' AND o.aggregate_id=e.id)
      OR (o.aggregate_type='subscription_invoice' AND o.aggregate_id=e.invoice_id
        AND e.source='subscription.renewal' AND e.kind='renewal_issued')
    LEFT JOIN subscription_consents c ON o.aggregate_type='subscription_consent' AND o.aggregate_id=c.id
    JOIN subscription_agreements a ON a.id=coalesce(e.agreement_id,c.agreement_id) AND a.market_id=o.market_id
    JOIN makers m ON m.id=a.maker_id AND m.market_id=a.market_id AND m.person_id=a.actor_id
    LEFT JOIN subscription_invoices i ON i.id=coalesce(e.invoice_id,c.invoice_id)
      AND i.agreement_id=a.id AND i.terms=a.terms
    LEFT JOIN subscription_attempts t ON t.invoice_id=i.id AND t.route='website'
      AND t.id::text=CASE WHEN e.source='subscription.grace' THEN e.payload->>'reason' ELSE e.payload->>'attemptId' END
    JOIN audit_events v ON v.action=o.event_type AND v.market_id=o.market_id AND v.at=o.occurred_at
    WHERE o.id=$1 AND o.occurred_at<=$2 AND NOT EXISTS (
      SELECT FROM outbox d WHERE d.aggregate_type=o.aggregate_type AND d.aggregate_id=o.aggregate_id
        AND d.aggregate_version=o.aggregate_version AND d.id<>o.id)
    AND ((o.event_type='subscription_funding.confirmed' AND c.actor_id=a.actor_id
      AND c.version=o.aggregate_version AND c.recorded_at=o.occurred_at
      AND o.payload=jsonb_build_object('id',c.id,'revision',c.version)
      AND v.subject_type='subscription_consent' AND v.subject_id=c.id AND v.actor_id=c.actor_id AND v.after=c.terms)
    OR (v.subject_type='subscription_invoice' AND v.subject_id=i.id AND e.recorded_at=o.occurred_at
      AND o.aggregate_version=1 AND e.source IN ('subscription.enroll','subscription.renewal',
        'subscription.website','subscription.grace','subscription.earnings')
      AND o.event_type=CASE WHEN e.source IN ('subscription.enroll','subscription.renewal')
        THEN 'subscription.'||e.kind ELSE e.source||'.'||e.kind END
      AND (v.after->>'eventId'=e.id::text OR (e.source='subscription.renewal' AND v.after=e.payload))
      AND o.payload=jsonb_build_object('invoiceId',i.id)
        || CASE WHEN e.source='subscription.earnings' THEN '{}'::jsonb ELSE jsonb_build_object('agreementId',a.id) END
        || CASE WHEN e.source IN ('subscription.website','subscription.grace') THEN jsonb_build_object('eventId',e.id)
          ELSE '{}'::jsonb END))
    FOR SHARE OF o`, [id, worker.clock.now()]);
  if (rows.length !== 1) throw Error('subscription event evidence missing');
  return rows[0];
}

export async function route(tx: Tx, worker: Worker, id: string) {
  if ((await tx.query('SELECT FROM outbox WHERE id=$1 AND event_type=$2', [id, recheckRequested])).rowCount) {
    await enqueue(tx, worker, 'subscription.recheck', id);
    return;
  }
  const s = await source(tx, worker, id);
  const notice = (at?: Date) => enqueue(tx, worker, 'subscription.notice', id, at);
  const project = () => enqueue(tx, worker, 'subscription.projection', id);
  const eligibility = () => enqueue(tx, worker, 'subscription.eligibility', s.invoiceId!, worker.clock.now(), id);
  switch (s.type) {
    case 'subscription_funding.confirmed':
      await notice();
      if (s.invoiceId) await eligibility();
      break;
    case 'subscription.first_claimed':
    case 'subscription.first_uncertain':
    case 'subscription.grace.reconcile':
    case 'subscription.website.claimed':
    case 'subscription.website.pending':
      if (!s.attemptId) throw Error('missing subscription claim');
      if (!(await tx.query('SELECT FROM subscription_results WHERE attempt_id=$1', [s.attemptId])).rowCount) {
        await enqueue(tx, worker, 'subscription.reconcile', s.attemptId);
      }
      break;
    case 'subscription.website.failed':
      if (s.kind === 'renewal') await eligibility();
      break;
    case 'subscription.first_settled':
    case 'subscription.website.settled':
    case 'subscription.earnings.settled':
      await project();
      await notice();
      await enqueue(tx, worker, 'subscription.due', s.invoiceId!, s.ends);
      await retireCollection(tx, worker, s);
      break;
    case 'subscription.granted':
      await project();
      await notice(s.starts);
      break;
    case 'subscription.grant_ending':
      await enqueue(tx, worker, 'subscription.grant_end', s.invoiceId!, s.ends);
      break;
    case 'subscription.renewal_issued':
      await project();
      await eligibility();
      await enqueue(tx, worker, 'subscription.deadline', s.invoiceId!, s.deadline!);
      break;
    case 'subscription.grace.reminder':
      await notice();
      break;
    case 'subscription.grace.fallback':
      await project();
      // A pending claim can still prove continuous coverage. Its definitive
      // failure will produce a closure even when fallback was already written.
      if (s.reason === 'grant_expired') await notice();
      await retireCollection(tx, worker, s);
      break;
    case 'subscription.grace.closed':
      if (s.reason === 'expired') await notice();
      await retireCollection(tx, worker, s);
      break;
    case 'subscription.website.correction':
      await project();
      break;
  }
}

// Never touch a live lease or the separate reconciliation job. In-flight and
// subsequently recreated jobs always recheck under the existing payout lock.
async function retireCollection(tx: Tx, worker: Worker, s: Source) {
  await lockPayoutScope(tx, s);
  await tx.query(`UPDATE jobs SET status='done',updated_at=$2 WHERE id IN (
    SELECT id FROM jobs WHERE status='ready' AND payload->>'id'=$1
      AND kind IN ('subscription.eligibility','subscription.deadline','subscription.grant_end')
    FOR UPDATE SKIP LOCKED)`, [s.invoiceId, worker.clock.now()]);
}
