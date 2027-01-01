import type { Subscriptions } from '@sah/contracts';
import { Field, Group, Reference, useStatementText } from './statement-text';
import styles from './statement.module.css';

type Statement = Subscriptions.Statement;
type Deduction = Statement['deductions'][number];

function Invoice({ line: i, debit, activeGrace }: {
  line: Subscriptions.InvoiceLine; debit?: Deduction; activeGrace?: boolean;
}) {
  const { say, amount, status, method, date } = useStatementText();
  const at = (iso: string) => date(iso, i.timezone);
  const inGrace = i.status === 'grace';
  const grant = i.kind === 'grant';
  return <>
    <p className={styles.tags}>
      <strong className="badge">{status(i.status)}</strong>
      {i.review && <strong className={styles.warning}>{say('Under review', 'قيد المراجعة')}</strong>}
      {i.collection?.status === 'failed' && <strong className={styles.warning}>{i.collection.route === 'website'
        ? say('Website payment failed', 'تعذّر الدفع عبر الموقع')
        : say('Earnings deduction failed', 'تعذّر الخصم من الأرباح')}</strong>}
    </p>
    {i.status === 'pending' && <p>{say('Payment is unconfirmed. Wait for the result before trying again.',
      'لم يتأكد الدفع بعد. انتظر النتيجة قبل المحاولة مجددًا.')}</p>}
    <dl className={styles.figures}>
      <Field label={say('Amount billed', 'قيمة الفاتورة')}>{amount(i.dueMinor)}</Field>
      <Field label={say('Collected', 'المبلغ المحصّل')}>{amount(i.collectedMinor)}</Field>
      {inGrace && <>
        <Field label={say('Eligible for this invoice', 'المؤهّل لهذه الفاتورة')}>{amount(i.eligibleMinor)}</Field>
        <Field label={say('Shortfall', 'المبلغ الناقص')}>{amount(i.shortfallMinor)}</Field>
      </>}
    </dl>
    <dl className={styles.fields}>
      {i.deadlineLocal && <Field label={activeGrace ? say('Grace deadline', 'نهاية المهلة')
        : say('Original grace deadline', 'نهاية المهلة الأصلية')}>
        {date(i.deadlineLocal, i.timezone, true)}
      </Field>}
      {i.currentRoute && <Field label={say('Funding choice', 'طريقة الدفع المختارة')}>{method(i.currentRoute)}</Field>}
      {i.route === 'website' && <Field label={say('Website payment', 'الدفع عبر الموقع')}>{amount(i.websiteMinor)}</Field>}
      {debit && <>
        <Field label={say('Earnings deduction', 'الخصم من الأرباح')}>{amount(debit.amountMinor)}</Field>
        <Field label={say('Balance after deduction', 'الرصيد بعد الخصم')}>{amount(debit.remainingMinor)}</Field>
        {debit.payoutBatchIds.map(id => <Field key={id} label={say('Linked payout batch', 'دفعة الصرف المرتبطة')}>
          <Reference id={id}/>
        </Field>)}
      </>}
      {i.paidAt && <Field label={say('Paid at', 'وقت الدفع')}>{at(i.paidAt)}</Field>}
      {!grant && <Field label={say('Tax included', 'الضريبة المشمولة')}>{amount(i.taxMinor)}</Field>}
      <Field label={grant ? say('Grant starts', 'بداية المنحة') : say('Billing period starts', 'بداية فترة الفوترة')}>{at(i.startsAt)}</Field>
      <Field label={grant ? say('Scheduled grant end', 'نهاية المنحة المقررة') : say('Billing period ends', 'نهاية فترة الفوترة')}>{at(i.endsAt)}</Field>
      {i.closedAt && <Field label={say('Closed at', 'وقت الإغلاق')}>{at(i.closedAt)}</Field>}
      <Field label={say('Invoice reference', 'مرجع الفاتورة')}><Reference id={i.invoiceId}/></Field>
    </dl>
  </>;
}

export function LatestInvoice({ data }: { data: Statement }) {
  const { say } = useStatementText();
  return <Group title={say('Latest invoice', 'أحدث فاتورة')}>
    {data.invoice ? <Invoice line={data.invoice} activeGrace={data.period?.kind === 'grace'}
        debit={data.deductions.find(d => d.invoiceId === data.invoice?.invoiceId)}/>
      : <p>{say('No invoices yet.', 'لا توجد فواتير بعد.')}</p>}
  </Group>;
}

export function History({ data, zone }: { data: Statement; zone: string }) {
  const { say, date, event } = useStatementText();
  const earlier = data.invoices.filter(i => i.invoiceId !== data.invoice?.invoiceId);
  if (!earlier.length && !data.timeline.length) return null;
  const debits = new Map(data.deductions.map(d => [d.invoiceId, d]));
  return <details className={styles.disclosure}>
    <summary tabIndex={0}>{say('Earlier invoices and activity', 'الفواتير السابقة وسجل النشاط')}</summary>
    {earlier.map(i => <article key={i.invoiceId} className={styles.group}>
      <h3>{i.kind === 'grant' ? say('Grant', 'منحة') : i.kind === 'first'
        ? say('First invoice', 'الفاتورة الأولى') : say('Renewal invoice', 'فاتورة التجديد')}</h3>
      {i.timezone !== zone && <p><bdi dir="ltr">{i.timezone}</bdi></p>}
      <Invoice line={i} debit={debits.get(i.invoiceId)}/>
    </article>)}
    {data.timeline.length > 0 && <>
      <h3>{say('Activity', 'النشاط')}</h3>
      <ol className={styles.timeline}>
        {data.timeline.map((t, n) => <li key={n}>
          <strong>{event(t.status)}</strong> · {date(t.at, zone)}
          {t.invoiceId && <div>{say('Invoice', 'الفاتورة')} <Reference id={t.invoiceId}/></div>}
        </li>)}
      </ol>
    </>}
  </details>;
}
