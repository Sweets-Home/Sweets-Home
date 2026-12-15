import { localTimeWithOffset } from '@sah/domain';
import { z } from 'zod';

const id = z.uuid().toLowerCase();
const instant = z.iso.datetime({ precision: 3 });
const run = z.strictObject({
  marketId: id, makerId: id, currency: z.literal('USD'),
  runDate: z.iso.date().refine(date => !date.startsWith('0000-')),
  cutoffAt: instant, runAt: instant, netMinor: z.int().positive(),
});
const seal = run.extend({ batchId: id, scheduledAt: instant });
const scheduled = seal.extend({ state: z.literal('scheduled') });
const queued = seal.extend({ state: z.literal('queued'), attemptId: id, queuedAt: instant });

function validSeal(r: z.infer<typeof seal>) {
  const cutoff = Date.parse(r.cutoffAt);
  const sealed = Date.parse(r.scheduledAt);
  const due = Date.parse(r.runAt);
  return cutoff < due && cutoff <= sealed && sealed <= due;
}

// The Finance statement supplies the expected local day and instants. Only the date is sent.
const timezone = z.string().min(1);
function validTarget(r: z.infer<typeof run> & { timezone: string }) {
  try {
    return Date.parse(r.cutoffAt) < Date.parse(r.runAt) &&
      localTimeWithOffset(new Date(r.runAt), r.timezone).slice(0, 10) === r.runDate;
  } catch { return false; }
}

export const PayoutRunTarget = run.extend({ timezone }).refine(validTarget);
export type PayoutRunTarget = z.infer<typeof PayoutRunTarget>;

// Start may seal and queue in one operation at run time. If the operator has reviewed a
// scheduled receipt, retain its batch and schedule time for the comparison as well.
export const PayoutRunStartTarget = z.union([
  PayoutRunTarget, scheduled.extend({ timezone }).refine(validTarget).refine(validSeal),
]);
export type PayoutRunStartTarget = z.infer<typeof PayoutRunStartTarget>;

export const ScheduledPayoutRun = scheduled.refine(validSeal);
export type ScheduledPayoutRun = z.infer<typeof ScheduledPayoutRun>;
export const QueuedPayoutRun = queued.refine(validSeal)
  .refine(r => r.attemptId === r.batchId && Date.parse(r.queuedAt) >= Date.parse(r.runAt));
export type QueuedPayoutRun = z.infer<typeof QueuedPayoutRun>;
