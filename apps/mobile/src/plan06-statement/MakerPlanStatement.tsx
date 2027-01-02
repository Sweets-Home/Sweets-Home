import type { Subscriptions } from '@sah/contracts';
import { isolate } from '@sah/i18n';
import { useEffect, useRef, useState } from 'react';
import { AccessibilityInfo, View } from 'react-native';
import { LocalizedText as Text } from '../locale';
import { screenStyles } from '../screens/styles';
import { useReadableStatement, type MakerPlanStatementProps } from './readable';
import { Card, Disclosure, Heading, Row, styles, useStatementText } from './text';

export type { MakerPlanStatementProps } from './readable';

type Statement = Subscriptions.Statement;
type Line = Subscriptions.InvoiceLine;

/**
 * Read-only plan statement. The surrounding maker screen owns scrolling and the
 * read. Server-listed actions are never rendered: no payment, consent, link or
 * renewal control exists on this surface.
 */
export function MakerPlanStatement(props: MakerPlanStatementProps) {
  const data = useReadableStatement(props);
  useOutcomeAnnouncement(data?.invoice ?? null, props.session?.scope);
  const key = useSessionKey(props.session?.scope);
  const { text, date } = useStatementText();
  if (!data) return null;
  const zone = props.timezone;
  const debit = (id: string) => data.deductions.find(d => d.invoiceId === id);
  const earlier = data.invoices.filter(i => i.invoiceId !== data.invoice?.invoiceId);
  return <View key={key} style={styles.statement}>
    <Heading>{text('Plan statement', 'كشف الخطة')}</Heading>
    <Text style={styles.muted}>{text('As of', 'حتى')} {date(data.asOf, zone).shown}</Text>
    <Card title={text('Latest invoice', 'أحدث فاتورة')}>
      {data.invoice
        ? <Invoice line={data.invoice} debit={debit(data.invoice.invoiceId)} inGrace={data.period?.kind === 'grace'} />
        : <Text style={screenStyles.body}>{text('No plan invoices.', 'لا توجد فواتير للخطة.')}</Text>}
    </Card>
    {data.invoice && <Renewal data={data} zone={zone} />}
    <Payout data={data} zone={zone} />
    {(earlier.length > 0 || data.timeline.length > 0) &&
      <Disclosure title={text('Earlier invoices and activity', 'الفواتير السابقة والنشاط')}>
        {earlier.map(line => <View key={line.invoiceId} style={styles.entry}>
          <Invoice line={line} debit={debit(line.invoiceId)} />
        </View>)}
        <Activity data={data} zone={zone} />
      </Disclosure>}
    <AcceptedTerms agreement={data.agreement} />
  </View>;
}

function useOutcomeAnnouncement(invoice: Line | null, scope: symbol | undefined) {
  const { text, status } = useStatementText();
  const label = invoice && text('Latest invoice: ', 'أحدث فاتورة: ') + status(invoice.status)
    + (invoice.review ? text('. Under review', '. قيد المراجعة') : '');
  const outcome = invoice && [invoice.invoiceId, invoice.status, invoice.review].join();
  // A refresh clears the statement for a moment. Keep the spoken outcome across
  // that gap so the same result is not repeated.
  const spoken = useRef<{ scope: symbol; outcome: string } | null>(null);
  useEffect(() => {
    if (!scope) { spoken.current = null; return; }
    if (!outcome || !label || (spoken.current?.scope === scope && spoken.current.outcome === outcome)) return;
    spoken.current = { scope, outcome };
    AccessibilityInfo.announceForAccessibility(label);
  }, [scope, outcome, label]);
}

/** Changes with the session, so nothing the previous account opened stays open. */
function useSessionKey(scope: symbol | undefined) {
  const [current, setCurrent] = useState({ scope, key: 0 });
  if (current.scope === scope) return current.key;
  const next = { scope, key: current.key + 1 };
  setCurrent(next);
  return next.key;
}

function Invoice({ line: i, debit, inGrace = false }: {
  line: Line; debit?: Statement['deductions'][number]; inGrace?: boolean;
}) {
  const { text, status, amount, date } = useStatementText();
  const at = (iso: string) => date(iso, i.timezone);
  const grant = i.kind === 'grant';
  return <>
    <Text style={i.status === 'paid' || i.status === 'grant' ? styles.status : styles.warning}>{status(i.status)}</Text>
    {i.review && <Text style={styles.warning}>{text('Under review', 'قيد المراجعة')}</Text>}
    {i.status !== 'failed' && i.collection?.status === 'failed' && <Text style={styles.warning}>
      {text('The last payment attempt failed.', 'تعذّرت آخر محاولة دفع.')}
    </Text>}
    <Row label={text('Amount billed', 'قيمة الفاتورة')} value={amount(i.dueMinor)} />
    {!grant && <Row label={text('Tax included', 'الضريبة المشمولة')} value={amount(i.taxMinor)} />}
    <Row label={text('Collected', 'المبلغ المحصّل')} value={amount(i.collectedMinor)} />
    {i.status === 'grace' && <>
      <Row label={text('Eligible earnings for this invoice', 'الأرباح المؤهلة لهذه الفاتورة')} value={amount(i.eligibleMinor)} />
      <Row label={text('Shortfall', 'المبلغ الناقص')} value={amount(i.shortfallMinor)} />
    </>}
    {i.route === 'website' && <Row label={text('Paid online', 'دُفع عبر الإنترنت')} value={amount(i.websiteMinor)} />}
    {debit && <>
      <Row label={text('Deducted from earnings', 'خُصم من الأرباح')} value={amount(debit.amountMinor)} />
      <Row label={text('Balance after deduction', 'الرصيد بعد الخصم')} value={amount(debit.remainingMinor)} />
    </>}
    {i.paidAt && <Row label={text('Paid on', 'تاريخ الدفع')} value={at(i.paidAt)} />}
    {i.deadlineAt && <Row label={inGrace ? text('Grace deadline', 'نهاية فترة السماح')
      : text('Original grace deadline', 'نهاية فترة السماح الأصلية')} value={at(i.deadlineAt)} />}
    <Row label={text('Period starts', 'بداية الفترة')} value={at(i.startsAt)} />
    <Row label={text('Period ends', 'نهاية الفترة')} value={at(i.endsAt)} />
    {i.closedAt && <Row label={text('Closed on', 'تاريخ الإغلاق')} value={at(i.closedAt)} />}
    <Text selectable style={styles.muted}>{text('Invoice reference', 'مرجع الفاتورة')} {isolate(i.invoiceId)}</Text>
  </>;
}

function Renewal({ data, zone }: { data: Statement; zone: string }) {
  const { text, amount, date, method } = useStatementText();
  const { awaitingInvoice: wait, renewal } = data;
  return <>
    {wait && <Card title={text('Renewal being prepared', 'التجديد قيد الإعداد')}>
      <Row label={text('Expected amount', 'المبلغ المتوقع')} value={amount(wait.amountMinor)} />
      <Row label={text('Due', 'الاستحقاق')} value={date(wait.dueAt, zone)} />
      <Row label={text('Method', 'الطريقة')} value={method(wait.route)} />
      <Row label={text('Grace deadline', 'نهاية فترة السماح')} value={date(wait.deadlineAt, zone)} />
    </Card>}
    <Card title={text('Next renewal', 'التجديد القادم')}>
      {!renewal ? <Text style={screenStyles.body}>{data.plan === 'review' ? text('Not confirmed', 'غير مؤكد')
        : text('No renewal is scheduled.', 'لا يوجد تجديد مجدول.')}</Text> : <>
        {renewal.pendingReconciliation && <Text style={styles.warning}>
          {text('The next renewal depends on a payment review.', 'يعتمد التجديد القادم على مراجعة الدفع.')}
        </Text>}
        <Row label={text('Amount', 'المبلغ')} value={amount(renewal.amountMinor)} />
        <Row label={text('Due', 'الاستحقاق')} value={date(renewal.dueAt, zone)} />
        <Row label={text('Method', 'الطريقة')} value={method(renewal.route)} />
      </>}
    </Card>
  </>;
}

function Payout({ data, zone }: { data: Statement; zone: string }) {
  const { text, amount, date } = useStatementText();
  const { nextPayout: batch, nextRunAt } = data;
  return <Card title={text('Earnings and payouts', 'الأرباح والدفعات')}>
    <Row label={text('Available earnings now', 'الأرباح المتاحة الآن')} value={amount(data.eligibleMinor)} />
    {batch ? <>
      <Row label={text('Next payout', 'الدفعة القادمة')} value={amount(batch.netMinor)} />
      <Row label={text('Payout run', 'موعد الصرف')} value={date(batch.runAt, zone)} />
      <Text style={styles.muted}>{text('Bank arrival is not confirmed.', 'وصول المبلغ إلى البنك غير مؤكد.')}</Text>
    </> : <>
      {nextRunAt && <Row label={text('Next payout run', 'موعد الصرف القادم')} value={date(nextRunAt, zone)} />}
      <Text style={styles.muted}>{nextRunAt ? text('No payout is scheduled for you yet.', 'لا توجد دفعة مجدولة لك بعد.')
        : text('The payout schedule is not available.', 'جدول الدفعات غير متاح.')}</Text>
    </>}
  </Card>;
}

function Activity({ data, zone }: { data: Statement; zone: string }) {
  const { text, event, date } = useStatementText();
  if (!data.timeline.length) return null;
  return <View style={styles.entry}>
    <Heading>{text('Activity', 'النشاط')}</Heading>
    {data.timeline.map((entry, n) => <Row key={n} label={event(entry.status)} value={date(entry.at, zone)} />)}
  </View>;
}

function AcceptedTerms({ agreement }: { agreement: Statement['agreement'] }) {
  const { text, amount, date } = useStatementText();
  const terms = agreement?.quote.premium;
  if (!agreement || !terms) return null;
  const zone = terms.anchor.timezone;
  return <Disclosure title={text('Accepted terms', 'الشروط المقبولة')}>
    <Row label={text('Accepted on', 'تاريخ القبول')} value={date(agreement.acceptedAt, zone)} />
    {terms.kind === 'grant' ? <>
      <Row label={text('Grant ends', 'تنتهي المنحة')} value={date(terms.coverage.endsAt, zone)} />
      <Text style={screenStyles.body}>{text('This grant ends without a charge.', 'تنتهي هذه المنحة بلا رسوم.')}</Text>
    </> : <>
      {terms.schedule.map(bill => <Row key={bill.dueAt} label={date(bill.dueAt, zone).spoken} value={amount(bill.totalMinor)} />)}
      <Text style={styles.muted}>{text('The last price is the regular monthly price.',
        'السعر الأخير هو السعر الشهري العادي.')}</Text>
    </>}
  </Disclosure>;
}
