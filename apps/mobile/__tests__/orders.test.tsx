import { ApiError, fixtureIntent, memoryCheckoutStore, type Order } from '@sah/contracts';
import { fireEvent, screen, waitFor } from '@testing-library/react-native';
import { BasketProvider } from '../src/basket';
import { MyOrders } from '../src/screens/MyOrders';
import { OrderDetail } from '../src/screens/OrderDetail';
import { fakeClient, MARKET, renderWithProviders } from './helpers';

const router = jest.requireMock('expo-router').__router;
const buyer = { personId: 'p1', token: 'fixture-test-token', displayName: 'Buyer One (sandbox)' };

const order = (patch: Partial<Order> = {}): Order => ({
  id: 'o1', sessionId: 's1', status: 'held', paymentStatus: 'none', cancellationRequested: false, cancelReason: null,
  maker: { id: 'a', publicName: 'Maker A Sweets (sandbox)', locality: 'Perry Hall, MD' }, method: 'pickup', currency: 'USD',
  items: [{ lineId: 'i1', listingId: 'l1', listingVersionId: 'v1', title: 'Brownie tray', quantity: 1, unitPriceMinor: 2000, netMinor: 2000, ingredients: ['flour'], allergensDeclared: ['wheat'], crossContact: [] }],
  totals: { netProductMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 0, taxMinor: 0, totalMinor: 2120 },
  deadlines: { bufferEndsAt: '2026-12-07T15:05:00.000Z', responseDeadlineAt: null, retryDeadlineAt: null },
  payment: { attempts: [], refunds: [] }, pickup: null, version: 1, createdAt: '2026-12-07T15:00:00.000Z', confirmedAt: null, completedAt: null,
  nextActions: ['cancel'], serverNow: '2026-12-07T15:00:01.000Z', ...patch,
});
const sandboxCard = (name: string) => screen.findByRole('radio', { name });

function renderOrder(client: ReturnType<typeof fakeClient>, locale?: 'en' | 'ar') {
  return renderWithProviders(<OrderDetail orderId="o1" />, { client, session: buyer, market: MARKET, locale });
}

beforeEach(() => { jest.clearAllMocks(); });

describe('order status and recovery', () => {
  it('cancels with the current version and shows the server outcome', async () => {
    const canceled = order({ status: 'canceled', cancelReason: 'customer_free_cancel', nextActions: [], version: 2 });
    const cancel = jest.fn(async () => canceled);
    const get = jest.fn().mockResolvedValueOnce(order()).mockResolvedValue(canceled);
    await renderOrder(fakeClient({ order: get, cancel }));
    expect(await screen.findByText('Request submitted')).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Cancel order' }));
    await waitFor(() => expect(cancel).toHaveBeenCalledWith('o1', 1));
    expect(await screen.findByText('Canceled')).toBeTruthy();
    expect(screen.getByTestId('order-charge')).toHaveTextContent('Not charged');
  });

  it('refreshes after a stale-version conflict and says why', async () => {
    const waiting = order({ status: 'maker_pending', version: 2, deadlines: { bufferEndsAt: '2026-12-07T15:05:00.000Z', responseDeadlineAt: '2026-12-07T15:35:00.000Z', retryDeadlineAt: null } });
    const get = jest.fn().mockResolvedValueOnce(order()).mockResolvedValue(waiting);
    const cancel = jest.fn(async () => { throw new ApiError(409, 'stale_version', { version: 2 }); });
    await renderOrder(fakeClient({ order: get, cancel }));
    await fireEvent.press(await screen.findByRole('button', { name: 'Cancel order' }));
    expect(await screen.findByText('This order changed. We refreshed it.')).toBeTruthy();
    expect(await screen.findByText('Waiting for the maker')).toBeTruthy();
  });

  it('shows "Payment being verified" and "Cancellation requested" states', async () => {
    await renderOrder(fakeClient({ order: jest.fn(async () => order({ status: 'accepted', paymentStatus: 'unknown' })) }));
    expect(await screen.findByRole('header', { name: 'Payment being verified' })).toBeTruthy();
    await renderOrder(fakeClient({ order: jest.fn(async () => order({ status: 'accepted', paymentStatus: 'processing', cancellationRequested: true, nextActions: [] })) }));
    expect(await screen.findByRole('header', { name: 'Cancellation requested' })).toBeTruthy();
  });

  it('reveals the pickup code only on request and isolates it for RTL', async () => {
    const handoffCode = jest.fn(async () => ({ code: '482913' }));
    await renderOrder(fakeClient({ order: jest.fn(async () => order({ status: 'confirmed', nextActions: ['show_handoff_code', 'confirm_handoff'] })), handoffCode }), 'ar');
    expect(screen.queryByTestId('pickup-code')).toBeNull();
    await fireEvent.press(await screen.findByRole('button', { name: 'إظهار رمز الاستلام' }));
    expect(await screen.findByTestId('pickup-code')).toHaveTextContent('⁨482913⁩');
    expect(handoffCode).toHaveBeenCalledWith('o1');
  });

  it('lets the customer retry with a different card', async () => {
    const failed = order({ status: 'accepted', paymentStatus: 'definite_failure', deadlines: { bufferEndsAt: '2026-12-07T15:05:00.000Z', responseDeadlineAt: null, retryDeadlineAt: '2026-12-07T15:10:00.000Z' }, nextActions: ['cancel', 'retry_payment'] });
    const retryPayment = jest.fn(async () => ({ operationId: 'op2', operationUrl: '/v1/operations/op2', order: failed }));
    await renderOrder(fakeClient({ order: jest.fn(async () => failed), retryPayment }));
    await fireEvent.press(await screen.findByRole('button', { name: 'Retry payment' }));
    expect(await screen.findByText('Choose a card to retry')).toBeTruthy();
    await fireEvent.press(await sandboxCard('Test card that succeeds'));
    await fireEvent.press(screen.getByRole('button', { name: 'Retry payment with this card' }));
    await waitFor(() => expect(retryPayment).toHaveBeenCalledWith('o1', 'pm_fake_visa'));
  });

  it('completes bank verification on the same charge', async () => {
    const pending = order({ status: 'accepted', paymentStatus: 'action_required', deadlines: { bufferEndsAt: '2026-12-07T15:05:00.000Z', responseDeadlineAt: null, retryDeadlineAt: '2026-12-07T15:10:00.000Z' }, nextActions: ['cancel', 'complete_payment_action'] });
    const approve = jest.fn(async () => ({ outcome: 'succeeded' }));
    const completePaymentAction = jest.fn(async () => ({ operationId: 'op1' }));
    const base = fakeClient();
    const client = fakeClient({
      order: jest.fn(async () => pending), completePaymentAction,
      paymentAction: jest.fn(async () => ({ provider: 'fake' as const, clientSecret: 'pi_1_secret_sandbox', paymentMethodRef: 'pm_fake_visa', until: '2026-12-07T15:10:00.000Z' })),
      dev: { ...base.dev, approvePaymentAction: approve },
    });
    await renderOrder(client);
    expect(await screen.findByText('Confirm with your bank')).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Confirm with bank' }));
    await fireEvent.press(await screen.findByRole('button', { name: 'Approve test bank check' }));
    await waitFor(() => expect(completePaymentAction).toHaveBeenCalledWith('o1'));
    expect(approve).toHaveBeenCalledWith('o1', 'succeeded');
  });

  it('shows the receipt with allergens and what was actually charged', async () => {
    const paid = order({ status: 'confirmed', paymentStatus: 'succeeded', payment: { attempts: [{ attemptNo: 1, status: 'succeeded', failureCode: null, providerRef: 'pi_1', amountMinor: 2120 }], refunds: [] }, nextActions: ['show_handoff_code'] });
    await renderOrder(fakeClient({ order: jest.fn(async () => paid) }));
    expect(await screen.findByTestId('order-charge')).toHaveTextContent('Charged ⁨$21.20⁩');
    expect(screen.getByTestId('allergens-declared')).toHaveTextContent('wheat');
  });
});

describe('my orders', () => {
  it('lists recent checkouts with each maker\'s outcome and opens an order', async () => {
    const receipt = fixtureIntent({ marketId: MARKET.id });
    const client = fakeClient({
      intents: jest.fn(async () => ({ intents: [receipt], nextCursor: null, serverNow: '2026-12-07T15:01:00.000Z' })),
      orders: jest.fn(async () => ({ orders: [order({ id: 'o1', sessionId: receipt.sessionId })] })),
    });
    await renderWithProviders(<BasketProvider store={memoryCheckoutStore()}><MyOrders /></BasketProvider>, { client, session: buyer, market: MARKET });
    expect(await screen.findByText('Recent checkouts')).toBeTruthy();
    await fireEvent.press(await screen.findByRole('button', { name: /Maker A Sweets \(sandbox\)/ }));
    expect(router.push).toHaveBeenCalledWith('/orders/o1');
  });

  it('loads older checkouts on request', async () => {
    const recent = fixtureIntent({ marketId: MARKET.id });
    const older = fixtureIntent({ marketId: MARKET.id, clientIntentId: '00000000-0000-8000-8000-0000000000a2', rejected: [{ makerId: 'b', code: 'insufficient_stock' }], orders: [] });
    const intents = jest.fn(async (cursor?: string) => (cursor
      ? { intents: [older], nextCursor: null, serverNow: '2026-12-07T15:01:00.000Z' }
      : { intents: [recent], nextCursor: 'c1', serverNow: '2026-12-07T15:01:00.000Z' }));
    await renderWithProviders(<BasketProvider store={memoryCheckoutStore()}><MyOrders /></BasketProvider>,
      { client: fakeClient({ intents, orders: jest.fn(async () => ({ orders: [] })) }), session: buyer, market: MARKET });
    await fireEvent.press(await screen.findByRole('button', { name: 'Show older checkouts' }));
    expect(await screen.findByText('Someone else just took the last one.')).toBeTruthy();
    expect(intents).toHaveBeenCalledWith('c1');
  });
});
