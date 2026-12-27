import type { resolveSubscriptionOffer } from '../subscription-offers';
import { billingAnchor, billingDue, localWithOffset } from './calendar';

export type Offer = NonNullable<Awaited<ReturnType<typeof resolveSubscriptionOffer>>>;

export interface SandboxQuotePolicy {
  version: string;
  ttlMs: number;
  taxBps: number;
}

/** Synthetic tax only. Whole basis points and positive cents round half up per invoice. */
function price(amountMinor: number, taxBps: number) {
  const taxMinor = Math.floor((amountMinor * taxBps + 5000) / 10000);
  return { amountMinor, taxMinor, totalMinor: amountMinor + taxMinor };
}

export function premiumSchedule(offer: Offer, start: Date, timezone: string, taxBps: number, alreadyPaid: boolean) {
  const t = offer.terms;
  const grant = t.kind === 'grant';
  const anchor = billingAnchor(grant ? new Date(t.grantStartsAt) : start, timezone);
  const months = !grant && !alreadyPaid ? t.introMonths : 0;
  function bill(month: number) {
    const due = billingDue(anchor, month);
    const deadline = new Date(due.getTime() + 72 * 3600_000);
    const amount = t.kind === 'paid' && month < months ? t.introMinor : t.regularMinor;
    return {
      dueAt: due.toISOString(), dueLocal: localWithOffset(due, timezone),
      deadlineAt: month ? deadline.toISOString() : null,
      deadlineLocal: month ? localWithOffset(deadline, timezone) : null,
      ...price(amount, taxBps),
    };
  }

  const schedule = grant ? [] : Array.from({ length: Math.max(1, months) + 1 }, (_, i) => bill(i));
  const full = schedule[Math.max(1, months)] ?? null;
  return {
    kind: t.kind, offerId: offer.offerId, offerRef: offer.offerRef, offerVersion: offer.version, scope: offer.scope,
    offerClosesAt: t.endsAt, qualifiesUntil: t.qualifiesUntil, currency: t.currency, anchor,
    dueNow: price(grant ? 0 : schedule[0].amountMinor, taxBps),
    coverage: { startsAt: anchor.startsAt, endsAt: grant ? t.grantEndsAt : schedule[1].dueAt },
    introEndsAt: months ? schedule[months].dueAt : null,
    nextRenewal: schedule[1] ?? null, firstFullPriceRenewal: full, schedule,
    frequency: grant ? null : 'monthly',
    initialFunding: grant ? null : 'website',
    renewalOptions: grant ? [] : ['website', 'earnings', 'cancel'],
    automaticRenewal: false, withoutOptIn: 'basic',
    cancellation: 'stop_future_renewal_keep_paid_term', routineProration: false,
  };
}
