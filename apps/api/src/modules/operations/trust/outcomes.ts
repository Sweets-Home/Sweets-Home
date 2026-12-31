import { z } from 'zod';
import type { Tx } from '../../../db/pool';
import { recordAudit } from '../../../platform/audit';
import type { Clock } from '../../../platform/clock';
import { err } from '../../../platform/errors';
import { digest } from '../../../platform/idempotency';
import { appendOutbox } from '../../../platform/outbox';
import { lockOrder, type OrderRow } from '../../orders/repo';
import { uuid } from '../../orders/validation';

// Internal adjudication adapter. Only resolved facts belong here. A report,
// review, refund amount or request to appeal is never itself a finding.
const reference = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const outcomeEvent = z.strictObject({
  schemaVersion: z.literal(1), sellerOrderId: uuid, eventId: reference, version: z.int().positive().max(2_147_483_647),
  decidedAt: z.iso.datetime({ precision: 3 }), evidenceRefs: z.array(reference).max(100), appealRef: reference.optional(),
  responsibility: z.enum(['none', 'maker', 'customer', 'mixed', 'unresolved']),
  finding: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('delivered'), provenMissing: z.int().nonnegative(), meaningful: z.boolean(),
      materialDelay: z.boolean(), replacement: z.enum(['none', 'agreed', 'unverified']) }),
    z.strictObject({ kind: z.literal('failure'), missedAgreementRef: reference.optional() }),
    z.strictObject({ kind: z.literal('customer_canceled') }),
    z.strictObject({ kind: z.literal('no_show') }),
    z.strictObject({ kind: z.literal('undetermined') }),
  ]),
}).refine(input => (input.version > 1) === !!input.appealRef);

export type OutcomeEvent = z.infer<typeof outcomeEvent>;
const points = {
  complete: 10000, agreed_replacement: 10000, one_missing_item: 7500,
  multiple_missing_items: 5000, late_usable: 5000, maker_failure: 0,
  verified_no_show: null, customer_canceled: null, pending_review: null,
} as const;
type Outcome = keyof typeof points;
export type Decision = { version: number; outcome: Outcome; pointUnits: number | null; eligible: boolean };

type Proof = { terminal: Date | null; handoff: Date | null; noShow: Date | null };
type Window = { id: string; start: Date; end: Date; proposal?: string };
type Response = Window & { oldStart: Date; oldEnd: Date; decision: 'accept' | 'reject'; valid: boolean; late: boolean; at: Date; recorded: Date };
type Attempt = {
  id: string; sequence: number; start: Date | null; end: Date | null; proposal: string | null;
  created: Date; resolved: Date | null; result: 'completed' | 'failed' | 'refused' | 'no_show' | null;
  ready: string | null; waited: boolean | null;
};

// A timer only opens review. Recompute it from the same attempt as the site,
// notice and contact, then reconcile its window with the agreement below. Both
// taps must follow the acceptance of that window: the columns keep only the
// first ones, so after a move the later events answer (`firstTap` in
// handoff/attempts.ts). A tap for an earlier time proves nothing about this one,
// and neither does a try to reach the customer before the agreed start.
const tapAfter = (column: string, kinds: string) => `CASE WHEN agreed.at IS NULL OR a.${column}>agreed.at THEN a.${column}
        ELSE (SELECT min(e.occurred_at) FROM attempt_events e JOIN makers m ON m.id=a.maker_id AND m.person_id=e.actor_id
          WHERE e.attempt_id=a.id AND e.seller_order_id=a.seller_order_id AND e.kind IN (${kinds}) AND e.occurred_at>agreed.at) END`;
async function attemptsAt(tx: Tx, order: OrderRow, at: Date) {
  const { rows } = await tx.query<Attempt>(`
    SELECT a.id,a.sequence,a.agreed_starts_at AS start,a.agreed_ends_at AS "end",a.window_proposal_id AS proposal,
      a.created_at AS created,a.resolved_at AS resolved,a.result,ready.id AS ready,
      a.site_verified AND tap.notified>=a.created_at AND tap.contacted BETWEEN GREATEST(tap.notified,a.agreed_starts_at) AND a.eligible_at
        AND a.eligible_at<=a.resolved_at AND CASE WHEN $3='delivery' THEN
          a.arrived_at BETWEEN a.created_at AND a.agreed_ends_at AND tap.notified>=a.arrived_at
          AND a.eligible_at=GREATEST(a.arrived_at,a.agreed_starts_at)+interval '10 minutes'
        ELSE ready.id IS NOT NULL AND tap.notified<=a.agreed_ends_at
          AND a.eligible_at=a.agreed_ends_at+interval '30 minutes' END AS waited
    FROM handoff_attempts a
    LEFT JOIN LATERAL (SELECT r.decided_at AS at FROM window_responses r
      WHERE r.proposal_id=a.window_proposal_id AND r.decision='accept') agreed ON true
    CROSS JOIN LATERAL (SELECT ${tapAfter('notified_at', "'ready','arrival'")} AS notified,
      ${tapAfter('contacted_at', "'contact'")} AS contacted) tap
    LEFT JOIN LATERAL (
      SELECT e.id FROM attempt_events e JOIN makers m ON m.id=a.maker_id AND m.person_id=e.actor_id
      WHERE e.attempt_id=a.id AND e.seller_order_id=a.seller_order_id AND e.kind='ready'
        AND e.occurred_at>=a.created_at AND (agreed.at IS NULL OR e.occurred_at>agreed.at)
        AND e.created_at BETWEEN e.occurred_at AND tap.notified
      ORDER BY e.occurred_at,e.id LIMIT 1
    ) ready ON true
    WHERE a.seller_order_id=$1 AND a.created_at<=$2 ORDER BY a.sequence`, [order.id, at, order.method]);
  return rows;
}

// Plan 03 binds a retry to the preceding attempt. Both recorded approvals
// must concern that same version and precede the creation of the next try.
async function retryWindow(tx: Tx, previous: Attempt, next: Attempt, refs: string[]) {
  const { rows: [terms] } = await tx.query<Window & { votes: string[]; valid: boolean | null }>(`
    SELECT t.id,t.starts_at AS start,t.ends_at AS "end",array_agg(v.id ORDER BY v.party) AS votes,
      t.created_at>=$2 AND count(DISTINCT v.party)=2 AND bool_and(v.decision='approve'
        AND v.decided_at>=t.created_at AND (t.expires_at IS NULL OR v.decided_at<t.expires_at)
        AND v.created_at BETWEEN v.decided_at AND $3)
      AND ((t.fee_minor=0 AND t.revision_id IS NULL) OR (r.state='activated' AND r.delta_minor=t.fee_minor
        AND r.resolved_at BETWEEN t.created_at AND $3)) AS valid
    FROM redelivery_terms t
    LEFT JOIN redelivery_votes v ON v.attempt_id=t.attempt_id AND v.terms_version=t.version
    LEFT JOIN order_revisions r ON r.id=t.revision_id AND r.seller_order_id=t.seller_order_id
    WHERE t.attempt_id=$1 AND t.created_at<=$3
    GROUP BY t.id,r.id ORDER BY t.version DESC LIMIT 1`, [previous.id, previous.resolved, next.created]);
  if (!terms?.valid) return;
  refs.push('redelivery:' + terms.id, ...terms.votes.map(id => 'vote:' + id));
  return terms;
}

// Read the order-bound original terms and mutual changes, never a mutable current
// calendar. An invalid chain cannot establish the agreed clock.
async function agreementAt(tx: Tx, order: OrderRow, at: Date, refs: string[]) {
  const { rows: [original] } = await tx.query<Window>(order.method === 'delivery' ? `
    SELECT id, eta_starts_at AS start, eta_ends_at AS "end" FROM delivery_terms
    WHERE seller_order_id=$1 AND created_at<=$2 ORDER BY version DESC LIMIT 1` : `
    SELECT id, receiving_starts_at AS start, receiving_ends_at AS "end" FROM order_schedule_terms
    WHERE seller_order_id=$1 AND created_at<=$2 AND receiving_starts_at IS NOT NULL AND receiving_ends_at IS NOT NULL`,
  [order.id, at]);
  const { rows } = await tx.query<Response>(`
    SELECT r.id, r.decision, r.decided_at AS at, r.created_at AS recorded, p.id AS proposal, p.starts_at AS start, p.ends_at AS "end",
      p.old_starts_at AS "oldStart", p.old_ends_at AS "oldEnd", p.created_at>p.old_ends_at AS late,
      p.created_at>=$3 AND p.created_at<=r.decided_at AND r.decided_at<p.expires_at AND r.created_at>=r.decided_at AS valid
    FROM window_responses r JOIN window_proposals p ON p.id=r.proposal_id AND p.seller_order_id=r.seller_order_id
    WHERE r.seller_order_id=$1 AND r.decided_at<=$2 AND r.created_at<=$2 ORDER BY p.sequence`, [order.id, at, order.confirmedAt]);
  const attempts = await attemptsAt(tx, order, at);
  const active = attempts.at(-1);
  const unavailable = { window: undefined, refused: false, late: false, clockBasis: 'unavailable', active };
  if (!original) return unavailable;
  refs.push('original:' + original.id);
  for (const response of rows) refs.push(response.decision + ':' + response.id);
  for (const attempt of attempts) refs.push('attempt:' + attempt.id);
  if (active?.ready) refs.push('ready:' + active.ready);

  let window: Window = original;
  let last = order.confirmedAt ?? order.createdAt;
  let refused = false;
  // An accepted window offered after the one it replaced had ended. Nothing
  // later clears it, neither another move nor an agreed second attempt.
  let late = false;
  let index = 0;
  // A legacy handoff has no attempt rows. In both paths apply reschedules
  // in sequence, switching to new terms only at an authorized retry.
  for (let i = 0; i < Math.max(1, attempts.length); i++) {
    const attempt: Attempt | undefined = attempts[i];
    const previous = attempts[i - 1];
    if (previous) {
      if (order.method !== 'delivery' || previous.result === 'completed'
        || !previous.resolved || previous.resolved > attempt.created) return unavailable;
      const retry = await retryWindow(tx, previous, attempt, refs);
      if (!retry) return unavailable;
      window = retry;
      last = attempt.created;
      refused = false;
    }
    const cutoff = attempt === active ? at : attempt.resolved;
    if (!cutoff) return unavailable;
    while (index < rows.length && rows[index].at <= cutoff) {
      const response = rows[index++];
      if (!response.valid || last > response.at || response.recorded > cutoff
        || +window.start !== +response.oldStart || +window.end !== +response.oldEnd) return unavailable;
      last = response.at;
      refused = response.decision === 'reject';
      if (refused) continue;
      window = response;
      late ||= response.late;
    }
    if (attempt && (attempt.sequence !== i + 1 || !order.confirmedAt || attempt.created < order.confirmedAt
      || !attempt.resolved || attempt.resolved < attempt.created || attempt.resolved > at || attempt.resolved < last
      || !attempt.start || !attempt.end || +attempt.start !== +window.start || +attempt.end !== +window.end
      || attempt.proposal !== (window.proposal ?? null))) return unavailable;
  }
  return { window, refused, late, clockBasis: window === original ? 'original' : 'agreed', active };
}

async function proofFor(tx: Tx, order: OrderRow, decidedAt: Date) {
  const { rows: [proof] } = await tx.query<Proof>(`
    SELECT o.terminal_at AS terminal, h.completed_at AS handoff,
      CASE WHEN a.result='no_show' THEN a.resolved_at END AS "noShow"
    FROM seller_orders o LEFT JOIN handoffs h ON h.seller_order_id=o.id
    LEFT JOIN LATERAL (SELECT result,resolved_at
      FROM handoff_attempts WHERE seller_order_id=o.id AND created_at<=$2 ORDER BY sequence DESC LIMIT 1) a
      ON a.resolved_at<=$2
    WHERE o.id=$1`, [order.id, decidedAt]);
  return proof;
}

function classify(input: OutcomeEvent, order: OrderRow, proof: Proof, agreement: Awaited<ReturnType<typeof agreementAt>>): Outcome {
  const { responsibility, finding } = input;
  const { window, refused, active } = agreement;
  if (!input.evidenceRefs.length || responsibility === 'mixed' || responsibility === 'unresolved'
    || (!order.confirmedAt && finding.kind !== 'customer_canceled')) return 'pending_review';
  switch (finding.kind) {
    case 'undetermined': return 'pending_review';
    case 'customer_canceled':
      return order.status === 'canceled' && responsibility === 'customer' ? 'customer_canceled' : 'pending_review';
    case 'no_show':
      return responsibility === 'customer' && !proof.handoff && window && active?.result === 'no_show' && active.waited
        && proof.noShow && active.resolved && +proof.noShow === +active.resolved ? 'verified_no_show' : 'pending_review';
    case 'failure':
      if (responsibility !== 'maker' || !window || order.status !== 'canceled' || proof.handoff
        || (refused && !finding.missedAgreementRef)) return 'pending_review';
      return 'maker_failure';
    case 'delivered': {
      const at = order.completedAt;
      if (!at || order.status !== 'completed' || order.paymentStatus !== 'succeeded' || !proof.handoff || +proof.handoff !== +at
        || (active && (active.result !== 'completed' || !active.resolved || +active.resolved !== +at))
        || !window || at < window.start || !finding.meaningful || finding.replacement === 'unverified') return 'pending_review';
      const late = agreement.late || at > window.end;
      // One contribution only. A proven material delay with usable fulfillment
      // already accounts for the order, including any partial delivery.
      if (late || finding.materialDelay) {
        return late && finding.materialDelay && responsibility === 'maker' ? 'late_usable' : 'pending_review';
      }
      if (finding.provenMissing) {
        if (responsibility !== 'maker') return 'pending_review';
        return finding.provenMissing === 1 ? 'one_missing_item' : 'multiple_missing_items';
      }
      if (responsibility !== 'none') return 'pending_review';
      return finding.replacement === 'agreed' ? 'agreed_replacement' : 'complete';
    }
  }
}

type Prior = { version: number; measuredAt: Date; decidedAt: Date; recordedAt: Date };
const producer = 'fulfillment.v1';

/** Append only under the established seller-order lock. A gap must be reconciled
 * with the producer and retried in order. A replay returns its original version. */
export async function recordOutcome(tx: Tx, clock: Clock, event: OutcomeEvent) {
  const input = outcomeEvent.parse(event);
  const order = await lockOrder(tx, input.sellerOrderId);
  const fingerprint = 'payload:' + digest(input);
  const { rows: [saved] } = await tx.query<Decision & { matches: boolean }>(`
    SELECT version,outcome,point_units AS "pointUnits",eligible,
      seller_order_id=$3 AND $4=ANY(evidence_refs) AS matches FROM fulfillment_decisions
    WHERE producer=$1 AND producer_event_id=$2`, [producer, input.eventId, order.id, fingerprint]);
  if (saved) {
    const { matches, ...receipt } = saved;
    if (!matches) throw err.conflict('outcome_event_conflict');
    return { ...receipt, replayed: true };
  }
  const { rows: [prior] } = await tx.query<Prior>(`
    SELECT version,measured_at AS "measuredAt",decided_at AS "decidedAt",recorded_at AS "recordedAt"
    FROM fulfillment_decisions WHERE seller_order_id=$1 ORDER BY version DESC LIMIT 1`, [order.id]);
  if (input.version !== (prior?.version ?? 0) + 1) throw err.conflict('outcome_version_conflict');
  const decidedAt = new Date(input.decidedAt);
  const proof = await proofFor(tx, order, decidedAt);
  const measuredAt = prior?.measuredAt ?? (order.status === 'completed' ? order.completedAt
    : order.status === 'canceled' ? proof.terminal : proof.noShow);
  if (!measuredAt) throw err.conflict('outcome_not_ready');
  const refs = [fingerprint, ...input.evidenceRefs.map(id => 'evidence:' + id)];
  if (input.appealRef) refs.push('appeal:' + input.appealRef);
  if (proof.handoff) refs.push('handoff:' + order.id);
  if (input.finding.kind === 'failure' && input.finding.missedAgreementRef) refs.push('missed:' + input.finding.missedAgreementRef);
  const agreement = await agreementAt(tx, order, measuredAt, refs);
  const now = clock.now();
  if (measuredAt < (order.confirmedAt ?? order.createdAt) || decidedAt < measuredAt || decidedAt > now
    || (prior && (decidedAt < prior.decidedAt || now < prior.recordedAt))) throw err.conflict('outcome_time_invalid');

  const outcome = classify(input, order, proof, agreement);
  const pointUnits = points[outcome];
  const eligible = pointUnits !== null;
  const { version } = input;
  const result = await tx.query(`INSERT INTO fulfillment_decisions(seller_order_id,version,maker_id,market_id,currency,
    producer,producer_event_id,evidence_refs,window_starts_at,window_ends_at,clock_basis,responsibility,outcome,
    eligible,point_units,rule_version,measured_at,decided_at,recorded_at)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'D5',$16,$17,$18)
    ON CONFLICT (producer,producer_event_id) DO NOTHING`,
  [order.id, version, order.makerId, order.marketId, order.currency, producer, input.eventId, refs,
    agreement.window?.start, agreement.window?.end, agreement.clockBasis, input.responsibility,
    outcome, eligible, pointUnits, measuredAt, decidedAt, now]);
  if (!result.rowCount) throw err.conflict('outcome_event_conflict');
  await recordAudit(tx, { actorId: null, action: 'fulfillment.decided', subjectType: 'seller_order', subjectId: order.id,
    marketId: order.marketId, reason: outcome, after: { version, eligible, pointUnits }, at: now });
  await appendOutbox(tx, { eventType: 'fulfillment.score_changed', aggregateType: 'fulfillment', aggregateId: order.id,
    aggregateVersion: version, marketId: order.marketId, payload: { makerId: order.makerId }, occurredAt: now });
  return { version, outcome, eligible, pointUnits, replayed: false };
}
