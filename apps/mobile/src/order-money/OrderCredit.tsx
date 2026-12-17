import type { CreditScope, Order } from '@sah/contracts';
import { normalizeDigits } from '@sah/i18n';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { TextInput, View } from 'react-native';
import { useApi } from '../api';
import { mobileCheckoutNamespace } from '../checkout-storage';
import { Action, useMoneyText } from '../components/CheckoutReview';
import { useSandboxResource } from '../hooks';
import { LocalizedText, useLocale } from '../locale';
import { Heading, LoadState, styles, useSupportText } from '../support/shared';
import { readRequest, sendRequest } from './credit-request';

type Props = { order: Order; onRefreshOrder: () => void };

function cents(input: string): number {
  const match = /^(\d{1,8})(?:[.٫](\d{1,2}))?$/.exec(normalizeDigits(input.trim()));
  return match ? Number(match[1]) * 100 + Number((match[2] ?? '').padEnd(2, '0')) : 0;
}

export function OrderCredit({ order, onRefreshOrder }: Props) {
  const [open, setOpen] = useState(false);
  const { text } = useSupportText();
  const label = text('Order credit', 'رصيد الطلب');
  if (!open) return <Action label={label} onPress={() => setOpen(true)} />;
  return <View style={styles.card}>
    <Heading>{label}</Heading>
    <CreditDetails order={order} onRefreshOrder={onRefreshOrder} />
  </View>;
}

function CreditDetails({ order, onRefreshOrder }: Props) {
  const { client, mode, customerApp, market, session, isScopeCurrent, paymentClient } = useApi();
  const { text } = useSupportText();
  const { dir, locale } = useLocale();
  const money = useMoneyText();
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [amount, setAmount] = useState('');
  const [outcome, setOutcome] = useState<Awaited<ReturnType<typeof sendRequest>>>();
  const marketId = market?.id;
  const buyer = session?.personId;
  const total = order.totals.totalMinor;
  const refresh = () => setRevision(value => value + 1);

  const load = useCallback(async () => {
    if (!marketId || !buyer) throw new Error('missing_scope');
    const namespace = mobileCheckoutNamespace(mode, process.env.EXPO_PUBLIC_API_URL, customerApp);
    const scope = JSON.stringify(['sah.credit.v1', namespace, buyer, marketId, order.maker.id, order.id, 'USD']);
    const target: CreditScope = { marketId, currency: 'USD' };
    const request = await readRequest(scope, target, total);
    if (!isScopeCurrent()) throw new Error('scope_changed');
    const { reservation } = await client.orderCredit(order.id, target);
    if (!isScopeCurrent() || (reservation && reservation.amountMinor + reservation.cashDueMinor !== total)) {
      throw new Error('credit_order_mismatch');
    }
    const balance = await client.creditBalance(target);
    return { request, reservation, balance, target };
  }, [client, mode, customerApp, marketId, buyer, order.maker.id, order.id, order.version, total, revision, isScopeCurrent]);
  const { data, error } = useSandboxResource(load, null);

  // Do not send after a poll replaces the order version, navigation or a scope change.
  const live = useRef<typeof load | null>(null);
  useLayoutEffect(() => {
    live.current = load;
    return () => { live.current = null; };
  }, [load]);
  if (!data) return <LoadState error={error} retry={refresh} />;
  const { request, reservation, balance, target } = data;
  const { pending } = request;
  const eligible = !order.cancellationRequested && !order.payment.attempts.length;
  const canReserve = eligible && !reservation && market?.checkoutEnabled && order.paymentStatus === 'none' &&
    (order.status === 'held' || order.status === 'maker_pending');
  const canRelease = eligible && reservation?.status === 'reserved' &&
    (order.status === 'held' || order.status === 'maker_pending' || order.status === 'accepted');
  const amountMinor = cents(amount);
  const maximum = Math.min(balance.availableMinor, total - 1, 2_147_483_647);
  const valid = amountMinor > 0 && amountMinor <= maximum;
  const label = text('Credit amount in USD', 'مبلغ الرصيد بالدولار الأمريكي');

  async function submit() {
    const current = () => live.current === load && isScopeCurrent();
    if (busy || !current()) return;
    const proposal = pending ?? (canRelease && reservation
      ? { kind: 'release' as const, body: { ...target, reservationId: reservation.reservationId }, amountMinor: reservation.amountMinor }
      : canReserve && valid ? { kind: 'reserve' as const, body: { ...target, tender: 'mixed' as const, amountMinor }, amountMinor } : null);
    if (!proposal) return;
    setBusy(true);
    const bound = paymentClient(() => { if (!current()) throw new Error('scope_changed'); });
    const result = await sendRequest(request, proposal, order.id, total, current, bound);
    if (live.current && isScopeCurrent()) {
      setBusy(false);
      setOutcome(result);
      setAmount('');
      refresh();
      onRefreshOrder();
    }
  }

  return <>
    <View style={styles.inset} accessibilityLiveRegion="polite">
      <LocalizedText style={styles.bold}>{text('Available credit', 'الرصيد المتاح')} · {money(balance.availableMinor)}</LocalizedText>
      <LocalizedText>{text('Held across orders', 'المحجوز لكل الطلبات')} · {money(balance.heldMinor)}</LocalizedText>
      <LocalizedText>{text('Spent', 'المستخدم')} · {money(balance.spentMinor)}</LocalizedText>
    </View>
    {reservation && <View style={styles.group}>
      <LocalizedText style={styles.bold}>
        {reservation.status === 'reserved' ? text('Credit reserved', 'الرصيد المحجوز') : text('Credit applied', 'الرصيد المستخدم')}
        {' · '}{money(reservation.amountMinor)}
      </LocalizedText>
      <LocalizedText>{text('Card portion', 'حصة البطاقة')} · {money(reservation.cashDueMinor)}</LocalizedText>
      {reservation.restoredMinor > 0 && <LocalizedText>
        {text('Credit restored', 'الرصيد المسترد')} · {money(reservation.restoredMinor)}
      </LocalizedText>}
    </View>}
    {outcome === 'declined' && <LocalizedText accessibilityRole="alert" style={styles.warning}>
      {text('Credit request declined. Review the updated balance and order.', 'رُفض طلب الرصيد. راجع الرصيد والطلب بعد التحديث.')}
    </LocalizedText>}
    {outcome === 'storage' && <LocalizedText accessibilityRole="alert" style={styles.warning}>
      {text('Unable to save the request. Nothing was sent.', 'تعذّر حفظ الطلب. لم يُرسَل شيء.')}
    </LocalizedText>}
    {pending ? <>
      <LocalizedText accessibilityRole="alert" style={styles.warning}>
        {pending.kind === 'reserve' ? text('Reservation unconfirmed', 'الحجز غير مؤكد') : text('Release unconfirmed', 'التحرير غير مؤكد')}
        {' · '}{money(pending.amountMinor)}{'\n'}
        {text('Retrying can complete this request.', 'قد تؤدي إعادة المحاولة إلى إتمام الطلب.')}
      </LocalizedText>
      <Action label={text('Retry same request', 'إعادة إرسال الطلب نفسه')} onPress={() => void submit()} busy={busy} />
    </> : canRelease ? <>
      <LocalizedText style={styles.note}>
        {text('Releasing credit leaves the full amount on the card and can resume payment.',
          'يؤدي تحرير الرصيد إلى تحميل البطاقة المبلغ الكامل وقد يُستأنف الدفع.')} · {money(total)}
      </LocalizedText>
      <Action label={text('Release credit', 'تحرير الرصيد')} onPress={() => void submit()} busy={busy} />
    </> : canReserve && maximum > 0 ? <>
      <LocalizedText style={styles.note}>
        {text('Optional. Reserve up to', 'اختياري. يمكنك حجز ما يصل إلى')} {money(maximum)}.{' '}
        {text('Part must stay on the card. A reservation is a hold until applied.',
          'يجب أن يبقى جزء على البطاقة. يظل الرصيد محجوزًا إلى أن يُستخدم.')}
      </LocalizedText>
      <LocalizedText style={styles.bold}>{label}</LocalizedText>
      <TextInput accessibilityLabel={label} accessibilityLanguage={locale} value={amount} editable={!busy}
        onChangeText={setAmount} keyboardType="decimal-pad" style={[styles.input, { writingDirection: dir }]} />
      {valid && <LocalizedText accessibilityLiveRegion="polite">{text('Remaining on card', 'المتبقي على البطاقة')} · {money(total - amountMinor)}</LocalizedText>}
      {!valid && !!amount && <LocalizedText accessibilityRole="alert" style={styles.warning}>
        {text('Enter a positive amount within the limit, with up to two decimals.', 'أدخل مبلغًا موجبًا ضمن الحد وبمنزلتين عشريتين على الأكثر.')}
      </LocalizedText>}
      <Action primary label={text('Reserve credit', 'حجز الرصيد')} onPress={() => void submit()} busy={!valid || busy} />
    </> : !reservation && <LocalizedText style={styles.note}>
      {text('Credit is unavailable for this order.', 'الرصيد غير متاح لهذا الطلب.')}
    </LocalizedText>}
    <Action label={text('Refresh credit', 'تحديث الرصيد')} busy={busy} onPress={() => { refresh(); onRefreshOrder(); }} />
  </>;
}
