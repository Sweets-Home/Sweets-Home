import { localWithOffset } from '../../modules/markets/subscription-quotes/calendar';

export interface Receipt {
  id: string;
  invoiceId: string | null;
  at: Date;
  locale: 'ar' | 'en';
  timezone: string;
  currency: string;
  kind: string;
  localAt: Date | null;
  amount: number | null;
  route: 'cancel' | 'earnings' | 'website' | null;
  month: number;
  schedule: unknown;
  amountMinor: unknown;
  noticeCurrency: unknown;
  noticeRoute: unknown;
  shortfallMinor: unknown;
  dueMinor: unknown;
  deadlineLocal: unknown;
  endsLocal: unknown;
  endedLocal: unknown;
  effectiveLocal: unknown;
  dueLocal: unknown;
}

function cents(n: unknown): n is number {
  return typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
}

// Reconstruct the structured fields from the original agreement and source
// records. Only the shortfall is a delivery-time observation. Never recompute
// it from today's balance or pass through arbitrary notification payloads.
export function noticeDetail(r: Receipt) {
  if (!Number.isFinite(+r.at) || r.timezone.length > 100) return;
  let local: string | null;
  try {
    local = r.localAt ? localWithOffset(r.localAt, r.timezone) : null;
    if (!local) new Intl.DateTimeFormat('en', { timeZone: r.timezone });
  } catch { return; }

  const { kind, currency, amount, route, shortfallMinor } = r;
  switch (kind) {
    case 'subscription.payment':
      if (r.noticeCurrency === currency && cents(amount) && r.amountMinor === amount) {
        return { kind, currency, amountMinor: amount };
      }
      break;
    case 'subscription.activation':
      if (local && r.endsLocal === local && r.at < r.localAt!) return { kind, endsLocal: local };
      break;
    case 'subscription.next_amount': {
      if (!local || r.dueLocal !== local || r.at >= r.localAt! || !Array.isArray(r.schedule)) return;
      const next: unknown = r.schedule[Math.min(r.month, r.schedule.length - 1)]?.totalMinor;
      if (r.noticeCurrency === currency && cents(next) && r.amountMinor === next) {
        return { kind, amountMinor: next, currency, dueLocal: local };
      }
      break;
    }
    case 'subscription.cancellation':
      if (local && r.effectiveLocal === local && route === 'cancel') return { kind, effectiveLocal: local };
      break;
    case 'subscription.route':
      if (local && r.effectiveLocal === local && route && r.noticeRoute === route) {
        return { kind, route, effectiveLocal: local };
      }
      break;
    case 'subscription.expiry':
      if (local && r.endedLocal === local && r.at >= r.localAt!) return { kind, endedLocal: local };
      break;
    case 'subscription.website':
    case 'subscription.shortfall':
      if (local && r.deadlineLocal === local && r.at < r.localAt! && r.noticeCurrency === currency &&
          cents(amount) && r.dueMinor === amount && cents(shortfallMinor) && shortfallMinor <= amount &&
          (kind !== 'subscription.website' || shortfallMinor === amount)) {
        return { kind, currency, dueMinor: amount, shortfallMinor, deadlineLocal: local };
      }
      break;
  }
}
