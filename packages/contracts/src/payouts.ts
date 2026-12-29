import { localTimeWithOffset } from '@sah/domain';
import { z } from 'zod';

const id = z.uuid().toLowerCase();
const instant = z.iso.datetime();
const requestTime = z.iso.datetime({ offset: true, precision: 3 }).transform(value => new Date(value).toISOString());
const time = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const version = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}$/);
const reason = z.string().trim().min(3).max(500).refine(s => !s.includes('\0'));
const reference = z.string().min(1).max(200).refine(s => s.trim() === s);
const zone = z.string().min(1).refine(value => {
  try { new Intl.DateTimeFormat('en', { timeZone: value }); return true; } catch { return false; }
});
const minimum = z.int().positive();
const minor = z.int().nonnegative();
const unique = (values: string[]) => new Set(values).size === values.length;
const cadenceDays = (cadence: 'weekly' | 'fortnightly') => cadence === 'weekly' ? 7 : 14;
const cycle = z.strictObject({
  version, effectiveAt: requestTime, anchor: z.iso.date(), plan: z.enum(['basic','premium']),
  cadence: z.enum(['weekly','fortnightly']), cutoffDaysBefore: z.int().min(0).max(13),
  cutoffTime: time, runTime: time, minimumMinor: minimum,
});
const validCycle = (v: z.infer<typeof cycle>) => v.cutoffDaysBefore < cadenceDays(v.cadence) &&
  (v.cutoffDaysBefore > 0 || v.cutoffTime < v.runTime);
const recordedCycle = cycle.extend({ timezone: zone, effectiveAt: instant }).refine(validCycle);
export const PayoutTarget = z.strictObject({ marketId: id, makerId: id });
export type PayoutTarget = z.infer<typeof PayoutTarget>;
export const PayoutCycle = cycle.refine(validCycle);
export type PayoutCycle = z.infer<typeof PayoutCycle>;
export const PayoutSafeguard = z.strictObject({
  payableId: id, risk: z.literal('imminent_financial_risk'), evidenceRef: id, reason, reviewAt: requestTime,
});
export type PayoutSafeguard = z.infer<typeof PayoutSafeguard>;
export const PayoutRelease = z.strictObject({ reason });
export type PayoutRelease = z.infer<typeof PayoutRelease>;
export const PayoutCycleReceipt = z.strictObject({ actionId: id, version });
export type PayoutCycleReceipt = z.infer<typeof PayoutCycleReceipt>;
const receipt = z.strictObject({ actionId: id, holdId: id });
export const PayoutHoldReceipt = receipt.refine(r => r.actionId === r.holdId);
export type PayoutHoldReceipt = z.infer<typeof PayoutHoldReceipt>;
export const PayoutReleaseReceipt = receipt.refine(r => r.actionId !== r.holdId);
export type PayoutReleaseReceipt = z.infer<typeof PayoutReleaseReceipt>;
export const PayoutHold = PayoutSafeguard.extend({
  holdId: id, raisedBy: id, createdAt: instant, reviewAt: instant, releasedAt: instant.nullable(),
  reviewedBy: id.nullable(), reviewReason: reason.nullable(),
}).refine(h => Date.parse(h.reviewAt) > Date.parse(h.createdAt) && (h.releasedAt === null
  ? h.reviewedBy === null && h.reviewReason === null
  : h.reviewedBy !== null && h.reviewedBy !== h.raisedBy && h.reviewReason !== null &&
    Date.parse(h.releasedAt) >= Date.parse(h.createdAt)));
export type PayoutHold = z.infer<typeof PayoutHold>;

// Neither a run nor processor confirmation is evidence of the seller's bank arrival.
const arrival = { expectedBankArrivalAt: z.null(), actualBankArrivalAt: z.null() };
const provider = { ...arrival, providerRef: reference.nullable() };
const window = z.strictObject({ runDate: z.iso.date(), cutoffAt: instant, runAt: instant });
const attempt = z.strictObject({
  status: z.enum(['sent','failed','paid']), attemptId: id, replaces: id.nullable(),
  providerRef: reference, balanceReturned: z.boolean(),
});
const financeAttempt = attempt.extend({ returnRef: reference.nullable() })
  .refine(a => a.balanceReturned === (a.returnRef !== null));
const item = z.strictObject({
  orderId: id, payableId: id.nullable(), adjustmentId: id.nullable(), amountMinor: z.int(),
}).refine(i => (i.payableId !== null) !== (i.adjustmentId !== null) && (!i.payableId || i.amountMinor > 0));
const batch = window.extend({
  ...provider, batchId: id, version, scheduledAt: instant, netMinor: minimum, offsetMinor: minor,
  items: z.array(item).min(1), attempts: z.array(attempt),
  state: z.enum(['scheduled','held','sent','failed','paid']),
  reason: z.enum(['financial_hold','awaiting_confirmation','provider_failed']).nullable(),
  nextAction: z.enum(['await_run','review_hold','verify_provider_status','verify_return','verify_destination','finance_review']).nullable(),
});
type Batch = z.infer<typeof batch>;
function validBatch(b: Batch) {
  if (Date.parse(b.cutoffAt) > Date.parse(b.scheduledAt) || Date.parse(b.scheduledAt) > Date.parse(b.runAt) ||
      Date.parse(b.cutoffAt) >= Date.parse(b.runAt) || !b.items.some(i => i.payableId) ||
      b.items.reduce((sum, i) => sum + BigInt(i.amountMinor), 0n) !== BigInt(b.netMinor) + BigInt(b.offsetMinor)) return false;
  if (!b.attempts.every((a, index) => {
    const prior = b.attempts[index - 1];
    return a.providerRef === 'fake_payout:' + a.attemptId && (!a.balanceReturned || a.status === 'failed') &&
      a.replaces === (prior?.attemptId ?? null) && (!prior || prior.balanceReturned);
  })) return false;
  const last = b.attempts.at(-1);
  if (b.providerRef !== (last?.providerRef ?? null) || (last && b.state !== last.status)) return false;
  if (!last) return b.state === 'scheduled' ? b.reason === null && b.nextAction === 'await_run' :
    b.state === 'held' && b.reason === 'financial_hold' && b.nextAction === 'review_hold';
  if (last.status === 'paid') return b.reason === null && b.nextAction === null;
  if (last.status === 'sent') return b.reason === 'awaiting_confirmation' && b.nextAction === 'verify_provider_status';
  return b.reason === 'provider_failed' && (last.balanceReturned
    ? ['review_hold','finance_review','verify_destination'].includes(b.nextAction ?? '') : b.nextAction === 'verify_return');
}
const line = z.strictObject({
  ...provider, payableId: id, orderId: id, amountMinor: minor, eligibleAt: instant.nullable(), reviewAt: instant.nullable(),
  batchId: id.nullable(), state: z.enum(['pending','held','available','reversed','scheduled','sent','failed','paid']),
  reason: z.enum(['not_earned','eligibility_window','provider_unavailable','cycle_transition','cycle_review','cycle_required',
    'reconciliation','destination_unverified','no_proceeds','adjustment_review','order_reversed','financial_hold',
    'provider_failed','awaiting_confirmation']).nullable(),
  nextAction: z.enum(['await_eligibility','await_run','review_hold','finance_review','verify_return','verify_destination',
    'verify_provider_status']).nullable(),
});
const adjustmentFields = { adjustmentId: id, batchId: id.nullable() };
const legacyAdjustment = z.strictObject({
  ...adjustmentFields, orderId: id.nullable(), amountMinor: z.int(), reason: reference,
}).refine(a => !['tier_correction', 'order_change'].includes(a.reason) && (a.reason !== 'missing_item' || (a.amountMinor <= 0 && !!a.orderId)));
const tierCorrection = z.strictObject({
  ...adjustmentFields, orderId: id, amountMinor: z.int().refine(n => n !== 0),
  reason: z.literal('tier_correction'), includedInPreview: z.boolean(),
});
// The maker's share of an agreed price change, in either direction (P03-FIX-8).
const priceChange = tierCorrection.extend({ reason: z.literal('order_change') });
const adjustment = z.union([legacyAdjustment, tierCorrection, priceChange]);
const statement = PayoutTarget.extend({
  currency: z.string().regex(/^[A-Z]{3}$/), timezone: zone, availableMinor: minor,
  cycle: recordedCycle.nullable(), nextCycle: recordedCycle.nullable(), nextRun: window.nullable(),
  scheduleReason: z.enum(['cycle_required','cycle_review','cycle_transition','finance_review','below_minimum']).nullable(),
  lines: z.array(line), adjustments: z.array(adjustment), batches: z.array(batch.refine(validBatch)),
});
type Statement = z.infer<typeof statement>;

function validSchedule(s: Statement) {
  const { cycle: current, nextCycle, nextRun, scheduleReason } = s;
  if (!current) return !nextRun && scheduleReason === 'cycle_required';
  if (nextCycle && (nextCycle.version === current.version ||
    Date.parse(nextCycle.effectiveAt) <= Date.parse(current.effectiveAt))) return false;
  if (!nextRun) return scheduleReason === 'cycle_review' || (!!nextCycle && scheduleReason === 'cycle_transition');
  if (current.timezone !== s.timezone || Date.parse(nextRun.runAt) <= Date.parse(nextRun.cutoffAt) ||
    (nextCycle && Date.parse(nextCycle.effectiveAt) <= Date.parse(nextRun.runAt)) ||
    Date.parse(current.effectiveAt) > Date.parse(nextRun.cutoffAt)) return false;
  const days = (Date.parse(nextRun.runDate) - Date.parse(current.anchor)) / 86400000;
  const cutoffDay = new Date(Date.parse(nextRun.runDate) - current.cutoffDaysBefore * 86400000).toISOString().slice(0, 10);
  if (days < 0 || days % cadenceDays(current.cadence) !== 0 ||
      localTimeWithOffset(new Date(nextRun.cutoffAt), s.timezone).slice(0, 16) !== cutoffDay + 'T' + current.cutoffTime ||
      localTimeWithOffset(new Date(nextRun.runAt), s.timezone).slice(0, 16) !== nextRun.runDate + 'T' + current.runTime) return false;
  return scheduleReason === 'finance_review' || scheduleReason === (s.availableMinor < current.minimumMinor ? 'below_minimum' : null);
}

function unallocated(l: z.infer<typeof line>, s: Statement) {
  if (l.state === 'paid') return !!l.providerRef && !l.nextAction && !l.reason;
  if (l.providerRef) return false;
  switch (l.state) {
    case 'available': return l.amountMinor > 0 && !!s.nextRun && !!l.eligibleAt &&
      Date.parse(l.eligibleAt) < Date.parse(s.nextRun.cutoffAt) && !l.reviewAt && !l.reason &&
      l.nextAction === (s.scheduleReason === 'finance_review' ? 'finance_review' : 'await_run');
    case 'reversed': return l.amountMinor === 0 && !l.nextAction && l.reason === 'order_reversed';
    case 'held': return l.reason === 'financial_hold' ? l.nextAction === 'review_hold'
      : ['reconciliation','destination_unverified','no_proceeds','adjustment_review'].includes(l.reason ?? '') &&
        l.nextAction === 'finance_review';
    case 'pending': return s.nextRun ? ['not_earned','eligibility_window','provider_unavailable'].includes(l.reason ?? '') &&
      l.nextAction === 'await_eligibility' : l.reason === s.scheduleReason && l.nextAction === 'finance_review';
    default: return false;
  }
}

// A carried tier or price difference is spread across the new payables only after each
// order covers its own adjustments. Offsets are allocated after that step.
function validSignedProceeds(b: Batch) {
  const proceeds = new Map<string, bigint>();
  for (const i of b.items) {
    if (i.payableId) proceeds.set(i.orderId, BigInt(i.amountMinor));
  }
  for (const i of b.items) {
    if (!i.adjustmentId) continue;
    const own = proceeds.get(i.orderId);
    if (own !== undefined) proceeds.set(i.orderId, own + BigInt(i.amountMinor));
  }
  return [...proceeds.values()].every(v => v > 0n) && BigInt(b.netMinor) + BigInt(b.offsetMinor) >= BigInt(proceeds.size);
}

// Reconcile each source to its batch exactly once. An unallocated paid import has its own provider reference.
function validStatement(s: Statement) {
  try { if (!validSchedule(s)) return false; } catch { return false; }
  const lines = new Map(s.lines.map(l => [l.payableId, l]));
  const byOrder = new Map(s.lines.map(l => [l.orderId, l]));
  const batches = new Map(s.batches.map(b => [b.batchId, b]));
  const adjustments = new Map(s.adjustments.map(a => [a.adjustmentId, a]));
  if (lines.size !== s.lines.length || adjustments.size !== s.adjustments.length || byOrder.size !== s.lines.length ||
      batches.size !== s.batches.length || !unique(s.batches.flatMap(b => b.attempts.map(a => a.attemptId)))) return false;
  const assigned = new Set<string>();
  for (const b of s.batches) {
    let hasSigned = false;
    for (const i of b.items) {
      const key = i.payableId ?? i.adjustmentId!;
      if (assigned.has(key)) return false;
      assigned.add(key);
      const source = i.payableId ? lines.get(i.payableId) : adjustments.get(key);
      if (!source || source.orderId !== i.orderId || source.amountMinor !== i.amountMinor || source.batchId !== b.batchId) return false;
      if ('includedInPreview' in source) hasSigned = true;
      if ('state' in source && (source.state !== b.state || source.nextAction !== b.nextAction ||
        source.reason !== b.reason || source.providerRef !== b.providerRef)) return false;
    }
    if (hasSigned && !validSignedProceeds(b)) return false;
  }
  const available = new Map<string, bigint>();
  for (const l of s.lines) {
    if (!!l.batchId !== assigned.has(l.payableId) || (!l.batchId && !unallocated(l, s))) return false;
    if (l.state === 'available') available.set(l.orderId, BigInt(l.amountMinor));
  }
  const normalRun = !!s.nextRun && s.scheduleReason !== 'finance_review';
  const canceled = new Map<string, { changes: bigint; reversal: bigint }>();
  // A correction from a paid order contributes only its signed difference. Its original
  // payable never enters the new preview. At least one current payable must fund the run.
  let carried = 0n;
  for (const a of s.adjustments) {
    if (!!a.batchId !== assigned.has(a.adjustmentId)) return false;
    const sale = a.orderId ? byOrder.get(a.orderId) : undefined;
    // A maker cancellation reverses the sum of all price changes in one posting.
    // Check that history per order before accepting an unrelated payout.
    if (normalRun && (a.reason === 'order_change_reversed' || (a.reason === 'order_change' && sale?.state === 'reversed'))) {
      if (sale?.state !== 'reversed' || sale.amountMinor !== 0 || sale.batchId || a.batchId ||
          lines.has(a.adjustmentId) || ('includedInPreview' in a && a.includedInPreview)) return false;
      const group = canceled.get(sale.orderId) ?? { changes: 0n, reversal: 0n };
      if (a.reason === 'order_change_reversed') {
        if (group.reversal !== 0n || a.amountMinor === 0) return false;
        group.reversal = BigInt(a.amountMinor);
      } else group.changes += BigInt(a.amountMinor);
      canceled.set(sale.orderId, group);
      continue;
    }
    // Other open debits on a reversed sale still require review. Sealed historical
    // deductions remain subject to their original exact batch calculation.
    if (normalRun && sale?.state === 'reversed' && !a.batchId && a.amountMinor < 0) return false;
    if ('includedInPreview' in a) {
      if (!sale || lines.has(a.adjustmentId)) return false;
      if (sale.state === 'paid' && (!sale.amountMinor || !sale.eligibleAt)) return false;
      if (a.batchId && sale.batchId !== a.batchId) {
        if (sale.state !== 'paid') return false;
        const earlier = sale.batchId && batches.get(sale.batchId);
        const assignedBatch = batches.get(a.batchId);
        if (!assignedBatch || !sale.eligibleAt || Date.parse(sale.eligibleAt) >= Date.parse(assignedBatch.cutoffAt) ||
          (earlier && Date.parse(earlier.runAt) > Date.parse(assignedBatch.scheduledAt))) return false;
      }
      if (!a.includedInPreview) {
        // A price change can wait with its own sale. It cannot be missing from a total that it belongs to, and a sale
        // that was paid already cannot leave its debit behind while another sale is paid.
        if (a.reason === 'order_change' && !a.batchId && normalRun &&
            (sale.state === 'available' || (a.amountMinor < 0 && sale.state === 'paid' && available.size))) return false;
        continue;
      }
      if (a.batchId || !s.nextRun || s.scheduleReason === 'finance_review' || !available.size || sale.reviewAt) return false;
      if (sale.state === 'paid') {
        if (!sale.eligibleAt || Date.parse(sale.eligibleAt) >= Date.parse(s.nextRun.cutoffAt)) return false;
        carried += BigInt(a.amountMinor);
      } else if (sale.state === 'available') available.set(a.orderId, available.get(a.orderId)! + BigInt(a.amountMinor));
      else return false;
      continue;
    }
    if (!a.batchId && a.orderId && a.reason === 'missing_item' && available.has(a.orderId)) {
      available.set(a.orderId, available.get(a.orderId)! + BigInt(a.amountMinor));
    }
  }
  for (const { changes, reversal } of canceled.values()) {
    if (reversal === 0n || changes + reversal !== 0n) return false;
  }
  if (s.scheduleReason === 'finance_review') return s.availableMinor === 0;
  const proceeds = [...available.values()];
  const total = proceeds.reduce((a, b) => a + b, carried);
  return proceeds.every(v => v > 0n) && total >= BigInt(available.size) && total === BigInt(s.availableMinor);
}

export const MakerPayouts = statement.refine(validStatement);
export type MakerPayouts = z.infer<typeof MakerPayouts>;
const financeBatch = batch.extend({ attempts: z.array(financeAttempt) }).refine(validBatch);
export const FinancePayouts = statement.extend({
  batches: z.array(financeBatch), safeguards: z.array(PayoutHold),
}).refine(validStatement).refine(s => {
  const payables = new Map(s.lines.map(l => [l.payableId, l]));
  const returns = s.batches.flatMap(b => b.attempts.flatMap(a => a.returnRef ? [a.returnRef] : []));
  return unique(returns) && unique(s.safeguards.map(h => h.holdId)) && s.safeguards.every(h => {
    const l = payables.get(h.payableId);
    if (!l) return false;
    if (h.releasedAt) return true;
    const canceled = l.state === 'reversed' && l.amountMinor === 0;
    return (l.state === 'held' || canceled) && !!l.reviewAt && Date.parse(l.reviewAt) <= Date.parse(h.reviewAt);
  });
});
export type FinancePayouts = z.infer<typeof FinancePayouts>;
