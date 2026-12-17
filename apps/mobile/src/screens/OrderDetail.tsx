import { deliveryText } from '../delivery-copy';
import { ApiError, chargeAmounts, chargeStatus, presentOrder, type NextAction, type Order } from '@sah/contracts';
import { isolate } from '@sah/i18n';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { ScrollView, StyleSheet, TextInput, View } from 'react-native';
import { useApi } from '../api';
import { AllergenList } from '../components/AllergenList';
import { CardPicker } from '../components/CardPicker';
import { CodeEntry } from '../components/CodeEntry';
import { MakerCancelConfirm } from '../components/MakerCancelConfirm';
import { PaymentVerification, verificationIdentity, type OrderRead } from '../components/PaymentVerification';
import { Action, useMoneyText } from '../components/CheckoutReview';
import { Countdown } from '../components/Countdown';
import { ErrorBanner } from '../components/ErrorBanner';
import { useAnnounce } from '../hooks';
import { useCopy } from '../copy';
import { LocalizedText, useLocale } from '../locale';
import { OrderCredit } from '../order-money/OrderCredit';
import { localMoneyView } from '../order-money/scope';
import { OrderSupport } from '../support/OrderSupport';
import { screenStyles } from './styles';

const terminal = new Set(['completed', 'declined', 'canceled', 'expired']);
const POLL_MS = 3500;
/** Actions that open a step of their own before anything is sent. */
const twoStep = new Set<NextAction>(['retry_payment', 'complete_payment_action', 'decline']);
/** Plain buttons per viewer. Code entry and maker cancel have their own components below the status. */
const buttonActions: Record<'customer' | 'maker', Set<NextAction>> = {
  customer: new Set(['cancel', 'retry_payment', 'complete_payment_action', 'show_handoff_code', 'confirm_handoff']),
  maker: new Set(['accept', 'decline', 'confirm_handoff', 'start_delivery']),
};

type OrderDetailProps = { orderId: string; viewer?: 'customer' | 'maker' };
type OrderChoice = { action: NextAction; retryAttempt?: string; cancelVersion?: number };

function retryIdentity(order: Order): string {
  const attempts = order.payment.attempts;
  const latestNo = Math.max(...attempts.map(({ attemptNo }) => attemptNo));
  const latest = attempts.find(({ attemptNo }) => attemptNo === latestNo);
  return JSON.stringify([latest?.attemptNo, latest?.providerRef]);
}

function choiceAvailable(choice: OrderChoice, order: Order): boolean {
  return order.nextActions.includes(choice.action)
    && (choice.action !== 'cancel' || order.status !== 'confirmed' || order.method !== 'delivery' || choice.cancelVersion === order.version)
    && (choice.action !== 'retry_payment' || choice.retryAttempt === retryIdentity(order));
}

/** One order's status, countdown, receipt and the actions the server currently allows this viewer. */
export function OrderDetail(props: OrderDetailProps) {
  const { scope } = useApi();
  const [view, setView] = useState({ scope, revision: 0 });
  if (view.scope !== scope) setView({ scope, revision: view.revision + 1 });
  return <OrderDetailView key={`${view.revision}:${props.orderId}:${props.viewer ?? 'customer'}`} {...props} />;
}

function OrderDetailView({ orderId, viewer = 'customer' }: OrderDetailProps) {
  const { client, market, isScopeCurrent, paymentClient, mode, session } = useApi();
  const { t, locale } = useLocale();
  const orderLabel = (key: string) => {
    if (order?.method === 'delivery' && order.status === 'confirmed' && !order.dispatchedAt && key === 'order.detail.show_code_at_pickup') return locale === 'ar' ? 'لم يبدأ الطباخ التوصيل بعد.' : 'The maker has not started delivery yet.';
    return deliveryText(order?.method === 'delivery', key, locale, t(key));
  };
  const copy = useCopy();
  const money = useMoneyText();
  const [read, setRead] = useState<OrderRead | null>(null);
  const [loadError, setLoadError] = useState<unknown>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState<string | null>(null);
  const [waitingForHandoff, setWaitingForHandoff] = useState(false);
  const [selected, setSelected] = useState<OrderChoice | null>(null);
  const selectedRef = useRef<OrderChoice | null>(null);
  const [card, setCard] = useState<string | undefined>(undefined);
  const [reason, setReason] = useState('');
  const mounted = useRef(false);
  const latest = useRef<OrderRead | null>(null);
  const requestedRead = useRef(0);
  const appliedRead = useRef(0);
  const isChoiceCurrent = () => selected !== null && selectedRef.current === selected && latest.current !== null
    && choiceAvailable(selected, latest.current.order);
  const setChoice = useCallback((next: OrderChoice | null) => {
    selectedRef.current = next;
    setSelected(next);
    setCard(undefined);
  }, []);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; latest.current = null; };
  }, []);
  const viewCurrent = useCallback(() => mounted.current && isScopeCurrent(), [isScopeCurrent]);

  const load = useCallback(async () => {
    if (!viewCurrent()) return;
    const request = ++requestedRead.current;
    // Count all elapsed time from before the order request against server time.
    const wallTime = Date.now();
    const monotonicTime = performance.now();
    try {
      const order = await client.order(orderId);
      if (!viewCurrent() || request < appliedRead.current) return;
      if (order.id !== orderId) throw new ApiError(404, 'order_not_found');
      appliedRead.current = request;
      const next = { order, wallTime, monotonicTime, fetchedAt: Date.now() };
      latest.current = next;
      const currentChoice = selectedRef.current;
      if (currentChoice?.action === 'retry_payment' && !choiceAvailable(currentChoice, order)) setChoice(null);
      setRead(next);
      setLoadError(null);
    } catch (problem) {
      if (viewCurrent() && request >= appliedRead.current) setLoadError(problem);
    }
  }, [client, orderId, setChoice, viewCurrent]);

  useEffect(() => { void load(); }, [load]);
  const order = read?.order;
  const choice = selected?.action;
  const status = order?.status;
  const pendingRefund = order?.payment.refunds.some(({ status }) => status === 'due' || status === 'processing');
  useEffect(() => {
    if (!status || (terminal.has(status) && !pendingRefund)) return;
    const timer = setInterval(() => { void load(); }, POLL_MS);
    return () => clearInterval(timer);
  }, [status, pendingRefund, load]);

  // Attempts contain the card contribution only. Crediting the other leg
  // against that charge would also mislabel a partially refunded cancellation.
  const split = order?.payment.refunds.some(refund => refund.creditMinor != null);
  const cardOrder = order && split ? {
    ...order, payment: { ...order.payment, refunds: order.payment.refunds.map(({ creditMinor, cardMinor, ...refund }) => ({
      ...refund, amountMinor: cardMinor ?? refund.amountMinor,
    })) },
  } : order;
  const presented = cardOrder ? presentOrder(cardOrder, viewer) : null;
  const amounts = order ? chargeAmounts(order) : null;
  // Before departure the delivery fee is due back. The card balance can reach
  // zero before that fee settles, or still be positive after it settles.
  const deliveryReturn = order?.status === 'canceled' && order.method === 'delivery'
    && order.cancelReason === 'customer_delivery_cancel_before_dispatch'
    && amounts?.hasCapture && amounts.settledRefundMinor < order.totals.totalMinor
    ? {
      pending: amounts.settledRefundMinor < order.totals.deliveryMinor
        || order.payment.refunds.some(refund => refund.status !== 'settled'),
      remainingMinor: order.totals.totalMinor - amounts.settledRefundMinor,
      mixed: amounts.capturedMinor < order.totals.totalMinor,
    } : null;
  const awaitingReturn = deliveryReturn?.pending ?? (order && amounts && split
    && presented?.detailKey === 'order.detail.cancel_refunded' && amounts.settledRefundMinor < order.totals.totalMinor);
  const view = !presented ? null : awaitingReturn ? {
    ...presented, titleKey: 'order.title.cancel_requested', announceKey: 'order.title.cancel_requested',
    detailKey: 'order.detail.cancel_refund_pending', tone: 'waiting' as const,
  } : deliveryReturn ? { ...presented, detailKey: 'order.detail.cancel_payment_captured' } : presented;
  // The same endpoint returns a maker projection when a maker opens a buyer deep link.
  const makerReceipt = viewer === 'maker' || order?.totals.makerPayableMinor != null || order?.totals.commissionMinor != null;
  const buyerMoney = !makerReceipt && order?.currency === 'USD' && market?.currencyExponent === 2
    && localMoneyView(mode, session, market, order.currency);
  useAnnounce(view ? orderLabel(view.titleKey) : null, view?.announceKey ?? null);

  async function execute(task: (current: Order) => Promise<void>) {
    if (!order || busy || !viewCurrent()) return;
    setBusy(true);
    setError(null);
    setWaitingForHandoff(false);
    try {
      await task(order);
    } catch (problem) {
      if (viewCurrent()) setError(problem);
    } finally {
      await load(); // the server's state is always shown after an action, including after a stale-version refusal
      if (viewCurrent()) setBusy(false);
    }
  }

  function act(action: NextAction) {
    setError(null);
    if (action === 'cancel' && order?.method === 'delivery' && order.status === 'confirmed') { setChoice({ action, cancelVersion: order.version }); return; }
    if (twoStep.has(action)) {
      if (!order) return;
      const next = action === 'retry_payment' ? { action, retryAttempt: retryIdentity(order) } : { action };
      if (action === 'retry_payment' && (!latest.current || !choiceAvailable(next, latest.current.order))) return;
      setChoice(next);
      setReason('');
      return;
    }
    setChoice(null);
    void execute(async (current) => {
      if (action === 'cancel') await client.cancel(orderId, current.version);
      if (action === 'start_delivery') await client.startDelivery(orderId, current.version);
      if (action === 'accept') await client.accept(orderId, current.version);
      if (action === 'show_handoff_code') {
        const shown = await client.handoffCode(orderId);
        if (viewCurrent()) setCode(shown.code);
      }
      if (action === 'confirm_handoff') {
        const confirmation = await client.confirmHandoff(orderId);
        if (confirmation.status === 'pending_other_party' && viewCurrent()) setWaitingForHandoff(true);
      }
    });
  }

  function decline() {
    const text = reason.trim();
    if (!text) return;
    void execute(async (current) => {
      await client.decline(orderId, current.version, text);
      if (viewCurrent()) setChoice(null);
    });
  }

  function retry() {
    if (!card || !isChoiceCurrent()) return;
    void execute(async () => {
      const retryClient = paymentClient(() => {
        if (!viewCurrent() || !isChoiceCurrent()) throw new ApiError(409, 'retry_not_available');
      });
      await retryClient.retryPayment(orderId, card);
      if (viewCurrent() && isChoiceCurrent()) setChoice(null);
    });
  }

  const charge = cardOrder ? chargeStatus(cardOrder) : null;
  // Even without a split label, the card amount would reveal the buyer's credit by subtraction.
  const makerPayment = makerReceipt && order && amounts && charge?.amountMinor != null
    ? amounts.settledRefundMinor >= order.totals.totalMinor
      ? (locale === 'ar' ? 'تم رد دفعة المشتري' : 'Customer payment refunded')
      : (locale === 'ar' ? 'تم تحصيل دفعة المشتري' : 'Customer payment captured')
    : null;
  const unpaidMaker = viewer === 'maker' && (order?.status === 'expired' || order?.status === 'declined');
  const detail = unpaidMaker
    ? (locale === 'ar' ? 'لم يُخصم أي مبلغ من المشتري.' : 'The buyer was not charged.')
    : view ? orderLabel(view.detailKey) : '';
  const actions = view?.actions.filter((action) => buttonActions[viewer].has(action)) ?? [];

  return (
    <ScrollView keyboardShouldPersistTaps="handled" style={screenStyles.canvas} contentContainerStyle={screenStyles.page}>
      <ErrorBanner error={error ?? (order ? null : loadError)} />
      {!order && !loadError && <LocalizedText style={screenStyles.body}>{copy('loading')}</LocalizedText>}
      {order && view && charge && (
        <>
          <LocalizedText style={screenStyles.body}>{order.maker.publicName} · {order.maker.locality}</LocalizedText>
          <View accessibilityLiveRegion="polite" style={[styles.status, styles[view.tone]]}>
            <LocalizedText accessibilityRole="header" style={screenStyles.heading}>{orderLabel(view.titleKey)}</LocalizedText>
            <LocalizedText style={screenStyles.body}>{detail === view.detailKey ? t('order.cancel_reason.unknown') : detail}</LocalizedText>
          </View>
          {view.countdown && market && (
            <Countdown untilIso={view.countdown.untilIso} labelKey={view.countdown.labelKey} serverNowIso={order.serverNow} fetchedAtMs={read!.fetchedAt} timeZone={market.timezone} />
          )}
          {waitingForHandoff && status === 'confirmed' && (
            <LocalizedText accessibilityRole="alert" style={styles.notice}>{t('handoff.pending_other')}</LocalizedText>
          )}
          {code && status === 'confirmed' && (
            <View style={styles.code}>
              <LocalizedText style={screenStyles.body}>{orderLabel('handoff.code_label')}</LocalizedText>
              <LocalizedText testID="pickup-code" style={styles.codeValue}>{isolate(code)}</LocalizedText>
            </View>
          )}
          {order.dispatchedAt && <LocalizedText>{locale === 'ar' ? 'بدأ التوصيل في' : 'Delivery started at'} {order.dispatchedAt}</LocalizedText>}
          {order.fulfillment && <LocalizedText style={screenStyles.body}>{locale === 'ar' ? 'التوصيل' : 'Delivery'}: {order.fulfillment.address.line1}, {order.fulfillment.address.line2 ?? ''} {order.fulfillment.address.city}, {order.fulfillment.address.region} {order.fulfillment.address.postalCode} · {order.fulfillment.etaMinutes} {locale === 'ar' ? 'دقيقة تقريبًا بعد المغادرة' : 'minutes estimated after dispatch'}</LocalizedText>}
          {order.pickup?.instructions ? <LocalizedText style={screenStyles.body}>{order.pickup.instructions}</LocalizedText> : null}
          <View style={styles.actions}>
            {actions.map((action) => (
              <Action key={action} label={orderLabel(`action.${action}`)} busy={busy || action === choice} primary={action !== 'cancel' && action !== 'decline'} onPress={() => act(action)} />
            ))}
          </View>
          {choice && selected && choiceAvailable(selected, order) && (
            <View style={styles.panel}>
              <LocalizedText accessibilityRole="header" style={styles.strong}>
                {choice === 'retry_payment' ? t('payment.choose_card') : orderLabel(`action.${choice}`)}
              </LocalizedText>
              {choice === 'cancel' && order.method === 'delivery' && <>
                <LocalizedText>{locale === 'ar' ? 'لن تُرد قيمة المنتجات ورسوم خدمتها. رد رسوم التوصيل:' : 'Products and their service fee will not be refunded. Delivery refund:'} {money(order.dispatchedAt ? 0 : order.totals.deliveryMinor, order.currency)}</LocalizedText>
                <Action label={locale === 'ar' ? 'تأكيد الإلغاء بهذه الشروط' : 'Confirm cancellation with these terms'} busy={busy} onPress={() => {
                  if (!selected || !isChoiceCurrent()) return;
                  void execute(async current => { if (!choiceAvailable(selected, current)) throw new ApiError(409, 'stale_version'); await client.cancel(orderId, selected.cancelVersion!); if (viewCurrent()) setChoice(null); });
                }} primary />
              </>}
              {choice === 'retry_payment' && (
                <>
                  <CardPicker value={card} onChange={(value) => { if (isChoiceCurrent()) setCard(value); }} disabled={busy} isViewCurrent={isChoiceCurrent} />
                  <Action label={copy('retryWithCard')} busy={busy || !card} onPress={retry} primary />
                </>
              )}
              {choice === 'decline' && (
                <>
                  <TextInput accessibilityLabel={copy('reason')} placeholder={copy('reason')} value={reason} onChangeText={setReason} maxLength={300} style={styles.input} />
                  <Action label={copy('declineConfirm')} busy={busy || !reason.trim()} onPress={decline} primary />
                </>
              )}
              {choice === 'complete_payment_action' && read && (
                <PaymentVerification key={verificationIdentity(order)} read={read} latest={() => latest.current}
                  isViewCurrent={() => isChoiceCurrent() && latest.current !== null
                    && verificationIdentity(latest.current.order) === verificationIdentity(order)}
                  onClose={() => setChoice(null)} onDone={async () => { setChoice(null); await load(); }}
                />
              )}
              {choice !== 'complete_payment_action' && <Action label={copy('close')} busy={busy} onPress={() => setChoice(null)} />}
            </View>
          )}
          {viewer === 'maker' && order.nextActions.includes('enter_handoff_code') && <CodeEntry orderId={order.id} delivery={order.method === 'delivery'} onDone={() => void load()} />}
          {viewer === 'maker' && <MakerCancelConfirm order={order} onDone={() => void load()} />}
          {buyerMoney && <OrderCredit order={order} onRefreshOrder={() => void load()} />}
          {mode === 'real' && session && market && <OrderSupport order={order} viewer={viewer} onRefreshOrder={() => void load()} />}
          <View style={styles.panel}>
            <LocalizedText accessibilityRole="header" style={styles.strong}>{t('receipt.title')}</LocalizedText>
            {order.items.map((item) => (
              <View key={item.lineId}>
                <View style={styles.row}>
                  <LocalizedText style={styles.strong}>{item.title} × {item.quantity}</LocalizedText>
                  <LocalizedText style={screenStyles.body}>{money(item.netMinor, order.currency)}</LocalizedText>
                </View>
                <AllergenList declared={item.allergensDeclared} crossContact={item.crossContact} ingredients={item.ingredients} />
              </View>
            ))}
            <View style={styles.row}>
              <LocalizedText style={screenStyles.body}>{t('checkout.service_fee')}</LocalizedText>
              <LocalizedText style={screenStyles.body}>{money(order.totals.serviceFeeMinor, order.currency)}</LocalizedText>
            </View>
            {order.method === 'delivery' && <View style={styles.row}><LocalizedText style={screenStyles.body}>{locale === 'ar' ? 'رسوم التوصيل' : 'Delivery fee'}</LocalizedText><LocalizedText style={screenStyles.body}>{money(order.totals.deliveryMinor, order.currency)}</LocalizedText></View>}
            <View style={styles.row}>
              <LocalizedText style={styles.strong}>{t('checkout.total')}</LocalizedText>
              <LocalizedText style={styles.strong}>{money(order.totals.totalMinor, order.currency)}</LocalizedText>
            </View>
            {viewer === 'maker' && !unpaidMaker && order.totals.makerPayableMinor != null && (
              <View style={styles.row}>
                <LocalizedText style={styles.strong}>{order.status === 'canceled' ? (locale === 'ar' ? 'المبلغ الأصلي للطباخ' : 'Original maker amount') : t('statement.you_receive')}</LocalizedText>
                <LocalizedText style={styles.strong}>{money(order.totals.makerPayableMinor, order.currency)}</LocalizedText>
              </View>
            )}
            {deliveryReturn && (
              <LocalizedText style={styles.strong}>
                {deliveryReturn.pending
                  ? (locale === 'ar' ? 'المبلغ بعد الاستردادات المكتملة' : 'Amount after settled refunds')
                  : (locale === 'ar' ? 'المبلغ المحتفظ به' : 'Amount retained')} · {money(deliveryReturn.remainingMinor, order.currency)}
              </LocalizedText>
            )}
            <LocalizedText testID="order-charge" style={styles.strong}>
              {buyerMoney && (split || deliveryReturn?.mixed) && (locale === 'ar' ? 'البطاقة · ' : 'Card · ')}
              {makerPayment ?? (charge.amountMinor != null ? t(charge.key, { amount: money(charge.amountMinor, order.currency) }) : t(charge.key))}
            </LocalizedText>
            {order.payment.refunds.length > 0 && (
              <>
                <LocalizedText style={styles.strong}>{t('receipt.refunds')}</LocalizedText>
                {order.payment.refunds.map((refund, index) => (
                  <View key={index}>
                    <LocalizedText style={screenStyles.body}>{t(`refund.status.${refund.status}`)} · {money(refund.amountMinor, order.currency)}</LocalizedText>
                    {buyerMoney && refund.creditMinor != null && refund.cardMinor != null && <>
                      <LocalizedText style={styles.muted}>{locale === 'ar' ? 'إلى البطاقة' : 'To card'} · {money(refund.cardMinor, order.currency)}</LocalizedText>
                      <LocalizedText style={styles.muted}>{locale === 'ar' ? 'إلى رصيد المنصة' : 'To platform credit'} · {money(refund.creditMinor, order.currency)}</LocalizedText>
                    </>}
                  </View>
                ))}
              </>
            )}
            <LocalizedText style={styles.muted}>{copy('orderRef')} {isolate(order.id)}</LocalizedText>
          </View>
        </>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  status: { borderWidth: 2, borderRadius: 10, padding: 14, gap: 4, backgroundColor: '#FFFFFF' },
  waiting: { borderColor: '#6B7280' },
  action: { borderColor: '#B45309' },
  success: { borderColor: '#15803D' },
  problem: { borderColor: '#B91C1C' },
  notice: { color: '#542E13', backgroundColor: '#F5EAD5', padding: 12, borderRadius: 8, fontSize: 15 },
  code: { padding: 14, borderRadius: 10, backgroundColor: '#E7F2EC', gap: 4 },
  codeValue: { color: '#15543C', fontSize: 30, fontWeight: '700', letterSpacing: 4 },
  actions: { gap: 10 },
  panel: { padding: 14, borderRadius: 10, borderWidth: 1, borderColor: '#C9D3CC', backgroundColor: '#FFFFFF', gap: 8 },
  row: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
  strong: { color: '#19352B', fontSize: 16, fontWeight: '700' },
  muted: { color: '#4B5D53', fontSize: 13 },
  input: { minHeight: 48, borderWidth: 1, borderColor: '#8A9A90', borderRadius: 8, paddingHorizontal: 12, fontSize: 16, backgroundColor: '#FFFFFF' },
});
