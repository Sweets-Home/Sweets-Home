import { screen } from '@testing-library/react-native';
import { fakeClient, renderWithProviders } from '../../__tests__/helpers';
import { MakerStatement } from '../screens/MakerStatement';

const rows = [
  ['unrecovered_processor_cost', -98, 'Card processing fee', 'رسوم معالجة البطاقة'],
  ['processor_cost_correction', 21, 'Card processing fee correction', 'تصحيح رسوم معالجة البطاقة'],
  ['missing_item', -168, 'Missing item refund', 'استرداد قيمة صنف مفقود'],
  ['customer_late_cancel_retained', 1680, 'Retained proceeds after customer cancellation', 'مستحقات محفوظة بعد إلغاء العميل'],
  ['future_code', -10, 'Other adjustment', 'تسوية أخرى'],
] as const;

it.each(['en', 'ar'] as const)('localizes maker adjustments and preserves the fee sign in %s', async locale => {
  const statement = async () => ({
    currency: 'USD', lines: [],
    adjustments: rows.map(([reason, amountMinor]) => ({
      sellerOrderId: null, createdAt: '2026-12-07T15:03:00.000Z', reason, amountMinor,
    })),
    totals: { pendingMinor: 0, earnedMinor: 0, adjustmentsMinor: 1425, ledgerOwedToMakerMinor: 1425 },
  });
  await renderWithProviders(<MakerStatement />, { locale, client: fakeClient({ statement }) });
  expect(await screen.findByText(/-.*0\.98/)).toBeTruthy();
  for (const [reason, , en, ar] of rows) {
    expect(screen.getByText(locale === 'en' ? en : ar)).toBeTruthy();
    expect(screen.queryByText(reason)).toBeNull();
  }
});
