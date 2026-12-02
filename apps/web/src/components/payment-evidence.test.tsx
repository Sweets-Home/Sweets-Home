import { render, screen, within } from '@testing-library/react';
import { ApiError, CheckoutResult, fixtureIntent } from '@sah/contracts';
import { formatMoney, isolate } from '@sah/i18n';
import { expect, it } from 'vitest';
import { LocaleProvider } from '../lib/locale';
import { Allergens, ErrorBanner } from './common';
import { ResultRows } from './purchase';

const receiptCopy = {
  en: { captured: 'Charged', total: 'Total captured before refunds:', unconfirmed: 'No charge confirmed', unpaid: 'Not charged' },
  ar: { captured: 'تم خصم', total: 'إجمالي المبلغ المحصّل قبل ردّ أي مبالغ:', unconfirmed: 'لم يتأكد تحصيل أي مبلغ', unpaid: 'لم يُخصم أي مبلغ' },
};

it.each(['en', 'ar'] as const)('distinguishes captured, unconfirmed and pre-acceptance payment evidence in a mixed receipt (%s)', (locale) => {
  const base = fixtureIntent();
  const [maker] = base.orders;
  const receipt = CheckoutResult.parse({ ...base, orders: [
    { ...maker, currentStatus: 'confirmed', chargedMinor: 2120 },
    { ...maker, makerId: 'b', sellerOrderId: 'o2', currentStatus: 'accepted', chargedMinor: 0 },
    { ...maker, makerId: 'c', sellerOrderId: 'o3', currentStatus: 'held', chargedMinor: 0 },
    { ...maker, makerId: 'd', sellerOrderId: 'o4', currentStatus: 'canceled', chargedMinor: 0 },
  ] });
  const [confirmed, accepted, held, canceled] = render(<LocaleProvider locale={locale}><ResultRows result={receipt}
    makerNames={{ a: 'Maker A', b: 'Maker B', c: 'Maker C', d: 'Maker D' }} /></LocaleProvider>).getAllByRole('article');
  const copy = receiptCopy[locale];
  const amount = isolate(formatMoney(locale, 2120, 'USD', 2));
  const exactText = { normalizer: (text: string) => text };
  expect(within(confirmed).getByText(`${copy.captured} ${amount}`, exactText)).toBeTruthy();
  expect(within(accepted).getByText(copy.unconfirmed)).toBeTruthy();
  expect(within(accepted).queryByText(copy.unpaid)).toBeNull();
  expect(within(held).getByText(copy.unpaid)).toBeTruthy();
  expect(within(canceled).getByText(copy.unconfirmed)).toBeTruthy();
  expect(within(canceled).queryByText(copy.unpaid)).toBeNull();
  expect(screen.getByText(`${copy.total} ${amount}`, exactText)).toBeTruthy();
});

it.each([
  ['payment_action_unavailable', 409, 'Bank verification is no longer available for this payment.', 'لم يعد التحقّق البنكي متاحًا لهذه الدفعة.'],
  ['retry_not_available', 409, 'Payment cannot be retried for this order right now.', 'لا يمكن إعادة محاولة الدفع لهذا الطلب الآن.'],
  ['retry_limit_reached', 409, 'This order has used its payment retry.', 'استُخدمت محاولة الدفع الإضافية لهذا الطلب.'],
  ['payment_method_not_owned', 422, 'Choose an available payment method for this order.', 'اختر طريقة دفع متاحة لهذا الطلب.'],
  ['code_not_available', 409, 'A pickup code is unavailable for this order right now.', 'رمز الاستلام غير متاح لهذا الطلب الآن.'],
] as const)('renders the state-specific %s without displaying server details', (code, status, en, ar) => {
  const error = new ApiError(status, code, { clientSecret: 'synthetic-private-reference', pickupCode: '001234' });
  const view = render(<LocaleProvider locale="en"><ErrorBanner error={error} /></LocaleProvider>);
  expect(screen.getByRole('alert').textContent).toBe(en);
  view.rerender(<LocaleProvider locale="ar"><ErrorBanner error={error} /></LocaleProvider>);
  expect(screen.getByRole('alert').textContent).toBe(ar);
});

it('describes unreadable checkout storage without claiming that a request was saved', () => {
  render(<LocaleProvider locale="en"><ErrorBanner error={new ApiError(0, 'checkout_storage_invalid')} /></LocaleProvider>);
  expect(screen.getByRole('alert').textContent).toBe("Couldn't read checkout storage on this device. Check your earlier requests before sending a new one.");
});

it('attributes an empty allergen declaration to the maker and still shows possible cross-contact', () => {
  render(<LocaleProvider locale="en"><Allergens declared={[]} crossContact={['sesame']} /></LocaleProvider>);
  expect(screen.getByText('The maker declared no allergens. Ask the maker if you are unsure.')).toBeTruthy();
  expect(screen.getByText('May contain (possible cross-contact)')).toBeTruthy();
  expect(screen.getByText('sesame')).toBeTruthy();
});
