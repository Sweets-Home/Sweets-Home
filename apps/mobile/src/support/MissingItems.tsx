import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  ApiError, MissingItemClaim, MissingItemReceipt, randomId, type Order,
} from '@sah/contracts';
import { isolate, normalizeDigits } from '@sah/i18n';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { View } from 'react-native';
import { useApi } from '../api';
import { mobileCheckoutNamespace } from '../checkout-storage';
import { Action, useMoneyText } from '../components/CheckoutReview';
import { useSandboxResource } from '../hooks';
import { LocalizedText } from '../locale';
import { Choice, Field, Heading, LoadState, styles, useSupportText } from './shared';

type MissingEvent = { scope: string; key: string; claim: MissingItemClaim; receipt?: MissingItemReceipt };
type Snapshot = { raw: string | null; record: MissingEvent | null };
const sending = new Set<string>();

async function read(scope: string, order: Order): Promise<Snapshot> {
  const raw = await AsyncStorage.getItem(scope);
  if (raw === null) return { raw, record: null };
  const value = JSON.parse(raw);
  const claim = MissingItemClaim.parse(value.claim);
  const item = order.items.find(item => item.lineId === claim.lineId);
  const receipt = MissingItemReceipt.optional().parse(value.receipt);
  if (value.scope !== scope || typeof value.key !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value.key) ||
      !item || ('quantity' in claim && claim.quantity >= item.quantity) ||
      (receipt && receipt.allocation?.quantity !== ('quantity' in claim ? claim.quantity : undefined))) {
    throw new Error('invalid_missing_item_record');
  }
  return { raw, record: { scope, key: value.key, claim, receipt } };
}

/** One saved event per order. A new claim requires an explicit review after the previous receipt. */
export function MissingItems({ order, onRefreshOrder }: { order: Order; onRefreshOrder: () => void }) {
  const { client, market, session, mode, customerApp, isScopeCurrent } = useApi();
  const { text } = useSupportText();
  const money = useMoneyText();
  const [revision, setRevision] = useState(0);
  const [itemId, setItem] = useState('');
  const [quantity, setQuantity] = useState('');
  const [review, setReview] = useState(false);
  const [another, setAnother] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<'declined' | 'unknown' | 'changed' | null>(null);
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const current = () => mounted.current && isScopeCurrent();
  const load = useCallback(async () => {
    if (!market || !session) throw new Error('missing_scope');
    const scope = JSON.stringify(['sah.missing.v1', mobileCheckoutNamespace(mode, process.env.EXPO_PUBLIC_API_URL, customerApp),
      market.id, session.personId, order.maker.id, order.id]);
    return { scope, ...await read(scope, order) };
  }, [order, session, market, mode, customerApp, revision]);
  const { data, error } = useSandboxResource(load, null);

  async function send(lineId: string, count: number) {
    if (!data || !current() || sending.has(data.scope)) return;
    const { scope, raw, record } = data;
    sending.add(scope);
    setBusy(true);
    setProblem(null);
    try {
      // Re-read under the process lock. Another open order screen may have sent this event.
      if (await AsyncStorage.getItem(scope) !== raw) {
        if (current()) setProblem('changed');
        return;
      }
      if (!current()) return;
      const pending = record && !record.receipt ? record : {
        scope, key: randomId(), claim: MissingItemClaim.parse(count === item?.quantity
          ? { lineId } : { lineId, quantity: count, eventId: randomId() }),
      };
      if (pending !== record) await AsyncStorage.setItem(scope, JSON.stringify(pending));
      if (!current()) return;
      let receipt: MissingItemReceipt;
      try {
        receipt = await client.confirmMissingItem(order.id, pending.claim, { idempotencyKey: pending.key });
      } catch (error) {
        if (error instanceof ApiError && ['exceeds_remaining_quantity', 'invalid_request'].includes(error.code)) {
          if (raw && record?.receipt) await AsyncStorage.setItem(scope, raw);
          else await AsyncStorage.removeItem(scope);
          if (current()) setProblem('declined');
          return;
        }
        throw error;
      }
      await AsyncStorage.setItem(scope, JSON.stringify({ ...pending, receipt }));
      if (current()) onRefreshOrder();
    } catch {
      if (current()) setProblem('unknown');
    } finally {
      sending.delete(scope);
      if (current()) {
        setAnother(false);
        setReview(false);
        setRevision(n => n + 1);
        setBusy(false);
      }
    }
  }

  if (!data) return <LoadState error={error} retry={() => setRevision(n => n + 1)} />;
  const receipt = data.record?.receipt;
  const pending: MissingItemClaim | null = data.record && !receipt ? data.record.claim : null;
  const item = order.items.find(i => i.lineId === (pending?.lineId ?? itemId));
  const count = pending ? ('quantity' in pending && typeof pending.quantity === 'number' ? pending.quantity : item?.quantity) : Number(quantity);
  const valid = !!item && !!count && Number.isInteger(count) && count > 0 && count <= item.quantity;
  const messages = {
    declined: text('Check the remaining quantity before trying again.', 'تحقّق من الكمية المتبقية قبل المحاولة مجددًا.'),
    changed: text('Another screen updated this order. Review the latest record.', 'حدّثت شاشة أخرى الطلب. راجع أحدث سجل.'),
    unknown: text('Could not verify the result. Check the saved request before continuing.', 'تعذّر تأكيد النتيجة. تحقّق من الطلب المحفوظ قبل المتابعة.'),
  };
  return <View style={styles.group}>
    <Heading>{text('Missing items', 'الأصناف المفقودة')}</Heading>
    {problem && <LocalizedText accessibilityRole="alert" style={styles.warning}>{messages[problem]}</LocalizedText>}
    {receipt && !another ? <>
      <View style={styles.inset}>
        <LocalizedText accessibilityLiveRegion="polite" style={styles.bold}>
          {text('Refund owed', 'استرداد مستحق')} · {money(receipt.amountMinor, order.currency)}
        </LocalizedText>
        {receipt.alreadyConfirmed && <LocalizedText>{text('Previously confirmed', 'تم التأكيد سابقًا')}</LocalizedText>}
        {receipt.allocation && <>
          <LocalizedText>{text('Units', 'الكمية')} · {receipt.allocation.quantity}</LocalizedText>
          <LocalizedText>{text('Products', 'المنتجات')} · {money(receipt.allocation.productMinor, order.currency)}</LocalizedText>
          <LocalizedText>{text('Service fee', 'رسوم الخدمة')} · {money(receipt.allocation.serviceFeeMinor, order.currency)}</LocalizedText>
          <LocalizedText>{text('Tax', 'الضريبة')} · {money(receipt.allocation.taxMinor, order.currency)}</LocalizedText>
        </>}
        <LocalizedText selectable style={styles.note}>{text('Refund reference', 'مرجع الاسترداد')} · {isolate(receipt.refundId)}</LocalizedText>
        <LocalizedText selectable style={styles.note}>{text('Remedy reference', 'مرجع التعويض')} · {isolate(receipt.owedRemedyId)}</LocalizedText>
        <LocalizedText style={styles.note}>{text('Settlement is unverified by this receipt. Check the payment status below.',
          'لا يؤكد هذا الإيصال التسوية. تحقّق من حالة الدفع أدناه.')}</LocalizedText>
      </View>
      <Action label={text('Confirm another missing item', 'تأكيد صنف مفقود آخر')}
        onPress={() => { setAnother(true); setItem(''); setQuantity(''); }} />
    </> : review || pending ? <>
      <LocalizedText style={styles.bold}>{item?.title} × {count}</LocalizedText>
      <LocalizedText style={styles.warning}>{text(
        'Confirm only items you know were missing. This creates a refund obligation for the selected quantity. The server calculates the amount.',
        'أكّد فقط الأصناف التي تعرف أنها مفقودة. ينشأ التزام برد قيمة الكمية المحددة ويحسب الخادم المبلغ.')}</LocalizedText>
      <Action primary label={pending ? text('Retry same request', 'إعادة إرسال الطلب نفسه') : text('Confirm refund owed', 'تأكيد الاسترداد المستحق')}
        busy={busy || !valid} onPress={() => { if (valid) void send(item.lineId, count); }} />
      {!pending && <Action label={text('Edit quantity', 'تعديل الكمية')} busy={busy} onPress={() => setReview(false)} />}
    </> : <>
      <View accessibilityRole="radiogroup" style={styles.group}>
        {order.items.map(line => <Choice key={line.lineId} label={line.title + ' × ' + line.quantity}
          checked={line.lineId === itemId} toggle={() => { setItem(line.lineId); setQuantity(''); }} />)}
      </View>
      <Field label={text('Missing quantity', 'الكمية المفقودة')} single numeric maxLength={10}
        value={quantity} onChange={value => setQuantity(normalizeDigits(value))} />
      <Action primary label={text('Review refund', 'مراجعة الاسترداد')} busy={!valid || !/^\d+$/.test(quantity)}
        onPress={() => setReview(true)} />
    </>}
  </View>;
}
