'use client';

import { Elements, PaymentElement, useElements, useStripe } from '@stripe/react-stripe-js';
import type { Stripe } from '@stripe/stripe-js';
import { loadStripe } from '@stripe/stripe-js/pure';
import { ApiError, remainingMs } from '@sah/contracts';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useApi } from '../lib/api';
import { useLocale } from '../lib/locale';
import { ErrorBanner } from './common';

const stripeProblem = (code: string) => new ApiError(0, code);

function stripeMethodId(method: string | { id: string } | null | undefined) {
  return typeof method === 'string' ? method : method?.id ?? null;
}

function publicTestKey() {
  const key = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY ?? '';
  return /^pk_test_[A-Za-z0-9_]+$/.test(key) ? key : null;
}

function stripeTestKey() {
  const key = publicTestKey();
  if (!key) throw stripeProblem('stripe_test_key');
  return key;
}

async function loadTestStripe(key: string) {
  const stripe = await loadStripe(key).catch(() => null);
  if (!stripe) throw stripeProblem('stripe_load_failed');
  return stripe;
}

export function isCardReference(value: string): boolean {
  return /^pm_[A-Za-z0-9_]+$/.test(value) && !value.includes('_secret_');
}

function isStripeCardReference(value: string): boolean {
  return isCardReference(value) && !value.startsWith('pm_fake_');
}

export function cardConfigurationError(reference?: string) {
  // Older scoped selections store only the reference. The sandbox fake owns the pm_fake_ namespace.
  return reference && isStripeCardReference(reference) && !publicTestKey() ? stripeProblem('stripe_test_key') : null;
}

/** Keep async work scoped to the visible form and the exact authenticated API session. */
function usePaymentOperation() {
  const { client, isSessionCurrent, marketId, person, storage } = useApi();
  const operation = useRef<AbortController | null>(null);

  const cancel = useCallback(() => {
    operation.current?.abort();
    operation.current = null;
  }, []);

  useLayoutEffect(() => cancel, [cancel, client, isSessionCurrent, marketId, person?.personId, storage?.scope]);

  function begin() {
    if (operation.current || !isSessionCurrent()) return null;
    const controller = new AbortController();
    operation.current = controller;
    return () => !controller.signal.aborted && isSessionCurrent();
  }

  return { begin, cancel };
}

type CardForm = {
  setupId: string;
  clientSecret: string;
  stripe: Stripe;
  current: () => boolean;
};

export function TestCardSetup({ disabled, onStart, onResult }: {
  disabled?: boolean;
  onStart: () => void;
  onResult: (reference?: string) => void;
}) {
  const { client, setupFakeCard } = useApi();
  const { locale, t, ui } = useLocale();
  const operation = usePaymentOperation();
  const [pending, setPending] = useState(false);
  const [form, setForm] = useState<CardForm | null>(null);
  const [error, setError] = useState<unknown>(null);

  function finish(reference?: string) {
    operation.cancel();
    setPending(false);
    setForm(null);
    onResult(reference);
  }

  function fail(problem: unknown, current: () => boolean) {
    if (!current()) return;
    setError(problem instanceof ApiError ? problem : stripeProblem('stripe_setup_failed'));
    finish();
  }

  async function start() {
    if (disabled) return;
    const current = operation.begin();
    if (!current) return;
    onStart();
    setError(null);
    setPending(true);
    try {
      const setup = await client.setupPayment();
      if (!current()) return;
      if (setup.provider === 'fake') {
        const reference = await setupFakeCard(setup);
        if (!current()) return;
        if (!isCardReference(reference) || isStripeCardReference(reference)) throw stripeProblem('sandbox_payment_unavailable');
        finish(reference);
        return;
      }
      const key = stripeTestKey();
      if (!/^seti_[A-Za-z0-9_]+$/.test(setup.setupId) || setup.setupId.includes('_secret_')
        || !setup.clientSecret.startsWith(`${setup.setupId}_secret_`)
        || !/^seti_[A-Za-z0-9_]+_secret_[A-Za-z0-9_]+$/.test(setup.clientSecret)) throw stripeProblem('stripe_setup_failed');
      const stripe = await loadTestStripe(key);
      if (current()) setForm({ setupId: setup.setupId, clientSecret: setup.clientSecret, stripe, current });
    } catch (problem) { fail(problem, current); }
  }

  async function complete(setup: CardForm, confirmedReference: string) {
    if (!setup.current()) return;
    try {
      const { paymentMethodRef } = await client.completePayment(setup.setupId);
      if (!setup.current()) return;
      if (paymentMethodRef !== confirmedReference) throw stripeProblem('stripe_setup_failed');
      finish(paymentMethodRef);
    } catch (problem) { fail(problem, setup.current); }
  }

  return <div className="stack">
    {!pending && <button type="button" className="secondary" disabled={disabled} onClick={() => void start()}>{ui('cardSetup')}</button>}
    {pending && !form && <p role="status">{ui('cardSettingUp')}</p>}
    {form && <Elements stripe={form.stripe} options={{ clientSecret: form.clientSecret, locale }}>
      <StripeCardForm setup={form} disabled={disabled} onComplete={(reference) => complete(form, reference)}
        onFailure={(code) => fail(stripeProblem(code), form.current)} />
    </Elements>}
    {pending && <button type="button" className="secondary" onClick={() => finish()}>{t('payment.cancel_card_setup')}</button>}
    <ErrorBanner error={error} />
  </div>;
}

function StripeCardForm({ setup, disabled, onComplete, onFailure }: {
  setup: CardForm;
  disabled?: boolean;
  onComplete: (reference: string) => Promise<void>;
  onFailure: (code: string) => void;
}) {
  const stripe = useStripe();
  const elements = useElements();
  const { t } = useLocale();
  const [ready, setReady] = useState(false);
  const [pending, setPending] = useState(false);
  const [validationError, setValidationError] = useState(false);
  const saving = useRef(false);

  async function save() {
    if (!stripe || !elements || !ready || disabled || saving.current || !setup.current()) return;
    saving.current = true;
    setPending(true);
    setValidationError(false);
    try {
      // The backend restricts this SetupIntent to cards. Keep confirmation in this view.
      const result = await stripe.confirmSetup({ elements, redirect: 'if_required' });
      if (!setup.current()) return;
      if (result.error?.type === 'validation_error') {
        setValidationError(true);
        return;
      }
      const intent = result.setupIntent;
      const method = stripeMethodId(intent?.payment_method);
      if (result.error || intent?.id !== setup.setupId || intent.status !== 'succeeded' || intent.livemode !== false
        || !method || !isStripeCardReference(method)) {
        onFailure('stripe_setup_failed');
        return;
      }
      await onComplete(method);
    } catch { if (setup.current()) onFailure('stripe_setup_failed'); }
    finally {
      if (setup.current()) {
        saving.current = false;
        setPending(false);
      }
    }
  }

  return <>
    <PaymentElement onReady={() => setReady(true)} onLoadError={() => onFailure('stripe_load_failed')}
      options={{ wallets: { applePay: 'never', googlePay: 'never', link: 'never' } }} />
    {(!ready || pending) && <p role="status">{t(ready ? 'payment.saving_test_card' : 'payment.loading_card_fields')}</p>}
    <ErrorBanner error={validationError ? stripeProblem('stripe_setup_failed') : null} />
    <button type="button" disabled={disabled || !ready || !stripe || !elements || pending} onClick={() => void save()}>{t('payment.save_test_card')}</button>
  </>;
}

export function BankVerification({ orderId, intentRef, until, serverNow, fetchedAt, onDone }: {
  orderId: string;
  intentRef?: string | null;
  until: string | null;
  serverNow: string;
  fetchedAt: number;
  onDone: () => Promise<void>;
}) {
  const { client } = useApi();
  const { t } = useLocale();
  const operation = usePaymentOperation();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const latestClock = useRef({ until, serverNow, fetchedAt });
  useLayoutEffect(() => { latestClock.current = { until, serverNow, fetchedAt }; }, [until, serverNow, fetchedAt]);

  async function verify() {
    const current = operation.begin();
    if (!current) return;
    setPending(true);
    setError(null);

    function checkDeadline(actionUntil?: string) {
      const now = Date.now();
      const latest = latestClock.current;
      // A polling response may narrow the window. The original deadline always applies.
      if (!until || !latest.until || remainingMs(until, serverNow, fetchedAt, now) === 0
        || remainingMs(latest.until, latest.serverNow, latest.fetchedAt, now) === 0
        || (actionUntil && Math.min(remainingMs(actionUntil, serverNow, fetchedAt, now),
          remainingMs(actionUntil, latest.serverNow, latest.fetchedAt, now)) === 0)) {
        throw stripeProblem('payment_action_unavailable');
      }
    }

    try {
      checkDeadline();
      const action = await client.paymentAction(orderId);
      if (!current()) return;
      if (action.provider !== 'stripe') throw stripeProblem('payment_action_unavailable');
      const key = stripeTestKey();
      const intentId = /^(pi_[A-Za-z0-9_]+?)_secret_[A-Za-z0-9_]+$/.exec(action.clientSecret)?.[1];
      if (!intentId || (intentRef && intentRef !== intentId) || !isStripeCardReference(action.paymentMethodRef)) {
        throw stripeProblem('payment_action_unavailable');
      }
      checkDeadline(action.until);
      const stripe = await loadTestStripe(key);
      if (!current()) return;
      checkDeadline(action.until);
      const result = await stripe.confirmCardPayment(action.clientSecret, { payment_method: action.paymentMethodRef });
      if (!current()) return;
      checkDeadline(action.until);

      const payment = result.paymentIntent ?? result.error?.payment_intent;
      const method = stripeMethodId(payment?.payment_method);
      const errorMethod = result.error?.payment_method?.id;
      const succeeded = !result.error && payment && method === action.paymentMethodRef
        && (payment.status === 'succeeded' || payment.status === 'processing' || payment.status === 'requires_capture');
      const failedBankCheck = result.error?.code === 'payment_intent_authentication_failure'
        && payment?.status === 'requires_payment_method' && (!errorMethod || errorMethod === action.paymentMethodRef)
        && (method === null || method === action.paymentMethodRef);
      if (payment?.id !== intentId || payment.livemode !== false || (!succeeded && !failedBankCheck)) {
        throw stripeProblem('stripe_verification_failed');
      }

      // The SDK outcome only permits reconciliation. The server owns the displayed order state.
      await client.completePaymentAction(orderId);
      if (current()) await onDone();
    } catch (problem) {
      if (current()) setError(problem instanceof ApiError ? problem : stripeProblem('stripe_verification_failed'));
    } finally {
      if (current()) { operation.cancel(); setPending(false); }
    }
  }

  return <>
    <button type="button" disabled={pending} onClick={() => void verify()}>{t('payment.continue_to_bank')}</button>
    {pending && <p role="status">{t('payment.verifying_with_bank')}</p>}
    <ErrorBanner error={error} />
  </>;
}
