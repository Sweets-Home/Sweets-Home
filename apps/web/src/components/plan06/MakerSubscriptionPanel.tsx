'use client';

import { Subscriptions } from '@sah/contracts';
import { useApi } from '../../lib/api';
import { History, LatestInvoice } from './Invoices';
import { Field, Group, Reference, useStatementText } from './statement-text';
import styles from './statement.module.css';

type Statement = Subscriptions.Statement;
type Props = { data: Statement; zone: string };
type StatementRead = {
  statement: Statement | null;
  // Capture the ApiProvider callback when starting the read, even on same-account sign-in.
  isSessionCurrent: () => boolean;
};

export function MakerSubscriptionPanel({ read }: { read: StatementRead }) {
  const { person, ownedMaker, marketId, market, restoring, isSessionCurrent } = useApi();
  const { say, locale, dir } = useStatementText();
  if (restoring || !person || !ownedMaker || !market || read.isSessionCurrent !== isSessionCurrent ||
    !isSessionCurrent() || ownedMaker.personId !== person.personId || ownedMaker.marketId !== marketId ||
    market.id !== marketId || market.currency !== 'USD' || market.currencyExponent !== 2) return null;

  const parsed = Subscriptions.Statement.safeParse(read.statement);
  const data = parsed.success ? parsed.data : null;
  if (!data || data.owner.actorId !== person.personId || data.owner.makerId !== ownedMaker.id ||
    data.owner.marketId !== marketId || data.owner.currency !== market.currency ||
    (data.invoice && data.invoice.timezone !== market.timezone) || !validZone(market.timezone)) {
    return <p role="status" lang={locale} dir={dir}>{say('Statement unavailable.', 'كشف الحساب غير متاح.')}</p>;
  }

  const zone = market.timezone;
  const title = say('Plan and statement', 'الخطة وكشف الحساب');
  return <section className={`panel ${styles.statement}`} lang={locale} dir={dir} aria-label={title}>
    <Plan data={data} zone={zone}/>
    <div className={styles.columns}>
      <div>
        <LatestInvoice data={data}/>
        <History data={data} zone={zone}/>
      </div>
      <div>
        <Renewal data={data} zone={zone}/>
        <Payout data={data} zone={zone}/>
        <AcceptedTerms data={data}/>
      </div>
    </div>
  </section>;
}

// A maker on Basic without an agreement has no invoice zone in the snapshot.
function validZone(zone: string) {
  if (!zone) return false;
  try { new Intl.DateTimeFormat('en', { timeZone: zone }); return true; } catch { return false; }
}

function Plan({ data, zone }: Props) {
  const { say, date, benefit, ui } = useStatementText();
  const { plan, period, benefits } = data;
  return <header className={styles.overview}>
    <div>
      <p className="eyebrow">{ui('demo')} · {say('Maker statement', 'كشف حساب الصانع')} · <bdi>USD</bdi></p>
      <h2>{plan === 'premium' ? say('Premium', 'مميّز') : plan === 'basic'
        ? say('Basic', 'أساسي') : say('Plan under review', 'الخطة قيد المراجعة')}</h2>
      {plan === 'basic' && <p>{say('Free plan', 'خطة مجانية')}</p>}
      <p className="muted">{say('As of', 'حتى')} {date(data.asOf, zone)} · <bdi dir="ltr">{zone}</bdi></p>
    </div>
    {period && <div>
      <dl className={styles.fields}>
        <Field label={period.kind === 'grace' ? say('Grace started', 'بداية المهلة') : say('Covered from', 'بداية التغطية')}>
          {date(period.startsAt, zone)}
        </Field>
        {period.kind !== 'grace' && <Field label={period.kind === 'grant'
          ? say('Grant ends', 'نهاية المنحة') : say('Paid coverage ends', 'نهاية التغطية المدفوعة')}>
          {date(period.endsAt, zone)}
        </Field>}
      </dl>
      {period.kind === 'grace' && <p>{say('Premium continues until the grace deadline shown on the invoice.',
        'تستمر مزايا الخطة المميّزة حتى نهاية المهلة الموضّحة في الفاتورة.')}</p>}
      {period.kind === 'grant' && <p>{say('This grant ends without a charge.', 'تنتهي هذه المنحة بلا رسوم.')}</p>}
      {benefits.length > 0 && <ul className={styles.benefits}>
        {benefits.map(key => <li key={key}>{benefit(key)}</li>)}
      </ul>}
    </div>}
  </header>;
}

function Renewal({ data, zone }: Props) {
  const { say, amount, date, method, ui } = useStatementText();
  const { awaitingInvoice: wait, renewal } = data;
  return <>
    {wait && <Group title={say('Awaiting renewal invoice', 'بانتظار فاتورة التجديد')}>
      <dl className={styles.fields}>
        <Field label={say('Expected amount', 'المبلغ المتوقّع')}>{amount(wait.amountMinor)}</Field>
        <Field label={say('Due', 'الاستحقاق')}>{date(wait.dueAt, zone)}</Field>
        <Field label={say('Grace deadline', 'نهاية المهلة')}>{date(wait.deadlineLocal, zone, true)}</Field>
        <Field label={say('Method', 'الطريقة')}>{method(wait.route)}</Field>
      </dl>
      <p>{wait.canStillSettle === 'earnings'
        ? say('Earnings may still be deducted.', 'قد يُخصم المبلغ من الأرباح.')
        : say('Manual payment only.', 'الدفع اليدوي فقط.')}</p>
    </Group>}
    <Group title={say('Future renewal', 'التجديد المقبل')}>
      {!renewal ? <p>{data.plan === 'review' ? ui('unknown') :
        say('No future renewal scheduled.', 'لا يوجد تجديد مجدول.')}</p> : <>
        {renewal.pendingReconciliation && <p className={styles.warning}>
          {say('Renewal depends on the payment review.', 'يعتمد التجديد على نتيجة مراجعة الدفع.')}
        </p>}
        <dl className={styles.fields}>
          <Field label={say('Renewal amount', 'مبلغ التجديد')}>{amount(renewal.amountMinor)}</Field>
          <Field label={say('Due', 'الاستحقاق')}>{date(renewal.dueAt, zone)}</Field>
          <Field label={say('Method', 'الطريقة')}>{method(renewal.route)}</Field>
          <Field label={say('Choice effective from', 'يسري الاختيار من')}>{date(renewal.effectiveAt, zone)}</Field>
        </dl>
      </>}
    </Group>
  </>;
}

function Payout({ data, zone }: Props) {
  const { say, amount, date } = useStatementText();
  const { payoutCycle, nextPayout: batch, nextCutoffAt, nextRunAt } = data;
  return <Group title={say('Earnings and payouts', 'الأرباح والدفعات')}>
    <dl className={styles.fields}>
      <Field label={say('Available earnings', 'الأرباح المتاحة')}>{amount(data.eligibleMinor)}</Field>
      {payoutCycle && <Field label={say('Payout cycle', 'دورة الدفعات')}>
        {payoutCycle.cadence === 'weekly' ? say('Weekly', 'أسبوعيًا') : say('Every two weeks', 'كل أسبوعين')}
      </Field>}
      {batch && <>
        <Field label={say('Scheduled net payout', 'صافي الدفعة المجدولة')}>{amount(batch.netMinor)}</Field>
        <Field label={say('Batch cutoff', 'موعد إقفال الدفعة')}>{date(batch.cutoffAt, zone)}</Field>
        <Field label={say('Scheduled run', 'موعد الصرف المجدول')}>{date(batch.runAt, zone)}</Field>
        <Field label={say('Batch', 'الدفعة')}><Reference id={batch.batchId}/></Field>
      </>}
      {nextCutoffAt && nextRunAt && (nextCutoffAt !== batch?.cutoffAt || nextRunAt !== batch?.runAt) && <>
        <Field label={say('Next cutoff', 'الإقفال المقبل')}>{date(nextCutoffAt, zone)}</Field>
        <Field label={say('Next run', 'الصرف المقبل')}>{date(nextRunAt, zone)}</Field>
      </>}
    </dl>
    <p className="muted">{batch ? say('Bank arrival is unconfirmed.', 'لم يتأكد وصول الدفعة إلى البنك.')
      : nextRunAt ? say('No scheduled payout shown.', 'لا تظهر دفعة مجدولة.')
        : say('Payout schedule unavailable.', 'جدول الدفعات غير متاح.')}</p>
  </Group>;
}

function AcceptedTerms({ data }: { data: Statement }) {
  const { say, date, amount } = useStatementText();
  const agreement = data.agreement;
  const offer = agreement?.quote.premium;
  if (!agreement || !offer) return null;
  const zone = offer.anchor.timezone;
  const closed = Date.parse(offer.offerClosesAt) <= Date.parse(data.asOf);
  return <details className={styles.disclosure}>
    <summary tabIndex={0}>{say('Accepted terms', 'الشروط المقبولة')}</summary>
    <dl className={styles.fields}>
      <Field label={say('Accepted on', 'تاريخ القبول')}>{date(agreement.acceptedAt, zone)}</Field>
      <Field label={say('Offer', 'العرض')}>{offer.scope === 'maker' ? say('Personal offer', 'عرض خاص')
        : offer.scope === 'market' ? say('Market offer', 'عرض السوق') : say('Standard offer', 'عرض عام')}</Field>
      <Field label={closed ? say('Offer closed', 'انتهى العرض') : say('Offer closes', 'ينتهي العرض')}>
        {date(offer.offerClosesAt, zone)}
      </Field>
    </dl>
    {offer.kind === 'grant' ? <p>{say('Free grant. No automatic payment.', 'منحة مجانية بلا دفع تلقائي.')}</p> : <>
      <p>{say('Original prices only. Check future renewal for the current choice.',
        'هذه الأسعار الأصلية فقط. راجع التجديد المقبل لمعرفة الاختيار الحالي.')}</p>
      <ol className={styles.timeline}>
        {offer.schedule.map(bill => <li key={bill.dueAt}>
          {date(bill.dueLocal, zone, true)} · <strong>{amount(bill.totalMinor)}</strong>
        </li>)}
      </ol>
      <p className="muted">{say('The last price is the regular monthly rate.', 'السعر الأخير هو السعر الشهري العادي.')}</p>
    </>}
  </details>;
}
