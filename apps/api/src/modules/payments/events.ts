import { z } from 'zod';
import type { Queryable, Tx } from '../../db/pool';
import { PAYMENT_POLICY } from '../../policy';
import { err } from '../../platform/errors';
import { enqueueJob, RetryLater, type JobHandler } from '../../platform/jobs';
import type { AppDeps } from '../../worker-deps';
import { applyChargeSnapshot, providerMatches, recordPaymentException } from './attempts';
import { chargeLease } from './jobs';
import type { ChargeSnapshot, ProviderEvent, ProviderScope, RefundSnapshot } from './provider';
import { applyRefundSnapshot } from './refunds';

interface EventRow extends ProviderScope {
  id: string;
  type: ProviderEvent['type'];
  objectId: string;
  processedAt: Date | null;
}

export async function recordProviderEvent(tx: Tx, provider: ProviderScope['provider'], event: ProviderEvent, now: Date) {
  const key = [provider, event.account, event.environment, event.eventId];
  const { rows: [insert] } = await tx.query<{ id: string }>(
    `INSERT INTO provider_events (provider, provider_account, environment, event_id, type, object_id, received_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (provider, provider_account, environment, event_id) DO NOTHING RETURNING id`,
    [...key, event.type, event.objectId, now],
  );
  if (!insert) {
    const { rows: [prior] } = await tx.query<{ type: string; objectId: string }>(
      `SELECT type, object_id AS "objectId" FROM provider_events
       WHERE provider = $1 AND provider_account = $2 AND environment = $3 AND event_id = $4`, key,
    );
    if (prior?.type !== event.type || prior.objectId !== event.objectId) throw err.conflict('provider_event_identity_changed');
    return { duplicate: true };
  }
  await enqueueJob(tx, { kind: 'provider_event.process', operationKey: `provider_event:${insert.id}`,
    payload: { providerEventId: insert.id }, dueAt: now, now, maxAttempts: PAYMENT_POLICY.reconcileMaxAttempts });
  return { duplicate: false };
}

async function getEvent(db: Queryable, id: string, lock = false) {
  return (await db.query<EventRow>(
    `SELECT id, provider, provider_account AS account, environment, type, object_id AS "objectId", processed_at AS "processedAt"
     FROM provider_events WHERE id = $1${lock ? ' FOR UPDATE' : ''}`, [id],
  )).rows[0];
}

async function handleChargeEvent(tx: Tx, deps: AppDeps, event: EventRow, snapshot: ChargeSnapshot) {
  const { rows } = await tx.query<{ id: string }>(
    `SELECT id FROM payment_attempts WHERE provider = $1 AND provider_account = $2 AND environment = $3
     AND (provider_object_id = $4 OR operation_key = $5)`,
    [event.provider, event.account, event.environment, event.objectId, snapshot.operationKey],
  );
  if (rows.length === 1) return applyChargeSnapshot(tx, deps, { attemptId: rows[0].id, snapshot });
  const reason = rows.length ? 'charge_identity_mismatch' : 'charge_unmatched';
  await recordPaymentException(tx, { ...event, reason, now: deps.clock.now() });
  return reason;
}

export const handleProviderEvent: JobHandler = async (job, jobDeps, claim) => {
  const deps = jobDeps as AppDeps;
  const eventId = z.uuid().parse(job.payload.providerEventId);
  const event = await getEvent(deps.pool, eventId);
  if (!event || event.processedAt) return;
  const lease = event.type === 'charge.updated' ? chargeLease(job, deps, claim) : claim;

  let charge: ChargeSnapshot | undefined;
  let refund: RefundSnapshot | undefined;
  const rightScope = providerMatches(event, deps.payments);
  if (rightScope && event.type !== 'other') {
    await lease.assertLease();
    try {
      if (event.type === 'charge.updated') charge = await deps.payments.retrievePayment(event.objectId);
      else refund = await deps.payments.retrieveRefund(event.objectId);
    } catch {
      throw new RetryLater('verified event object unavailable', PAYMENT_POLICY.reconcileFirstDelayMs);
    }
  }
  await lease.withLease(async tx => {
    const current = await getEvent(tx, event.id, true);
    if (!current || current.processedAt) return;
    let outcome = 'ignored';
    const snapshot = charge ?? refund;
    if (!rightScope || (snapshot && (snapshot.account !== event.account || snapshot.environment !== event.environment
      || snapshot.objectId !== event.objectId)) || (refund && refund.provider !== event.provider)) {
      outcome = 'event_identity_mismatch';
      await recordPaymentException(tx, { ...event, reason: outcome, now: deps.clock.now() });
    } else if (charge) {
      outcome = await handleChargeEvent(tx, deps, event, charge);
    } else if (refund) {
      outcome = await applyRefundSnapshot(tx, { snapshot: refund, now: deps.clock.now() });
    }
    await tx.query('UPDATE provider_events SET processed_at = $2, outcome = $3 WHERE id = $1', [event.id, deps.clock.now(), outcome]);
  });
};
