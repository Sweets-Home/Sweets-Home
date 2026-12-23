import AsyncStorage from '@react-native-async-storage/async-storage';
import { ApiError, newIdempotencyKey, prepareReviewAttempt, ReviewAttempt, type EditReview, type Order,
  type OrderReview, type SubmitReview } from '@sah/contracts';
import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { Pressable, ScrollView, StyleSheet, TextInput, View } from 'react-native';
import { useApi } from '../../api';
import { mobileCheckoutNamespace } from '../../checkout-storage';
import { Action } from '../../components/CheckoutReview';
import { useShopCopy } from '../../copy';
import { useSandboxResource } from '../../hooks';
import { LocalizedText as Text, useLocale } from '../../locale';
import { screenStyles as page } from '../styles';

const busyKeys = new Set<string>();
const buyerOrder = (order: Order, id: string) => order.id === id && order.status === 'completed'
  && order.totals.commissionMinor == null && order.totals.makerPayableMinor == null;

// The existing order screen still owns payment, fulfillment, refund and issue actions.
export function ReviewDoor({ orderId, children }: { orderId: string; children: ReactNode }) {
  const { scope, session, client } = useApi();
  const [opened, select] = useState<symbol>();
  const { label } = useShopCopy();
  const load = useCallback(async () => !!session && buyerOrder(await client.order(orderId), orderId), [session, client, orderId]);
  const { data } = useSandboxResource(load, 20_000);
  if (opened === scope && session) return <View style={styles.panel}>
    <Action label={label('back')} onPress={() => select(undefined)} />
    <Review orderId={orderId} />
  </View>;
  return <View style={styles.panel}>
    {data && session ? <Action label={label('reviewOrder')} onPress={() => select(scope)} /> : null}
    {children}
  </View>;
}

export function Review({ orderId }: { orderId: string }) {
  const { scope, session, mode, customerApp } = useApi();
  const [view, setView] = useState({ scope, revision: 0 });
  const { label } = useShopCopy();
  if (view.scope !== scope) setView({ scope, revision: view.revision + 1 });
  if (!session) return null;
  let namespace;
  try { namespace = mobileCheckoutNamespace(mode, process.env.EXPO_PUBLIC_API_URL, customerApp); }
  catch { return <Text accessibilityRole="alert">{label('offline')}</Text>; }
  const key = namespace + ':review:' + session.personId + ':' + orderId;
  return <ReviewForm key={view.revision + key} orderId={orderId} storageKey={key} actorId={session.personId} />;
}

type Fields = 'taste' | 'packaging' | 'experience';
type Phase = 'checking' | 'form' | 'receipt' | 'ineligible' | 'offline' | 'uncertain' | 'blocked';
function ReviewForm({ orderId, storageKey, actorId }: { orderId: string; storageKey: string; actorId: string }) {
  const { client, isScopeCurrent } = useApi();
  const { label, text } = useShopCopy();
  const { dir } = useLocale();
  const [phase, setPhase] = useState<Phase>('checking');
  const [receipt, setReceipt] = useState<OrderReview>();
  const [attempt, setAttempt] = useState<ReviewAttempt>();
  const [stars, setStars] = useState(0);
  const [notes, setNotes] = useState<Partial<Record<Fields, string>>>({});
  const [problem, setProblem] = useState('');
  const [sending, setSending] = useState(false);
  const [refresh, reload] = useState(0);
  const live = useRef(false);
  const saving = useRef(false);
  const current = () => live.current && isScopeCurrent();
  const fields: [Fields, string][] = [
    ['taste', text('Taste (optional)', 'المذاق (اختياري)')],
    ['packaging', text('Packaging (optional)', 'التغليف (اختياري)')],
    ['experience', text('Experience (optional)', 'التجربة (اختياري)')],
  ];

  useEffect(() => {
    let liveRead = true;
    live.current = true;
    const ready = () => liveRead && isScopeCurrent();
    async function load() {
      setPhase('checking');
      setProblem('');
      try {
        const order = await client.order(orderId);
        if (!ready()) return;
        if (!buyerOrder(order, orderId)) { setPhase('ineligible'); return; }
        if (busyKeys.has(storageKey)) { setPhase('uncertain'); return; }
        const saved = await AsyncStorage.getItem(storageKey);
        if (!ready()) return;
        if (saved !== null) {
          const original = ReviewAttempt.parse(JSON.parse(saved));
          if (original.orderId !== orderId || original.actorId !== actorId) throw new Error('review scope');
          const result = await client.recoverReview(original);
          if (!ready()) return;
          if (result.state === 'retryable') {
            setAttempt(original);
            setReceipt(result.review ?? undefined);
            setPhase('form');
            return;
          }
          await AsyncStorage.removeItem(storageKey);
          if (!ready()) return;
          setAttempt(undefined); setReceipt(result.review); setPhase('receipt');
          return;
        }
        try {
          const found = await client.getOrderReview(orderId);
          if (ready()) { setReceipt(found); setPhase('receipt'); }
        } catch (e) {
          if (!ready()) return;
          if (e instanceof ApiError && e.status === 404 && e.code === 'review_not_found') {
            setReceipt(undefined); setPhase('form');
          } else throw e;
        }
      } catch { if (ready()) setPhase('offline'); }
    }
    void load();
    return () => { liveRead = false; live.current = false; };
  }, [refresh, actorId, client, isScopeCurrent, orderId, storageKey]);

  async function submit() {
    if (!current() || phase !== 'form' || !stars || saving.current) return;
    if (busyKeys.has(storageKey)) { setPhase('uncertain'); return; }
    const body: SubmitReview | EditReview = { stars, ...(receipt ? { expectedVersion: receipt.version } : {}) };
    for (const [field] of fields) {
      const value = notes[field]?.trim();
      if (value) body[field] = value;
    }
    saving.current = true;
    busyKeys.add(storageKey);
    setSending(true); setProblem('');
    try {
      const original = await AsyncStorage.getItem(storageKey);
      if (!current()) return;
      if (original !== (attempt ? JSON.stringify(attempt) : null)) { setPhase('uncertain'); return; }
      let prepared: ReviewAttempt;
      try {
        prepared = prepareReviewAttempt(actorId, orderId, body, attempt?.idempotencyKey ?? newIdempotencyKey(),
          receipt?.reviewId ?? null);
      } catch {
        setProblem(text('Use plain text without contact details or links.', 'اكتب نصًا عاديًا دون روابط أو بيانات تواصل.'));
        return;
      }
      if (attempt && prepared.binding !== attempt.binding) {
        setProblem(text('Use the same rating and comments as the original attempt.', 'أدخل التقييم والتعليق نفسهما من المحاولة السابقة.'));
        return;
      }
      // Persist only the contract attempt. No access token, free text or full order.
      if (!attempt) await AsyncStorage.setItem(storageKey, JSON.stringify(prepared));
      if (!current()) return;
      if (attempt) {
        const recovered = await client.resumeReview(attempt, body);
        if (recovered.state === 'retryable') { if (current()) setPhase('uncertain'); return; }
      } else {
        const call = { idempotencyKey: prepared.idempotencyKey };
        if (receipt) await client.editReview(orderId, { ...body, expectedVersion: receipt.version }, call);
        else await client.submitReview(orderId, body, call);
      }
      // The current receipt, including any moderation, is authoritative.
      if (current()) reload(n => n + 1);
    } catch (e) {
      if (!current()) return;
      if (e instanceof ApiError && e.status === 422) {
        // The server definitively refused the draft, even if this was an
        // explicit retry. Keep the editable fields and retire the old key.
        try { await AsyncStorage.removeItem(storageKey); } catch { setPhase('uncertain'); return; }
        if (!current()) return;
        setAttempt(undefined);
        setPhase('form');
        setProblem(text('Check your comments. Leave out addresses and private information.', 'راجع التعليق واحذف العناوين والبيانات الخاصة.'));
      } else if (e instanceof ApiError && ['review_submission_closed', 'review_edit_closed'].includes(e.code)) {
        try { await AsyncStorage.removeItem(storageKey); } catch { setPhase('uncertain'); return; }
        setPhase('blocked');
      } else setPhase('uncertain');
    } finally {
      busyKeys.delete(storageKey);
      saving.current = false;
      if (current()) setSending(false);
    }
  }

  function edit() {
    if (receipt?.state !== 'published') return;
    setStars(receipt.stars);
    setNotes({ taste: receipt.taste ?? '', packaging: receipt.packaging ?? '', experience: receipt.experience ?? '' });
    setPhase('form');
  }
  return <ScrollView keyboardShouldPersistTaps="handled" style={page.canvas} contentContainerStyle={page.page}>
    <Text accessibilityRole="header" style={page.heading}>{label('reviewOrder')}</Text>
    {phase === 'checking' && <Text>{text('Checking your review…', 'جارٍ التحقق من تقييمك…')}</Text>}
    {phase === 'ineligible' && <Text>{text('Only the buyer can review a completed order.', 'يمكن للمشتري وحده تقييم الطلب المكتمل.')}</Text>}
    {phase === 'blocked' && <Text accessibilityRole="alert">{text('The review window has closed.', 'انتهت مهلة التقييم.')}</Text>}
    {(phase === 'offline' || phase === 'uncertain') && <>
      <Text accessibilityRole="alert">{phase === 'offline' ? label('offline')
        : text('Check your saved review before trying again.', 'تحقّق من تقييمك المحفوظ قبل إعادة المحاولة.')}</Text>
      <Action label={label('retry')} onPress={() => reload(n => n + 1)} />
    </>}
    {phase === 'receipt' && receipt && <View style={styles.card}>
      <Text accessibilityLiveRegion="polite" style={styles.title}>{label('verified')}</Text>
      {receipt.state === 'published' ? <>
        <Text style={styles.title} accessibilityLabel={text(receipt.stars + ' out of 5', receipt.stars + ' من ٥')}>{'★'.repeat(receipt.stars)}{'☆'.repeat(5 - receipt.stars)}</Text>
        {fields.map(([key]) => receipt[key] && <Text key={key} style={page.body}>{receipt[key]}</Text>)}
        <Action label={text('Edit review', 'تعديل التقييم')} onPress={edit} />
      </> : <Text>{text('This review is no longer public.', 'هذا التقييم غير ظاهر للعموم.')}</Text>}
    </View>}
    {phase === 'form' && <>
      {!!attempt && <Text accessibilityRole="alert">{text('Re-enter the same review to retry safely.', 'أعد إدخال نفس التقييم للمحاولة بأمان.')}</Text>}
      <Text style={page.body}>{text('How was the food? Choose 1 to 5 stars.', 'كيف كان الطعام؟ اختر من نجمة إلى خمس نجوم.')}</Text>
      <View style={styles.stars}>
        {[1, 2, 3, 4, 5].map(n => <Pressable key={n} accessibilityRole="button"
          accessibilityLabel={text(n + (n === 1 ? ' star' : ' stars'), n + ' من ٥ نجوم')}
          accessibilityState={{ selected: stars === n, disabled: sending }} disabled={sending} onPress={() => setStars(n)}
          style={[styles.star, n <= stars && styles.selected]}>
          <Text style={{ color: n <= stars ? '#FFFFFF' : '#15543C', fontSize: 26 }}>{n <= stars ? '★' : '☆'}</Text>
        </Pressable>)}
      </View>
      {fields.map(([key, title]) => <View key={key} style={{ gap: 6 }}>
        <Text style={page.body}>{title}</Text>
        <TextInput accessibilityLabel={title} value={notes[key] ?? ''} maxLength={2000} multiline editable={!sending}
          style={[styles.input, { textAlign: dir === 'rtl' ? 'right' : 'left' }]}
          onChangeText={v => setNotes(old => ({ ...old, [key]: v }))} />
      </View>)}
      {!!problem && <Text accessibilityRole="alert">{problem}</Text>}
      <Action primary label={receipt ? text('Save changes', 'حفظ التغييرات') : text('Submit review', 'إرسال التقييم')}
        busy={!stars || sending} onPress={() => void submit()} />
    </>}
    <Text style={page.body}>{text('For a missing item or a refund, report the issue separately on your order.',
      'إذا فقدت صنفًا أو أردت طلب استرداد، بلّغ عن المشكلة من صفحة الطلب بشكل منفصل.')}</Text>
  </ScrollView>;
}

const styles = StyleSheet.create({
  panel: { flex: 1, backgroundColor: '#FAF8F2' },
  stars: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  star: { minWidth: 48, minHeight: 48, padding: 5, borderWidth: 1, borderColor: '#15543C', borderRadius: 15,
    alignItems: 'center', justifyContent: 'center', backgroundColor: '#FFFFFF' },
  selected: { backgroundColor: '#15543C' },
  card: { backgroundColor: '#FFFFFF', borderRadius: 16, padding: 16, gap: 12 },
  input: { minHeight: 76, borderRadius: 10, borderWidth: 1, padding: 12, backgroundColor: 'white',
    borderColor: '#718A7E', textAlignVertical: 'top', color: '#19352B', fontSize: 16 },
  title: { fontWeight: '700', color: '#15543C', fontSize: 20 },
});
