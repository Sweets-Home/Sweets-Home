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
type Snapshot = { raw: string | null; record: MissingEvent | null; previous?: MissingEvent };
type Problem = 'declined' | 'amount' | 'partial' | 'unknown' | 'changed';
const sending = new Map<string, Promise<void>>();

// A failed authorization or transport may hide an earlier success. Only release the
// saved event for explicit business rejections at their documented status.
function refusal(error: unknown): Problem | null {
  if (!(error instanceof ApiError)) return null;
  if (error.status === 409) {
    if (error.code === 'exceeds_refundable') return 'amount';
    if (error.code === 'partial_refund_fake_only') return 'partial';
    if (error.code === 'exceeds_remaining_quantity') return 'declined';
  }
  if (error.code === 'invalid_request' && [400, 422].includes(error.status)) return 'declined';
  return null;
}

function parseEvent(value: Partial<MissingEvent>, scope: string, order: Order): MissingEvent {
  const claim = MissingItemClaim.parse(value.claim);
  const item = order.items.find(item => item.lineId === claim.lineId);
  const receipt = MissingItemReceipt.optional().parse(value.receipt);
  if (value.scope !== scope || typeof value.key !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(value.key) ||
      !item || ('quantity' in claim && claim.quantity >= item.quantity) ||
      (receipt && receipt.allocation?.quantity !== ('quantity' in claim ? claim.quantity : undefined))) {
    throw new Error('invalid_missing_item_record');
  }
  return { scope, key: value.key, claim, receipt };
}

async function read(scope: string, order: Order): Promise<Snapshot> {
  // A screen reopened while another is submitting must observe its final write.
  await sending.get(scope);
  const raw = await AsyncStorage.getItem(scope);
  if (raw === null) return { raw, record: null };
  const value = JSON.parse(raw);
  const record = parseEvent(value, scope, order);
  if (value.previous === undefined) return { raw, record };
  const previous = parseEvent(value.previous, scope, order);
  if (record.receipt || !previous.receipt || record.key === previous.key) throw new Error('invalid_previous_receipt');
  return { raw, record, previous };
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
  const [problem, setProblem] = useState<Problem | null>(null);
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
    let finish!: () => void;
    sending.set(scope, new Promise<void>(resolve => { finish = resolve; }));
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
      // Keep a single prior receipt alongside a new pending claim, even across
      // restarts. A definitive refusal restores that receipt without replaying it.
      const previous = record?.receipt ? record : data.previous;
      const saved = pending === record ? raw : JSON.stringify({ ...pending, previous });
      if (saved === null) throw new Error('missing_pending_event');
      if (pending !== record) await AsyncStorage.setItem(scope, saved);
      if (!current()) return;
      let receipt: MissingItemReceipt;
      try {
        receipt = await client.confirmMissingItem(order.id, pending.claim, { idempotencyKey: pending.key });
      } catch (error) {
        const reason = refusal(error);
        if (!reason) throw error;
        if (await AsyncStorage.getItem(scope) !== saved) {
          if (current()) setProblem('changed');
          return;
        }
        if (previous) await AsyncStorage.setItem(scope, JSON.stringify(previous));
        else await AsyncStorage.removeItem(scope);
        if (current()) setProblem(reason);
        return;
      }
      if (await AsyncStorage.getItem(scope) !== saved) {
        if (current()) setProblem('changed');
        return;
      }
      await AsyncStorage.setItem(scope, JSON.stringify({ ...pending, receipt }));
      if (current()) onRefreshOrder();
    } catch {
      if (current()) setProblem('unknown');
    } finally {
      sending.delete(scope);
      finish();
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
    amount: text('This exceeds the refundable balance. Check the quantity or choose another item.',
      'تتجاوز القيمة الرصيد المتاح للاسترداد. تحقّق من الكمية أو اختر صنفًا آخر.'),
    partial: text('Partial refunds are unavailable for this payment. Check the affected items before continuing.',
      'الاسترداد الجزئي غير متاح لهذه الدفعة. تحقّق من الأصناف المتأثرة قبل المتابعة.'),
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
