import { ApiError, type Order } from '@sah/contracts';
import { useRef, useState } from 'react';
import { useApi } from '../api';
import { useCopy } from '../copy';
import { LocalizedText, useLocale } from '../locale';
import { usePaymentOperation } from '../payment-operation';
import { isIntentReference, paymentUnavailable, verifyStripePayment } from '../stripe-payment';
import { Action } from './CheckoutReview';
import { ErrorBanner } from './ErrorBanner';

export type OrderRead = { order: Order; wallTime: number; monotonicTime: number; fetchedAt: number };

function actionVisible(order: Order): boolean {
  return order.status === 'accepted' && order.paymentStatus === 'action_required' && !order.cancellationRequested
    && order.nextActions.includes('complete_payment_action');
}

function actionAttempt(order: Order) {
  if (!actionVisible(order)) return null;
  const number = Math.max(...order.payment.attempts.map((attempt) => attempt.attemptNo));
  const latest = order.payment.attempts.filter((attempt) => attempt.attemptNo === number);
  return latest.length === 1 && latest[0].status === 'action_required' ? latest[0] : null;
}

export function verificationIdentity(order: Order): string {
  const latest = actionAttempt(order);
  return JSON.stringify([order.id, latest?.attemptNo, latest?.providerRef]);
}

function stillOpen(read: OrderRead, until = read.order.deadlines.retryDeadlineAt): boolean {
  const elapsed = Math.max(0, Date.now() - read.wallTime, performance.now() - read.monotonicTime);
  return until !== null && Date.parse(until) - Date.parse(read.order.serverNow) > elapsed;
}

export function PaymentVerification({ read, latest, isViewCurrent, onClose, onDone }: {
  read: OrderRead;
  latest: () => OrderRead | null;
  isViewCurrent: () => boolean;
  onClose: () => void;
  onDone: () => Promise<void>;
}) {
  const { mode } = useApi();
  const { t } = useLocale();
  const copy = useCopy();
  const original = useRef(read).current;
  const identity = verificationIdentity(original.order);
  const originalAttempt = actionAttempt(original.order);
  const intentRef = originalAttempt?.providerRef ?? null;
  const operation = usePaymentOperation(isViewCurrent);
  const [fake, setFake] = useState(mode === 'fixture');
  const [error, setError] = useState<unknown>(null);

  async function verify(outcome?: 'succeeded' | 'failed') {
    let actionUntil: string | undefined;
    const attempt = operation.start(() => {
      const current = latest();
      if (!current || verificationIdentity(current.order) !== identity
        || !actionVisible(current.order) || (current.order.payment.attempts.length > 0 && !actionAttempt(current.order))
        || !stillOpen(original) || !stillOpen(current)
        || (actionUntil !== undefined && (!stillOpen(original, actionUntil) || !stillOpen(current, actionUntil)))) {
        throw paymentUnavailable();
      }
    });
    if (!attempt) return;
    setError(null);
    try {
      const client = attempt.client();
      const orderId = original.order.id;
      const action = await client.paymentAction(orderId);
      actionUntil = action.until;
      attempt.guard();
      if (action.provider === 'fake') {
        if (!outcome) { setFake(true); return; }
        await client.completePaymentAction(orderId);
        attempt.guard();
        await client.dev.approvePaymentAction(orderId, outcome);
      } else {
        // The visible latest attempt must already identify the original PI.
        if (outcome || !isIntentReference(intentRef)) throw paymentUnavailable();
        const recordedAuthentication = originalAttempt?.failureCode === 'authentication_required';
        if (!await verifyStripePayment(action, intentRef, recordedAuthentication, attempt.guard)) return;
        attempt.guard();
        await client.completePaymentAction(orderId);
      }
      if (attempt.current()) await onDone();
    } catch (problem) {
      if (attempt.current()) setError(problem instanceof ApiError ? problem : new ApiError(0, 'stripe_verification_failed'));
    } finally {
      attempt.finish();
    }
  }

  return <>
    {fake ? <>
      <Action label={t('payment.approve_test_verification')} busy={operation.pending} onPress={() => void verify('succeeded')} primary />
      <Action label={t('payment.reject_test_verification')} busy={operation.pending} onPress={() => void verify('failed')} />
    </> : <Action label={t('payment.continue_to_bank')} busy={operation.pending} onPress={() => void verify()} primary />}
    {operation.pending && <LocalizedText accessibilityLiveRegion="polite">{t('payment.verifying_with_bank')}</LocalizedText>}
    <ErrorBanner error={error} />
    <Action label={copy('close')} onPress={() => { operation.cancel(); onClose(); }} />
  </>;
}
