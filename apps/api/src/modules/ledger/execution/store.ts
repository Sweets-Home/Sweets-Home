import { isDeepStrictEqual } from 'node:util';
import type { Tx } from '../../../db/pool';
import { replayPayout, type PayoutEvent } from '../payout-retry';
import { fakeRef, type Instruction, type Scope } from './fake';

export function requirePayout(ok: unknown, reason: string): asserts ok {
  if (!ok) throw new Error(reason);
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
