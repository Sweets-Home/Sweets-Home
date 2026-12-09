import type { Order } from '@sah/contracts';
import { fireEvent, screen } from '@testing-library/react-native';
import { CodeEntry } from '../src/components/CodeEntry';
import { OrderDetail } from '../src/screens/OrderDetail';
import { fakeClient, MARKET, renderWithProviders } from './helpers';
import { customerApiOrigin } from '../src/config';

const order: Order = {
  id: 'delivery', sessionId: 'session', status: 'confirmed', paymentStatus: 'succeeded', cancellationRequested: false, cancelReason: null,
  maker: { id: 'maker', publicName: 'Synthetic Maker', locality: 'Nottingham' }, method: 'delivery', currency: 'USD', items: [],
  totals: { netProductMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 450, taxMinor: 0, totalMinor: 2570 },
  deadlines: { bufferEndsAt: '2026-12-09T00:00:00Z', responseDeadlineAt: null, retryDeadlineAt: null }, payment: { attempts: [], refunds: [] }, pickup: null,
  fulfillment: { method: 'delivery', address: { line1: '1 Synthetic Street', line2: 'Unit 2', city: 'Nottingham', region: 'MD', postalCode: '21236' }, feeMinor: 450, etaMinutes: 45, revision: 1 },
  version: 1, createdAt: '2026-12-09T00:00:00Z', confirmedAt: '2026-12-09T00:00:00Z', completedAt: null,
  nextActions: ['show_handoff_code', 'confirm_handoff'], serverNow: '2026-12-09T00:00:00Z',
};
test('delivery order uses delivery instructions and shows the complete address', async () => {
  await renderWithProviders(<OrderDetail orderId="delivery" />, { market: MARKET, session: { personId: 'buyer', token: 'synthetic', displayName: 'Synthetic' }, client: fakeClient({ order: async () => order }) });
  expect(await screen.findByText('Show this code to the maker when your delivery arrives.')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Show delivery code' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Show pickup code' })).toBeNull();
  expect(screen.getByText(/Unit 2 Nottingham, MD 21236/)).toBeTruthy();
});
test('maker delivery code entry retains its protected action with delivery-specific copy', async () => {
  const submitCode = jest.fn(async () => ({ status: 'completed' as const, method: 'code', alreadyCompleted: false }));
  await renderWithProviders(<CodeEntry delivery orderId="delivery" onDone={() => {}} />, { client: fakeClient({ submitCode }) });
  await fireEvent.changeText(screen.getByLabelText('Customer delivery code'), '123456');
  await fireEvent.press(screen.getByRole('button', { name: 'Complete delivery' }));
  expect(submitCode).toHaveBeenCalledWith('delivery', '123456');
  expect(screen.queryByRole('button', { name: 'Complete pickup' })).toBeNull();
});
test('customer test transport rejects remote HTTPS and HTTP rather than exposing seeded persona access', () => {
  expect(customerApiOrigin('https://public.example.test')).toBeNull();
  expect(customerApiOrigin('http://192.168.1.10:3000')).toBeNull();
  expect(customerApiOrigin('http://127.0.0.1:3000')).toBe('http://127.0.0.1:3000');
});
