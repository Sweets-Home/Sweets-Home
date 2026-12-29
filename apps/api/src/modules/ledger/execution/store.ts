import { isDeepStrictEqual } from 'node:util';
import type { Tx } from '../../../db/pool';
import { digest } from '../../../platform/idempotency';
import { replayPayout, type PayoutEvent } from '../payout-retry';
import type { Instruction, Scope } from './fake';
import { fakeRef } from './reference';

export function requirePayout(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(reason);
}

/** Keep the source observation, grant, last SQL wait and fake acceptance
 * on one timeline. A backwards clock cannot revive expired authority. */
export function residualClock(clock: () => Date) {
  let last = -Infinity;
  return () => {
    const at = clock();
    requirePayout(Number.isFinite(+at) && +at >= last, 'Stale payout clock');
    last = +at;
    return at;
  };
}

export async function bind(tx: Tx, s: Scope) {
  await tx.query(
    `INSERT INTO payout_executions
      (allocation_id,maker_id,market_id,currency,amount_minor,items_digest,run_at,provider,environment,account)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) ON CONFLICT (allocation_id) DO NOTHING`,
    [s.allocationId, s.makerId, s.marketId, s.currency, s.amountMinor, s.itemsDigest,
      s.runAt, s.provider, s.environment, s.account],
  );
}

export function identity({ allocationId, currency, amountMinor }: Scope) {
  return { allocationId, currency, amountMinor };
}

/** Only the explicit Finance run stamps a remainder job. A generic execution,
 * a bare command, or a job for a different attempt cannot open this path. */
export async function residualCommand(tx: Tx, batchId: string, attemptId: string, account: string, at: Date) {
  const { rows: [receipt] } = await tx.query<{
    batchId: string; attemptId: string; itemsDigest: string; replaces: string | null;
    personId: string; grantId: string; expiresAt: Date | null; makerId: string; runDate: string;
  }>(`
    SELECT b.id AS "batchId", c.attempt_id AS "attemptId", x.items_digest AS "itemsDigest", c.replaces,
      c.person_id AS "personId", c.grant_id AS "grantId", b.maker_id AS "makerId", b.run_date::text AS "runDate",
      (j.payload->'residual'->>'expiresAt')::timestamptz AS "expiresAt"
    FROM payout_batches b JOIN payout_batch_bindings binding ON binding.batch_id=b.id
    JOIN payout_subscription_checks k ON k.batch_id=b.id AND k.account=$3
    JOIN payout_executions x ON x.allocation_id=b.id AND x.account=k.account
    JOIN payout_execution_commands c ON c.allocation_id=b.id AND c.attempt_id=$2
    JOIN jobs j ON j.kind='payout.send' AND j.operation_key=c.operation_key AND j.created_at=c.queued_at
    JOIN role_grants g ON g.id=c.grant_id AND g.person_id=c.person_id AND g.role='FIN'
    WHERE b.id=$1 AND b.offset_minor=0 AND (g.market_id IS NULL OR g.market_id=b.market_id)
      AND g.granted_at<=c.queued_at AND (g.expires_at IS NULL OR g.expires_at>c.queued_at)
      AND (g.revoked_at IS NULL OR g.revoked_at>c.queued_at)
      AND (x.maker_id,x.market_id,x.currency,x.amount_minor,x.run_at)=(b.maker_id,b.market_id,b.currency,b.net_minor,b.run_at)
      AND (c.replaces=b.id OR (c.replaces IS NULL AND c.attempt_id=b.id))
      AND c.queued_at BETWEEN b.run_at AND $4
      AND (j.payload->'residual'->'expiresAt'='null' OR (j.payload->'residual'->>'expiresAt')::timestamptz>c.queued_at)
      AND j.payload=jsonb_build_object('attemptId',c.attempt_id,'residual',jsonb_build_object(
        'allocationId',b.id,'itemsDigest',x.items_digest,'grantId',c.grant_id,'expiresAt',j.payload->'residual'->'expiresAt'))
      AND EXISTS (SELECT FROM payout_items i WHERE i.batch_id=b.id AND i.subscription_allocation_ids IS NOT NULL)
      AND NOT EXISTS (SELECT FROM (
        SELECT e.recorded_at, lag(e.recorded_at,1,b.run_at) OVER (ORDER BY e.ordinal) AS prior, a.queued_at
        FROM payout_execution_events e LEFT JOIN payout_execution_commands a ON a.attempt_id=e.attempt_id
        WHERE e.allocation_id=b.id
      ) history WHERE recorded_at NOT BETWEEN prior AND $4 OR recorded_at<queued_at)`, [batchId, attemptId, account, at]);
  if (!receipt) return;
  // The HTTP request is committed before queueing. Neither a synthetic job
  // nor another Finance operation can stand in for an explicit start.
  const request = digest({ action: 'start', makerId: receipt.makerId, runDate: receipt.runDate });
  const proof = await tx.query(`
    SELECT FROM payout_execution_commands c JOIN payout_batches b ON b.id=c.allocation_id
    JOIN commands r ON r.actor_id=c.person_id AND r.verb='payout.run.request' AND r.body_digest=$2
    JOIN jobs j ON j.operation_key=c.operation_key
    WHERE c.attempt_id=$1 AND c.allocation_id=$1 AND c.replaces IS NULL AND r.created_at<=c.queued_at
      AND r.response->>'grantId'=c.grant_id::text AND r.response->>'account'=$3
      AND r.response->'scope'=jsonb_build_object('makerId',b.maker_id,'marketId',b.market_id,'currency',b.currency)
      AND (r.response->'expiresAt'='null' OR
        (j.payload->'residual'->>'expiresAt')::timestamptz<=(r.response->>'expiresAt')::timestamptz)
    LIMIT 1`, [batchId, request, account]);
  if (proof.rowCount) return receipt;
}

export type ResidualCommand = NonNullable<Awaited<ReturnType<typeof residualCommand>>>;

/** After loadAttempt has locked the execution, check the evidence 043 needs
 * in addition to replayPayout's transitions and the fake provider receipts.
 * Only this command can still lack a send marker. Keep the original database
 * precision for a review repeated after the replacement was queued. */
export async function verifyResidualSend(tx: Tx, scope: Scope, attemptId: string, at: Date) {
  const { rows: [result] } = await tx.query<{ valid: boolean }>(`
    WITH history AS (
      SELECT e.*,event->>'kind' AS kind FROM payout_execution_events e WHERE allocation_id=$1
    ), attempts AS (
      SELECT * FROM payout_execution_commands WHERE allocation_id=$1
    ), authority AS (
      SELECT g.*, 'FIN:'||person_id||':'||id AS actor FROM role_grants g
      WHERE role='FIN' AND (market_id IS NULL OR market_id=$4)
        AND (id IN (SELECT grant_id FROM attempts) OR 'FIN:'||person_id||':'||id IN (
          SELECT event->>'actor' FROM history WHERE kind IN ('held','released')))
      ORDER BY id FOR SHARE
    )
    SELECT NOT EXISTS (
      SELECT FROM attempts c LEFT JOIN history s ON s.attempt_id=c.attempt_id AND s.kind='sent'
      LEFT JOIN authority g ON g.id=c.grant_id AND g.person_id=c.person_id
      LEFT JOIN LATERAL (
        SELECT event->>'destination' AS destination,recorded_at FROM history
        WHERE attempt_id=c.replaces AND kind='destinationVerified' ORDER BY ordinal DESC LIMIT 1
      ) review ON true
      WHERE (s.ordinal IS NULL)<>(c.attempt_id=$2) OR NOT subscription_payout_reference(c.destination)
        OR c.queued_at NOT BETWEEN $5 AND coalesce(s.recorded_at,$3)
        OR (c.replaces IS NOT NULL AND (review.destination IS DISTINCT FROM c.destination OR review.recorded_at>c.queued_at))
        OR g.id IS NULL OR g.granted_at>c.queued_at OR g.expires_at<=coalesce(s.recorded_at,$3)
        OR g.revoked_at<=coalesce(s.recorded_at,$3)
        OR (s.ordinal IS NOT NULL AND s.event IS DISTINCT FROM jsonb_build_object(
          'allocationId',c.allocation_id,'amountMinor',$6::bigint,'currency',$7::text,'kind','sent',
          'attemptId',c.attempt_id,'destination',c.destination,'replaces',c.replaces,'id',c.operation_key,'actor',g.actor))
    ) AND NOT EXISTS (
      SELECT FROM history h WHERE h.kind IN ('held','released') AND (
        NOT subscription_payout_reference(h.event->>'id','hold:')
        OR NOT subscription_payout_reference(h.event->>'holdId')
        OR h.event IS DISTINCT FROM jsonb_build_object('allocationId',h.allocation_id,'amountMinor',$6::bigint,
          'currency',$7::text,'kind',h.kind,'id',h.event->>'id','actor',h.event->>'actor','holdId',h.event->>'holdId')
        OR NOT EXISTS (SELECT FROM authority g WHERE g.actor=h.event->>'actor'
          AND g.granted_at<=h.recorded_at AND (g.expires_at IS NULL OR g.expires_at>h.recorded_at)
          AND (g.revoked_at IS NULL OR g.revoked_at>h.recorded_at)))
    ) AS valid`, [scope.allocationId, attemptId, at, scope.marketId, scope.runAt, scope.amountMinor, scope.currency]);
  requirePayout(result.valid, 'Unverified residual payout history');
}

export async function locked(tx: Tx, allocationId: string) {
  const { rows: [scope] } = await tx.query<Scope>(
    `SELECT allocation_id AS "allocationId", maker_id AS "makerId", market_id AS "marketId",
       amount_minor AS "amountMinor", currency, items_digest AS "itemsDigest", run_at AS "runAt",
       provider, environment, account FROM payout_executions WHERE allocation_id=$1 FOR UPDATE`, [allocationId],
  );
  requirePayout(scope, 'Unknown payout allocation');
  // A separate statement observes commits that completed while we waited for the parent row.
  const { rows } = await tx.query<{ event: PayoutEvent }>(
    'SELECT event FROM payout_execution_events WHERE allocation_id=$1 ORDER BY ordinal', [allocationId],
  );
  const events = rows.map(row => row.event);
  const state = () => replayPayout(scope, events);
  async function append(fact: PayoutEvent, now: Date) {
    // replayPayout verifies even duplicates against the original canonical evidence.
    const next = replayPayout(scope, [...events, fact]);
    if (events.length === next.history.length) return;
    const attemptId = 'attemptId' in fact ? fact.attemptId : null;
    await tx.query(
      `INSERT INTO payout_execution_events(allocation_id,attempt_id,payout_ref,event,recorded_at)
       VALUES ($1,$2,$3,$4,$5)`, [allocationId, attemptId, attemptId && fakeRef(attemptId), fact, now],
    );
    events.push(fact);
  }
  return { scope, state, append };
}

export type Approval = { personId: string; grantId: string };
type Reservation = Approval & { allocationId: string; attemptId: string; destination: string;
  replaces: string | null; operationKey: string };

export async function reservation(tx: Tx, attemptId: string): Promise<Reservation | undefined> {
  const { rows: [record] } = await tx.query<Reservation>(
    `SELECT allocation_id AS "allocationId", attempt_id AS "attemptId", replaces, destination,
       operation_key AS "operationKey", person_id AS "personId", grant_id AS "grantId"
       FROM payout_execution_commands WHERE attempt_id=$1`, [attemptId],
  );
  return record;
}

export async function reserve(tx: Tx, input: Reservation, now: Date) {
  await tx.query(
    `INSERT INTO payout_execution_commands
       (allocation_id,attempt_id,replaces,destination,operation_key,person_id,grant_id,queued_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
    [input.allocationId, input.attemptId, input.replaces, input.destination, input.operationKey,
      input.personId, input.grantId, now],
  );
}

export function audit(approval: Approval) {
  return 'FIN:' + approval.personId + ':' + approval.grantId;
}

export function sent(command: Reservation, scope: Scope): PayoutEvent {
  return { ...identity(scope), id: command.operationKey, kind: 'sent', actor: audit(command),
    attemptId: command.attemptId, destination: command.destination, replaces: command.replaces };
}

export async function loadAttempt(tx: Tx, attemptId: string) {
  const record = await reservation(tx, attemptId);
  requirePayout(record, 'Missing payout command');
  const execution = await locked(tx, record.allocationId);
  const { personId, grantId, ...input } = record;
  const instruction: Instruction = { ...execution.scope, ...input };
  const dispatched = execution.state().attempts.some(a => a.attemptId === attemptId);
  if (dispatched) {
    requirePayout(execution.state().history.some(e => isDeepStrictEqual(e, sent(record, execution.scope))),
      'Invalid payout dispatch evidence');
  }
  return { ...execution, record, instruction, dispatched };
}
