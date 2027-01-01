import type { Subscriptions as S } from '@sah/contracts';
import type { ReactNode } from 'react';
import { useCopy } from './copy';
import styles from './subscription.module.css';

function Facts({ rows }: { rows: [string, ReactNode][] }) {
  return <dl className={styles.facts}>
    {rows.map(([name, value]) => value !== null && <div key={name}><dt>{name}</dt><dd>{value}</dd></div>)}
  </dl>;
}

function Totals({ totals }: { totals: S.Reconciliation['totals'] }) {
  const { amount, say } = useCopy();
  const food = say('Food orders', 'طلبات الطعام');
  const subscription = say('Subscription totals', 'إجماليات الاشتراك');
  return <div className={styles.totals}>
    <section aria-label={food}>
      <h3>{food}</h3>
      <Facts rows={[
        [say('Payable to maker', 'مستحقات الصانع'), amount(totals.foodPayableMinor)],
        [say('Food tax', 'ضريبة الطعام'), amount(totals.foodTaxMinor)],
      ]} />
    </section>
    <section aria-label={subscription}>
      <h3>{subscription}</h3>
      <Facts rows={[
        [say('Website payments', 'مدفوعات الموقع'), amount(totals.websiteMinor)],
        [say('Earnings deducted', 'المخصوم من الأرباح'), amount(totals.earningsDeductedMinor)],
        [say('Subscription revenue', 'إيرادات الاشتراك'), amount(totals.subscriptionRevenueMinor)],
        [say('Subscription tax', 'ضريبة الاشتراك'), amount(totals.subscriptionTaxMinor)],
      ]} />
    </section>
  </div>;
}

type Props = { invoice: S.Reconciliation; stamp: (at: string) => ReactNode };

export function FinanceInvestigation({ invoice: v, stamp }: Props) {
  const { say, label, number, unknown, amount } = useCopy();
  const title = say('Subscription investigation', 'التحقق من الاشتراك');
  const id = (ref: string | null) => ref ? <bdi dir="ltr">{ref}</bdi> : unknown;
  const verification = (verified: boolean) => verified ? say('Verified', 'تم التحقق') : say('Unverified', 'لم يتم التحقق');
  const evidence = say('Evidence', 'الدليل');
  const version = say('Version', 'الإصدار');
  const start = say('Start', 'البداية');
  const end = say('End (exclusive)', 'النهاية (غير مشمولة)');
  return <section className={styles.panel} aria-label={title}>
    <header>
      <div className={styles.byline}>
        <strong>{say('Finance · Read only', 'المالية · للقراءة فقط')}</strong>
        <span>{say('As of', 'حتى')} {stamp(v.asOf)}</span>
      </div>
      <h2>{title}</h2>
      <div className={styles.states}>
        <strong>{label(v.status)}</strong>
        <strong className={v.balanced ? styles.clear : styles.warning}>
          {v.balanced ? say('Balanced', 'متوازن') : say('Out of balance', 'غير متوازن')}
        </strong>
        <strong className={v.review ? styles.warning : styles.clear}>
          {v.review ? say('Review required', 'تلزم المراجعة') : say('No review required', 'لا تلزم المراجعة')}
        </strong>
      </div>
    </header>

    <div>
      <h3>{say('Invoice', 'الفاتورة')} · {label(v.kind)} · {id(v.owner.currency)}</h3>
      <Facts rows={[
        [say('Invoice total', 'إجمالي الفاتورة'), amount(v.dueMinor)],
        [say('Collected', 'المحصّل'), amount(v.collectedMinor)],
        [say('Payment method', 'طريقة الدفع'), v.route ? label(v.route) : say('No settlement', 'لا توجد تسوية')],
      ]} />
      <Facts rows={[
        [start, stamp(v.startsAt)], [end, stamp(v.endsAt)],
        [say('Grace deadline', 'انتهاء المهلة'), v.deadlineAt && stamp(v.deadlineAt)],
        [say('Paid on', 'تاريخ الدفع'), v.paidAt && stamp(v.paidAt)],
        [say('Closed on', 'تاريخ الإغلاق'), v.closedAt && stamp(v.closedAt)],
      ]} />
      <details>
        <summary>{say('Invoice and maker references', 'مراجع الفاتورة والصانع')}</summary>
        <Facts rows={[
          [say('Maker', 'الصانع'), id(v.owner.makerId)], [say('Market', 'السوق'), id(v.owner.marketId)],
          [say('Invoice ID', 'معرّف الفاتورة'), id(v.invoiceId)], [say('Agreement', 'الاتفاقية'), id(v.agreementId)],
          [say('Period', 'الفترة'), id(v.periodId)], [say('Billing time zone', 'منطقة الفوترة الزمنية'), id(v.timezone)],
        ]} />
      </details>
    </div>

    <div>
      <h3>{say('Exceptions', 'الاستثناءات')}</h3>
      {!v.exceptions.length && <p>{say('No open exceptions', 'لا توجد استثناءات مفتوحة')}</p>}
      {v.exceptions.map(f => <article className={styles.finding} key={f.evidenceId + f.reason}>
        <strong>{label(f.reason)}</strong> · <span>{label(f.status)}</span>
        <Facts rows={[
          [say('Opened', 'تاريخ الفتح'), stamp(f.openedAt)], [version, number(f.version)], [evidence, id(f.evidenceId)],
        ]} />
      </article>)}
      {v.investigations.length > 0 && <details>
        <summary>{say('Investigation history', 'سجل التحقق')}</summary>
        {v.investigations.map((r, index) => <article key={index}>
          <strong>{label(r.explanation)}</strong>
          <Facts rows={[
            [say('Recorded', 'تاريخ التسجيل'), stamp(r.at)], [say('Reason', 'السبب'), label(r.reason)],
            [version, number(r.version)], [evidence, id(r.evidenceId)],
          ]} />
        </article>)}
      </details>}
    </div>

    <Totals totals={v.totals} />

    <div>
      <h3>{say('Collection attempts', 'محاولات التحصيل')}</h3>
      {!v.attempts.length && <p>{say('No attempts recorded', 'لا توجد محاولات مسجّلة')}</p>}
      {v.attempts.map(a => <article key={a.attemptId}>
        <strong>{say('Attempt', 'المحاولة')} {number(a.number)} · {label(a.route)}</strong>
        <Facts rows={[
          [say('Outcome', 'النتيجة'), a.outcome ? label(a.outcome) : unknown],
          [say('Verification', 'التحقق'), verification(a.verified)],
          [say('Started', 'تاريخ البدء'), stamp(a.startedAt)],
          [say('Decided', 'تاريخ القرار'), a.decidedAt ? stamp(a.decidedAt) : unknown],
        ]} />
        <details>
          <summary>{say('Evidence for attempt', 'أدلة المحاولة')} {number(a.number)}</summary>
          <Facts rows={[
            [say('Attempt ID', 'معرّف المحاولة'), id(a.attemptId)], [say('Consent', 'الموافقة'), id(a.consentId)],
            [say('Consent version', 'إصدار الموافقة'), a.consentVersion ? number(a.consentVersion) : unknown],
            [say('Result ID', 'معرّف النتيجة'), id(a.resultId)], [evidence, id(a.evidenceId)],
            [say('Journal entry', 'القيد المحاسبي'), id(a.journalId)],
          ]} />
        </details>
      </article>)}
    </div>

    {(v.route === 'earnings' || v.allocations.length > 0) && <div>
      <h3>{say('Earnings allocations', 'تخصيصات الأرباح')}</h3>
      {v.route === 'earnings' && <p>{say('Balance immediately after deduction', 'الرصيد مباشرة بعد الخصم')}
        {' · '}{amount(v.remainingAfterDeductionMinor)}</p>}
      {v.allocations.map((a, index) => <details key={a.allocationId}>
        <summary>{say('Allocation', 'التخصيص')} {number(index + 1)} · {verification(a.verified)}</summary>
        <Facts rows={[
          [say('Allocation ID', 'معرّف التخصيص'), id(a.allocationId)], [say('Order', 'الطلب'), id(a.orderId)],
          [say('Payable', 'المستحق'), id(a.payableId)], [say('Amount allocated', 'المبلغ المخصّص'), amount(a.amountMinor)],
          [say('Offset', 'الإزاحة'), amount(a.offsetMinor)], [say('Payout batch', 'دفعة التحويل'), id(a.batchId)],
          [say('Payout portion', 'حصة التحويل'), amount(a.payoutMinor)],
        ]} />
      </details>)}
    </div>}

    <details>
      <summary>{say('Coverage periods', 'فترات التغطية')}</summary>
      {!v.periods && <p>{unknown}</p>}
      {v.periods?.length === 0 && <p>{say('No coverage recorded', 'لا توجد تغطية مسجّلة')}</p>}
      {v.periods?.map((period, index) => <article key={index}>
        <strong>{period.kind === 'paid' ? say('Paid coverage', 'تغطية مدفوعة') : label(period.kind)}</strong>
        <Facts rows={[
          [start, stamp(period.startsAt)], [end, stamp(period.endsAt)], [say('Proof', 'الإثبات'), id(period.proofId)],
          [say('Closure', 'الإغلاق'), id(period.closureId)],
        ]} />
      </article>)}
    </details>
  </section>;
}
