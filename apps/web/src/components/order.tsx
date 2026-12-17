'use client';

import { ApiError, chargeAmounts, chargeStatus, formatRemaining, presentOrder, remainingMs, type ApiClient, type NextAction, type Order } from '@sah/contracts';
import { formatInstant, isolate, normalizeDigits } from '@sah/i18n';
import Link from 'next/link';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useApi } from '../lib/api';
import { useLocale } from '../lib/locale';
import { useRead } from '../lib/read';
import { sandboxCards } from '../lib/sandbox-config';
import { Allergens, AuthGate, ErrorBanner, isMaker } from './common';
import { BankVerification, cardConfigurationError, TestCardSetup } from './test-payments';
import { OrderSupport } from './resolution/Cases';
import { MakerNotice } from './resolution/Governance';
import { useWords } from './resolution/copy';
import { BuyerCredit } from './order-money/credit';
import { PayoutHistory } from './order-money/payouts';
import { MoneyRow } from './order-money/shared';

const cardNames = ['checkout.pay_test_card', 'checkout.pay_test_declined', 'bank'] as const;

export function TestCardPicker({ value, onChange }: { value: string; onChange: (ref: string) => void }) {
  const { t, ui } = useLocale();
  return <label className="field">{ui('card')}
    <select value={value} onChange={(event) => onChange(event.target.value)}>
      {sandboxCards.map((ref, index) => <option key={ref} value={ref}>{index === 2 ? ui('bank') : t(cardNames[index])}</option>)}
    </select>
  </label>;
}

export function cardLabel(ref: string | undefined, t: ReturnType<typeof useLocale>['t'], ui: ReturnType<typeof useLocale>['ui'], real = false) {
  if (real) return ref ? ui('cardReference', { reference: isolate(ref) }) : ui('unknown');
  if (ref === 'pm_fake_visa') return ui('cardEnding');
  if (ref === 'pm_fake_declined') return t('checkout.pay_test_declined');
  if (ref === 'pm_fake_bank') return ui('bank');
  return ref ? isolate(ref) : ui('unknown');
}

function Countdown({ untilIso, labelKey, serverNow, fetchedAt, zone }: {
  untilIso: string; labelKey: string; serverNow: string; fetchedAt: number; zone: string;
}) {
  const { locale, t } = useLocale();
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  const absolute = formatInstant(locale, untilIso, zone);
  return <div className="countdown">
    <span>{t(labelKey)}</span>
    <bdi role="timer" aria-live="off" className="timer">{formatRemaining(remainingMs(untilIso, serverNow, fetchedAt, now))}</bdi>
    <time dateTime={untilIso} data-testid="countdown-absolute">{t('countdown.ends_at', { time: absolute })}</time>
  </div>;
}

// Presentation only. Older responses may still contain a buyer's tender allocation.
// Compare gross returns to the gross sale for makers, including canceled orders.
function makerReceipt(order: Order): Order {
  return { ...order, payment: {
    attempts: order.payment.attempts.map(attempt => ({ ...attempt, amountMinor: order.totals.totalMinor })),
    refunds: order.payment.refunds.map(({ amountMinor, status, reason, settledAt }) => ({ amountMinor, status, reason, settledAt })),
  } };
}

function makerProjection(order: Order) {
  return order.totals.makerPayableMinor != null || order.totals.commissionMinor != null;
}

// Before dispatch the customer is owed the delivery fee. The card may reach
// zero before that obligation settles or still have a balance afterwards.
function deliveryReturn(order: Order) {
  if (order.status !== 'canceled' || order.method !== 'delivery' ||
      order.cancelReason !== 'customer_delivery_cancel_before_dispatch' || !order.totals.deliveryMinor) return null;
  const { hasCapture, settledRefundMinor } = chargeAmounts(order);
  if (!hasCapture || settledRefundMinor >= order.totals.totalMinor) return null;
  const pending = settledRefundMinor < order.totals.deliveryMinor ||
    order.payment.refunds.some(refund => refund.status !== 'settled');
  return { pending, remainingMinor: order.totals.totalMinor - settledRefundMinor };
}

function DeliveryBalance({ order }: { order: Order }) {
  const { say } = useWords();
  const balance = deliveryReturn(order);
  if (!balance) return null;
  return <div>
    <p>{balance.pending ? say('Delivery refund pending', 'استرداد رسوم التوصيل قيد الانتظار') :
      say('Delivery fee refunded. Products and their service fee are retained.',
        'أُعيدت رسوم التوصيل. تُحتفظ بقيمة المنتجات ورسوم خدمتها.')}</p>
    <MoneyRow label={balance.pending ? say('Amount after settled refunds', 'المبلغ بعد الاستردادات المكتملة') :
      say('Amount retained', 'المبلغ المحتفظ به')} amount={balance.remainingMinor} currency={order.currency}/>
  </div>;
}

function MakerPaymentStatus({ order }: { order: Order }) {
  const { say } = useWords();
  const { t } = useLocale();
  const { key } = chargeStatus(order);
  if (key === 'charge.charged') return <p>{say('Payment received', 'تم استلام الدفع')}</p>;
  if (key === 'charge.refunded') return <p>{t('order.detail.cancel_refunded')}</p>;
  return <p>{t(key)}</p>;
}

// The shared order-list row can outlive an account switch. Recheck its audience on each render.
export function OrderCharge({ order }: { order: Order }) {
  const api = useApi();
  if (!api.person || api.restoring) return null;
  return <div>
    <DeliveryBalance order={order}/>
    {isMaker(api) || makerProjection(order) ? <MakerPaymentStatus order={makerReceipt(order)}/> : <ReceiptCharge order={order}/>}
  </div>;
}

function ReceiptCharge({ order }: { order: Order }) {
  const { t, money } = useLocale();
  const { say } = useWords();
  const charge = chargeStatus(order);
  const { capturedMinor, settledRefundMinor, hasCapture } = chargeAmounts(order);
  if (hasCapture && (capturedMinor < order.totals.totalMinor || order.payment.refunds.some(item => item.cardMinor !== undefined))) {
    const cardReturned = order.payment.refunds.reduce((sum, item) =>
      sum + (item.status === 'settled' ? item.cardMinor ?? item.amountMinor : 0), 0);
    return <div>
      <MoneyRow label={say('Original card charge', 'المبلغ الأصلي على البطاقة')} amount={capturedMinor} currency={order.currency}/>
      <MoneyRow label={say('Net card charge', 'صافي المبلغ على البطاقة')} amount={capturedMinor - cardReturned} currency={order.currency}/>
    </div>;
  }
  const showCapture = capturedMinor > 0 && settledRefundMinor > 0;
  const label = showCapture && charge.key === 'charge.charged' ? 'charge.net' : charge.key;
  return <div>
    {showCapture && <p>{t('charge.captured', { amount: money(capturedMinor, order.currency) })}</p>}
    <p>{t(label, charge.amountMinor === null ? undefined : { amount: money(charge.amountMinor, order.currency) })}</p>
  </div>;
}

export function OrderPanel({ order, viewer, onAction, busy, code, fetchedAt = Date.now(), zone = 'America/New_York', real = false, buyerPayments = false }: {
  order: Order; viewer: 'customer' | 'maker'; onAction: (action: NextAction) => void;
  busy?: boolean; code?: string | null; fetchedAt?: number; zone?: string; real?: boolean; buyerPayments?: boolean;
}) {
  const { t, ui, money } = useLocale();
  const { say } = useWords();
  const maker = viewer === 'maker' || makerProjection(order);
  const receipt = maker ? makerReceipt(order) : order;
  const presented = presentOrder(receipt, viewer);
  const delivery = deliveryReturn(receipt);
  // Mixed refunds are gross, while the legacy cancellation presenter compares them to the card capture.
  const mixedOutstanding = presented.detailKey === 'order.detail.cancel_refunded' &&
    receipt.payment.refunds.some(item => item.creditMinor !== undefined) &&
    chargeAmounts(receipt).settledRefundMinor < receipt.totals.totalMinor;
  const detailKey = delivery ? delivery.pending ? 'order.detail.cancel_refund_pending' : 'order.detail.cancel_payment_captured'
    : mixedOutstanding ? 'order.detail.cancel_refund_pending' : presented.detailKey;
  const titleKey = delivery ? delivery.pending ? 'order.title.cancel_requested' : 'order.title.canceled' : presented.titleKey;
  const details = t(detailKey);
  const actions = maker && viewer === 'customer' ? [] : real ? presented.actions.filter((action) =>
    realOrderActions.has(action) || (buyerPayments && viewer === 'customer' && buyerPaymentActions.has(action))) : presented.actions;
  return <article className="panel order-panel">
    <p className="eyebrow">{order.maker.publicName} · {order.maker.locality}</p>
    <div role="status" aria-live="polite" aria-atomic="true">
      <h1>{t(titleKey)}</h1>
      <p>{details === detailKey ? t('order.cancel_reason.unknown') : details}</p>
    </div>
    {presented.countdown && <Countdown {...presented.countdown} serverNow={order.serverNow} fetchedAt={fetchedAt} zone={zone} />}
    {code && <div className="notice handoff"><span>{t('handoff.code_label')}</span><strong>{isolate(code)}</strong></div>}
    {order.pickup?.instructions && <p dir="auto">{order.pickup.instructions}</p>}
    <div className="actions">{actions.map((action) =>
      <button key={action} className={action === 'cancel' || action === 'maker_cancel' || action === 'decline' ? 'secondary' : undefined}
        disabled={busy} onClick={() => onAction(action)}>{t(`action.${action}`)}</button>)}</div>
    <div className="receipt">
      <h2>{t('receipt.title')}</h2>
      {order.items.map((item) => <div key={item.lineId} className="line">
        <div className="between"><strong>{item.title} × {item.quantity}</strong><span>{money(item.netMinor, order.currency)}</span></div>
        <Allergens declared={item.allergensDeclared} crossContact={item.crossContact} />
      </div>)}
      <div className="between total"><span>{t('checkout.total')}</span><strong>{money(order.totals.totalMinor, order.currency)}</strong></div>
      <DeliveryBalance order={receipt}/>
      {maker && (real || viewer === 'customer') ? <MakerPaymentStatus order={receipt}/> : <ReceiptCharge order={receipt}/>}
      {receipt.payment.refunds.length > 0 && <div><h3>{t('receipt.refunds')}</h3>{receipt.payment.refunds.map((item, index) =>
        <div key={index}>
          <p>{t(`refund.status.${item.status}`)} · {money(item.amountMinor, order.currency)}</p>
          {!maker && item.creditMinor !== undefined && item.cardMinor !== undefined && <>
            <MoneyRow label={say('Card portion', 'حصة البطاقة')} amount={item.cardMinor} currency={order.currency}/>
            <MoneyRow label={say('Credit portion', 'حصة الرصيد')} amount={item.creditMinor} currency={order.currency}/>
          </>}
        </div>)}</div>}
      <p className="muted ref">{ui('order')} {isolate(order.id)}</p>
    </div>
  </article>;
}

// The order view exposes only the supported actions returned for the current actor.
const realOrderActions = new Set<NextAction>([
  'cancel', 'accept', 'decline', 'show_handoff_code', 'enter_handoff_code', 'confirm_handoff', 'maker_cancel',
]);
const buyerPaymentActions = new Set<NextAction>(['retry_payment', 'complete_payment_action']);

async function readScopedOrder(client: ApiClient, id: string, marketId: string, ownedMakerId?: string) {
  const order = await client.order(id);
  if (order.id !== id) throw new ApiError(404, 'order_not_found');
  if (ownedMakerId) {
    if (order.maker.id === ownedMakerId) return order;
    throw new ApiError(404, 'order_not_found');
  }
  if (makerProjection(order)) throw new ApiError(404, 'order_not_found');
  // The current order response omits marketId. Bind a buyer's detail to its own checkout receipt.
  let cursor: string | undefined;
  const cursors = new Set<string>();
  do {
    const page = await client.intents(cursor);
    if (page.intents.some((receipt) => receipt.marketId === marketId && receipt.sessionId === order.sessionId
      && receipt.orders.some((summary) => summary.sellerOrderId === id && summary.makerId === order.maker.id))) return order;
    cursor = page.nextCursor ?? undefined;
    if (cursor && cursors.has(cursor)) break;
    if (cursor) cursors.add(cursor);
  } while (cursor);
  throw new ApiError(404, 'order_not_found');
}

export function OrderPage({ id }: { id: string }) {
  const api = useApi();
  const { person, restoring, marketId, storage } = api;
  const maker = isMaker(api);
  return <AuthGate maker={!restoring && maker}>{person && <ActiveOrder key={JSON.stringify([storage?.scope, marketId, person.personId, id])} id={id} maker={maker} />}</AuthGate>;
}

function ActiveOrder({ id, maker }: { id: string; maker: boolean }) {
  const { client, market, marketId, mode, ownedMaker, isSessionCurrent } = useApi();
  const { t, ui, href, money } = useLocale();
  const real = mode === 'real';
  const ownedMakerId = ownedMaker?.id;
  const load = useCallback(async () => {
    // Start before the request so order and receipt latency spend time from the server's window.
    const requestClock = { wallTime: Date.now(), monotonicTime: performance.now() };
    const order = real ? await readScopedOrder(client, id, marketId, ownedMakerId) : await client.order(id);
    return { order, requestClock };
  }, [client, id, real, marketId, ownedMakerId]);
  const read = useRead(load);
  const order = read.value?.order;
  const latestAttempt = order?.payment.attempts.at(-1);
  const bankIntentRef = latestAttempt?.status === 'action_required' ? latestAttempt.providerRef : null;
  const status = order?.status;
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const [code, setCode] = useState<string | null>(null);
  const [entry, setEntry] = useState('');
  const [card, setCard] = useState<string | undefined>(() => real ? undefined : sandboxCards[0]);
  const [choice, setChoice] = useState<NextAction | null>(null);
  const [reason, setReason] = useState('');
  const [disposition, setDisposition] = useState<'return_to_stock' | 'waste'>('return_to_stock');
  const [waitingForHandoff, setWaitingForHandoff] = useState(false);

  useEffect(() => {
    if (!status || ['completed', 'declined', 'canceled', 'expired'].includes(status)) return;
    const timer = window.setInterval(() => { void read.reload({ background: true }); }, 3500);
    return () => window.clearInterval(timer);
  }, [status, read.reload]);

  async function execute(run: (current: Order) => Promise<void>) {
    if (!order || running.current) return;
    const current = order;
    running.current = true;
    setBusy(true); setError(null); setWaitingForHandoff(false);
    try { await run(current); }
    catch (problem) { setError(problem); }
    finally { await read.reload(); running.current = false; setBusy(false); }
  }

  function action(next: NextAction) {
    if (real && !realOrderActions.has(next) && (maker || !buyerPaymentActions.has(next))) return;
    if (real && next === 'retry_payment') setCard(undefined);
    setChoice(null);
    setError(null);
    if (next === 'retry_payment' || next === 'enter_handoff_code' || next === 'maker_cancel' || next === 'decline' || next === 'complete_payment_action') {
      setEntry(''); setReason(''); setChoice(next); return;
    }
    void execute(async (current) => {
      if (next === 'accept') await client.accept(id, current.version);
      if (next === 'cancel') await client.cancel(id, current.version);
      if (next === 'show_handoff_code') setCode((await client.handoffCode(id)).code);
      if (next === 'confirm_handoff') {
        const confirmation = await client.confirmHandoff(id);
        if (confirmation.status === 'pending_other_party') setWaitingForHandoff(true);
      }
    });
  }

  function confirm() {
    void execute(async (current) => {
      if (choice === 'retry_payment') {
        if (real) {
          if (!isSessionCurrent() || !card || !current.nextActions.includes('retry_payment')) return;
          const configError = cardConfigurationError(card);
          if (configError) throw configError;
          const deadline = current.deadlines.retryDeadlineAt;
          if (!deadline || remainingMs(deadline, current.serverNow, read.value!.requestClock.wallTime, Date.now()) <= 0) {
            throw new ApiError(410, 'retry_window_expired');
          }
        }
        await client.retryPayment(id, card);
      }
      if (choice === 'enter_handoff_code') {
        const clean = normalizeDigits(entry).trim();
        if (!/^\d{6}$/.test(clean)) throw new ApiError(422, 'invalid_code');
        await client.submitCode(id, clean);
      }
      if (choice === 'maker_cancel') await client.makerCancel(id, current.version, reason.trim(), disposition);
      if (choice === 'decline') await client.decline(id, current.version, reason.trim());
      setChoice(null);
    });
  }

  function verify(outcome: 'succeeded' | 'failed') {
    if (real) return;
    void execute(async () => {
      const action = await client.paymentAction(id);
      if (action.provider !== 'fake') throw new ApiError(409, 'no_payment_action');
      await client.completePaymentAction(id);
      await client.dev.approvePaymentAction(id, outcome);
      setChoice(null);
    });
  }

  return <div className="narrow">
    <Link className="back" href={href(maker ? '/maker' : '/orders')}>{maker ? ui('makernav') : t('nav.orders')}</Link>
    <ErrorBanner error={error ?? read.error} />
    {waitingForHandoff && status === 'confirmed' && <p className="notice" role="status">{t('handoff.pending_other')}</p>}
    {!order && read.pending && <p role="status">{ui('loading')}</p>}
    {order && <OrderPanel order={order} viewer={maker ? 'maker' : 'customer'} onAction={action} busy={busy}
      real={real} buyerPayments={!maker} code={status === 'confirmed' ? code : null} fetchedAt={read.value?.requestClock.wallTime} zone={market?.timezone} />}
    {choice && order?.nextActions.includes(choice) && <section className="panel form-panel" aria-label={t(`action.${choice}`)}>
      <h2>{choice === 'maker_cancel' ? t('maker_cancel.title') : t(`action.${choice}`)}</h2>
      {choice === 'retry_payment' && (real ? <>
        {card && <p>{ui('card')}: {cardLabel(card, t, ui, true)}</p>}
        <TestCardSetup disabled={busy} onStart={() => setCard(undefined)} onResult={setCard} />
      </> : <TestCardPicker value={card ?? sandboxCards[0]} onChange={setCard} />)}
      {choice === 'enter_handoff_code' && <label className="field">{t('handoff.enter_code')}
        <input autoComplete="one-time-code" inputMode="numeric" dir="ltr" value={entry} onChange={(event) => setEntry(event.target.value)} />
      </label>}
      {(choice === 'maker_cancel' || choice === 'decline') && <label className="field">{ui('reason')}
        <input required maxLength={300} value={reason} onChange={(event) => setReason(event.target.value)} />
      </label>}
      {choice === 'maker_cancel' && <>
        <p>{t('maker_cancel.explain', { amount: money(order.totals.totalMinor, order.currency) })}</p>
        <fieldset><legend>{ui('reasonStock')}</legend>
          <label><input type="radio" name="disposition" checked={disposition === 'return_to_stock'} onChange={() => setDisposition('return_to_stock')} /> {t('maker_cancel.return_to_stock')}</label>
          <label><input type="radio" name="disposition" checked={disposition === 'waste'} onChange={() => setDisposition('waste')} /> {t('maker_cancel.waste')}</label>
        </fieldset>
      </>}
      <div className="actions">
        {choice === 'complete_payment_action' ? real ? <BankVerification orderId={id}
          key={JSON.stringify([latestAttempt?.attemptNo, bankIntentRef, order.deadlines.retryDeadlineAt])}
          intentRef={bankIntentRef}
          until={order.deadlines.retryDeadlineAt} serverNow={order.serverNow} requestClock={read.value!.requestClock}
          onDone={async () => { setChoice(null); await read.reload(); }} /> : <>
          <button disabled={busy} onClick={() => verify('succeeded')}>{t('payment.approve_test_verification')}</button>
          <button disabled={busy} className="secondary" onClick={() => verify('failed')}>{t('payment.reject_test_verification')}</button>
        </> : <button disabled={busy || (real && choice === 'retry_payment' && !card)
          || ((choice === 'maker_cancel' || choice === 'decline') && !reason.trim())} onClick={confirm}>
          {choice === 'maker_cancel' ? t('maker_cancel.confirm') : choice === 'decline' ? ui('declineConfirm')
            : choice === 'enter_handoff_code' ? t('handoff.submit') : t('action.retry_payment')}</button>}
        <button className="secondary" disabled={busy} onClick={() => setChoice(null)}>{ui('close')}</button>
      </div>
    </section>}
    {real && !maker && order && !read.error && <BuyerCredit order={order} busy={busy} onRefresh={() => void read.reload()}/>}
    {real && order && <OrderSupport order={order} viewer={maker ? 'maker' : 'customer'}
      onRefresh={() => void read.reload()}/>}
  </div>;
}

export function MakerQueuePage() {
  const { person } = useApi();
  return <AuthGate maker>{person && <MakerQueue key={person.personId} />}</AuthGate>;
}

function MakerQueue() {
  const { client, mode } = useApi();
  const { t, ui, href, money } = useLocale();
  const load = useCallback(() => client.makerQueue(), [client]);
  const read = useRead(load);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    const timer = window.setInterval(() => { void read.reload({ background: true }); }, 5000);
    return () => window.clearInterval(timer);
  }, [read.reload]);
  async function advance() {
    if (mode === 'real') return;
    setBusy(true); setError(null);
    try { await client.dev.advanceClock(300_000); await read.reload(); }
    catch (problem) { setError(problem); }
    finally { setBusy(false); }
  }
  return <>
    <div className="page-heading between"><div><p className="eyebrow">{ui('makernav')}</p><h1>{t('nav.queue')}</h1></div>
      <Link className="button secondary" href={href('/maker/statement')}>{t('statement.title')}</Link></div>
    {mode === 'real' && <MakerNotice/>}
    <ErrorBanner error={error ?? read.error} />
    {!read.value && read.pending && <p role="status">{ui('loading')}</p>}
    {read.value && !read.value.orders.length && <p className="empty">{ui('queueEmpty')}</p>}
    <div className="stack">{read.value?.orders.map((order) => <article className="panel queue-item between" key={order.id}>
      <div><p className="eyebrow">{t(presentOrder(order, 'maker').titleKey)}</p>
        <h2><Link href={href(`/orders/${order.id}`)}>{order.items.map((item) => item.title).join(', ')}</Link></h2>
        <p className="muted">{isolate(order.id)}</p><DeliveryBalance order={order}/></div>
      <strong>{money(order.totals.totalMinor, order.currency)}</strong>
    </article>)}</div>
    {mode === 'real' ? <button className="secondary" onClick={() => void read.reload()}>{ui('refresh')}</button>
      : <details className="panel form-panel"><summary>{ui('testControls')}</summary>
        <div className="actions"><button className="secondary" onClick={() => void advance()} disabled={busy}>{ui('forceRelease')}</button>
          <button className="secondary" onClick={() => void read.reload()}>{ui('refresh')}</button></div>
      </details>}
  </>;
}

export function StatementPage() {
  const { person, storage, marketId, ownedMaker } = useApi();
  const key = JSON.stringify([storage?.scope, marketId, person?.personId, ownedMaker?.id]);
  return <AuthGate maker>{person && <MakerStatement key={key} />}</AuthGate>;
}

function MakerStatement() {
  const { client, market } = useApi();
  const { t, ui, href, money, time } = useLocale();
  const load = useCallback(() => client.statement(), [client]);
  const read = useRead(load);
  const statement = read.value;
  return <>
    <div className="page-heading"><p className="eyebrow">{ui('makernav')}</p><h1>{t('statement.title')}</h1></div>
    <ErrorBanner error={read.error} />
    {read.pending && <p role="status">{ui('loading')}</p>}
    {statement && <>
      <div className="statement-grid">
        <div className="panel"><p>{t('statement.pending')}</p><strong>{money(statement.totals.pendingMinor, statement.currency)}</strong></div>
        <div className="panel"><p>{t('statement.earned')}</p><strong>{money(statement.totals.earnedMinor, statement.currency)}</strong></div>
        <div className="panel"><p>{t('statement.adjustments')}</p><strong>{money(statement.totals.adjustmentsMinor, statement.currency)}</strong></div>
      </div>
      <PayoutHistory/>
      <div className="stack">{statement.lines.map((line) => <article className="panel" key={line.sellerOrderId}>
        <div className="between"><Link href={href(`/orders/${line.sellerOrderId}`)}>{ui('order')} {isolate(line.sellerOrderId)}</Link>
          <strong>{money(line.payableMinor, statement.currency)}</strong></div>
        <p className="muted">{t(`statement.earning_reason.${line.earningReason}`)} · {t('statement.commission')} {money(line.commissionMinor, statement.currency)}</p>
        {line.eligibleAt && <p>{t('statement.eligible_on', { time: time(line.eligibleAt, market?.timezone) })}</p>}
      </article>)}</div>
    </>}
  </>;
}
