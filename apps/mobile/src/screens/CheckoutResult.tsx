import {
  ApiError, pollCheckoutReceipt, presentCheckoutHistory,
  type CheckoutOutcome, type CheckoutResult as Receipt, type CheckoutStep,
} from '@sah/contracts';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { AppState, ScrollView, StyleSheet, View } from 'react-native';
import { useApi } from '../api';
import { canRepeatReceipt, useBasket } from '../basket';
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
  const { scopeVersion } = useBasket();
  return <CheckoutReceipt key={`${scopeVersion}:${intent}`} intent={intent} />;
}

function CheckoutReceipt({ intent }: { intent: string }) {
  const { client, market, mode, isScopeCurrent } = useApi();
  const { personId, marketId, flow, cart, history, outcomes, remember, rememberReceipt, refresh, startNewRequest } = useBasket();
  const { t } = useLocale();
  const copy = useCopy();
  const router = useRouter();
  const [fetched, setFetched] = useState<Receipt | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [step, setStep] = useState<CheckoutStep | null>(null);
  const [busy, setBusy] = useState(false);
  const [recoveredNames, setRecoveredNames] = useState<{ key: string; names: Record<string, string> } | null>(null);
  const [namesError, setNamesError] = useState<unknown>(null);
  const [namesReload, setNamesReload] = useState(0);
  const busyRef = useRef(false);
  const mounted = useRef(false);
  const readId = useRef(0);
  // The keyed view is replaced when the buyer, client, market, backend or intent changes.
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; readId.current++; };
  }, []);

  const tracked: CheckoutOutcome | undefined = Object.hasOwn(outcomes, intent) ? outcomes[intent] : undefined;
  const known = Object.hasOwn(history, intent) ? history[intent] : undefined;
  const result = known ?? tracked?.result ?? fetched;
  const presentation = known ? presentCheckoutHistory(history, intent) : null;
  const namesKey = result ? JSON.stringify([result.sessionId,
    result.orders.map((order) => [order.sellerOrderId, order.makerId])]) : '';
  const names = new Map<string, string>((cart?.lines ?? []).map((line) => [line.makerId, line.makerName]));
  const makerNames = { ...Object.fromEntries(names), ...(recoveredNames?.key === namesKey ? recoveredNames.names : {}) };

  // A cold/cross-device receipt has no original basket. Read only its scoped order
  // records, and validate their identities before using the returned public names.
  useEffect(() => {
    if (!personId || !result || result.clientIntentId !== intent || result.marketId !== marketId) return;
    let current = true;
    setNamesError(null);
    void Promise.allSettled(result.orders.map(async (entry) => {
      const order = await client.order(entry.sellerOrderId);
      if (order.id !== entry.sellerOrderId || order.sessionId !== result.sessionId || order.maker.id !== entry.makerId) {
        throw new ApiError(409, 'checkout_identity_mismatch');
      }
      return [entry.makerId, order.maker.publicName] as const;
    })).then((replies) => {
      if (!current || !mounted.current || !isScopeCurrent()) return;
      setRecoveredNames({ key: namesKey, names: Object.fromEntries(replies.flatMap(reply => reply.status === 'fulfilled' ? [reply.value] : [])) });
      const failed = replies.find(reply => reply.status === 'rejected');
      setNamesError(failed?.status === 'rejected' ? failed.reason : null);
    });
    return () => { current = false; };
    // namesKey includes every order/maker identity and the checkout session.
  }, [client, personId, marketId, intent, namesKey, namesReload, isScopeCurrent]);

  const load = useCallback(async () => {
    const id = ++readId.current;
    try {
      if (!personId) throw new ApiError(401, 'unauthenticated');
      const receipt = await client.intent(intent);
      if (!mounted.current || readId.current !== id) return;
      if (receipt.clientIntentId !== intent || receipt.marketId !== marketId) {
        throw new ApiError(409, 'checkout_identity_mismatch');
      }
      setFetched(receipt);
      rememberReceipt(receipt);
      setError(null);
    } catch (problem) {
      if (mounted.current && readId.current === id) setError(problem);
    }
  }, [client, intent, marketId, personId, rememberReceipt]);

  useEffect(() => { if (!known && !tracked) void load(); }, [known, tracked, load]);

  // A submitted revision remains on the parent's route. Poll the linked
  // processing receipt, preserving its controller binding when available.
  const processing = result?.status === 'processing' ? result : Object.values(history).find(candidate => {
    if (candidate.status !== 'processing' || candidate.marketId !== marketId) return false;
    const seen = new Set<string>();
    let parent = candidate.revises?.clientIntentId;
    while (parent && !seen.has(parent)) {
      if (parent === intent) return true;
      seen.add(parent);
      parent = Object.hasOwn(history, parent) ? history[parent].revises?.clientIntentId : undefined;
    }
    return false;
  });
  const inFlight = processing && Object.hasOwn(outcomes, processing.clientIntentId)
    ? outcomes[processing.clientIntentId] : undefined;
  useEffect(() => {
    if (!processing || (error && !retryable(error))) return;
    const timer = setTimeout(() => {
      void (async () => {
        try {
          if (inFlight && flow) {
            const outcome = await flow.pollOutcome(inFlight);
            if (!mounted.current) return;
            remember(outcome);
          } else {
            const receipt = await pollCheckoutReceipt(client, processing);
            if (!mounted.current) return;
            rememberReceipt(receipt);
          }
          setError(null);
        } catch (problem) {
          if (mounted.current) setError(problem);
        }
      })();
    }, error ? POLL_MS * 2 : POLL_MS);
    return () => clearTimeout(timer);
  }, [processing, inFlight, flow, client, error, remember, rememberReceipt]);

  // Placement can finish before makers decide. Refresh the receipts that own
  // visible, nonterminal orders (including orders created by a revision).
  useEffect(() => {
    if (!known || known.status !== 'complete' || !personId || busy || processing) return;
    const live = new Set(presentCheckoutHistory(history, intent)?.makers.flatMap(row =>
      row.kind === 'order' && ['held', 'maker_pending', 'accepted', 'confirmed'].includes(row.status)
        ? [row.orderId] : []));
    const receipts = Object.values(history).filter(receipt => receipt.status === 'complete'
      && receipt.orders.some(order => live.has(order.sellerOrderId)));
    if (!receipts.length) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout>;
    async function update() {
      if (!active || !isScopeCurrent()) return;
      if (AppState.currentState === 'background') {
        timer = setTimeout(update, 5000);
        return;
      }
      try {
        const updates = await Promise.all(receipts.map(async previous => {
          const next = await client.intent(previous.clientIntentId);
          if (next.clientIntentId !== previous.clientIntentId || next.sessionId !== previous.sessionId
            || next.marketId !== marketId || next.basketDigest !== previous.basketDigest
            || next.status !== 'complete' || next.orders.length !== previous.orders.length
            || !previous.orders.every(o => next.orders.some(n => n.sellerOrderId === o.sellerOrderId
              && n.makerId === o.makerId && n.totalMinor === o.totalMinor))) {
            throw new ApiError(409, 'checkout_identity_mismatch');
          }
          // Preserve original card, claim and review metadata. Only order state changes here.
          return { ...previous, orders: next.orders, revisedBy: next.revisedBy ?? previous.revisedBy };
        }));
        if (active && isScopeCurrent()) updates.forEach(rememberReceipt);
      } catch (problem) {
        if (!active || !isScopeCurrent()) return;
        if (retryable(problem)) timer = setTimeout(update, 10000);
        else setError(problem);
      }
    }
    timer = setTimeout(update, 5000);
    return () => { active = false; clearTimeout(timer); };
  }, [known, history, intent, personId, busy, processing, client, marketId, isScopeCurrent, rememberReceipt]);

  async function runAction(task: () => Promise<void>) {
    if (!mounted.current || busyRef.current) return;
    busyRef.current = true;
    setBusy(true);
    setError(null);
    try {
      await task();
    } catch (problem) {
      if (mounted.current) setError(problem);
    } finally {
      busyRef.current = false;
      if (mounted.current) setBusy(false);
    }
  }

  function run(task: () => Promise<CheckoutStep | CheckoutOutcome>) {
    return runAction(async () => {
      const next = await task();
      if (!mounted.current) return;
      if (next.step === 'result') {
        remember(next);
        setStep(null);
        if (!next.result.revises || next.disposition !== 'own') router.push(resultPath(next.result.clientIntentId));
      } else setStep(next.step === 'stale' ? null : next);
    });
  }

  async function revise(makerId: string) {
    if (!flow || !cart || !result) return;
    await run(async () => {
      // The aggregate row may represent a second rejection. Its offer belongs
      // to that exact revision, not necessarily to the route's root intent.
      const row = presentation?.makers.find(entry => entry.kind === 'rejected'
        && entry.makerId === makerId && entry.offer);
      let source = row?.kind === 'rejected'
        ? Object.values(history).find(receipt => receipt.rejected.some(entry =>
          entry.makerId === makerId && entry.offer === row.offer))
        : result;
      if (!source || source.paymentMethodRef !== result.paymentMethodRef) {
        throw new ApiError(409, 'checkout_identity_mismatch');
      }
      // A persisted submission may predate a revision on another device.
      // Never ask for consent against the cached rejection alone.
      const latest = await client.intent(source.clientIntentId);
      if (!mounted.current || !isScopeCurrent()) throw new ApiError(409, 'cart_changed');
      if (latest.clientIntentId !== source.clientIntentId || latest.sessionId !== source.sessionId
        || latest.marketId !== marketId || latest.basketDigest !== source.basketDigest
        || latest.paymentMethodRef !== source.paymentMethodRef
        || latest.revises?.clientIntentId !== source.revises?.clientIntentId
        || latest.revises?.makerId !== source.revises?.makerId
        || latest.revises?.offerDigest !== source.revises?.offerDigest) {
        throw new ApiError(409, 'checkout_identity_mismatch');
      }
      source = latest;
      rememberReceipt(source);
      // After a restart only the parent may be cached. Validate both ends
      // of every server link before allowing the buyer to review a child.
      const seen = new Set<string>();
      for (;;) {
        const link = source.revisedBy?.find(item => item.makerId === makerId);
        if (!link) break;
        seen.add(source.clientIntentId);
        const offer = source.rejected.find(item => item.makerId === makerId)?.offer;
        if (seen.has(link.clientIntentId) || !offer || offer.digest !== link.offerDigest) {
          throw new ApiError(409, 'checkout_identity_mismatch');
        }
        const child: Receipt = await client.intent(link.clientIntentId);
        if (!mounted.current || !isScopeCurrent()) throw new ApiError(409, 'cart_changed');
        if (child.clientIntentId !== link.clientIntentId || child.marketId !== marketId
          || child.paymentMethodRef !== result.paymentMethodRef || child.claimedBy
          || child.revises?.clientIntentId !== source.clientIntentId
          || child.revises.makerId !== makerId || child.revises.offerDigest !== link.offerDigest) {
          throw new ApiError(409, 'checkout_identity_mismatch');
        }
        rememberReceipt(child);
        source = child;
      }
      if (source.status !== 'complete' || !source.rejected.some(entry => entry.makerId === makerId && entry.offer)) {
        return { step: 'stale' };
      }
      flow.setSelection(cart, source.paymentMethodRef);
      return flow.prepareRevision(source, makerId);
    });
  }

  const prompt = step && 'binding' in step && flow?.currentPrompt() === step && cart
    && step.binding.cartId === cart.cartId && step.binding.marketId === cart.marketId
    && step.binding.cartVersion === cart.version && step.binding.generation === cart.generation ? step : null;
  const hasKnownRevision = Object.values(history).some((receipt) => receipt.revises?.clientIntentId === intent);
  const repeatReceipt = result && flow && market?.checkoutEnabled !== false && (!tracked || tracked.disposition === 'claimed')
    && !hasKnownRevision && !prompt && step?.step !== 'recover' && canRepeatReceipt(cart, result) ? result : null;
  const renderedRepeat = useRef<{ receipt: Receipt | null; cart: typeof cart }>({ receipt: null, cart: null });
  useLayoutEffect(() => { renderedRepeat.current = { receipt: repeatReceipt, cart }; }, [repeatReceipt, cart]);

  /**
   * An earlier purchase of this basket placed nothing (every maker rejected it) and this device cannot send it
   * again itself (for example it was claimed elsewhere). The buyer may explicitly start a new request linked to
   * it (R4-A6 repeatOf); nothing is sent until the next review is accepted.
   */
  function newRequest() {
    if (!repeatReceipt || !cart) return;
    return runAction(async () => {
      await startNewRequest(repeatReceipt, cart, () => mounted.current
        && renderedRepeat.current.receipt === repeatReceipt && renderedRepeat.current.cart === cart);
      if (mounted.current) router.replace('/basket');
    });
  }

  function finish() {
    return runAction(async () => {
      if (tracked && flow && tracked.disposition === 'own' && await flow.acknowledge(tracked) && mounted.current) await refresh();
      if (mounted.current) router.replace('/home');
    });
  }

  const staleCart = error instanceof ApiError && error.code === 'cart_changed';
  const card = sandboxCards.find((entry) => entry.ref === result?.paymentMethodRef);

  return (
    <ScrollView style={screenStyles.canvas} contentContainerStyle={screenStyles.page}>
      <LocalizedText accessibilityRole="header" style={screenStyles.heading}>{t('result.title')}</LocalizedText>
      <ErrorBanner error={staleCart ? null : error ?? namesError} />
      {namesError != null && <Action label={copy('refresh')} onPress={() => setNamesReload(value => value + 1)} />}
      {staleCart && <LocalizedText accessibilityRole="alert" style={styles.notice}>{copy('cartChanged')}</LocalizedText>}
      {!result && !error && <LocalizedText style={screenStyles.body}>{copy('loading')}</LocalizedText>}
      {!result && error != null && <Action label={copy('refresh')} onPress={() => void load()} />}
      {result && (
        <>
          {tracked?.disposition === 'earlier' && <LocalizedText accessibilityRole="alert" style={styles.notice}>{t('result.earlier_request')}</LocalizedText>}
          {(tracked?.disposition === 'claimed' || result.claimedBy) && <LocalizedText accessibilityRole="alert" style={styles.notice}>{t('result.claimed_by_other_device')}</LocalizedText>}
          {processing && <LocalizedText accessibilityLiveRegion="polite" style={styles.notice}>{t('result.processing')}</LocalizedText>}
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
            {repeatReceipt && (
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
