import { ApiError } from '@sah/contracts';
import Constants, { ExecutionEnvironment } from 'expo-constants';
import { addEventListener } from 'expo-linking';
import { paymentReturnMatches, paymentScheme, type StripeReturnIntent } from './stripe-link';

let busy = false;

export async function withNativeStripe<T>(
  intent: StripeReturnIntent,
  guard: () => void,
  task: (sdk: typeof import('@stripe/stripe-react-native')) => Promise<T>,
): Promise<T> {
  const publishableKey = process.env.EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY;
  if ((!__DEV__ && process.env.EXPO_PUBLIC_APP_MODE === 'sandbox') || !publishableKey || !/^pk_test_[A-Za-z0-9_]+$/.test(publishableKey)) {
    throw new ApiError(0, 'stripe_test_key');
  }
  if (Constants.executionEnvironment === ExecutionEnvironment.StoreClient) {
    throw new ApiError(0, 'stripe_native_required');
  }
  // PaymentSheet and the native 3DS handler use shared SDK state. Keep only one
  // native operation in flight even if its screen has already been retired.
  if (busy) throw new ApiError(0, 'stripe_load_failed');
  busy = true;
  try {
    guard();
    let sdk: typeof import('@stripe/stripe-react-native');
    try {
      sdk = require('@stripe/stripe-react-native');
      await sdk.initStripe({ publishableKey, urlScheme: paymentScheme });
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError(0, 'stripe_load_failed');
    }
    guard();
    let listening = true;
    const subscription = addEventListener('url', ({ url }) => {
      if (!listening || !paymentReturnMatches(url, intent)) return;
      try {
        guard();
        void sdk.handleURLCallback(url).catch(() => {});
      } catch {
        // An unbound or expired callback cannot resume a retired operation.
      }
    });
    try {
      return await task(sdk);
    } finally {
      listening = false;
      subscription.remove();
    }
  } finally {
    busy = false;
  }
}
