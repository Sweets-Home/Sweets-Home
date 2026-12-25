'use client';

import type { FinancePayouts } from '@sah/contracts';
import { useLocale } from '../../lib/locale';
import { useWords } from '../resolution/copy';
import { Instant, Ref } from '../resolution/shared';
import { PayoutRunControls } from './run/PayoutRunControls';

const terms = {
  scheduled: ['Scheduled', 'مجدولة'], sent: ['Sent to provider', 'أُرسلت للمزوّد'],
  paid: ['Provider confirmed payment', 'أكّد المزوّد الدفع'], failed: ['Failed', 'فشلت'],
  pending: ['Pending', 'قيد الانتظار'], held: ['On hold', 'معلّقة'], available: ['Available', 'متاحة'],
  reversed: ['Reversed', 'ملغاة'], not_earned: ['Not yet earned', 'غير مستحقة بعد'],
  eligibility_window: ['Waiting for eligibility', 'بانتظار الأهلية'],
  provider_unavailable: ['Funds unavailable', 'الأموال غير متاحة'],
  financial_hold: ['Financial safeguard', 'إجراء حماية مالية'], reconciliation: ['Reconciliation needed', 'تلزم المطابقة'],
  destination_unverified: ['Destination unverified', 'وجهة التحويل غير مؤكدة'],
  no_proceeds: ['No proceeds', 'لا توجد عائدات'], adjustment_review: ['Check adjustments', 'راجع التسويات'],
  order_reversed: ['Order reversed', 'أُلغي الطلب'], provider_failed: ['Provider failure', 'فشل لدى المزوّد'],
  awaiting_confirmation: ['Awaiting confirmation', 'بانتظار التأكيد'],
  await_eligibility: ['Wait for eligibility', 'انتظر الأهلية'], await_run: ['Wait for the run', 'انتظر موعد الدفعة'],
  review_hold: ['Review hold', 'راجع التعليق'], verify_return: ['Verify balance return', 'تحقّق من إعادة الرصيد'],
  verify_destination: ['Verify destination', 'تحقّق من الوجهة'],
  verify_provider_status: ['Check provider status', 'تحقّق من حالة المزوّد'],
  finance_review: ['Finance review required', 'مراجعة المالية مطلوبة'],
  cycle_required: ['Cycle required', 'يلزم تحديد دورة'], cycle_review: ['Check cycle', 'راجع الدورة'],
  cycle_transition: ['Cycle changing', 'الدورة قيد التغيير'], below_minimum: ['Below minimum', 'أقل من الحد الأدنى'],
  weekly: ['Weekly', 'أسبوعية'], fortnightly: ['Every two weeks', 'كل أسبوعين'],
} as const;

export function PayoutReview({ statement: s }: { statement: FinancePayouts }) {
  const { say, label } = useWords();
  const { money, locale } = useLocale();
  const term = (key: keyof typeof terms) => terms[key][locale === 'ar' ? 1 : 0];
  const amount = (minor: number) => money(minor, s.currency);
  const provider = say('Provider reference', 'مرجع المزوّد');
  const payable = say('Payable ID', 'معرّف المستحق');
  return <div className="resolution-detail">
    <Ref label={label('makerId')} value={s.makerId}/>
    <div className="resolution-result">
      <div className="between"><strong>{say('Available for payout', 'المتاح للصرف')}</strong>
        <strong>{amount(s.availableMinor)}</strong></div>
      {s.scheduleReason && <p>{term(s.scheduleReason)}</p>}
      {s.cycle && <p>{term(s.cycle.cadence)} · {say('Minimum', 'الحد الأدنى')} {amount(s.cycle.minimumMinor)}</p>}
      {s.nextRun && <>
        <p>{say('Eligibility cutoff', 'آخر موعد للأهلية')} · <Instant value={s.nextRun.cutoffAt}/></p>
        <p>{say('Next run', 'الدفعة التالية')} · <Instant value={s.nextRun.runAt}/></p>
      </>}
      <p className="muted">{say('Bank arrival unconfirmed', 'لم يتأكد وصول المبلغ إلى البنك')}</p>
      <p className="muted">{say('Estimated bank arrival unavailable', 'تاريخ الوصول المتوقع إلى البنك غير متاح')}</p>
      <p className="muted">{say('Actual bank arrival unavailable', 'تاريخ الوصول الفعلي إلى البنك غير متاح')}</p>
    </div>
    <PayoutRunControls statement={s}/>
    <h3>{say('Order proceeds', 'عائدات الطلبات')} · {s.lines.length}</h3>
    {s.lines.map(line => <details key={line.payableId} className="resolution-history">
      <summary>{term(line.state)} · {amount(line.amountMinor)} · <bdi>{line.orderId.slice(-8)}</bdi></summary>
      <Ref label={label('orderId')} value={line.orderId}/>
      <Ref label={payable} value={line.payableId}/>
      {line.reason && <p>{term(line.reason)}</p>}
      {line.nextAction && <p>{label('actions')} · {term(line.nextAction)}</p>}
      {line.eligibleAt && <p>{say('Eligible from', 'مؤهل من')} · <Instant value={line.eligibleAt}/></p>}
      {line.batchId && <Ref label={label('batch')} value={line.batchId}/>}
      {line.providerRef && <Ref label={provider} value={line.providerRef}/>}
    </details>)}
    {!!s.adjustments.length && <details className="resolution-history">
      <summary>{say('Adjustments', 'التسويات')} · {s.adjustments.length}</summary>
      {s.adjustments.map(a => <div key={a.adjustmentId}>
        <p><bdi>{a.reason === 'order_change' ? say('Price change', 'تغيير السعر') : a.reason}</bdi> · {amount(a.amountMinor)}</p>
        {a.orderId && <Ref label={label('orderId')} value={a.orderId}/>}
      </div>)}
    </details>}
    {!!s.safeguards.length && <h3>{say('Safeguards', 'إجراءات الحماية')}</h3>}
    {s.safeguards.map(h => <details key={h.holdId} className="resolution-history">
      <summary>{h.releasedAt ? say('Hold released', 'رُفع التعليق') : say('Review due', 'موعد المراجعة')}
        {' · '}<Instant value={h.releasedAt ?? h.reviewAt}/></summary>
      <Ref label={say('Hold ID', 'معرّف التعليق')} value={h.holdId}/>
      <Ref label={payable} value={h.payableId}/>
      <p dir="auto">{h.reason}</p>
      <Ref label={label('evidenceRef')} value={h.evidenceRef}/>
      {h.reviewReason && <p dir="auto">{h.reviewReason}</p>}
    </details>)}
    <h3>{say('Payout history', 'سجل المستحقات')} · {s.batches.length}</h3>
    {s.batches.map(batch => <details key={batch.batchId} className="resolution-history">
      <summary>{term(batch.state)} · {amount(batch.netMinor)} · <bdi>{batch.runDate}</bdi></summary>
      <Ref label={label('batch')} value={batch.batchId}/>
      {batch.nextAction && <p>{label('actions')} · {term(batch.nextAction)}</p>}
      {batch.offsetMinor > 0 && <p>{say('Offset', 'المقاصة')} · {amount(batch.offsetMinor)}</p>}
      <ol>{batch.attempts.map(a => <li key={a.attemptId}>
        <strong>{term(a.status)}</strong>
        <Ref label={provider} value={a.providerRef}/>
        {a.returnRef && <Ref label={say('Balance return reference', 'مرجع إعادة الرصيد')} value={a.returnRef}/>}
      </li>)}</ol>
    </details>)}
  </div>;
}
