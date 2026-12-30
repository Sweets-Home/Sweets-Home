import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { withTx, type Tx } from '../../db/pool';
import { graceCandidates } from '../../modules/payments/subscriptions';
import { digest } from '../idempotency';
import { enqueueJob } from '../jobs';
import { requireWorker, type Kind, type Worker } from './index';

const cursor = z.strictObject({
  runId: z.uuid(), after: z.uuid().optional(), limit: z.int().min(1).max(100),
});
const sweep = cursor.extend({ stream: z.enum(['events', 'makers']) });
const candidates = cursor.extend({ makerId: z.uuid() });

export function enqueue(tx: Tx, worker: Worker, kind: Kind, id: string, dueAt = worker.clock.now(), cause?: string) {
  return enqueueJob(tx, { kind, operationKey: [kind, id, cause].filter(Boolean).join(':'),
    payload: { id }, now: worker.clock.now(), dueAt });
}

// The job row is the checkpoint. All children and the continuation commit together.
// A restart repeats an unfinished page. A new run starts at the beginning to pick
// up concurrent inserts behind the UUID cursor and delayed eligibility changes.
function page(tx: Tx, worker: Worker, input: z.infer<typeof sweep> | z.infer<typeof candidates>) {
  const now = worker.clock.now();
  const stream = 'stream' in input ? input.stream : input.makerId;
  const kind = 'stream' in input ? 'subscription.sweep' : 'subscription.candidates';
  return enqueueJob(tx, { kind, operationKey: [kind, input.runId, stream, input.after ?? 'start'].join(':'),
    payload: input, now, dueAt: now });
}

export function startSweep(worker: Worker, runId: string, limit: number) {
  const input = cursor.parse({ runId, limit });
  return withTx(worker.pool, async tx => {
    await requireWorker(worker, tx);
    await page(tx, worker, { ...input, stream: 'events' });
    await page(tx, worker, { ...input, stream: 'makers' });
  });
}

export function onSignal(worker: Worker, reference: string) {
  return withTx(worker.pool, async tx => {
    await requireWorker(worker, tx);
    const { rows: [signal] } = await tx.query<{ makerId: string; at: Date }>(
      'SELECT maker_id AS "makerId", observed_at AS at FROM payout_signals WHERE reference=$1', [reference]);
    if (!signal) throw Error('missing committed payout signal');
    const kind = 'subscription.candidates';
    // A provider reference need not be a UUID. Use the deterministic digest only
    // for the queue identity. The worker computes actual eligibility under lock.
    const cause = digest({ reference });
    const now = worker.clock.now();
    return enqueueJob(tx, { kind, operationKey: kind + ':signal:' + cause, dueAt: signal.at, now,
      payload: { makerId: signal.makerId, runId: randomUUID(), limit: 25 } });
  });
}

export async function sweepPage(tx: Tx, worker: Worker, payload: unknown) {
  const input = sweep.parse(payload);
  const { runId, limit, stream } = input;
  const { rows } = await tx.query<{ id: string }>(stream === 'events' ? `
    SELECT id FROM outbox WHERE ($1::uuid IS NULL OR id>$1) AND occurred_at<=$2
      AND (aggregate_type IN ('subscription_event','subscription_invoice')
        OR event_type IN ('subscription_funding.confirmed','subscription.entitlement_recheck_requested'))
    ORDER BY id LIMIT $3` : `
    SELECT DISTINCT maker_id AS id FROM subscription_invoices
    WHERE ($1::uuid IS NULL OR maker_id>$1) AND recorded_at<=$2 ORDER BY maker_id LIMIT $3`,
  [input.after ?? null, worker.clock.now(), limit]);
  for (const { id } of rows) {
    if (stream === 'events') await enqueue(tx, worker, 'subscription.event', id);
    else await page(tx, worker, { runId, limit, makerId: id });
  }
  if (rows.length === limit) await page(tx, worker, { ...input, after: rows[rows.length - 1].id });
}

export async function candidatePage(tx: Tx, worker: Worker, payload: unknown) {
  const input = candidates.parse(payload);
  const ids = await graceCandidates(tx, input.makerId, worker.clock, input.limit, input.after);
  for (const id of ids) await enqueue(tx, worker, 'subscription.eligibility', id, worker.clock.now(), input.runId);
  if (ids.length === input.limit) await page(tx, worker, { ...input, after: ids[ids.length - 1] });
}

/** Prompt delivery for worker-produced records. Only the original outbox UUID
 * crosses the transaction boundary. The next sweep covers producer crashes. */
export async function wakeInvoice(tx: Tx, worker: Worker, invoiceId: string) {
  const { rows } = await tx.query<{ id: string }>(`
    SELECT o.id FROM outbox o LEFT JOIN subscription_events e
      ON o.aggregate_type='subscription_event' AND o.aggregate_id=e.id
    WHERE (e.invoice_id=$1 OR (o.aggregate_type='subscription_invoice' AND o.aggregate_id=$1))
      AND o.occurred_at<=$2 AND NOT EXISTS (
        SELECT FROM jobs j WHERE j.operation_key='subscription.event:'||o.id::text)
    ORDER BY o.id LIMIT 100`, [invoiceId, worker.clock.now()]);
  for (const { id } of rows) await enqueue(tx, worker, 'subscription.event', id);
}
