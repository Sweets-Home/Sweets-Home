'use client';

import { CreditBalance, OrderCredit, type Order } from '@sah/contracts';
import { useCallback, useId, useLayoutEffect, useRef, useState } from 'react';
import { useApi } from '../../lib/api';
import { useLocale } from '../../lib/locale';
import { useRead } from '../../lib/read';
import { useWords } from '../resolution/copy';
import { beginElection, readElection, refused, toCents, verifyElection, verifyReceipt, type Election } from './election';
import { MoneyPanel, MoneyRow, useMoneyScope } from './shared';

type Props = { order: Order; busy: boolean; onRefresh: () => void };

export function BuyerCredit(props: Props) {
  const account = useMoneyScope();
  const { say } = useWords();
  if (!account || props.order.currency !== 'USD' || account.market.currency !== 'USD') return null;
  const { market, person, scope } = account;
  const slot = JSON.stringify(['order-credit-v1', scope, market.id, person.personId, props.order.id, 'USD']);
  return <MoneyPanel key={slot} heading={say('Store credit', 'رصيد المتجر')} button={say('Order credit', 'رصيد الطلب')}>
    <CreditDetails {...props} slot={slot} marketId={market.id} enabled={market.checkoutEnabled}/>
  </MoneyPanel>;
}

type Details = Props & { slot: string; marketId: string; enabled: boolean };

function CreditDetails({ order, busy, onRefresh, slot, marketId, enabled }: Details) {
  const { client, isSessionCurrent } = useApi();
  const { say } = useWords();
  const { ui } = useLocale();
  const { id, version, totals: { totalMinor } } = order;
  const [feedback, setFeedback] = useState<'refused' | 'confirmed' | 'storage' | null>(null);
  const [sending, setSending] = useState(false);
  const [revision, setRevision] = useState(0);
  const locked = useRef(false);
  const active = useRef<typeof client | null>(null);
  useLayoutEffect(() => {
    active.current = client;
    return () => { active.current = null; };
  }, [client]);
  // Refresh on an actual order revision, not every background poll.
  const load = useCallback(async () => {
    const scope = { marketId, currency: 'USD' as const };
    const [balance, selection] = await Promise.all([client.creditBalance(scope), client.orderCredit(id, scope)]);
    const { reservation, orderId, marketId: market } = OrderCredit.parse(selection);
    if (!isSessionCurrent() || market !== marketId || orderId !== id ||
        (reservation && reservation.amountMinor + reservation.cashDueMinor !== totalMinor)) {
      throw new Error('Credit scope mismatch');
    }
    return { balance: CreditBalance.parse(balance), reservation, pending: readElection(slot) };
  }, [client, isSessionCurrent, id, marketId, slot, totalMinor, version, revision]);
  const read = useRead(load);
  const data = !sending && !read.error && !read.pending && isSessionCurrent() ? read.value : null;
  const beforePayment = !order.cancellationRequested && !order.payment.attempts.length;
  const reservable = beforePayment && enabled && ['held', 'maker_pending'].includes(order.status) && order.paymentStatus === 'none';
  const limit = Math.min(data?.balance.availableMinor ?? 0, 2_147_483_647, totalMinor - 1);
  const release = data?.reservation?.status === 'reserved' && beforePayment ? data.reservation : null;
  const canChoose = release || (!data?.reservation && reservable && limit > 0);

  async function submit(amountMinor: number) {
    if (!data || busy || locked.current || !isSessionCurrent() ||
        (!data.pending && (!canChoose || amountMinor < 1 || (release ? amountMinor !== release.amountMinor : amountMinor > limit)))) return;
    locked.current = true;
    setSending(true);
    setFeedback(null);
    const scope = { marketId, currency: 'USD' as const };
    try {
      const item = data.pending ?? beginElection(slot, amountMinor, release?.reservationId);
      verifyElection(slot, item);
      let acknowledged = true;
      try {
        const options = { idempotencyKey: item.key };
        const receipt = item.kind === 'reserve'
          ? await client.reserveCredit(id, { ...scope, tender: 'mixed', amountMinor: item.amountMinor }, options)
          : await client.releaseCredit(id, { ...scope, reservationId: item.reservationId }, options);
        verifyReceipt(receipt, item, totalMinor);
      } catch (error) {
        if (!refused(error)) return;
        acknowledged = false;
      }
      if (active.current !== client || !isSessionCurrent()) return;
      verifyElection(slot, item);
      sessionStorage.removeItem(slot);
      setFeedback(acknowledged ? 'confirmed' : 'refused');
      onRefresh();
    } catch {
      setFeedback('storage');
    } finally {
      // A replay receipt describes an earlier event. Read current state before offering any new change.
      if (active.current === client && isSessionCurrent()) setRevision(previous => previous + 1);
      locked.current = false;
      setSending(false);
    }
  }

  return <>
    <div className="between">
      <span className="muted">{say('Test credit only', 'رصيد تجريبي فقط')}</span>
      <button className="secondary" type="button" disabled={read.pending || sending}
        onClick={() => { setFeedback(null); void read.reload(); }}>{say('Refresh credit', 'تحديث الرصيد')}</button>
    </div>
    {(read.pending || sending) && <p role="status">{ui('loading')}</p>}
    {!!read.error && <p role="alert" className="notice error">{say('Credit is unavailable. Refresh to verify any previous request.',
      'الرصيد غير متاح. حدّث البيانات للتحقق من أي طلب سابق.')}</p>}
    {feedback === 'confirmed' && <p role="status" className="notice">{say('Request confirmed.', 'تم تأكيد الطلب.')}</p>}
    {feedback === 'refused' && <p role="alert" className="notice error">{say('The request was declined. Check your balance and order status.',
      'رُفض الطلب. تحقّق من الرصيد وحالة الطلب.')}</p>}
    {feedback === 'storage' && <p role="alert" className="notice error">{say('Could not verify the saved request. Check browser storage and refresh.',
      'تعذّر التحقق من الطلب المحفوظ. تحقّق من تخزين المتصفح وحدّث البيانات.')}</p>}
    {data && <>
      <div>
        <MoneyRow label={say('Available credit', 'الرصيد المتاح')} amount={data.balance.availableMinor}/>
        <MoneyRow label={say('Reserved across all orders', 'المحجوز لجميع الطلبات')} amount={data.balance.heldMinor}/>
        <MoneyRow label={say('Credit used', 'الرصيد المستخدم')} amount={data.balance.spentMinor}/>
      </div>
      {data.reservation && <Allocation reservation={data.reservation}/>}
      {data.pending ? <Pending item={data.pending} busy={busy || sending} onSubmit={submit}/> :
        canChoose ? <Choice key={read.settled} release={release} maximum={limit} total={totalMinor} busy={busy || sending}
          onSubmit={submit}/> : !data.reservation && <p className="muted">{say(
            'To reserve credit, you need available credit and an open order before payment starts.',
            'لحجز الرصيد، تحتاج إلى رصيد متاح وطلب مفتوح قبل بدء الدفع.')}</p>}
    </>}
  </>;
}

type Reservation = NonNullable<OrderCredit['reservation']>;
type Action = { busy: boolean; onSubmit: (amountMinor: number) => void };

function Allocation({ reservation }: { reservation: Reservation }) {
  const { say } = useWords();
  const status = {
    reserved: say('Credit reserved', 'الرصيد محجوز'),
    applied: say('Credit applied', 'استُخدم الرصيد'),
    partially_restored: say('Partially restored', 'استعادة جزئية'),
    restored: say('Fully restored', 'استعادة كاملة'),
  };
  return <div className="resolution-result">
    <h3>{status[reservation.status]}</h3>
    <MoneyRow label={say('Order credit amount', 'مبلغ الرصيد لهذا الطلب')} amount={reservation.amountMinor}/>
    <MoneyRow label={say('Card portion', 'حصة البطاقة')} amount={reservation.cashDueMinor}/>
    {reservation.restoredMinor > 0 && <MoneyRow label={say('Credit returned', 'الرصيد المُعاد')} amount={reservation.restoredMinor}/>}
    {reservation.status === 'reserved' && <p>{say('Finance must apply this reservation before card payment.',
      'يجب على الفريق المالي تطبيق الحجز قبل الدفع بالبطاقة.')}</p>}
  </div>;
}

function Pending({ item, busy, onSubmit }: Action & { item: Election }) {
  const { say } = useWords();
  return <div className="resolution-result">
    <p role="alert">{say('The last request is unconfirmed. Retry it here before making another change.',
      'لم يتم تأكيد الطلب السابق. أعد المحاولة هنا قبل إجراء تغيير آخر.')}</p>
    <MoneyRow label={item.kind === 'reserve' ? say('Reserve', 'حجز') : say('Release', 'فك الحجز')} amount={item.amountMinor}/>
    <button type="button" disabled={busy} onClick={() => onSubmit(item.amountMinor)}>
      {say('Retry same request', 'إعادة محاولة الطلب نفسه')}
    </button>
  </div>;
}

function Choice({ release, maximum, total, busy, onSubmit }: Action & { release: Reservation | null; maximum: number; total: number }) {
  const { say } = useWords();
  const hint = useId();
  const [value, setValue] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const amount = release?.amountMinor ?? toCents(value);
  const valid = !!release || (amount > 0 && amount <= maximum);
  return <form className="resolution-form" onSubmit={event => {
    event.preventDefault();
    if (!busy && valid && confirmed) onSubmit(amount);
  }}>
    {release ? <MoneyRow label={say('Card total after release', 'المبلغ على البطاقة بعد فك الحجز')} amount={total}/> : <>
      <p>{say('Choose part of the total to reserve. Finance applies the credit separately. Pay the rest by card.',
        'اختر جزءًا من المبلغ للحجز. يطبّق الفريق المالي الرصيد بشكل منفصل وتدفع الباقي بالبطاقة.')}</p>
      <label className="field">{say('Credit amount (USD)', 'مبلغ الرصيد بالدولار')}
        <input inputMode="decimal" autoComplete="off" dir="ltr" maxLength={11} placeholder="0.00" required
          value={value} aria-describedby={hint} aria-invalid={!!value && !valid} disabled={busy}
          onChange={event => { setValue(event.target.value); setConfirmed(false); }}/>
      </label>
      <div id={hint} className="muted"><MoneyRow label={say('Maximum for this order', 'الحد الأقصى لهذا الطلب')} amount={maximum}/>
        {!!value && !valid && <p>{say('Enter a positive amount up to this limit with at most two decimal places.',
          'أدخل مبلغًا موجبًا ضمن الحد الأقصى بمنزلتين عشريتين على الأكثر.')}</p>}
      </div>
      <div aria-live="polite">{valid && <MoneyRow label={say('Card remainder', 'المتبقي على البطاقة')} amount={total - amount}/>}</div>
    </>}
    <label className="resolution-check">
      <input type="checkbox" checked={confirmed} disabled={busy || !valid} required onChange={event => setConfirmed(event.target.checked)}/>
      {release ? say('Release this reservation and use my card for the full amount.', 'فك الحجز واستخدام بطاقتي لدفع المبلغ بالكامل.') :
        say('Reserve this amount for this order.', 'حجز هذا المبلغ لهذا الطلب.')}
    </label>
    <button disabled={busy || !valid || !confirmed} type="submit">
      {release ? say('Release credit', 'فك حجز الرصيد') : say('Reserve credit', 'حجز الرصيد')}
    </button>
  </form>;
}
