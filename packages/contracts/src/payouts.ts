import { localDayRange, localTimeWithOffset } from '@sah/domain';
import { z } from 'zod';

const id = z.uuid().toLowerCase();
const instant = z.iso.datetime();
// Date.parse truncates submillisecond digits. Allow extra zeros, but never
// round a schedule timestamp onto the boundary used for a comparison.
const exactMilliseconds = (value: string) => !/\.\d{3}0*[1-9]/.test(value);
const scheduleInstant = instant.refine(exactMilliseconds);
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
const recordedCycle = cycle.extend({ timezone: zone, effectiveAt: scheduleInstant }).refine(validCycle);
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
const window = z.strictObject({ runDate: z.iso.date(), cutoffAt: scheduleInstant, runAt: scheduleInstant });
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
  ...provider, batchId: id, version, scheduledAt: scheduleInstant, netMinor: minimum, offsetMinor: minor,
  items: z.array(item).min(1), attempts: z.array(attempt),
  state: z.enum(['scheduled','held','sent','failed','paid']),
  reason: z.enum(['financial_hold','awaiting_confirmation','provider_failed']).nullable(),
  nextAction: z.enum(['await_run','review_hold','verify_provider_status','verify_return','verify_destination','finance_review']).nullable(),
});
type Batch = z.infer<typeof batch>;
function validBatch(b: Batch) {
  if (Date.parse(b.cutoffAt) > Date.parse(b.scheduledAt) || Date.parse(b.scheduledAt) > Date.parse(b.runAt) ||
      Date.parse(b.cutoffAt) >= Date.parse(b.runAt) ||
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
const retainedCredit = tierCorrection.extend({
  reason: z.literal('customer_late_cancel_retained'), deferredReason: z.enum(['held', 'after_cutoff']).optional(),
  standalone: z.literal(true).optional(),
});
const processorCost = tierCorrection.extend({ reason: z.literal('unrecovered_processor_cost') });
const cancellationReason = (reason: string) => reason === 'customer_late_cancel_retained' || reason === 'unrecovered_processor_cost';
const adjustment = z.union([legacyAdjustment, tierCorrection, priceChange, retainedCredit, processorCost]);
const statement = PayoutTarget.extend({
  currency: z.string().regex(/^[A-Z]{3}$/), timezone: zone, availableMinor: minor,
  cycle: recordedCycle.nullable(), nextCycle: recordedCycle.nullable(), nextRun: window.nullable(),
  scheduleReason: z.enum(['cycle_required','cycle_review','cycle_transition','finance_review','below_minimum']).nullable(),
  lines: z.array(line), adjustments: z.array(adjustment), batches: z.array(batch.refine(validBatch)),
});
type Statement = z.infer<typeof statement>;

// Resolve both ends independently, just as the payout scheduler does. A
// repeated hour has two possible instants and a skipped hour has none.
function wallTime(date: string, time: string, timezone: string) {
  const label = date + 'T' + time;
  const { from, to } = localDayRange(date, timezone);
  const offsets = new Set([from, new Date(to.getTime() - 1)].map(t => localTimeWithOffset(t, timezone).slice(-6)));
  const matches = [...offsets].map(offset => new Date(label + offset))
    .filter(t => localTimeWithOffset(t, timezone).slice(0, 16) === label);
  if (matches.length !== 1) throw new RangeError('payout wall time requires review');
  return matches[0].getTime();
}

type RecordedCycle = z.infer<typeof recordedCycle>;
function windowTimes(runDate: string, c: RecordedCycle) {
  const cutoffDay = new Date(Date.parse(runDate) - c.cutoffDaysBefore * 86400000).toISOString().slice(0, 10);
  return {
    cutoffAt: wallTime(cutoffDay, c.cutoffTime, c.timezone),
    runAt: wallTime(runDate, c.runTime, c.timezone),
  };
}

// recordPayoutCycle checks the first window, even if the desk shows a later one.
function validAnchor(c: RecordedCycle) {
  const { cutoffAt, runAt } = windowTimes(c.anchor, c);
  return Date.parse(c.effectiveAt) <= cutoffAt && cutoffAt < runAt;
}

function matchesCycle(w: z.infer<typeof window>, c: RecordedCycle) {
  const days = (Date.parse(w.runDate) - Date.parse(c.anchor)) / 86400000;
  if (days < 0 || days % cadenceDays(c.cadence) !== 0 || Date.parse(c.effectiveAt) > Date.parse(w.cutoffAt)) return false;
  const { cutoffAt, runAt } = windowTimes(w.runDate, c);
  return cutoffAt === Date.parse(w.cutoffAt) && runAt === Date.parse(w.runAt);
}

const hasStandalonePreview = (s: Statement) =>
  s.adjustments.some(a => 'standalone' in a && a.standalone && a.includedInPreview);

// The desk rechecks both boundaries after reading all history and safeguards.
function observedInTime(s: Statement, value: string) {
  const at = Date.parse(value);
  return exactMilliseconds(value) && (!s.nextRun || at <= Date.parse(s.nextRun.runAt)) &&
    (!s.nextCycle || at < Date.parse(s.nextCycle.effectiveAt));
}

function validSchedule(s: Statement, standalonePreview: boolean) {
  const { cycle: current, nextCycle, nextRun, scheduleReason } = s;
  if ((current && !validAnchor(current)) || (nextCycle && !validAnchor(nextCycle))) return false;
  const standalone = s.batches.filter(b => !b.items.some(i => i.payableId));
  if (!current) return !standalone.length && !nextRun && scheduleReason === 'cycle_required';
  if (nextCycle && (nextCycle.version === current.version ||
    Date.parse(nextCycle.effectiveAt) <= Date.parse(current.effectiveAt))) return false;
  // A run date is unique per statement scope. A prior cycle may have sealed a
  // future date that the desk still displays, but it cannot fund a new claim.
  if (standalonePreview || standalone.length) {
    if (!unique(s.batches.map(b => b.runDate))) return false;
    // A reservation may precede a later run. Once an attempt is visible,
    // the statement cannot predate that run, even for a retired cycle.
    for (const b of s.batches) {
      if (!observedInTime(s, b.attempts.length ? b.runAt : b.scheduledAt)) return false;
    }
  }
  if (standalonePreview && s.batches.some(b => b.runDate === nextRun?.runDate)) return false;
  for (const b of standalone) {
    if (b.version !== current.version) {
      // The statement omits retired calendars. Bind to the reservation time,
      // since a new cycle can take effect before an old batch is dispatched.
      if (b.version === nextCycle?.version || Date.parse(b.scheduledAt) >= Date.parse(current.effectiveAt)) return false;
      continue;
    }
    if (b.runDate === nextRun?.runDate || b.netMinor < current.minimumMinor || !matchesCycle(b, current)) return false;
  }
  if (!nextRun) return scheduleReason === 'cycle_review' || (!!nextCycle && scheduleReason === 'cycle_transition');
  if (current.timezone !== s.timezone || Date.parse(nextRun.runAt) <= Date.parse(nextRun.cutoffAt) ||
    (nextCycle && Date.parse(nextCycle.effectiveAt) <= Date.parse(nextRun.runAt)) || !matchesCycle(nextRun, current)) return false;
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

// A carried difference is spread across the new payables only after each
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

type Adjustment = Statement['adjustments'][number];
type Line = Statement['lines'][number];

// The canceled payable stays at zero. A late cancellation carries the agreed
// price changes with its retained proceeds. A full refund cancels those price
// changes in one posting and may carry only the processor cost.
function cancellationAmount(
  sale: Line, positions: Adjustment[], normalRun: boolean, funded: boolean, batches: Map<string, Batch>,
) {
  const bases = positions.filter(a => cancellationReason(a.reason));
  if (bases.length > 1) return null;
  const [base] = bases;
  const signed = base && 'includedInPreview' in base ? base : undefined;
  const retained = signed?.reason === 'customer_late_cancel_retained';
  if (base && (base.reason === 'unrecovered_processor_cost' ? base.amountMinor >= 0 : base.amountMinor <= 0)) return null;
  if (signed) {
    // The marker belongs only to a credit funding a preview or batch without
    // an earned sale. An excluded group keeps the old unmarked shape.
    const standalone = 'standalone' in signed && signed.standalone;
    if (standalone && !signed.batchId && (funded || !signed.includedInPreview)) return null;
    const inScope = normalRun && !signed.batchId && (funded || standalone || !retained);
    const deferred = 'deferredReason' in signed ? signed.deferredReason : undefined;
    if (deferred && !inScope) return null;
    if (signed.includedInPreview !== (inScope && !deferred)) return null;
    if (sale.eligibleAt && (inScope || signed.batchId)) return null;
    // An individual hold may have no review date, but a dated hold takes precedence over cutoff.
    if (sale.reviewAt && inScope && deferred !== 'held') return null;
    if (sale.reviewAt && signed.batchId) {
      const batch = batches.get(signed.batchId);
      if (!batch || batch.state === 'scheduled') return null;
      if (batch.state === 'failed' && batch.attempts.at(-1)?.balanceReturned && batch.nextAction !== 'review_hold') return null;
    }
  } else if (normalRun && base && !base.batchId && base.amountMinor < 0) {
    // Old responses without a preview flag cannot authorize a new deduction.
    return null;
  }

  let changed = false;
  let changes = 0n;
  let reversal: bigint | null = null;
  for (const a of positions) {
    if (a === base) continue;
    if (a.reason === 'order_change' && 'includedInPreview' in a) {
      if (a.includedInPreview !== (retained && signed.includedInPreview) ||
          a.batchId !== (retained ? signed.batchId : null)) return null;
      changed = true;
      changes += BigInt(a.amountMinor);
    } else if (a.reason === 'order_change_reversed') {
      if (retained || a.batchId || reversal !== null || !a.amountMinor) return null;
      reversal = BigInt(a.amountMinor);
    } else {
      if ('includedInPreview' in a && (a.includedInPreview || a.batchId)) return null;
      if (normalRun && !a.batchId && a.amountMinor < 0) return null;
      if (signed && (a.batchId || (normalRun && !signed.batchId))) return null;
    }
  }
  if (normalRun || signed?.batchId) {
    if (retained) {
      if (BigInt(signed.amountMinor) + changes <= 0n) return null;
    } else if ((changed || reversal !== null) && (reversal === null || changes + reversal !== 0n)) return null;
  }
  return signed?.includedInPreview ? BigInt(signed.amountMinor) + (retained ? changes : 0n) : 0n;
}

// Reconcile each source to its batch exactly once. An unallocated paid import has its own provider reference.
function validStatement(s: Statement) {
  const standalonePreview = hasStandalonePreview(s);
  try { if (!validSchedule(s, standalonePreview)) return false; } catch { return false; }
  const lines = new Map(s.lines.map(l => [l.payableId, l]));
  const byOrder = new Map(s.lines.map(l => [l.orderId, l]));
  const batches = new Map(s.batches.map(b => [b.batchId, b]));
  const adjustments = new Map(s.adjustments.map(a => [a.adjustmentId, a]));
  if (lines.size !== s.lines.length || adjustments.size !== s.adjustments.length || byOrder.size !== s.lines.length ||
      batches.size !== s.batches.length || !unique(s.batches.flatMap(b => b.attempts.map(a => a.attemptId)))) return false;
  const assigned = new Set<string>();
  for (const b of s.batches) {
    const standalone = !b.items.some(i => i.payableId);
    let retainedSources = 0;
    let hasSigned = false;
    let hasCancellation = false;
    for (const i of b.items) {
      const key = i.payableId ?? i.adjustmentId!;
      if (assigned.has(key)) return false;
      assigned.add(key);
      const source = i.payableId ? lines.get(i.payableId) : adjustments.get(key);
      if (!source || source.orderId !== i.orderId || source.amountMinor !== i.amountMinor || source.batchId !== b.batchId) return false;
      if ('state' in source) {
        if (source.state !== b.state || source.nextAction !== b.nextAction ||
            source.reason !== b.reason || source.providerRef !== b.providerRef) return false;
      } else {
        // A batch without payables may contain only signed positions from
        // reversed orders. cancellationAmount binds every change to its credit.
        if (standalone && (!('includedInPreview' in source) || byOrder.get(i.orderId)?.state !== 'reversed')) return false;
        if ('standalone' in source && source.standalone) {
          if (!standalone) return false;
          retainedSources++;
        } else if (standalone && source.reason === 'customer_late_cancel_retained') return false;
        if ('includedInPreview' in source) {
          hasSigned = true;
          if (cancellationReason(source.reason)) hasCancellation = true;
        }
      }
    }
    // Preserve one cent per settlement source before offsets.
    if (standalone && (!retainedSources || BigInt(b.netMinor) + BigInt(b.offsetMinor) < BigInt(retainedSources))) return false;
    if (hasSigned && !validSignedProceeds(b)) return false;
    if (hasCancellation) {
      for (const i of b.items) {
        if (i.payableId) {
          const sale = lines.get(i.payableId)!;
          if (!sale.eligibleAt || Date.parse(sale.eligibleAt) >= Date.parse(b.cutoffAt) ||
              (sale.reviewAt && b.state === 'scheduled')) return false;
        } else {
          // Only a missing-item refund can travel without a preview flag.
          const a = adjustments.get(i.adjustmentId!)!;
          if (!('includedInPreview' in a) && (a.reason !== 'missing_item' || a.amountMinor >= 0 ||
              byOrder.get(i.orderId)?.batchId !== b.batchId)) return false;
        }
      }
    }
  }
  const available = new Map<string, bigint>();
  for (const l of s.lines) {
    if (!!l.batchId !== assigned.has(l.payableId) || (!l.batchId && !unallocated(l, s))) return false;
    if (l.state === 'available') available.set(l.orderId, BigInt(l.amountMinor));
  }
  const normalRun = !!s.nextRun && s.scheduleReason !== 'finance_review';
  const cancellationPreview = s.adjustments.some(a =>
    'deferredReason' in a || ('includedInPreview' in a && a.includedInPreview && cancellationReason(a.reason)));
  const canceled = new Map<string, Adjustment[]>();
  let requiresPositiveBalance = false;
  // A correction from a paid order contributes only its signed difference. Its original
  // payable never enters the new preview. At least one current payable must fund the run.
  let carried = 0n;
  for (const a of s.adjustments) {
    if (!!a.batchId !== assigned.has(a.adjustmentId) || lines.has(a.adjustmentId)) return false;
    const sale = a.orderId ? byOrder.get(a.orderId) : undefined;
    if (sale?.state === 'reversed') {
      const group = canceled.get(sale.orderId) ?? [];
      group.push(a);
      canceled.set(sale.orderId, group);
      continue;
    }
    if (cancellationReason(a.reason) || (normalRun && a.reason === 'order_change_reversed')) return false;
    // A paid-order debit cannot join or be silently skipped by a retained-only run.
    if (standalonePreview && sale?.state === 'paid' && !a.batchId && a.amountMinor < 0) return false;
    if ('includedInPreview' in a) {
      if (!sale) return false;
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
      if (a.amountMinor < 0 && (a.reason === 'tier_correction' || sale.state === 'paid')) requiresPositiveBalance = true;
      if (sale.state === 'paid') {
        if (!sale.eligibleAt || Date.parse(sale.eligibleAt) >= Date.parse(s.nextRun.cutoffAt)) return false;
        carried += BigInt(a.amountMinor);
      } else if (sale.state === 'available') available.set(a.orderId, available.get(a.orderId)! + BigInt(a.amountMinor));
      else return false;
      continue;
    }
    if (cancellationPreview && !a.batchId && a.amountMinor < 0 && (!sale || a.reason !== 'missing_item')) return false;
    if (!a.batchId && a.orderId && a.reason === 'missing_item' && available.has(a.orderId)) {
      available.set(a.orderId, available.get(a.orderId)! + BigInt(a.amountMinor));
    }
  }
  let hasCost = false;
  let sources = available.size;
  for (const [orderId, positions] of canceled) {
    const amount = cancellationAmount(byOrder.get(orderId)!, positions, normalRun, available.size > 0, batches);
    if (amount === null) return false;
    if (amount < 0n) hasCost = true;
    if (amount > 0n && standalonePreview) sources++;
    carried += amount;
  }
  if (s.scheduleReason === 'finance_review') return s.availableMinor === 0;
  const proceeds = [...available.values()];
  if (proceeds.some(v => v <= 0n)) return false;
  const total = proceeds.reduce((a, b) => a + b, carried);
  if (total <= 0n && hasCost && !requiresPositiveBalance) return s.availableMinor === 0;
  return total >= BigInt(sources) && total === BigInt(s.availableMinor);
}

export const MakerPayouts = statement.refine(validStatement);
export type MakerPayouts = z.infer<typeof MakerPayouts>;

// Desk holds reference payables. Standalone credits and mandatory costs
// reference the same orders through adjustments, never through payable items.
function standaloneWindows(s: Statement) {
  const windows = new Map<string, { cutoffAt: string; scheduledAt?: string }>();
  if (s.nextRun && hasStandalonePreview(s)) {
    for (const a of s.adjustments) {
      if ('includedInPreview' in a && a.includedInPreview) windows.set(a.orderId, s.nextRun);
    }
  }
  for (const b of s.batches) {
    if (b.items.some(i => i.payableId)) continue;
    for (const i of b.items) windows.set(i.orderId, b);
  }
  return windows;
}

const financeBatch = batch.extend({ attempts: z.array(financeAttempt) }).refine(validBatch);
export const FinancePayouts = statement.extend({
  batches: z.array(financeBatch), safeguards: z.array(PayoutHold),
}).refine(validStatement).refine(s => {
  const payables = new Map(s.lines.map(l => [l.payableId, l]));
  const windows = standaloneWindows(s);
  const returns = s.batches.flatMap(b => b.attempts.flatMap(a => a.returnRef ? [a.returnRef] : []));
  return unique(returns) && unique(s.safeguards.map(h => h.holdId)) && s.safeguards.every(h => {
    const l = payables.get(h.payableId);
    if (!l) return false;
    if (windows.size) {
      // A review deadline may still be ahead. Creation and release are observed facts.
      if (!observedInTime(s, h.createdAt) || (h.releasedAt && !observedInTime(s, h.releasedAt))) return false;
      const claim = windows.get(l.orderId);
      // Holds cannot be added after reversal. Release may follow cutoff, but
      // cannot retroactively clear a hold active at reservation.
      if (claim && Date.parse(h.createdAt) >= Date.parse(claim.cutoffAt)) return false;
      if (claim?.scheduledAt && h.releasedAt && Date.parse(h.releasedAt) > Date.parse(claim.scheduledAt)) return false;
    }
    if (h.releasedAt) return true;
    const canceled = l.state === 'reversed' && l.amountMinor === 0;
    return (l.state === 'held' || canceled) && !!l.reviewAt && Date.parse(l.reviewAt) <= Date.parse(h.reviewAt);
  });
});
export type FinancePayouts = z.infer<typeof FinancePayouts>;
