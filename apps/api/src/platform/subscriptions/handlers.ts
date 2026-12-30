import { z } from 'zod';
import type { Pool, Tx } from '../../db/pool';
import { lockPayoutScope } from '../../modules/ledger/payouts/inputs';
import { reprice } from '../../modules/ledger/tiers/recompute';
import { recheckRequested, subscriptionWeeks } from '../../modules/ledger/tiers/subscription-evidence';
import { projectSubscriptionBenefits } from '../../modules/ledger/tiers/subscriptions';
import {
  materializeRenewal, reconcileSubscriptionWebsite, runSubscriptionGrace,
  type WebsiteGateway, type WebsiteReceipt,
} from '../../modules/payments/subscriptions';
import type { Clock } from '../clock';
import { LeaseLost, RetryLater, type Job, type JobLease } from '../jobs';
import { route } from './events';
import { requireWorker, type Kind, type Worker } from './index';
import { deliver, deliverTermEnd } from './notices';
import { candidatePage, enqueue, resumeNotice, sweepPage, wakeInvoice } from './schedule';

const identity = z.strictObject({ id: z.uuid() });
const review = () => new RetryLater('subscription review required');

async function due(tx: Tx, worker: Worker, id: string) {
  const { rows: [prior] } = await tx.query<{ agreement: string; due: Date }>(
    `SELECT i.agreement_id AS agreement,i.ends_at AS due
     FROM subscription_invoices i JOIN subscription_periods p ON p.invoice_id=i.id
     WHERE i.id=$1 AND p.settlement_id IS NOT NULL`, [id]);
  if (!prior) throw review();
  const state = await materializeRenewal(tx, prior.agreement, prior.due, worker.clock, worker.subscriptionWorker.policy);
  if (state.status === 'review' || state.status === 'early') throw review();
  if ('invoiceId' in state) await wakeInvoice(tx, worker, state.invoiceId);
  else if (['no_choice', 'expired', 'canceled'].includes(state.status)) {
    await enqueue(tx, worker, 'subscription.term_end', id);
  }
}

async function grace(tx: Tx, worker: Worker, id: string, kind: Kind) {
  // A deadline wake-up can only close or reconcile. Never turn an early or
  // malformed deadline into an opportunity to debit an eligible invoice.
  if (kind !== 'subscription.eligibility') {
    const expected = kind === 'subscription.deadline' ? 'renewal' : 'grant';
    const at = worker.clock.now();
    if (!(await tx.query(`SELECT FROM subscription_invoices WHERE id=$1 AND kind=$2
      AND coalesce(deadline_at,ends_at)<=$3`, [id, expected, at])).rowCount) throw review();
  }
  const result = await runSubscriptionGrace(tx, id, worker.clock, worker.subscriptionWorker.policy, worker.payments.account);
  if (result.status === 'review' || result.status === 'early') throw review();
  await wakeInvoice(tx, worker, id);
  // Grace can return the same immutable intent when the invoice route changes back.
  if (result.status === 'grace') {
    await resumeNotice(tx, worker, result.reminderId, 'subscription.' + result.reason + ':' + result.reminderId);
  }
}

// The worker always supplies a lease. Before integration verify that Finance
// checks it inside the observation transaction after the unlocked lookup.
const reconcile: (pool: Pool, id: string, clock: Clock, gateway: WebsiteGateway, lease: JobLease) =>
  Promise<WebsiteReceipt> = reconcileSubscriptionWebsite;

async function recover(worker: Worker, lease: JobLease, id: string) {
  const pending = await lease.withLease(async tx => {
    const { rows: [attempt] } = await tx.query<{ invoice: string; settled: boolean }>(`
      SELECT t.invoice_id AS invoice,r.id IS NOT NULL AS settled FROM subscription_attempts t
      LEFT JOIN subscription_results r ON r.attempt_id=t.id WHERE t.id=$1 AND t.route='website'`, [id]);
    if (!attempt) throw review();
    if (attempt.settled) await wakeInvoice(tx, worker, attempt.invoice);
    return !attempt.settled;
  });
  if (!pending) return;
  await lease.assertLease();
  const result = await reconcile(worker.pool, id, worker.clock, worker.subscriptionWorker.gateway, lease);
  await lease.withLease(tx => wakeInvoice(tx, worker, result.invoiceId));
  if (result.status === 'pending') throw new RetryLater('subscription payment unresolved');
  if (result.status === 'review') throw review();
}

// Preserve P06-13's original outbox evidence and independent local Monday
// receipts, with the job token checked and locked for every commit.
async function recheck(worker: Worker, lease: JobLease, id: string) {
  const scope = await lease.withLease(tx => subscriptionWeeks(tx, id, worker.clock.now()));
  for (const localStart of scope.weeks) {
    await lease.withLease(async tx => {
      await lockPayoutScope(tx, scope);
      await reprice(tx, { makerId: scope.makerId, localStart }, id, worker.clock);
    });
  }
}

async function projection(tx: Tx, worker: Worker, id: string) {
  const result = await projectSubscriptionBenefits(tx, worker, id);
  // Even a held payment may have produced an effective fallback. Commit those
  // facts and route the hold to the retry queue only after the transaction.
  const { rows } = await tx.query<{ id: string }>(`
    SELECT o.id FROM outbox o JOIN entitlement_facts f ON f.id=o.aggregate_id
    JOIN subscription_invoices i ON i.maker_id=f.maker_id
    JOIN outbox original ON original.id=$1 AND original.payload->>'invoiceId'=i.id::text
    WHERE o.event_type=$2 AND o.occurred_at<=$3 AND NOT EXISTS (
      SELECT FROM jobs j WHERE j.operation_key='subscription.recheck:'||o.id::text)
    ORDER BY o.id LIMIT 100`, [id, recheckRequested, worker.clock.now()]);
  for (const event of rows) await enqueue(tx, worker, 'subscription.recheck', event.id);
  return result.status;
}

export async function execute(worker: Worker, kind: Kind, job: Job, owned: JobLease) {
  const lease: JobLease = {
    assertLease: () => owned.assertLease(),
    withLease: fn => owned.withLease(async tx => {
      await requireWorker(worker, tx);
      return fn(tx);
    }),
  };
  try {
    if (kind === 'subscription.sweep') return await lease.withLease(tx => sweepPage(tx, worker, job.payload));
    if (kind === 'subscription.candidates') return await lease.withLease(tx => candidatePage(tx, worker, job.payload));
    const { id } = identity.parse(job.payload);
    if (kind === 'subscription.reconcile') return await recover(worker, lease, id);
    if (kind === 'subscription.recheck') return await recheck(worker, lease, id);
    if (kind === 'subscription.projection') {
      if (await lease.withLease(tx => projection(tx, worker, id)) === 'review') throw review();
      return;
    }
    await lease.withLease(async tx => {
      switch (kind) {
        case 'subscription.event': return route(tx, worker, id);
        case 'subscription.due': return due(tx, worker, id);
        case 'subscription.eligibility':
        case 'subscription.deadline':
        case 'subscription.grant_end': return grace(tx, worker, id, kind);
        case 'subscription.notice': return deliver(tx, worker, id);
        case 'subscription.term_end': return deliverTermEnd(tx, worker, id);
      }
    });
  } catch (error) {
    if (error instanceof LeaseLost || error instanceof RetryLater) throw error;
    // The platform persists last_error. Do not expose balances, gateway errors,
    // SQL diagnostics or raw payloads in queue-health output.
    throw new RetryLater('subscription worker failed');
  }
}
