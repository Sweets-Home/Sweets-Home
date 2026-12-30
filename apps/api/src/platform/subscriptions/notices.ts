import type { Tx } from '../../db/pool';
import { lockPayoutScope } from '../../modules/ledger/payouts/inputs';
import { localWithOffset } from '../../modules/markets/subscription-quotes/calendar';
import { coverage } from '../../modules/orders/subscription-entitlements/history';
import { currentGraceReminder, readSubscriptionTransition } from '../../modules/payments/subscriptions';
import { RetryLater } from '../jobs';
import { notifyOnce } from '../notifications';
import { source, type Source } from './events';
import type { Worker } from './index';

type Target = Pick<Source, 'recipient' | 'locale' | 'timezone' | 'currency' | 'invoiceId'>;

function amount(target: Target, minor: number) {
  return new Intl.NumberFormat(target.locale === 'ar' ? 'ar' : 'en', {
    style: 'currency', currency: target.currency, currencyDisplay: 'code',
  }).format(minor / 100);
}

// The delivery job owns retries and the local receipt, never a settlement.
// No external adapter is involved. Suppression writes no notification.
async function send(tx: Tx, worker: Worker, target: Target, key: string, topic: string,
  en: string, ar: string, details: Record<string, unknown> = {}, until?: Date) {
  const now = worker.clock.now();
  if (until && now >= until) return;
  const { locale, recipient } = target;
  const kind = 'subscription.' + topic;
  const id = await notifyOnce(tx, { recipientId: recipient, eventKey: kind + ':' + key, kind, now,
    channel: 'in_app', payload: { ...details, locale, message: locale === 'ar' ? ar : en } });
  await tx.query(`UPDATE notifications SET attempted_at=$2,delivered_at=$2
    WHERE id=$1 AND channel='in_app' AND delivered_at IS NULL`, [id, now]);
  // PostgreSQL may have waited for a lock at either write. Retry through the
  // live delivery checks rather than committing an alert across its deadline.
  if (until && worker.clock.now() >= until) throw new RetryLater('subscription alert outdated');
}

async function payment(tx: Tx, worker: Worker, s: Source) {
  const { rows: [period] } = await tx.query<{ id: string; end: Date; month: number; stopped: boolean }>(`
    SELECT r.id,coalesce(p.closed_at,p.ends_at) AS end,
      (SELECT count(*) FROM subscription_invoices WHERE agreement_id=$2 AND starts_at<=p.starts_at) AS month,
      coalesce((SELECT route='cancel' FROM subscription_consents
        WHERE agreement_id=$2 AND invoice_id IS NULL AND recorded_at<=$4
          AND recorded_at<p.ends_at AND effective_at<=p.ends_at
        ORDER BY version DESC LIMIT 1),false) AS stopped
    FROM subscription_periods p JOIN subscription_results r ON r.id=p.settlement_id
    JOIN subscription_events e ON e.id=$3 AND e.invoice_id=p.invoice_id
    WHERE p.invoice_id=$1 AND r.outcome='settled'
      AND coalesce(e.payload->>'resultId',e.payload->>'settlementId')=r.id::text`,
  [s.invoiceId, s.agreementId, s.eventId, worker.clock.now()]);
  if (!period) throw Error('subscription payment evidence missing');
  const paid = amount(s, s.amount);
  await send(tx, worker, s, period.id, 'payment', 'Premium payment received for ' + paid + '.',
    'تم استلام دفعة بريميوم بقيمة ' + paid + '.', { amountMinor: s.amount, currency: s.currency });
  const now = worker.clock.now();
  if (now < s.starts || now >= period.end) return;
  const local = localWithOffset(period.end, s.timezone);
  if (s.kind === 'first') {
    await send(tx, worker, s, s.invoiceId!, 'activation', 'Premium is active through ' + local + '.',
      'تم تفعيل بريميوم حتى ' + local + '.', { endsLocal: local }, period.end);
  }
  if (period.stopped || +period.end !== +s.ends) return;
  const schedule = s.terms.quote.premium!.schedule;
  const next = schedule[Math.min(period.month, schedule.length - 1)].totalMinor;
  const price = amount(s, next);
  await send(tx, worker, s, s.invoiceId!, 'next_amount', 'If you renew, the next payment is ' + price + ' on ' + local + '.',
    'إذا اخترت التجديد، فالدفعة التالية ' + price + ' بتاريخ ' + local + '.',
    { amountMinor: next, currency: s.currency, dueLocal: local }, period.end);
}

async function funding(tx: Tx, worker: Worker, s: Source) {
  const { rows: [current] } = await tx.query(`SELECT FROM subscription_consents c
    WHERE c.id=$1 AND c.recorded_at<=$2 AND NOT EXISTS (
      SELECT FROM subscription_consents newer WHERE newer.agreement_id=c.agreement_id
        AND newer.version>c.version AND (newer.invoice_id IS NOT DISTINCT FROM c.invoice_id OR newer.route='cancel'))`,
  [s.eventId, worker.clock.now()]);
  if (!current) return;
  const local = localWithOffset(s.effective, s.timezone);
  if (s.reason === 'cancel') {
    return send(tx, worker, s, s.eventId, 'cancellation', 'Future Premium renewals were canceled on ' + local + '.',
      'تم إلغاء التجديدات المستقبلية لبريميوم بتاريخ ' + local + '.', { effectiveLocal: local });
  }
  if (s.reason === 'revoke') {
    return send(tx, worker, s, s.eventId, 'route', 'Automatic payment is off as of ' + local + '.',
      'تم إيقاف الدفع التلقائي اعتبارًا من ' + local + '.', { effectiveLocal: local, route: s.route });
  }
  // The latest consent in each scope still needs a live agreement or an
  // unused invoice instruction. Read both under the maker lock at delivery.
  const state = await readSubscriptionTransition(tx, s.recipient, worker.clock, s.agreementId);
  if (!state.coverageEndsAt || state.status === 'ended') return;
  if (s.invoiceId) {
    if (state.activeInvoice?.invoiceId !== s.invoiceId || state.activeInvoice.route !== s.route ||
        state.canStillSettle !== s.route || worker.clock.now() < s.effective) return;
  } else if (state.futureRoute !== s.route || state.futureEffectiveAt !== s.effective.toISOString()) return;

  // Before issuance coverageEndsAt is the prior due instant. The original
  // 72 elapsed hours still bound a delayed delivery, including sink waits.
  const until = new Date(Date.parse(state.coverageEndsAt) + (state.status === 'awaiting_invoice' ? 72 * 3600_000 : 0));
  const name = s.route === 'earnings' ? ['eligible earnings', 'الأرباح المؤهلة'] : ['website payment', 'الدفع عبر الموقع'];
  const scope = s.invoiceId ? ['This invoice uses ', 'هذه الفاتورة'] : ['Future renewals use ', 'التجديدات القادمة'];
  await send(tx, worker, s, s.eventId, 'route', scope[0] + name[0] + ' from ' + local + '.',
    scope[1] + ' عبر ' + name[1] + ' اعتبارًا من ' + local + '.',
    { effectiveLocal: local, route: s.route }, until);
}

async function expired(tx: Tx, worker: Worker, target: Target, end: Date) {
  const local = localWithOffset(end, target.timezone);
  await send(tx, worker, target, target.invoiceId!, 'expiry', 'Your Premium access ended on ' + local + '.',
    'انتهى اشتراكك في بريميوم بتاريخ ' + local + '.', { endedLocal: local });
}

export async function deliver(tx: Tx, worker: Worker, id: string) {
  const s = await source(tx, worker, id);
  await lockPayoutScope(tx, s);
  switch (s.type) {
    case 'subscription_funding.confirmed': return funding(tx, worker, s);
    case 'subscription.first_settled':
    case 'subscription.website.settled':
    case 'subscription.earnings.settled': return payment(tx, worker, s);
    case 'subscription.granted':
    case 'subscription.grace.closed':
    case 'subscription.grace.fallback': {
      const now = worker.clock.now();
      const spans = await coverage(tx, s.makerId, now);
      if (!spans) throw Error('subscription coverage evidence missing');
      const active = spans.find(span => span.from <= +now && +now < span.to);
      if (s.type !== 'subscription.granted') {
        if (!active && now >= s.effective && (s.reason === 'expired' || s.reason === 'grant_expired')) {
          await expired(tx, worker, s, s.effective);
        }
      } else if (active?.kind === 'grant' && active.evidence.invoice === s.invoiceId) {
        const end = new Date(active.to);
        const local = localWithOffset(end, s.timezone);
        await send(tx, worker, s, s.invoiceId!, 'activation', 'Free Premium access is active until ' + local + '.',
          'تم تفعيل بريميوم مجانًا حتى ' + local + '.', { endsLocal: local }, end);
      }
      return;
    }
    case 'subscription.grace.reminder': {
      const r = await currentGraceReminder(tx, s.eventId, worker.clock, worker.subscriptionWorker.policy, worker.payments.account);
      if (!r) return;
      const short = r.reason === 'shortfall';
      const price = amount(s, r.shortfallMinor);
      const when = r.deadlineLocal;
      return send(tx, worker, s, s.eventId, r.reason,
        (short ? 'Your eligible earnings are short by ' : 'Your website payment is ') + price + '. Pay by ' + when + '.',
        (short ? 'ينقص رصيد أرباحك المؤهلة ' : 'الدفعة المستحقة عبر الموقع ') + price + '. آخر موعد للدفع ' + when + '.',
        { shortfallMinor: r.shortfallMinor, dueMinor: r.dueMinor, currency: s.currency, deadlineLocal: when },
        new Date(r.deadlineAt));
    }
  }
}

// A paid term with no renewal has no new invoice or grace event.
export async function deliverTermEnd(tx: Tx, worker: Worker, id: string) {
  const { rows: [s] } = await tx.query<Target & { makerId: string; marketId: string; end: Date }>(`
    SELECT a.maker_id AS "makerId",a.market_id AS "marketId",a.currency,a.locale,a.timezone,
      a.actor_id AS recipient,i.id AS "invoiceId",i.ends_at AS end
    FROM subscription_invoices i JOIN subscription_periods p ON p.invoice_id=i.id
    JOIN subscription_agreements a ON a.id=i.agreement_id JOIN makers m ON m.id=a.maker_id AND m.person_id=a.actor_id
    WHERE i.id=$1 AND p.closed_at IS NULL AND p.settlement_id IS NOT NULL`, [id]);
  if (!s) return;
  await lockPayoutScope(tx, s);
  const now = worker.clock.now();
  if (now < s.end) return;
  const spans = await coverage(tx, s.makerId, now);
  if (!spans) throw Error('subscription coverage evidence missing');
  if (!spans.some(span => span.to > +s.end && span.from <= +now)) await expired(tx, worker, s, s.end);
}
