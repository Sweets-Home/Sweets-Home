// The app scheme is registered in app.json. Stripe 0.81 adds ://safepay itself
// for iOS confirmPayment, so initStripe takes the bare scheme.
export const paymentScheme = 'online-cook-portal';
export const paymentReturnURL = `${paymentScheme}://safepay`;

export type StripeReturnIntent = { kind: 'setup_intent' | 'payment_intent'; id: string; clientSecret: string };

export function isPaymentReturn(url: string): boolean {
  return url.split(/[?#]/, 1)[0] === paymentReturnURL;
}

const intentMarkers = new Set(['payment_intent', 'payment_intent_client_secret', 'setup_intent', 'setup_intent_client_secret']);

export function paymentReturnMatches(url: string, intent: StripeReturnIntent): boolean {
  if (!isPaymentReturn(url)) return false;
  const suffix = url.slice(paymentReturnURL.length);
  const query = suffix.startsWith('?') ? suffix.slice(1).split('#', 1)[0] : '';
  const seen = new Set<string>();
  try {
    for (const pair of query.split('&')) {
      const separator = pair.indexOf('=');
      const rawName = separator < 0 ? pair : pair.slice(0, separator);
      const name = decodeURIComponent(rawName.replace(/\+/g, ' '));
      const value = decodeURIComponent(pair.slice(separator + 1).replace(/\+/g, ' '));
      if (!intentMarkers.has(name)) continue;
      const expected = name === intent.kind ? intent.id : name === `${intent.kind}_client_secret` ? intent.clientSecret : undefined;
      if (separator < 0 || seen.has(name) || value !== expected) return false;
      seen.add(name);
    }
  } catch {
    return false;
  }
  return true;
}
