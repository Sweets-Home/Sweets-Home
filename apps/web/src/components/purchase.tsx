'use client';

import {
  ApiError, CheckoutResult as CheckoutResultSchema, IntentBodyChanged, describeChanges, groupByMaker,
  pollCheckoutReceipt, presentCheckoutHistory, presentCheckoutResult, presentOrder,
  type CheckoutAction, type CheckoutHistory, type CheckoutOutcome, type CheckoutPrompt, type CheckoutResult, type CheckoutStep,
  type CheckoutPresentation, type IntentList, type Market, type Offer, type Order,
} from '@sah/contracts';
import { isolate } from '@sah/i18n';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react';
import { useApi } from '../lib/api';
import { canRepeatReceipt, useBasket } from '../lib/cart';
import { useLocale } from '../lib/locale';
import { isLinkedPurchase, readPurchaseHistory } from '../lib/purchase-history';
import { useRead } from '../lib/read';
import { sandboxCards, sandboxMakerNames, sandboxMarketId } from '../lib/sandbox-config';
import { Allergens, AuthGate, ErrorBanner } from './common';
import { cardLabel, OrderCharge, TestCardPicker } from './order';
import { cardConfigurationError, isCardReference, TestCardSetup } from './test-payments';

const resultPath = (id: string) => `/checkout-result?intent=${encodeURIComponent(id)}`;
const prePaymentStatuses = new Set(['held', 'maker_pending', 'declined', 'expired']);

function MakerName({ id, names = sandboxMakerNames }: { id: string | null; names?: Record<string, string> }) {
  const { ui } = useLocale();
  return id ? names[id] ?? isolate(id) : ui('missingMaker');
}

function knownMakerName(names: Record<string, string>, makerId: string) {
  return Object.hasOwn(names, makerId) && names[makerId].trim() ? names[makerId] : undefined;
}

function useReceiptMakerLabel(makerIds: (string | null)[], names: Record<string, string>) {
  const { client, discoverPublic, marketId, mode } = useApi();
  const { ui } = useLocale();
  const needsPublicNames = mode === 'real' && makerIds.some((id) => id && !knownMakerName(names, id));
  // A new private client starts a new receipt scope, even when the guest transport is unchanged.
  const load = useCallback(async () => {
    const { listings } = await discoverPublic(marketId);
    return new Map(listings.filter(({ maker }) => maker.publicName.trim())
      .map(({ maker }) => [maker.id, maker.publicName]));
  }, [client, discoverPublic, marketId]);
  const { value: publicNames } = useRead(needsPublicNames ? load : null);
  if (mode !== 'real') return undefined;
  return (makerId: string | null) =>
    (makerId && (knownMakerName(names, makerId) ?? publicNames?.get(makerId))) || ui('missingMaker');
}

function Terms({ offer, paymentMethodRef, makerNames, real }: {
  offer: Offer; paymentMethodRef?: string; makerNames?: Record<string, string>; real?: boolean;
}) {
  const { t, ui, money } = useLocale();
  return <article className="offer">
    <h3><MakerName id={offer.makerId} names={makerNames} /></h3>
    <p><strong>{t('listing.pickup_only')}</strong> · {offer.pickup.locality}</p>
    {offer.lines.map((line) => <div className="line" key={line.listingId}>
      <div className="between"><strong>{line.title} × {line.quantity}</strong><span>{money(line.netMinor, offer.currency)}</span></div>
      <Allergens declared={line.allergensDeclared} crossContact={line.crossContact} />
    </div>)}
    <p className="between"><span>{t('checkout.service_fee')}</span><span>{money(offer.serviceFeeMinor, offer.currency)}</span></p>
    <p className="between total"><strong>{t('checkout.total')}</strong><strong>{money(offer.totalMinor, offer.currency)}</strong></p>
    <p className="muted">{ui('card')}: {cardLabel(paymentMethodRef, t, ui, real)}</p>
  </article>;
}

export function CheckoutReview({ prompt, onPlace, onReview, busy = false, makerNames = sandboxMakerNames, real, market }: {
  prompt: CheckoutPrompt; onPlace: (action: CheckoutAction) => void; onReview: () => void; busy?: boolean;
  makerNames?: Record<string, string>; real?: boolean; market?: Market | null;
}) {
  const { t, ui, money, time, href } = useLocale();
  const earlier = 'earlier' in prompt ? prompt.earlier : null;
  return <section className="panel review-panel" aria-labelledby="review-your-request">
    <h2 id="review-your-request">{ui('cartReview')}</h2>
    <p>{ui('previewNote')}</p>
    {prompt.step === 'duplicate' && <p className="notice" role="status">{t('duplicate.title', { time: time(prompt.earlier.createdAt) })}</p>}
    {prompt.step === 'purchase_in_progress' && <div className="notice" role="status">
      <p>{t('errors.purchase_in_progress')}</p>
      <p>{prompt.differs.map((key) => t(`change.${key}`)).join(', ')}</p>
      <ResultRows result={prompt.earlier} market={market} makerNames={makerNames} />
    </div>}
    {prompt.step === 'duplicate_check_unavailable' && <p className="notice" role="status">{t('duplicate.unavailable')}</p>}
    {prompt.differences.map(({ makerId, wasMinor, nowMinor, changes }) => {
      const currency = prompt.offers.find((offer) => offer.makerId === makerId)?.currency;
      const maker = makerNames[makerId] ?? makerId;
      return <div key={makerId} className="notice changes">
        {wasMinor !== nowMinor && <p>{t('basket.price_changed', {
          maker, was: money(wasMinor, currency), now: money(nowMinor, currency),
        })}</p>}
        {changes.length > 0 && <p>{t('basket.review_changes', { maker })}</p>}
        {describeChanges(t, changes, (minor) => money(minor, currency)).map((sentence) => <p key={sentence}>{sentence}</p>)}
      </div>;
    })}
    <div className="offer-grid">{prompt.offers.map((offer) =>
      <Terms key={offer.offerId} offer={offer} makerNames={makerNames} real={real} paymentMethodRef={prompt.binding.paymentMethodRef} />)}</div>
    <div className="actions">
      {prompt.step === 'review' && <button disabled={busy} onClick={() => onPlace('place_request')}>{t('checkout.place_request')}</button>}
      {earlier && <Link className="button secondary" href={href(resultPath(earlier.clientIntentId))}>{t('duplicate.view')}</Link>}
      {earlier && !prompt.revises && <button disabled={busy} onClick={() => onPlace('send_new_request')}>{t('duplicate.send_new')}</button>}
      {prompt.step === 'duplicate_check_unavailable' && <>
        <button disabled={busy} className="secondary" onClick={onReview}>{t('duplicate.try_again')}</button>
        <button disabled={busy} onClick={() => onPlace('send_anyway')}>{t('duplicate.send_anyway')}</button>
      </>}
    </div>
  </section>;
}

export function ResultRows({ result, presentation = presentCheckoutResult(result), onReview, market, makerNames, receiptMakerLabel }: {
  result: CheckoutResult; presentation?: CheckoutPresentation; onReview?: (makerId: string) => void;
  market?: Pick<Market, 'currency' | 'currencyExponent'> | null; makerNames?: Record<string, string>;
  receiptMakerLabel?: (makerId: string | null) => string;
}) {
  const { t, ui, money, href } = useLocale();
  const format = (minor: number, currency = market?.currency) =>
    money(minor, currency, currency === market?.currency ? market?.currencyExponent : undefined);
  return <div className="stack">
    {presentation.makers.map((entry, index) => <article className="outcome" key={entry.kind === 'order' ? entry.orderId : `${entry.kind}-${entry.makerId}-${index}`}>
      <div className="between"><h3>{receiptMakerLabel ? receiptMakerLabel(entry.makerId)
        : <MakerName id={entry.makerId} names={makerNames} />}</h3>
        <span>{entry.chargedMinor > 0
          ? t('charge.charged', { amount: format(entry.chargedMinor) })
          : t(entry.kind === 'order' && !prePaymentStatuses.has(entry.status) ? 'charge.unconfirmed' : 'charge.none')}</span>
      </div>
      {entry.kind === 'order' ? <>
        <p>{t(entry.status === 'held' ? 'order.title.submitted' : entry.status === 'maker_pending' ? 'order.title.waiting_for_maker'
          : entry.status === 'accepted' ? 'order.title.payment_processing' : `order.title.${entry.status}`)}</p>
        <p className="between"><span>{t('checkout.total')}</span><span>{format(entry.totalMinor)}</span></p>
        <Link href={href(`/orders/${entry.orderId}`)}>{ui('order')} {isolate(entry.orderId.slice(0, 8))}</Link>
      </> : <>
        <p>{t(entry.labelKey)}</p>
        {entry.kind === 'rejected' && <>
          <p>{t(`errors.${entry.code}`) === `errors.${entry.code}` ? t('errors.offer_changed') : t(`errors.${entry.code}`)}</p>
          {describeChanges(t, entry.changes ?? entry.offer?.changes ?? [], (minor) => format(minor, entry.offer?.currency)).map((description) => <p key={description}>{description}</p>)}
          {entry.offer && entry.makerId && <>
            <p>{t('checkout.total')} {format(entry.offer.totalMinor, entry.offer.currency)}</p>
            {onReview && <button className="secondary" onClick={() => onReview(entry.makerId!)}>{ui('reviewOffer')}</button>}
          </>}
        </>}
      </>}
    </article>)}
    <p className="between total"><strong>{t('result.total_charged', { amount: format(presentation.totalChargedMinor) })}</strong></p>
  </div>;
}

function ConflictNotice({ error }: { error: unknown }) {
  const { t, href } = useLocale();
  if (!(error instanceof ApiError) || error.code !== 'intent_body_changed') return <ErrorBanner error={error} />;
  const details = IntentBodyChanged.safeParse(error.details);
  const purchase = CheckoutResultSchema.safeParse(error.details.purchase);
  return <div className="notice" role="alert">
    <p>{t('errors.intent_body_changed')}</p>
    {details.success && <p>{details.data.differs.map((key) => t(`change.${key}`)).join(', ')}</p>}
    {purchase.success && <Link href={href(resultPath(purchase.data.clientIntentId))}>{t('duplicate.view')}</Link>}
  </div>;
}

export function BasketPage() {
  const { person } = useApi();
  const { scopeVersion } = useBasket();
  // Rebinding a client for the same durable draft does not replay an already-started hydration.
  const hydrated = useRef<string | null>(null);
  return <AuthGate>{person && <ActiveBasket key={scopeVersion} personId={person.personId} hydrated={hydrated} />}</AuthGate>;
}

function ActiveBasket({ personId, hydrated }: { personId: string; hydrated: RefObject<string | null> }) {
  const { market, refreshMarket, mode, storage } = useApi();
  const real = mode === 'real';
  const checkoutBlocked = real ? market?.checkoutEnabled !== true : market?.checkoutEnabled === false;
  const { cart, error: storageError, flow, edit, refresh, remember, hasLeftCheckoutResult } = useBasket();
  const { t, ui, href, money } = useLocale();
  const router = useRouter();
  const cardKey = `${storage?.cardPrefix ?? 'sah.sandbox.card:'}${personId}`;
  const [card, setCard] = useState<string | undefined>(() => {
    const fallback = real ? undefined : sandboxCards[0];
    try {
      const saved = sessionStorage.getItem(cardKey);
      return real ? (saved && isCardReference(saved) ? saved : undefined)
        : sandboxCards.find((candidate) => candidate === saved) ?? fallback;
    } catch { return fallback; }
  });
  const cardError = real ? cardConfigurationError(card) : null;
  const canAssent = Boolean(card && !cardError && !checkoutBlocked);
  const [step, setStep] = useState<CheckoutStep | null>(null);
  const [recoveryScreen, setRecoveryScreen] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [editing, setEditing] = useState(false);
  const [settingUp, setSettingUp] = useState(false);
  const busyRef = useRef(false);
  const current = useRef(true);
  const groups = cart ? groupByMaker(cart.lines) : [];
  const makerNames = real ? Object.fromEntries(groups.map((group) => [group.makerId, group.makerName])) : sandboxMakerNames;
  const formatEstimate = (minor: number) => money(minor, market?.currency, market?.currencyExponent);
  const screenKey = cart ? JSON.stringify([personId, cart.marketId, cart.cartId, cart.version, cart.generation]) : null;

  useLayoutEffect(() => { current.current = true; return () => { current.current = false; }; }, []);
  useEffect(() => { if (cart) flow?.setSelection(cart, card); }, [cart, card, flow]);

  function showOutcome(result: CheckoutOutcome) {
    if (!current.current || cart?.marketId !== result.result.marketId) return;
    remember(result);
    router.push(href(resultPath(result.result.clientIntentId)));
  }

  useEffect(() => {
    if (!screenKey || !flow || hydrated.current === screenKey || busyRef.current) return;
    hydrated.current = screenKey;
    busyRef.current = true;
    setBusy(true);
    void flow.recoverCheckout().then((result) => {
      if (!result || !current.current) return;
      if (hasLeftCheckoutResult(result)) {
        remember(result);
        setRecoveryScreen(screenKey);
      } else showOutcome(result);
    }).catch((problem: unknown) => {
      if (current.current && !(problem instanceof ApiError && problem.code === 'purchase_in_progress')) setError(problem);
    }).finally(() => {
      busyRef.current = false;
      if (current.current) setBusy(false);
    });
    // The controller is scoped to this persona. Recheck only after a new durable cart/flow hydration.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [screenKey, flow]);

  async function run(task: () => Promise<CheckoutStep | CheckoutOutcome | null>, refreshCart = false) {
    if (busyRef.current || !flow) return;
    busyRef.current = true;
    setBusy(true); setError(null);
    try {
      const next = await task();
      if (!current.current) return;
      if (next?.step === 'result') showOutcome(next);
      else {
        setStep(next);
        if (next?.step === 'unavailable' && next.code === 'market_paused') await refreshMarket().catch(() => {});
      }
      if (refreshCart && current.current) void refresh(true).catch(() => {});
    } catch (problem) {
      if (current.current) {
        setError(problem);
        if (problem instanceof ApiError && problem.code === 'market_paused') void refreshMarket().catch(() => {});
      }
    } finally {
      busyRef.current = false;
      if (current.current) setBusy(false);
    }
  }

  function chooseCard(value?: string) {
    if (!current.current) return;
    if (cart) flow?.setSelection(cart, value);
    try {
      if (value) sessionStorage.setItem(cardKey, value);
      else sessionStorage.removeItem(cardKey);
    } catch { /* The selected card remains available in this view. */ }
    setCard(value); setStep(null); setError(null);
  }

  async function change(listingId: string, quantity: number) {
    setEditing(true); setStep(null); setError(null);
    try {
      await edit((lines) => lines.flatMap((line) => line.listingId !== listingId ? [line]
        : quantity > 0 ? [{ ...line, quantity: Math.min(quantity, 20) }] : []));
    } catch (problem) { setError(problem); }
    finally { setEditing(false); }
  }

  const prompt = step && 'binding' in step && cart && flow?.currentPrompt() === step
    && step.binding.cartId === cart.cartId && step.binding.marketId === cart.marketId && step.binding.generation === cart.generation
    && step.binding.cartVersion === cart.version && step.binding.paymentMethodRef === card ? step : null;
  return <>
    <div className="page-heading"><h1>{t('basket.title')}</h1><p>{t('basket.separate_orders')}</p></div>
    <ConflictNotice error={error ?? storageError ?? cardError} />
    {!cart && !storageError && <p role="status">{ui('loading')}</p>}
    {cart && !cart.lines.length && <section className="empty"><p>{t('basket.empty')}</p><Link className="button" href={href()}>{ui('browse')}</Link></section>}
    {groups.length > 0 && <div className="basket-layout"><div className="stack">
      {groups.map((group) => <section className="panel basket-group" key={group.makerId}>
        <h2>{group.makerName}</h2>
        {group.lines.map((line) => <div className="line between basket-line" key={line.listingId}>
          <div><strong>{line.title}</strong><p className="muted">{money(line.unitPriceMinor, line.currency)} {ui('each')}</p></div>
          <div className="quantity"><button className="secondary" aria-label={ui('decrease', { item: line.title })} disabled={editing || line.quantity <= 1} onClick={() => void change(line.listingId, line.quantity - 1)}>−</button>
            <bdi>{line.quantity}</bdi><button className="secondary" aria-label={ui('increase', { item: line.title })} disabled={editing || line.quantity >= 20} onClick={() => void change(line.listingId, line.quantity + 1)}>+</button></div>
          <button className="text-button" disabled={editing} aria-label={ui('remove', { item: line.title })} onClick={() => void change(line.listingId, 0)}>{t('basket.remove')}</button>
        </div>)}
        <div className="between total"><span>{t('basket.maker_total', { maker: group.makerName })}</span><strong>{formatEstimate(group.totalMinor)}</strong></div>
      </section>)}
    </div><aside className="panel basket-summary">
      <h2>{ui('total')}</h2><p className="price">{formatEstimate(groups.reduce((sum, group) => sum + group.totalMinor, 0))}</p>
      {real ? <div className="stack">
        {card && <p>{ui('card')}: {cardLabel(card, t, ui, true)}</p>}
        <TestCardSetup disabled={busy || checkoutBlocked} onStart={() => {
          setSettingUp(true);
          chooseCard(undefined);
        }} onResult={(reference) => {
          setSettingUp(false);
          if (reference) chooseCard(reference);
        }} />
      </div> : <TestCardPicker value={card ?? sandboxCards[0]} onChange={chooseCard} />}
      <p>{t('checkout.terms')}</p>
      <div className="actions">
        <button disabled={!flow || !canAssent || busy || settingUp || editing} onClick={() => void run(() => flow!.prepareCheckout())}>{t('checkout.review')}</button>
        {(error || step?.step === 'recover' || (screenKey && recoveryScreen === screenKey))
          && <button className="secondary" disabled={busy} onClick={() => void run(() => flow!.recoverCheckout())}>{ui('recover')}</button>}
      </div>
    </aside></div>}
    {busy && <p role="status">{t('checkout.checking')}</p>}
    {step?.step === 'stale' && <p className="notice" role="status">{ui('cartChanged')}</p>}
    {step?.step === 'unavailable' && <div className="notice error" role="alert"><p>{ui('failedPreview')}</p>
      {step.preview?.unavailable.map((entry) => <p key={entry.makerId}><MakerName id={entry.makerId} names={makerNames} /> · {t(`errors.${entry.code}`)}</p>)}
    </div>}
    {prompt && <CheckoutReview prompt={prompt} makerNames={makerNames} real={real} market={market} busy={busy || settingUp || editing || !canAssent}
      onReview={() => { if (canAssent) void run(() => flow!.prepareCheckout()); }}
      onPlace={(action) => { if (canAssent) void run(() => flow!.placeRequest(prompt, action), true); }} />}
  </>;
}

export function CheckoutResultPage({ intent }: { intent?: string }) {
  const { person } = useApi();
  const { scopeVersion } = useBasket();
  const { ui, href } = useLocale();
  return <AuthGate>{person && intent ? <ResultPage key={`${scopeVersion}:${intent}`} intent={intent} />
    : <Link href={href('/basket')}>{ui('backToBasket')}</Link>}</AuthGate>;
}

type ReceiptRead = {
  from: CheckoutHistory;
  receipts: CheckoutResult[];
  outcome?: CheckoutOutcome;
};

function isRetryableReceiptError(error: unknown) {
  return error instanceof ApiError && (error.code === 'network_error' || error.status === 429 || error.status >= 500);
}

function ResultPage({ intent }: { intent: string }) {
  const { client, market, marketId = market?.id ?? sandboxMarketId, mode } = useApi();
  const real = mode === 'real';
  const checkoutBlocked = real ? market?.checkoutEnabled !== true : market?.checkoutEnabled === false;
  const { flow, cart, outcomes, history, remember, rememberReceipt, refresh, startNewRequest, leaveCheckoutResult } = useBasket();
  const { t, ui, href } = useLocale();
  const router = useRouter();
  const [error, setError] = useState<unknown>(null);
  const [step, setStep] = useState<CheckoutStep | null>(null);
  const [busy, setBusy] = useState(false);
  const runId = useRef(0);
  const repeating = useRef(false);
  const makerNames = real ? Object.fromEntries((cart?.lines ?? []).map(({ makerId, makerName }) => [makerId, makerName])) : sandboxMakerNames;
  const scopedOutcome = Object.hasOwn(outcomes, intent) ? outcomes[intent] : undefined;
  const tracked = scopedOutcome?.result.marketId === marketId ? scopedOutcome : undefined;
  const latest = useRef({ history, outcomes });
  latest.current = { history, outcomes };
  const load = useCallback(async (): Promise<ReceiptRead> => {
    const { history: from, outcomes: current } = latest.current;
    const processingOutcome = (id: string) => {
      const outcome = Object.hasOwn(current, id) ? current[id] : undefined;
      return outcome?.result.status === 'processing' && outcome.result.marketId === marketId ? outcome : undefined;
    };
    const root = processingOutcome(intent);
    // Read the canonical receipt through the controller so completion also retires its bound outcome.
    if (root && flow) return { from, receipts: [], outcome: await flow.pollOutcome(root) };
    const historyClient = {
      // A tracked revision is updated separately by its controller poll.
      intent: async (id: string) => {
        const revision = processingOutcome(id);
        return flow && revision ? revision.result : client.intent(id);
      },
    };
    return { from, receipts: await readPurchaseHistory(historyClient, intent, marketId, from) };
  }, [client, flow, intent, marketId]);
  const read = useRead(load);
  const known = Object.hasOwn(history, intent) ? history[intent] : undefined;
  const result = (known?.marketId === marketId ? known : undefined) ?? tracked?.result ?? read.value?.receipts[0];
  const presentation = (known?.marketId === marketId ? presentCheckoutHistory(history, intent) : null)
    ?? (result ? presentCheckoutResult(result) : null);
  const receiptMakerLabel = useReceiptMakerLabel(presentation?.makers.map(({ makerId }) => makerId) ?? [], makerNames);
  const activePrompt = step && 'binding' in step && flow?.currentPrompt() === step && cart
    && step.binding.cartId === cart.cartId && step.binding.marketId === cart.marketId
    && step.binding.cartVersion === cart.version && step.binding.generation === cart.generation ? step : null;
  const processing = Object.values(history).find((receipt) => receipt.status === 'processing'
    && receipt.marketId === marketId && isLinkedPurchase(receipt, intent, history));
  const inFlight = Object.values(outcomes).find((candidate) => candidate?.result.status === 'processing'
    && candidate.result.marketId === marketId && isLinkedPurchase(candidate.result, intent, history));
  const hasRevision = Object.values(history).some((receipt) => receipt.revises && isLinkedPurchase(receipt, intent, history));
  const repeatReceipt = result && flow && (!tracked || tracked.disposition === 'claimed')
    && !read.pending && !read.error && !processing && !inFlight && !hasRevision && !activePrompt
    && step?.step !== 'recover' && canRepeatReceipt(cart, result) ? result : null;
  const poll = useCallback(async (): Promise<ReceiptRead> => {
    const from = latest.current.history;
    if (inFlight && flow) return { from, receipts: [], outcome: await flow.pollOutcome(inFlight) };
    if (!processing) return load();
    const receipt = processing.lookup === undefined ? {
      ...processing, lookup: `/v1/checkout-intents/${encodeURIComponent(processing.clientIntentId)}`,
    } : processing;
    return { from, receipts: [await pollCheckoutReceipt(client, receipt)] };
  }, [client, flow, inFlight, load, processing]);

  useEffect(() => {
    const completed = read.value;
    if (!completed) return;
    if (completed.outcome) remember(completed.outcome, completed.from);
    for (const receipt of completed.receipts) rememberReceipt(receipt, completed.from);
  }, [read.value, remember, rememberReceipt]);

  useEffect(() => {
    if (read.pending || (!inFlight && !processing) || (read.error && !isRetryableReceiptError(read.error))) return;
    const timer = window.setTimeout(() => {
      void read.reload({ background: true, task: poll });
    }, read.error ? 3500 : 1200);
    return () => window.clearTimeout(timer);
  }, [inFlight, processing, poll, read.error, read.pending, read.reload, read.settled]);

  function refreshResult() {
    setError(null);
    void read.reload({ background: true, task: inFlight || processing ? poll : load });
  }

  useLayoutEffect(() => () => { runId.current++; }, []);

  async function run(task: () => Promise<CheckoutStep | CheckoutOutcome>, refreshCart = false) {
    const id = ++runId.current;
    setBusy(true); setError(null);
    try {
      const next = await task();
      if (id !== runId.current) return;
      if (next.step === 'result') {
        remember(next);
        if (!next.result.revises || next.disposition !== 'own') router.push(href(resultPath(next.result.clientIntentId)));
        setStep(null);
      } else setStep(next);
      if (refreshCart && id === runId.current) void refresh(true).catch(() => {});
    } catch (problem) { if (id === runId.current) setError(problem); }
    finally { if (id === runId.current) setBusy(false); }
  }

  function permitsNewAssent(reference?: string) {
    const problem = real ? cardConfigurationError(reference) : null;
    if (problem) setError(problem);
    return !problem;
  }

  async function revise(makerId: string) {
    if (!flow || !cart || !result || checkoutBlocked) return;
    const candidates = [result, ...Object.values(history).filter((value) => value.revises?.makerId === makerId && value.rejected.some((entry) => entry.makerId === makerId))]
      .filter((value) => value.rejected.some((entry) => entry.makerId === makerId && entry.offer));
    const parent = candidates.filter((value) => isLinkedPurchase(value, intent, history))
      .sort((a, b) => Date.parse(a.createdAt) - Date.parse(b.createdAt)).at(-1);
    if (!parent || !permitsNewAssent(parent.paymentMethodRef)) return;
    flow.setSelection(cart, parent.paymentMethodRef);
    await run(() => flow.prepareRevision(parent, makerId));
  }

  async function finish() {
    const id = ++runId.current;
    setBusy(true);
    try {
      if (tracked && flow && cart && tracked.disposition === 'own' && await flow.acknowledge(tracked)) {
        await refresh(true);
      }
      if (id === runId.current) {
        if (tracked) leaveCheckoutResult(tracked);
        router.push(href());
      }
    } catch (problem) { if (id === runId.current) { setError(problem); setBusy(false); } }
  }

  async function repeat() {
    if (!repeatReceipt || checkoutBlocked || repeating.current) return;
    const id = ++runId.current;
    repeating.current = true;
    setBusy(true); setError(null);
    try {
      await startNewRequest(repeatReceipt);
      if (id === runId.current) router.push(href('/basket'));
    } catch (problem) {
      if (id === runId.current) setError(problem);
    } finally {
      repeating.current = false;
      if (id === runId.current) setBusy(false);
    }
  }

  return <div className="narrow">
    <Link className="back" href={href('/orders')}>{t('nav.orders')}</Link>
    <h1>{t('result.title')}</h1>
    <ConflictNotice error={error ?? read.error} />
    {!result && read.pending && <p role="status">{ui('loading')}</p>}
    {!result && read.error ? <button onClick={refreshResult}>{ui('refresh')}</button> : null}
    {result && <>
      {result.status === 'complete' && (tracked?.disposition === 'earlier' || (tracked?.disposition === 'own' && tracked.alreadySent))
        && <p className="notice" role="status">{t('result.earlier_request')}</p>}
      {(tracked?.disposition === 'claimed' || result.claimedBy) && <p className="notice" role="status">{t('result.claimed_by_other_device')}</p>}
      {(processing || inFlight || result.status === 'processing') && <p className="notice" role="status">{t('result.processing')}</p>}
      <p>{ui('card')} {cardLabel(result.paymentMethodRef, t, ui, real)}</p>
      <ResultRows result={result} presentation={presentation ?? undefined} market={market} makerNames={makerNames} receiptMakerLabel={receiptMakerLabel}
        onReview={flow && cart && result.paymentMethodRef && !checkoutBlocked ? (makerId) => void revise(makerId) : undefined} />
      <div className="actions footer-actions">
        <button onClick={() => void finish()} disabled={busy}>{ui('finish')}</button>
        {tracked?.disposition === 'own' && result.status === 'complete' && !result.orders.length && result.rejected.length > 0
          && <button className="secondary" disabled={busy || !flow || checkoutBlocked}
            onClick={() => {
              if (permitsNewAssent(result.paymentMethodRef)) void run(() => flow!.sendAgain(tracked), true);
            }}>{t('checkout.send_again')}</button>}
        {repeatReceipt && <button className="secondary" disabled={busy || checkoutBlocked}
          onClick={() => void repeat()}>{t('duplicate.send_new')}</button>}
        <button className="secondary" onClick={refreshResult}>{ui('refresh')}</button>
      </div>
    </>}
    {step?.step === 'stale' && <p className="notice" role="status">{ui('cartChanged')}</p>}
    {step?.step === 'unavailable' && <p className="notice" role="alert">{ui('failedPreview')}</p>}
    {activePrompt && <CheckoutReview prompt={activePrompt} busy={busy || checkoutBlocked} real={real} makerNames={makerNames} market={market}
      onReview={() => { if (permitsNewAssent(activePrompt.binding.paymentMethodRef)) void run(() => flow!.prepareCheckout()); }}
      onPlace={(action) => {
        if (permitsNewAssent(activePrompt.binding.paymentMethodRef)) void run(() => flow!.placeRequest(activePrompt, action), true);
      }} />}
  </div>;
}

export function MyOrdersPage() {
  const { person, market, marketId = market?.id ?? sandboxMarketId } = useApi();
  return <AuthGate>{person && <OrderHistory key={`${person.personId}:${marketId}`} />}</AuthGate>;
}

type OrderHistoryData = { history: IntentList; orders: Order[] };

function historyDenied(error: unknown): error is ApiError {
  return error instanceof ApiError && (error.status === 401 || error.status === 403);
}

async function historyPart<T>(load: Promise<T>): Promise<{ value: T } | { error: unknown }> {
  try {
    return { value: await load };
  } catch (error) {
    if (historyDenied(error)) throw error;
    return { error };
  }
}

async function readOrderHistory(load: () => Promise<OrderHistoryData>) {
  try {
    return { data: await load() };
  } catch (error) {
    if (historyDenied(error)) return { denial: error };
    throw error;
  }
}

function OrderHistory() {
  const { client, market, marketId = market?.id ?? sandboxMarketId, mode } = useApi();
  const { t, ui, time, href } = useLocale();
  const fetchHistory = useCallback(() => readOrderHistory(async () => {
    // Either response can deny access. Let a denial take precedence over a sibling transport error.
    const [history, orders] = await Promise.all([historyPart(client.intents()), historyPart(client.orders())]);
    if ('error' in history) throw history.error;
    if ('error' in orders) throw orders.error;
    return { history: history.value, orders: orders.value.orders };
  }), [client]);
  const read = useRead(fetchHistory);
  const data = read.value?.data;
  const cursor = data?.history.nextCursor;

  function more() {
    if (!data || !cursor || read.pending) return;
    void read.reload({ background: true, task: () => readOrderHistory(async () => {
      const page = await client.intents(cursor);
      return { ...data, history: { ...page, intents: [...data.history.intents, ...page.intents] } };
    }) });
  }

  const purchases = [...new Map((data?.history.intents ?? []).filter((result) => result.marketId === marketId)
    .map((result) => [result.clientIntentId, result])).values()]
    .map((result) => ({ result, presentation: presentCheckoutResult(result) }));
  // The all-market order response has no market field. A selected-market receipt establishes scope.
  const orders = (data?.orders ?? []).filter((order) => purchases.some(({ result }) =>
    result.sessionId === order.sessionId && result.orders.some((summary) =>
      summary.sellerOrderId === order.id && summary.makerId === order.maker.id)));
  const makerNames = mode === 'real' ? Object.fromEntries(orders.map((order) => [order.maker.id, order.maker.publicName])) : sandboxMakerNames;
  const receiptMakerLabel = useReceiptMakerLabel(
    purchases.flatMap(({ presentation }) => presentation.makers.map(({ makerId }) => makerId)), makerNames);
  return <div className="narrow">
    <div className="between"><h1>{t('nav.orders')}</h1>
      <button type="button" className="secondary" disabled={read.pending && !data} onClick={() => void read.reload()}>{ui('refresh')}</button>
    </div>
    <ErrorBanner error={read.value?.denial ?? read.error} />
    {read.pending && !data && <p role="status">{ui('loading')}</p>}
    {data && !purchases.length && !cursor && !orders.length && <p className="empty">{ui('noOrders')}</p>}
    {(purchases.length > 0 || cursor) && <section className="stack"><h2>{t('orders.checkouts')}</h2>
      {purchases.map(({ result, presentation }) => <article key={result.clientIntentId} className="panel stack order-list">
        <div><h3><Link href={href(resultPath(result.clientIntentId))}>{ui('order')} {isolate(result.clientIntentId.slice(0, 8))}</Link></h3>
          <p>{time(result.createdAt, market?.timezone)}</p></div>
        <ResultRows result={result} presentation={presentation} market={market} makerNames={makerNames} receiptMakerLabel={receiptMakerLabel} />
      </article>)}
      {cursor && <button className="secondary" onClick={more} disabled={read.pending}>{t('orders.load_more')}</button>}
    </section>}
    {orders.length > 0 && <section className="stack history-orders"><h2>{ui('order')}</h2>
      {orders.map((order) => <article className="panel between order-list" key={order.id}>
        <div><h3><Link href={href(`/orders/${order.id}`)}>{order.maker.publicName}</Link></h3><p>{t(presentOrder(order, 'customer').titleKey)}</p></div>
        <OrderCharge order={order} />
      </article>)}
    </section>}
  </div>;
}
