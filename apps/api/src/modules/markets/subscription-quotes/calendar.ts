import { localTimeWithOffset } from '@sah/domain';
import { err } from '../../../platform/errors';
import { resolveLocalInstant } from '../../inventory/slots';

export interface BillingAnchor {
  timezone: string;
  anchorLocal: string;
  startsAt: string;
}

/** Local value for agreements.anchor_local, plus the original instant for a repeated enrollment hour. */
export function billingAnchor(start: Date, timezone: string): BillingAnchor {
  const startsAt = start.toISOString();
  const local = localTimeWithOffset(start, timezone);
  return { timezone, anchorLocal: local.slice(0, 16) + startsAt.slice(16, -1), startsAt };
}

export function localWithOffset(at: Date, timezone: string) {
  const local = localTimeWithOffset(at, timezone);
  return local.slice(0, 16) + at.toISOString().slice(16, -1) + local.slice(-6);
}

function minuteAt(local: number, zone: string) {
  const result = resolveLocalInstant(zone, new Date(local).toISOString().slice(0, 16));
  if (result.kind === 'ambiguous') return result.candidates[0].instant;
  return result.kind === 'ok' ? result.instant : null;
}

/** A first payment is confirmed moments after its month starts. Anything slower would take paid
 * time from the maker, so it goes to Finance instead. The shared contract uses the same minute. */
export const firstPaymentMs = 60_000;
export function startsWith(start: Date, confirmed: Date) {
  const wait = confirmed.getTime() - start.getTime();
  return wait >= 0 && wait <= firstPaymentMs;
}

/** D3. Month zero is enrollment. Clamp only the target month, without mutating the anchor. */
export function billingDue(anchor: BillingAnchor, months: number): Date {
  if (!Number.isSafeInteger(months) || months < 0) throw err.invalid('invalid_billing_month');
  const start = new Date(anchor.startsAt);
  if (billingAnchor(start, anchor.timezone).anchorLocal !== anchor.anchorLocal) throw err.invalid('invalid_billing_anchor');
  if (months === 0) return start;

  // UTC arithmetic on local calendar fields, never on the actual coverage instant.
  const local = new Date(anchor.anchorLocal + 'Z');
  const originalDay = local.getUTCDate();
  local.setUTCMonth(local.getUTCMonth() + months + 1, 0);
  local.setUTCDate(Math.min(originalDay, local.getUTCDate()));
  if (!Number.isFinite(local.getTime()) || local.getUTCFullYear() > 9999) throw err.invalid('invalid_billing_month');
  const at = minuteAt(local.getTime(), anchor.timezone);
  if (at) return new Date(at.getTime() + local.getUTCSeconds() * 1000 + local.getUTCMilliseconds());

  // Search to the first valid minute, even on half-hour jumps or a skipped day.
  // A skipped 02:37:25.321 resolves to 03:00:00.000, never to 03:37:25.321.
  let low = 0;
  let high = 24 * 60;
  while (high - low > 1) {
    const mid = Math.floor((low + high) / 2);
    if (minuteAt(local.getTime() + mid * 60_000, anchor.timezone)) high = mid;
    else low = mid;
  }
  const first = minuteAt(local.getTime() + high * 60_000, anchor.timezone);
  if (!first) throw err.invalid('invalid_billing_time');
  return first;
}
