// The app scheme is registered in app.json. Stripe 0.81 adds ://safepay itself
// for iOS confirmPayment, so initStripe takes the bare scheme.
export const paymentScheme = 'online-cook-portal';
export const paymentReturnURL = `${paymentScheme}://safepay`;

export function isPaymentReturn(url: string): boolean {
  return url.split(/[?#]/, 1)[0] === paymentReturnURL;
}
