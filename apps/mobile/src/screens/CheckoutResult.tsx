import {
  ApiError, pollCheckoutReceipt, presentCheckoutHistory,
  type CheckoutOutcome, type CheckoutResult as Receipt, type CheckoutStep,
} from '@sah/contracts';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ScrollView, StyleSheet, View } from 'react-native';
import { useApi } from '../api';
import { useBasket } from '../basket';
import { Action, CheckoutReview } from '../components/CheckoutReview';
import { ErrorBanner } from '../components/ErrorBanner';
import { ResultRows } from '../components/ResultRows';
import { sandboxCards, useCopy } from '../copy';
import { LocalizedText, useLocale } from '../locale';
import { resultPath } from './BasketScreen';
import { screenStyles } from './styles';

const POLL_MS = 1500;

function retryable(error: unknown) {
  return error instanceof ApiError && (error.code === 'network_error' || error.status === 429 || error.status >= 500);
}

/**
 * Each maker's outcome for one checkout, filled in while makers are still being placed (A01).
 * A changed offer for one maker can be accepted here as a revision on the original card (A07, R2).
 */
export function CheckoutResult({ intent }: { intent: string }) {
  const { client, market, mode } = useApi();
  const { flow, cart, history, outcomes, remember, rememberReceipt, refresh, startNewRequest } = useBasket();
  const { t } = useLocale();
  const copy = useCopy();
  const router = useRouter();
  const [fetched, setFetched] = useState<Receipt | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [step, setStep] = useState<CheckoutStep | null>(null);
  const [busy, setBusy] = useState(false);
  const mounted = useRef(true);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

  const tracked: CheckoutOutcome | undefined = Object.hasOwn(outcomes, intent) ? outcomes[intent] : undefined;
  const known = Object.hasOwn(history, intent) ? history[intent] : undefined;
  const result = known ?? tracked?.result ?? fetched;
  const presentation = known ? presentCheckoutHistory(history, intent) : null;
  const names = new Map<string, string>((cart?.lines ?? []).map((line) => [line.makerId, line.makerName]));
  const makerNames = Object.fromEntries(names);

  const load = useCallback(async () => {
    try {
      const receipt = await client.intent(intent);
      if (!mounted.current) return;
      setFetched(receipt);
      rememberReceipt(receipt);
      setError(null);
    } catch (problem) {
      if (mounted.current) setError(problem);
    }
  }, [client, intent, rememberReceipt]);

  useEffect(() => { if (!known && !tracked) void load(); }, [known, tracked, load]);

  // Poll a checkout that is still being placed until every maker has an outcome.
  useEffect(() => {
    if (!result || result.status !== 'processing' || (error && !retryable(error))) return;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          if (tracked && flow) remember(await flow.pollOutcome(tracked));
          else rememberReceipt(await pollCheckoutReceipt(client, result));
          if (mounted.current) setError(null);
        } catch (problem) {
          if (mounted.current) setError(problem);
        }
      })();
    }, error ? POLL_MS * 2 : POLL_MS);
    return () => clearTimeout(timer);
  }, [result, tracked, flow, client, error, remember, rememberReceipt]);

  async function run(task: () => Promise<CheckoutStep | CheckoutOutcome>) {
    setBusy(true);
    setError(null);
    try {
      const next = await task();
      if (!mounted.current) return;
      if (next.step === 'result') {
        remember(next);
        setStep(null);
        if (!next.result.revises || next.disposition !== 'own') router.push(resultPath(next.result.clientIntentId));
      } else setStep(next);
    } catch (problem) {
      if (mounted.current) setError(problem);
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  async function revise(makerId: string) {
    if (!flow || !cart || !result) return;
    flow.setSelection(cart, result.paymentMethodRef);
    await run(() => flow.prepareRevision(result, makerId));
  }

  /**
   * An earlier purchase of this basket placed nothing (every maker rejected it) and this device cannot send it
   * again itself (for example it was claimed elsewhere). The buyer may explicitly start a new request linked to
   * it (R4-A6 repeatOf); nothing is sent until the next review is accepted.
   */
  async function newRequest() {
    if (!result) return;
    setBusy(true);
    setError(null);
    try {
      await startNewRequest(result.clientIntentId);
      router.replace('/basket');
    } catch (problem) {
      if (mounted.current) { setError(problem); setBusy(false); }
    }
  }

  async function finish() {
    setBusy(true);
    try {
      if (tracked && flow && tracked.disposition === 'own' && await flow.acknowledge(tracked)) await refresh();
      router.replace('/home');
    } catch (problem) {
      if (mounted.current) { setError(problem); setBusy(false); }
    }
  }

  const prompt = step && 'binding' in step && flow?.currentPrompt() === step && cart
    && step.binding.cartId === cart.cartId && step.binding.cartVersion === cart.version && step.binding.generation === cart.generation ? step : null;
  const card = sandboxCards.find((entry) => entry.ref === result?.paymentMethodRef);

  return (
    <ScrollView style={screenStyles.canvas} contentContainerStyle={screenStyles.page}>
      <LocalizedText accessibilityRole="header" style={screenStyles.heading}>{t('result.title')}</LocalizedText>
      <ErrorBanner error={error} />
      {!result && !error && <LocalizedText style={screenStyles.body}>{copy('loading')}</LocalizedText>}
      {!result && error != null && <Action label={copy('refresh')} onPress={() => void load()} />}
      {result && (
        <>
          {tracked?.disposition === 'earlier' && <LocalizedText accessibilityRole="alert" style={styles.notice}>{t('result.earlier_request')}</LocalizedText>}
          {(tracked?.disposition === 'claimed' || result.claimedBy) && <LocalizedText accessibilityRole="alert" style={styles.notice}>{t('result.claimed_by_other_device')}</LocalizedText>}
          {result.status === 'processing' && <LocalizedText accessibilityLiveRegion="polite" style={styles.notice}>{t('result.processing')}</LocalizedText>}
          {result.paymentMethodRef && (mode === 'real' || card) && (
            <LocalizedText style={screenStyles.body}>{copy('card')}: {mode === 'real' ? copy('cardRegistered') : copy(card!.key)}</LocalizedText>
          )}
          <ResultRows
            result={result} presentation={presentation ?? undefined} makerNames={makerNames}
            onOpenOrder={(id) => router.push(`/orders/${id}`)}
            onReviewOffer={flow && cart && result.paymentMethodRef && market?.checkoutEnabled !== false ? (makerId) => void revise(makerId) : undefined}
          />
          <View style={styles.actions}>
            <Action label={copy('finish')} busy={busy} onPress={() => void finish()} primary />
            {tracked?.disposition !== 'own' && result.status === 'complete' && !result.orders.length && result.rejected.length > 0
              && !result.revises && !!cart?.lines.length && (
              <Action label={t('duplicate.send_new')} busy={busy} onPress={() => void newRequest()} />
            )}
            {tracked?.disposition === 'own' && result.status === 'complete' && !result.orders.length && result.rejected.length > 0 && (
              <Action label={t('checkout.send_again')} busy={busy || !flow} onPress={() => void run(async () => { const next = await flow!.sendAgain(tracked); await refresh(); return next; })} />
            )}
          </View>
        </>
      )}
      {prompt && (
        <CheckoutReview
          prompt={prompt} makerNames={makerNames} busy={busy}
          onReview={() => void run(() => flow!.prepareCheckout())}
          onViewEarlier={(id) => router.push(resultPath(id))}
          onPlace={(action) => void run(async () => { const next = await flow!.placeRequest(prompt, action); await refresh(); return next; })}
        />
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  notice: { color: '#542E13', backgroundColor: '#F5EAD5', padding: 12, borderRadius: 8, fontSize: 15 },
  actions: { gap: 10 },
});
