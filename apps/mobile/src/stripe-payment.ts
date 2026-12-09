import { ApiError, type PaymentAction, type PaymentSetup } from '@sah/contracts';
import { paymentReturnURL } from './stripe-link';
import { withNativeStripe } from './stripe-sdk';

export const paymentUnavailable = () => new ApiError(409, 'payment_action_unavailable');

function reference(value: string, prefix: string): boolean {
  return value.startsWith(`${prefix}_`) && /^[A-Za-z0-9_]+$/.test(value)
    && value.length > prefix.length + 1 && !value.includes('_secret_');
}

function matchesSecret(secret: string, id: string, prefix: string): boolean {
  const parts = secret.split('_secret_');
  return reference(id, prefix) && parts.length === 2 && parts[0] === id && /^[A-Za-z0-9_]+$/.test(parts[1]);
}

export function isIntentReference(value: string | null): value is string {
  return value !== null && reference(value, 'pi');
}

export function isCardReference(value: string): boolean {
  return reference(value, 'pm');
}

function methodId(intent: { paymentMethod?: { id: string } | null; paymentMethodId?: string | null }): string | null | undefined {
  const attached = intent.paymentMethod?.id;
  const legacy = intent.paymentMethodId;
  if (attached && legacy && attached !== legacy) return undefined;
  return attached || legacy || null;
}

export async function collectStripeCard(setup: PaymentSetup, guard: () => void): Promise<string | null> {
  const failure = () => new ApiError(0, 'stripe_setup_failed');
  if (!matchesSecret(setup.clientSecret, setup.setupId, 'seti')) throw failure();
  return withNativeStripe({ kind: 'setup_intent', id: setup.setupId, clientSecret: setup.clientSecret }, guard, async (sdk) => {
    const form = await sdk.initPaymentSheet({
      merchantDisplayName: 'Online Cook Portal',
      setupIntentClientSecret: setup.clientSecret,
      returnURL: paymentReturnURL,
      link: { display: sdk.LinkDisplay.NEVER },
    });
    guard();
    if (form.error) throw failure();
    const result = await sdk.presentPaymentSheet();
    guard();
    if (result.error?.code === 'Canceled') return null;
    if (result.error) throw failure();
    // PaymentSheet's successful presentation does not return a SetupIntent.
    const retrieved = await sdk.retrieveSetupIntent(setup.clientSecret);
    guard();
    const intent = retrieved.setupIntent;
    const method = intent && methodId(intent);
    if (retrieved.error || intent?.id !== setup.setupId || intent.status !== 'Succeeded'
      || intent.livemode !== false || !method || !isCardReference(method)) throw failure();
    return method;
  });
}

export async function verifyStripePayment(
  action: PaymentAction,
  intentRef: string,
  recordedAuthentication: boolean,
  guard: () => void,
): Promise<boolean> {
  const failure = () => new ApiError(0, 'stripe_verification_failed');
  const { clientSecret, paymentMethodRef } = action;
  if (!matchesSecret(clientSecret, intentRef, 'pi') || !isCardReference(paymentMethodRef)) {
    throw paymentUnavailable();
  }
  return withNativeStripe({ kind: 'payment_intent', id: intentRef, clientSecret }, guard, async (sdk) => {
    const retrieved = await sdk.retrievePaymentIntent(clientSecret);
    guard();
    const intent = retrieved.paymentIntent;
    if (retrieved.error || intent?.id !== intentRef || intent.livemode !== false) throw failure();
    const method = methodId(intent);
    const lastError = intent.lastPaymentError;
    const failedMethod = lastError?.paymentMethod?.id;
    const codes = [lastError?.code, lastError?.declineCode];
    const freshAuthentication = codes.includes('authentication_required');
    const conflictingError = codes.some((code) => code && code !== 'authentication_required'
      && !(code === 'card_declined' && freshAuthentication));
    const needsMethod = intent.status === 'RequiresPaymentMethod';
    if (conflictingError || (failedMethod != null && failedMethod !== paymentMethodRef)
      || (method !== paymentMethodRef && !(needsMethod && recordedAuthentication && method === null))) throw failure();
    // Stripe can clear lastPaymentError. The original attempt's recorded
    // authentication requirement then supplies the evidence for reconfirmation.
    const result = intent.status === 'RequiresAction'
      ? await sdk.handleNextAction(clientSecret, paymentReturnURL)
      : needsMethod && (freshAuthentication || (recordedAuthentication && lastError == null))
        ? await sdk.confirmPayment(clientSecret, { paymentMethodType: 'Card', paymentMethodData: { paymentMethodId: paymentMethodRef } })
        : null;
    guard();
    if (result?.error?.code === 'Canceled') return false;
    const verified = result?.paymentIntent;
    if (!result || result.error || verified?.id !== intentRef || verified.livemode !== false
      || methodId(verified) !== paymentMethodRef || !['Succeeded', 'Processing', 'RequiresCapture'].includes(verified.status)) {
      throw failure();
    }
    return true;
  });
}
