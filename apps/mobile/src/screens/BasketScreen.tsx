import { ApiError, groupByMaker, type CheckoutOutcome, type CheckoutStep } from '@sah/contracts';
import { useRouter } from 'expo-router';
import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, View } from 'react-native';
import { useApi } from '../api';
import { useBasket } from '../basket';
import { FulfillmentPicker } from '../components/FulfillmentPicker';
import { CardPicker } from '../components/CardPicker';
import { Action, CheckoutReview } from '../components/CheckoutReview';
import { ErrorBanner } from '../components/ErrorBanner';
import { Money } from '../components/Money';
import { useCopy } from '../copy';
import { LocalizedText, useLocale } from '../locale';
import { screenStyles } from './styles';

export const resultPath = (clientIntentId: string): `/checkout-result?intent=${string}` =>
  `/checkout-result?intent=${encodeURIComponent(clientIntentId)}`;

/**
 * One basket, one seller order per maker. Totals here are display estimates. Review asks the server for
 * each maker's price and shows any difference before anything is sent (A07). Placement and recovery go
 * only through the shared checkout controller, so a lost reply is looked up instead of resent (A01).
 */
export function BasketScreen() {
  const { scopeVersion } = useBasket();
  return <BasketView key={scopeVersion} />;
}

function BasketView() {
  const { cart, error: storageError, remove, setQuantity, flow, remember, refresh } = useBasket();
  const { market, isScopeCurrent, customerApp } = useApi();
  const { t } = useLocale();
  const copy = useCopy();
  const router = useRouter();
  const [fulfillmentDirty, setFulfillmentDirty] = useState<Record<string, boolean>>({});
  const dirty = cart?.lines.some(line => fulfillmentDirty[line.makerId]) ?? false;
  const [card, setCard] = useState<string | undefined>(undefined);
  const [step, setStep] = useState<CheckoutStep | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const busyRef = useRef(false);
  const mounted = useRef(false);
  const currentFlow = useRef(flow);
  const hydrated = useRef<string | null>(null);
  const groups = cart ? groupByMaker(cart.lines) : [];
  const makerNames = Object.fromEntries(groups.map((group) => [group.makerId, group.makerName]));
  const paused = market?.checkoutEnabled === false;
  const cartKey = cart ? `${cart.cartId}:${cart.version}:${cart.generation}` : null;

  useLayoutEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useLayoutEffect(() => { currentFlow.current = flow; }, [flow]);
  useEffect(() => { if (cart) flow?.setSelection(cart, card); }, [cart, card, flow]);

  function showOutcome(outcome: CheckoutOutcome) {
    if (!mounted.current || !isScopeCurrent()) return;
    remember(outcome);
    router.push(resultPath(outcome.result.clientIntentId));
  }

  async function run(task: () => Promise<CheckoutStep | CheckoutOutcome | null>) {
    if (busyRef.current || !flow || !isScopeCurrent()) return;
    const current = () => mounted.current && isScopeCurrent() && currentFlow.current === flow;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      const next = await task();
      if (!current()) return;
      if (next?.step === 'result') showOutcome(next);
      else setStep(next);
    } catch (problem) {
      if (current()) setError(problem);
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  // A pending request from an earlier visit (or app run) is finished before anything new is offered.
  useEffect(() => {
    if (!cartKey || !flow || hydrated.current === cartKey || busyRef.current) return;
    hydrated.current = cartKey;
    void run(async () => {
      try {
        return await flow.recoverCheckout();
      } catch (problem) {
        if (problem instanceof ApiError && problem.code === 'purchase_in_progress') return null;
        throw problem;
      }
    });
    // Recheck only when the durable cart changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cartKey, flow]);

  function chooseCard(ref: string | undefined) {
    if (cart) flow?.setSelection(cart, ref);
    setCard(ref);
    setStep(null);
    setError(null);
  }

  async function onQuantity(listingId: string, quantity: number) {
    setStep(null);
    setError(null);
    try { await setQuantity(listingId, quantity); } catch (failure) { setError(failure); }
  }

  async function onRemove(listingId: string) {
    setStep(null);
    setError(null);
    try { await remove(listingId); } catch (failure) { setError(failure); }
  }

  const prompt = step && 'binding' in step && cart && flow?.currentPrompt() === step
    && step.binding.cartId === cart.cartId && step.binding.marketId === cart.marketId && step.binding.generation === cart.generation
    && step.binding.cartVersion === cart.version && step.binding.paymentMethodRef === card ? step : null;

  return (
    <ScrollView style={screenStyles.canvas} contentContainerStyle={screenStyles.page}>
      <LocalizedText accessibilityRole="header" style={screenStyles.heading}>{t('basket.title')}</LocalizedText>
      {cart && groups.length === 0 && <LocalizedText style={screenStyles.body}>{t('basket.empty')}</LocalizedText>}
      {groups.length > 1 && <LocalizedText style={screenStyles.body}>{t('basket.separate_orders')}</LocalizedText>}
      {groups.map((group) => (
        <View key={group.makerId} style={styles.group}>
          <LocalizedText accessibilityRole="header" style={styles.maker}>{group.makerName}</LocalizedText>
          {group.lines.map((line) => (
            <View key={line.listingId} style={styles.line}>
              <LocalizedText style={[screenStyles.body, styles.title]}>{line.quantity} × {line.title}</LocalizedText>
              <View style={styles.stepper}>
                <Pressable
                  accessibilityRole="button" accessibilityLabel={`${copy('decrease')} ${line.title}`}
                  accessibilityState={{ disabled: busy || line.quantity <= 1 }} disabled={busy || line.quantity <= 1}
                  onPress={() => void onQuantity(line.listingId, line.quantity - 1)} style={[styles.step, line.quantity <= 1 && styles.stepDisabled]}
                >
                  <LocalizedText style={styles.stepLabel}>−</LocalizedText>
                </Pressable>
                <Pressable
                  accessibilityRole="button" accessibilityLabel={`${copy('increase')} ${line.title}`}
                  accessibilityState={{ disabled: busy || line.quantity >= 20 }} disabled={busy || line.quantity >= 20}
                  onPress={() => void onQuantity(line.listingId, line.quantity + 1)} style={[styles.step, line.quantity >= 20 && styles.stepDisabled]}
                >
                  <LocalizedText style={styles.stepLabel}>+</LocalizedText>
                </Pressable>
              </View>
              <Pressable
                accessibilityRole="button" accessibilityLabel={`${t('basket.remove')} ${line.title}`} disabled={busy}
                onPress={() => void onRemove(line.listingId)} style={styles.remove}
              >
                <LocalizedText style={styles.removeLabel}>{t('basket.remove')}</LocalizedText>
              </Pressable>
            </View>
          ))}
          {customerApp && <FulfillmentPicker listingIds={group.lines.map(line => line.listingId)} makerId={group.makerId} currency={group.lines[0].currency} selection={group.lines[0].fulfillment} disabled={busy}
            onEdit={(dirty) => { setStep(null); setFulfillmentDirty(current => ({ ...current, [group.makerId]: dirty })); }} />}
          <View style={styles.makerTotal}>
            <LocalizedText style={styles.total}>{t('basket.maker_total', { maker: group.makerName })}</LocalizedText>
            <Money minor={group.totalMinor} currency={group.lines[0].currency} style={styles.total} />
          </View>
        </View>
      ))}
      {groups.length > 0 && (
        <View style={styles.checkout}>
          <LocalizedText accessibilityRole="header" style={styles.maker}>{copy('card')}</LocalizedText>
          <CardPicker value={card} onChange={chooseCard} disabled={busy} />
          {paused && <LocalizedText accessibilityRole="alert" style={styles.notice}>{t('errors.market_paused')}</LocalizedText>}
          <Action label={copy('review')} busy={busy || dirty || !card || paused || !flow} onPress={() => void run(() => flow!.prepareCheckout())} primary />
        </View>
      )}
      <ErrorBanner error={error ?? storageError} />
      {(error != null || step?.step === 'recover') && <Action label={copy('recover')} busy={busy} onPress={() => void run(() => flow!.recoverCheckout())} />}
      {busy && <LocalizedText accessibilityLiveRegion="polite" style={screenStyles.body}>{t('checkout.checking')}</LocalizedText>}
      {step?.step === 'stale' && <LocalizedText accessibilityRole="alert" style={styles.notice}>{copy('cartChanged')}</LocalizedText>}
      {step?.step === 'unavailable' && (
        <View accessibilityRole="alert" style={styles.problem}>
          <LocalizedText style={styles.problemText}>{copy('failedPreview')}</LocalizedText>
          {step.preview?.unavailable.length
            ? step.preview.unavailable.map((entry) => (
              <LocalizedText key={entry.makerId} style={styles.problemText}>
                {makerNames[entry.makerId] ?? copy('missingMaker')} · {t(`errors.${entry.code}`)}
              </LocalizedText>
            ))
            : <LocalizedText style={styles.problemText}>{t(`errors.${step.code}`) === `errors.${step.code}` ? '' : t(`errors.${step.code}`)}</LocalizedText>}
        </View>
      )}
      {prompt && !dirty && (
        <CheckoutReview
          prompt={prompt} makerNames={makerNames} busy={busy || paused}
          onReview={() => void run(() => flow!.prepareCheckout())}
          onViewEarlier={(id) => router.push(resultPath(id))}
          onPlace={(action) => void run(async () => { const next = await flow!.placeRequest(prompt, action); await refresh(); return next; })}
        />
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  group: { padding: 14, borderRadius: 10, borderWidth: 1, borderColor: '#C9D3CC', backgroundColor: '#FFFFFF', gap: 8 },
  maker: { color: '#19352B', fontSize: 18, fontWeight: '700' },
  line: { flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', gap: 8 },
  // Bound both lines to the card width so large RTL labels cannot push the amount off-screen.
  makerTotal: { gap: 4 },
  total: { color: '#19352B', fontSize: 16, fontWeight: '700' },
  remove: { minHeight: 44, justifyContent: 'center', paddingHorizontal: 12 },
  title: { flexShrink: 1 },
  stepper: { flexDirection: 'row', gap: 6 },
  step: { width: 44, height: 44, borderRadius: 8, borderWidth: 1, borderColor: '#15543C', alignItems: 'center', justifyContent: 'center', backgroundColor: '#FFFFFF' },
  stepDisabled: { opacity: 0.4 },
  stepLabel: { color: '#15543C', fontSize: 20, fontWeight: '700', textAlign: 'center' },
  removeLabel: { color: '#811F20', fontSize: 15, fontWeight: '700' },
  checkout: { gap: 10 },
  notice: { color: '#542E13', backgroundColor: '#F5EAD5', padding: 12, borderRadius: 8, fontSize: 15 },
  problem: { backgroundColor: '#FBE7E3', padding: 12, borderRadius: 8, gap: 4 },
  problemText: { color: '#811F20', fontSize: 15 },
});
