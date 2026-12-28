import {
  FinancePayouts, PayoutRunTarget, PayoutRunStartTarget, QueuedPayoutRun, ScheduledPayoutRun,
} from '@sah/contracts';
import { z } from 'zod';

type Batch = FinancePayouts['batches'][number];
type Item = Batch['items'][number];
export type Receipt = ScheduledPayoutRun | QueuedPayoutRun;
type Seal = ScheduledPayoutRun & { timezone: string };
export type Choice = {
  target: PayoutRunTarget;
  seal: Seal | null;
  action: 'schedule' | 'start';
  version: string;
  items: Item[];
};

// A key can survive a committed action and a denied receipt. Persist a digest instead
// of the amounts, order references or Finance evidence. The lookup supplies them afresh.
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const pending = z.strictObject({
  action: z.enum(['schedule', 'start']), runDate: z.iso.date(), key: z.uuid(), digest,
});
const memory = z.strictObject({
  pending: pending.nullable(),
  receipts: z.record(z.iso.date(), z.strictObject({ state: z.enum(['scheduled', 'queued']), digest })),
});
export type Memory = z.infer<typeof memory>;

export function restore(slot: string): Memory | null {
  try {
    const value = sessionStorage.getItem(slot);
    return value === null ? { pending: null, receipts: {} } : memory.parse(JSON.parse(value));
  } catch { return null; }
}

export function replace(slot: string, previous: Memory, next: Memory) {
  const expected = JSON.stringify(previous);
  const updated = JSON.stringify(memory.parse(next));
  if (JSON.stringify(restore(slot)) !== expected) throw new Error('Review changed');
  sessionStorage.setItem(slot, updated);
  if (JSON.stringify(restore(slot)) !== updated) throw new Error('Review unavailable');
}

export function choices(s: FinancePayouts, saved: Memory): Choice[] {
  const { makerId, marketId, currency, timezone, nextRun, cycle, availableMinor, batches } = s;
  const { pending, receipts } = saved;
  const scope = { makerId, marketId, currency, timezone };
  const options: Choice[] = [];
  if (nextRun && cycle && !s.scheduleReason && availableMinor >= cycle.minimumMinor &&
      !receipts[nextRun.runDate] && !batches.some(b => b.runDate === nextRun.runDate)) {
    const parsed = PayoutRunTarget.safeParse({ ...scope, ...nextRun, netMinor: availableMinor });
    const lines = s.lines.filter(l => l.state === 'available' && l.nextAction === 'await_run');
    const eligible = new Set(lines.map(l => l.orderId));
    const items: Item[] = lines.map(({ payableId, orderId, amountMinor }) =>
      ({ payableId, orderId, amountMinor, adjustmentId: null }));
    for (const a of s.adjustments) {
      // The server says which bonuses and price changes are in this total. They can belong to a sale that was paid before.
      const counted = 'includedInPreview' in a ? a.includedInPreview
        : !a.batchId && !!a.orderId && eligible.has(a.orderId) && a.reason === 'missing_item';
      if (counted && a.orderId) {
        items.push({ orderId: a.orderId, amountMinor: a.amountMinor, adjustmentId: a.adjustmentId, payableId: null });
      }
    }
    if (parsed.success && items.length && items.reduce((sum, i) => sum + i.amountMinor, 0) === availableMinor) {
      options.push({ action: 'schedule', target: parsed.data, seal: null, items, version: cycle.version });
    }
  }
  for (const b of batches) {
    if (b.state !== 'scheduled' || b.nextAction !== 'await_run' || b.attempts.length || b.offsetMinor ||
        receipts[b.runDate]?.state === 'queued' || batches.filter(v => v.runDate === b.runDate).length !== 1) continue;
    const { runDate, runAt, cutoffAt, netMinor, batchId, scheduledAt } = b;
    const parsed = PayoutRunTarget.safeParse({ ...scope, runDate, runAt, cutoffAt, netMinor });
    if (!parsed.success) continue;
    const target = parsed.data;
    const seal = { ...target, batchId, scheduledAt, state: 'scheduled' as const };
    if (!PayoutRunStartTarget.safeParse(seal).success) continue;
    // A lost scheduling reply may be followed by a new statement with the batch
    // already sealed. Recover the original schedule before enabling any start.
    const action = pending?.action === 'schedule' && pending.runDate === runDate ? 'schedule' : 'start';
    options.push({ action, target, seal, items: b.items, version: b.version });
  }
  return !pending ? options : options.filter(o => o.action === pending.action && o.target.runDate === pending.runDate);
}

export function snapshot(choice: Choice) {
  const { action, target, seal, version, items } = choice;
  // Equal net amounts can refer to different proceeds. Ignore presentation order only.
  const sources = items.map(i => JSON.stringify([i.orderId, i.payableId, i.adjustmentId, i.amountMinor])).sort();
  const identity = action === 'start' && seal ? [seal.batchId, seal.scheduledAt] : null;
  return JSON.stringify([action, target, identity, version, sources]);
}

export async function fingerprint(value: string) {
  const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(value));
  return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

export function matchingReview(value: unknown, prior: Choice, saved: Memory): Choice | undefined {
  const parsed = FinancePayouts.safeParse(value);
  if (!parsed.success) return;
  return choices(parsed.data, saved).find(option => snapshot(option) === snapshot(prior) &&
    (!prior.seal || (prior.seal.batchId === option.seal?.batchId && prior.seal.scheduledAt === option.seal.scheduledAt)));
}

export function receiptFor(value: unknown, option: Choice): Receipt {
  const receipt = option.action === 'schedule' ? ScheduledPayoutRun.parse(value) : QueuedPayoutRun.parse(value);
  const { target, seal } = option;
  if (receipt.marketId !== target.marketId || receipt.makerId !== target.makerId ||
      receipt.netMinor !== target.netMinor || receipt.runDate !== target.runDate ||
      receipt.cutoffAt !== target.cutoffAt || receipt.runAt !== target.runAt ||
      (seal && (seal.batchId !== receipt.batchId || seal.scheduledAt !== receipt.scheduledAt))) {
    throw new Error('Payout receipt mismatch');
  }
  return receipt;
}

// Include the full reviewed allocation and the exact seal in the proof used to confirm a later start.
export function startProof(choice: Choice, receipt: Receipt) {
  const seal = { ...choice.target, state: 'scheduled' as const, batchId: receipt.batchId, scheduledAt: receipt.scheduledAt };
  return fingerprint(snapshot({ ...choice, action: 'start', seal }));
}
