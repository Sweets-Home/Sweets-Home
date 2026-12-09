import { isPaymentReturn } from '../src/stripe-link';

export function redirectSystemPath({ path, initial }: { path: string; initial: boolean }): string | null {
  // Only an active native SDK operation can consume its callback. A cold start
  // has no matching operation, and callback parameters never become route state.
  if (isPaymentReturn(path)) return initial ? '/' : null;
  return path;
}
