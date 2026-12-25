'use client';

import { MakerPayouts, type PayoutTarget } from '@sah/contracts';
import Link from 'next/link';
import { useCallback } from 'react';
import { useApi } from '../../lib/api';
import { useLocale } from '../../lib/locale';
import { useRead } from '../../lib/read';
import { useWords } from '../resolution/copy';
import { Instant, Ref } from '../resolution/shared';
import { MoneyPanel, MoneyRow, useMoneyScope } from './shared';

type Line = MakerPayouts['lines'][number];
type Batch = MakerPayouts['batches'][number];
type Code = NonNullable<Line['state' | 'reason' | 'nextAction'] | MakerPayouts['scheduleReason']>;
const terms: Record<Code, [string, string]> = {
  pending: ['Pending', 'قيد الانتظار'],
  held: ['On hold', 'معلّقة'],
  available: ['Eligible earnings', 'أرباح مؤهلة'],
  reversed: ['Reversed', 'أُلغيت المستحقات'],
  scheduled: ['Scheduled', 'مجدولة'],
  sent: ['Sent to processor', 'أُرسلت إلى معالج الدفع'],
  failed: ['Transfer failed', 'تعذّر التحويل'],
  paid: ['Processor confirmed payment', 'أكّد معالج الدفع السداد'],
  below_minimum: ['Below the payout minimum', 'أقل من الحد الأدنى للدفعة'],
  cycle_required: ['A payout schedule is required', 'يلزم تحديد جدول الدفعات'],
  cycle_review: ['Payout schedule under review', 'جدول الدفعات قيد المراجعة'],
  cycle_transition: ['Payout schedule changing', 'جدول الدفعات قيد التغيير'],
  not_earned: ['Earnings pending completion', 'الأرباح بانتظار إتمام الطلب'],
  eligibility_window: ['Waiting period in progress', 'فترة الانتظار جارية'],
  provider_unavailable: ['Processor unavailable', 'معالج الدفع غير متاح'],
  reconciliation: ['Payment reconciliation pending', 'مطابقة المدفوعات معلّقة'],
  destination_unverified: ['Payout destination unverified', 'لم يتم التحقق من وجهة الدفعة'],
  no_proceeds: ['No proceeds to pay out', 'لا توجد مستحقات للصرف'],
  adjustment_review: ['Adjustment under review', 'التسوية قيد المراجعة'],
  order_reversed: ['Order reversed', 'أُلغيت مستحقات الطلب'],
  financial_hold: ['Financial hold', 'حجز مالي'],
  provider_failed: ['Processor reported a failure', 'أبلغ معالج الدفع عن فشل العملية'],
  awaiting_confirmation: ['Waiting for confirmation', 'بانتظار التأكيد'],
  await_eligibility: ['Wait for eligibility', 'انتظر موعد الأهلية'],
  await_run: ['Wait for a payout run', 'انتظر دورة الصرف'],
  review_hold: ['Hold needs review', 'يلزم مراجعة الحجز'],
  finance_review: ['Finance review required', 'مراجعة الفريق المالي مطلوبة'],
  verify_return: ['Verify the balance was returned', 'تحقّق من إعادة الرصيد'],
  verify_destination: ['Verify the payout destination', 'تحقّق من وجهة الدفعة'],
  verify_provider_status: ['Check the processor status', 'تحقّق من حالة العملية لدى المعالج'],
};

export function PayoutHistory() {
  const account = useMoneyScope();
  const { say } = useWords();
  if (!account?.maker || account.maker.personId !== account.person.personId ||
      account.maker.marketId !== account.market.id) return null;
  const { market, maker } = account;
  return <MoneyPanel heading={say('Payout schedule and history', 'جدول الدفعات وسجلها')} button={say('Payouts', 'الدفعات')}>
    <PayoutDetails makerId={maker.id} marketId={market.id} timezone={market.timezone} currency={market.currency}/>
  </MoneyPanel>;
}

function PayoutDetails({ marketId, makerId, timezone, currency }: PayoutTarget & { timezone: string; currency: string }) {
  const { client, isSessionCurrent } = useApi();
  const { ui } = useLocale();
  const { say } = useWords();
  const load = useCallback(async () => {
    const result = MakerPayouts.parse(await client.makerPayouts({ marketId, makerId }));
    if (!isSessionCurrent() || result.marketId !== marketId || result.makerId !== makerId ||
        result.timezone !== timezone || result.currency !== currency) throw new Error('Payout scope mismatch');
    return result;
  }, [client, isSessionCurrent, marketId, makerId, timezone, currency]);
  const read = useRead(load);
  const data = !read.pending && !read.error && isSessionCurrent() ? read.value : null;
  return <>
    <div className="between">
      <span className="muted">{say('Test payouts only', 'دفعات تجريبية فقط')}</span>
      <button className="secondary" type="button" disabled={read.pending}
        onClick={() => void read.reload()}>{say('Refresh payouts', 'تحديث الدفعات')}</button>
    </div>
    {read.pending && <p role="status">{ui('loading')}</p>}
    {!!read.error && <p className="notice error" role="alert">{say('Payouts unavailable. Refresh to verify the latest status.',
      'الدفعات غير متاحة. حدّث البيانات للتحقق من آخر حالة.')}</p>}
    {data && <>
      <div className="resolution-result">
        <MoneyRow label={say('Available for payout', 'المتاح للصرف')} amount={data.availableMinor} currency={currency}/>
        {data.scheduleReason && <p role="status">{say(...terms[data.scheduleReason])}</p>}
        {data.cycle && <Cycle cycle={data.cycle} currency={currency}/>}
        {data.nextRun && <>
          <p>{say('Next cutoff', 'موعد الإقفال التالي')} · <Instant value={data.nextRun.cutoffAt}/></p>
          <p>{say('Next payout run', 'دورة الصرف التالية')} · <Instant value={data.nextRun.runAt}/></p>
        </>}
        {data.nextCycle && <Cycle cycle={data.nextCycle} currency={currency} future/>}
      </div>
      <p className="notice">{say('Bank arrival has not been confirmed.', 'لم يتم تأكيد وصول الدفعة إلى البنك.')}</p>
      <p className="muted">{say('Estimated bank arrival unavailable', 'تاريخ الوصول المتوقع إلى البنك غير متاح')}</p>
      <p className="muted">{say('Actual bank arrival unavailable', 'تاريخ الوصول الفعلي إلى البنك غير متاح')}</p>
      <h3>{say('Order eligibility', 'أهلية الطلبات')}</h3>
      {!data.lines.length && <p className="muted">{say('No earnings yet.', 'لا توجد أرباح حتى الآن.')}</p>}
      {data.lines.map(line => <div className="line" key={line.payableId}>
        <OrderLink id={line.orderId}/>
        <MoneyRow label={say(...terms[line.state])} amount={line.amountMinor} currency={currency}/>
        <NextAction row={line}/>
        {line.eligibleAt && <p>{say('Eligibility date', 'موعد الأهلية')} · <Instant value={line.eligibleAt}/></p>}
        {line.reviewAt && <p>{say('Review due', 'موعد المراجعة')} · <Instant value={line.reviewAt}/></p>}
        {line.batchId && <Ref label={say('Batch', 'المجموعة')} value={line.batchId}/>}
        {line.providerRef && <Ref label={say('Processor reference', 'مرجع المعالج')} value={line.providerRef}/>}
      </div>)}
      {!!data.adjustments.length && <h3>{say('Adjustments', 'التسويات')}</h3>}
      {data.adjustments.map(item => <div key={item.adjustmentId} className="line">
        {item.orderId && <OrderLink id={item.orderId}/>}
        <MoneyRow amount={item.amountMinor} currency={currency} label={item.reason === 'missing_item'
          ? say('Missing item', 'منتج مفقود') : item.reason === 'order_change'
          ? say('Price change', 'تغيير السعر') : item.reason === 'unrecovered_processor_cost'
          ? say('Unrecovered processor cost', 'تكلفة معالجة لم تُسترد') : say('Adjustment', 'تسوية')}/>
        {item.batchId && <Ref label={say('Batch', 'المجموعة')} value={item.batchId}/>}
      </div>)}
      <h3>{say('Payout history', 'سجل الدفعات')}</h3>
      {!data.batches.length && <p className="muted">{say('No payouts yet.', 'لا توجد دفعات حتى الآن.')}</p>}
      {data.batches.map(batch => <BatchHistory key={batch.batchId} batch={batch} currency={currency}/>)}
    </>}
  </>;
}

function Cycle({ cycle, currency, future }: { cycle: NonNullable<MakerPayouts['cycle']>; currency: string; future?: boolean }) {
  const { say } = useWords();
  return <>
    <p>{future ? say('Upcoming schedule', 'الجدول القادم') : say('Current schedule', 'الجدول الحالي')} · {
      cycle.cadence === 'weekly' ? say('Weekly', 'أسبوعيًا') : say('Every two weeks', 'كل أسبوعين')}</p>
    {future && <p>{say('Starts', 'يبدأ')} · <Instant value={cycle.effectiveAt}/></p>}
    <MoneyRow label={say('Payout minimum', 'الحد الأدنى للدفعة')} amount={cycle.minimumMinor} currency={currency}/>
  </>;
}

function OrderLink({ id }: { id: string }) {
  const { ui, href } = useLocale();
  return <Link className="resolution-ref" href={href('/orders/' + id)}>{ui('order')} <bdi dir="ltr">{id}</bdi></Link>;
}

function NextAction({ row }: { row: Line | Batch }) {
  const { say } = useWords();
  return <>
    {row.reason && <p className="muted">{say(...terms[row.reason])}</p>}
    {row.nextAction && <p><strong>{say('Next step', 'الخطوة التالية')}</strong> · <span>{say(...terms[row.nextAction])}</span></p>}
  </>;
}

function BatchHistory({ batch, currency }: { batch: Batch; currency: string }) {
  const { say } = useWords();
  return <article className="resolution-result">
    <MoneyRow label={say(...terms[batch.state])} amount={batch.netMinor} currency={currency}/>
    <Ref label={say('Batch', 'المجموعة')} value={batch.batchId}/>
    <p>{say('Payout run', 'دورة الصرف')} · <Instant value={batch.runAt}/></p>
    <NextAction row={batch}/>
    <details className="resolution-history">
      <summary>{say('Included amounts', 'المبالغ المشمولة')}</summary>
      {batch.items.map(item => <div key={item.payableId ?? item.adjustmentId}>
        <OrderLink id={item.orderId}/>
        <MoneyRow label={item.payableId ? say('Earnings', 'الأرباح') : say('Adjustment', 'تسوية')}
          amount={item.amountMinor} currency={currency}/>
      </div>)}
      {batch.offsetMinor > 0 && <MoneyRow label={say('Deduction', 'خصم')} amount={-batch.offsetMinor} currency={currency}/>}
    </details>
    {!!batch.attempts.length && <div className="resolution-history">
      <h4>{say('Transfer attempts', 'محاولات التحويل')}</h4>
      <ol>{batch.attempts.map(attempt => <li key={attempt.attemptId}>
        <strong>{say(...terms[attempt.status])}</strong>
        <Ref label={say('Processor reference', 'مرجع المعالج')} value={attempt.providerRef}/>
        {attempt.replaces && <Ref label={say('Replacement for', 'بديل للمحاولة')} value={attempt.replaces}/>}
        {attempt.balanceReturned && <p>{say('Balance returned', 'أُعيد الرصيد')}</p>}
      </li>)}</ol>
    </div>}
  </article>;
}
