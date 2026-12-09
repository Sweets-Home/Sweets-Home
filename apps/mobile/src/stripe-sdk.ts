import { ApiError } from '@sah/contracts';
import type { StripeReturnIntent } from './stripe-link';

/** Metro uses the native implementation only on native platforms. */
export async function withNativeStripe<T>(
  _intent: StripeReturnIntent,
  _guard: () => void,
  _task: (sdk: typeof import('@stripe/stripe-react-native')) => Promise<T>,
): Promise<T> {
  throw new ApiError(0, 'stripe_native_required');
}
