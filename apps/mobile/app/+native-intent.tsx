import { isPaymentReturn } from '../src/stripe-link';
import { approvedLink, invite } from '../src/screens/plan05/Share';

export function redirectSystemPath({ path, initial }: { path: string; initial: boolean }): string | null {
  // The native SDK consumes active payment callbacks. Parameters stay out of route state.
  if (isPaymentReturn(path)) return initial ? '/' : null;
  const transport = path.startsWith('online-cook-portal://localhost:3200/');
  const link = transport ? 'http://' + path.slice('online-cook-portal://'.length) : path;
  const token = approvedLink(link);
  if (token) {
    invite(token);
    return '/discover';
  }
  // Preserve existing ordinary internal routes without accepting a URL as a destination.
  const internal = /^(?:online-cook-portal:\/\/\/?|\/)(?:home|login|signup|discover|basket|orders|maker\/(?:queue|statement|fulfillment)|(?:maker\/orders|listing|orders)\/(?:[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}|[a-z]\d{1,9})|checkout-result\?intent=[a-f0-9-]{36})?$/i;
  if (internal.test(path) && !/[\r\n]/.test(path)) return path;
  return '/discover';
}
