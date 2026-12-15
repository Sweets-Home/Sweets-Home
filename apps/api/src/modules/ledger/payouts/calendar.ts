import { localDayRange, localTimeWithOffset } from '@sah/domain';

/** All policy choices, including the first permitted run of a plan transition, are explicit. */
export interface PayoutCycle {
  plan: 'basic' | 'premium';
  cadence: 'weekly' | 'fortnightly';
  anchor: string;
  cutoffDaysBefore: number;
  cutoffTime: string;
  runTime: string;
  minimumMinor: number;
}

const day = 86_400_000;

// Arithmetic on date labels only. Resolve both instants separately in the market zone.
function dayNumber(date: string): number {
  const epoch = Date.parse(date + 'T00:00Z');
  if (!/^\d{4}-\d\d-\d\d$/.test(date) || !Number.isFinite(epoch) || dateLabel(epoch / day) !== date) {
    throw new RangeError('invalid payout date');
  }
  return epoch / day;
}

function dateLabel(n: number): string {
  return new Date(n * day).toISOString().slice(0, 10);
}

function wallTime(date: string, time: string, zone: string): Date {
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) throw new RangeError('invalid payout time');
  const { from, to } = localDayRange(date, zone);
  const label = date + 'T' + time;
  const offsets = new Set([from, new Date(to.getTime() - 1)].map(t => localTimeWithOffset(t, zone).slice(-6)));
  const matches = [...offsets].map(offset => new Date(label + offset))
    .filter(t => localTimeWithOffset(t, zone).slice(0, 16) === label);
  // No implicit policy for a missing spring-forward time or two possible fall-back instants.
  if (matches.length !== 1) throw new RangeError('payout wall time requires review');
  return matches[0];
}

function interval(cycle: PayoutCycle) {
  const days = cycle.cadence === 'weekly' ? 7 : cycle.cadence === 'fortnightly' ? 14 : 0;
  if (!['basic', 'premium'].includes(cycle.plan) ||
    !Number.isInteger(cycle.cutoffDaysBefore) || cycle.cutoffDaysBefore < 0 || cycle.cutoffDaysBefore >= days ||
    !Number.isSafeInteger(cycle.minimumMinor) || cycle.minimumMinor < 1) throw new RangeError('invalid payout cycle');
  return days;
}

/** A Tuesday end-of-day cutoff is Wednesday 00:00 exclusive. There is no implied bank arrival. */
export function payoutWindow(zone: string, cycle: PayoutCycle, runDate: string) {
  const run = dayNumber(runDate);
  const distance = run - dayNumber(cycle.anchor);
  if (distance < 0 || distance % interval(cycle)) throw new RangeError('run outside payout cycle');
  const cutoffAt = wallTime(dateLabel(run - cycle.cutoffDaysBefore), cycle.cutoffTime, zone);
  const runAt = wallTime(runDate, cycle.runTime, zone);
  if (cutoffAt >= runAt) throw new RangeError('payout cutoff must precede run');
  return { runDate, cutoffAt, runAt };
}

export function nextPayoutWindow(zone: string, cycle: PayoutCycle, eligibleAt: Date) {
  const anchor = dayNumber(cycle.anchor);
  const first = dayNumber(localTimeWithOffset(eligibleAt, zone).slice(0, 10)) + cycle.cutoffDaysBefore;
  const days = interval(cycle);
  const run = anchor + Math.max(0, Math.ceil((first - anchor) / days)) * days;
  const window = payoutWindow(zone, cycle, dateLabel(run));
  return eligibleAt < window.cutoffAt ? window : payoutWindow(zone, cycle, dateLabel(run + days));
}
