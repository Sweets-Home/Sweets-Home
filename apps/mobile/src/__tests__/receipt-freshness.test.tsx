import { fixtureIntent, fixtureMixed, fixtureMixedPreview, memoryCheckoutStore, type Order } from '@sah/contracts';
import { waitFor, fireEvent, screen } from '@testing-library/react-native';
import { useEffect } from 'react';
import { BasketProvider, useBasket } from '../basket';
import { CheckoutResult } from '../screens/CheckoutResult';
import { OrderDetail } from '../screens/OrderDetail';
import { fakeClient, MARKET, renderWithProviders } from '../../__tests__/helpers';

const session = { personId: 'buyer', token: 'synthetic', displayName: 'Synthetic' };
const root = fixtureIntent({ marketId: MARKET.id });
const held = root.orders[0];
const order: Order = {
  id: held.sellerOrderId, sessionId: root.sessionId, status: 'canceled', paymentStatus: 'succeeded',
  cancellationRequested: false, cancelReason: 'maker_cancel', method: 'pickup', currency: 'USD',
  maker: { id: held.makerId, publicName: 'Synthetic maker', locality: 'Test' }, items: [],
  totals: { netProductMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 0, taxMinor: 0, totalMinor: 2120, makerPayableMinor: 1680 },
  deadlines: { bufferEndsAt: held.bufferEndsAt!, responseDeadlineAt: null, retryDeadlineAt: null },
  payment: { attempts: [], refunds: [{ status: 'settled', amountMinor: 2120, reason: 'maker_cancel', settledAt: root.createdAt }] },
  pickup: null, version: 2, createdAt: root.createdAt, confirmedAt: root.createdAt, completedAt: null,
  nextActions: [], serverNow: root.createdAt,
};

it('refreshes a placed checkout while makers decide, without submitting again', async () => {
  const initial = { ...root, orders: [held, { ...held, makerId: 'b', sellerOrderId: 'other', totalMinor: 1590 }] };
  const intent = jest.fn(async (): Promise<typeof root> => ({ ...initial, orders: [
    { ...held, currentStatus: 'confirmed' as const, chargedMinor: 2120 },
    { ...initial.orders[1], currentStatus: 'declined' as const },
  ] })).mockResolvedValueOnce(initial);
  const client = fakeClient({ intent, checkout: jest.fn(), order: async id => id === order.id ? order :
    { ...order, id, maker: { ...order.maker, id: 'b' } } });
  await renderWithProviders(<BasketProvider store={memoryCheckoutStore()}><CheckoutResult intent={root.clientIntentId} /></BasketProvider>,
    { client, session, market: MARKET });
  expect(screen.getByTestId('total-charged')).toHaveTextContent(/0\.00/);
  await waitFor(() => expect(screen.getByTestId('total-charged')).toHaveTextContent(/21\.20/), { timeout: 6500 });
  expect(screen.getByText('Declined by the maker')).toBeTruthy();
  expect(client.checkout).not.toHaveBeenCalled();
}, 15000);

it('reviews the newest rejection after price then peanut revisions on the same maker', async () => {
  const child = { ...fixtureMixed(), marketId: MARKET.id, clientIntentId: '00000000-0000-8000-8000-0000000000b2',
    sessionId: 's2', orders: [], revises: { clientIntentId: root.clientIntentId, makerId: 'b', offerDigest: fixtureMixedPreview().offers[1].digest } };
  const parent = { ...root, rejected: [{ makerId: 'b', code: 'offer_changed', previousTotalMinor: 1300, offer: fixtureMixedPreview().offers[1] }] };
  function Seed() {
    const { rememberReceipt } = useBasket();
    useEffect(() => { rememberReceipt(parent); rememberReceipt(child); }, [rememberReceipt]);
    return null;
  }
  const client = fakeClient({ intent: async id => id === child.clientIntentId ? child : parent, order: async () => order, checkout: jest.fn() });
  await renderWithProviders(<BasketProvider store={memoryCheckoutStore()}><Seed /><CheckoutResult intent={root.clientIntentId} /></BasketProvider>,
    { client, session, market: MARKET });
  await fireEvent.press(await screen.findByRole('button', { name: 'Review the new offer' }));
  expect(await screen.findByText('Review your request')).toBeTruthy();
  expect(screen.getByText(/wheat, milk, peanut/)).toBeTruthy();
  expect(client.checkout).not.toHaveBeenCalled();
});

it('follows the server revision link on cold open before offering allergen terms', async () => {
  const previous = fixtureMixedPreview().offers[1];
  const child = { ...fixtureMixed(), marketId: MARKET.id, clientIntentId: '00000000-0000-8000-8000-0000000000b3',
    sessionId: 's3', orders: [], revises: { clientIntentId: root.clientIntentId, makerId: 'b', offerDigest: previous.digest } };
  const parent = { ...root, rejected: [{ makerId: 'b', code: 'offer_changed', offer: previous }],
    revisedBy: [{ ...child.revises, clientIntentId: child.clientIntentId }] };
  const client = fakeClient({ intent: async id => id === parent.clientIntentId ? parent : child,
    order: async () => order, checkout: jest.fn() });
  await renderWithProviders(<BasketProvider store={memoryCheckoutStore()}><CheckoutResult intent={root.clientIntentId} /></BasketProvider>,
    { client, session, market: MARKET });
  await fireEvent.press(await screen.findByRole('button', { name: 'Review the new offer' }));
  expect(await screen.findByText(/wheat, milk, peanut/)).toBeTruthy();
  expect(client.checkout).not.toHaveBeenCalled();
});

it('checks for newer server terms before reviewing a remembered parent with no child links', async () => {
  const previous = fixtureMixedPreview().offers[1];
  const child = { ...fixtureMixed(), marketId: MARKET.id, clientIntentId: '00000000-0000-8000-8000-0000000000b4',
    sessionId: 's4', orders: [], revises: { clientIntentId: root.clientIntentId, makerId: 'b', offerDigest: previous.digest } };
  const cached = { ...root, orders: [], rejected: [{ makerId: 'b', code: 'offer_changed', offer: previous }] };
  const parent = { ...cached, revisedBy: [{ ...child.revises, clientIntentId: child.clientIntentId }] };
  function Restore() {
    const { rememberReceipt, history } = useBasket();
    useEffect(() => { rememberReceipt(cached); }, [rememberReceipt]);
    return history[root.clientIntentId] ? <CheckoutResult intent={root.clientIntentId} /> : null;
  }
  const client = fakeClient({ intent: async id => id === parent.clientIntentId ? parent : child, checkout: jest.fn() });
  await renderWithProviders(<BasketProvider store={memoryCheckoutStore()}><Restore /></BasketProvider>,
    { client, session, market: MARKET });
  await fireEvent.press(await screen.findByRole('button', { name: 'Review the new offer' }));
  expect(await screen.findByText(/wheat, milk, peanut/)).toBeTruthy();
  expect(client.checkout).not.toHaveBeenCalled();
});

it('polls a processing child on the parent screen without another checkout', async () => {
  const parent = { ...root, orders: [] };
  const child = fixtureIntent({ marketId: MARKET.id, clientIntentId: '00000000-0000-8000-8000-0000000000b5',
    sessionId: 's5', status: 'processing', orders: [], pendingMakers: ['a'],
    revises: { clientIntentId: root.clientIntentId, makerId: 'a', offerDigest: 'a'.repeat(64) } });
  function Restore() {
    const { rememberReceipt, history } = useBasket();
    useEffect(() => { rememberReceipt(parent); rememberReceipt(child); }, [rememberReceipt]);
    return history[root.clientIntentId] ? <CheckoutResult intent={root.clientIntentId} /> : null;
  }
  const client = fakeClient({ checkoutReceipt: async () => ({ ...child, status: 'complete', pendingMakers: [],
    orders: [{ ...held, currentStatus: 'confirmed', chargedMinor: 2120 }] }), checkout: jest.fn() });
  await renderWithProviders(<BasketProvider store={memoryCheckoutStore()}><Restore /></BasketProvider>,
    { client, session, market: MARKET });
  await waitFor(() => expect(screen.getByTestId('total-charged')).toHaveTextContent(/21\.20/), { timeout: 3000 });
  expect(client.checkout).not.toHaveBeenCalled();
});

it('keeps refreshing when Review finds a held order already placed elsewhere', async () => {
  const previous = fixtureMixedPreview().offers[0];
  const child = fixtureIntent({ marketId: MARKET.id, clientIntentId: '00000000-0000-8000-8000-0000000000b6',
    sessionId: 's6', revises: { clientIntentId: root.clientIntentId, makerId: 'a', offerDigest: previous.digest } });
  const cached = { ...root, orders: [], rejected: [{ makerId: 'a', code: 'offer_changed', offer: previous }] };
  const parent = { ...cached, revisedBy: [{ ...child.revises!, clientIntentId: child.clientIntentId }] };
  function Restore() {
    const { rememberReceipt, history } = useBasket();
    useEffect(() => { rememberReceipt(cached); }, [rememberReceipt]);
    return history[root.clientIntentId] ? <CheckoutResult intent={root.clientIntentId} /> : null;
  }
  let charged = false;
  const client = fakeClient({ intent: async id => id === parent.clientIntentId ? parent : !charged ? child :
    { ...child, orders: [{ ...held, currentStatus: 'confirmed', chargedMinor: 2120 }] }, checkout: jest.fn() });
  await renderWithProviders(<BasketProvider store={memoryCheckoutStore()}><Restore /></BasketProvider>,
    { client, session, market: MARKET });
  await fireEvent.press(await screen.findByRole('button', { name: 'Review the new offer' }));
  expect(await screen.findByText('Request submitted')).toBeTruthy();
  charged = true;
  await waitFor(() => expect(screen.getByTestId('total-charged')).toHaveTextContent(/21\.20/), { timeout: 6500 });
  expect(client.checkout).not.toHaveBeenCalled();
}, 15000);

it('drops the waiting notice when the other party completes pickup', async () => {
  const pending: Order = { ...order, status: 'confirmed', cancelReason: null, nextActions: ['confirm_handoff'],
    payment: { attempts: [], refunds: [] } };
  const completed: Order = { ...pending, nextActions: [], status: 'completed', completedAt: root.createdAt, version: 3 };
  let current = pending;
  const client = fakeClient({ order: async () => current, confirmHandoff: async () => {
    current = completed;
    return { status: 'pending_other_party' as const, confirmedBy: ['customer' as const] };
  } });
  await renderWithProviders(<OrderDetail orderId={order.id} />, { client, session, market: MARKET });
  await fireEvent.press(await screen.findByRole('button', { name: 'Confirm handoff' }));
  expect(await screen.findByText('Picked up')).toBeTruthy();
  expect(screen.queryByText('Waiting for the other party to confirm.')).toBeNull();
});

it.each(['en','ar'] as const)('labels canceled pickup proceeds as historical in %s', async locale => {
  await renderWithProviders(<OrderDetail orderId={order.id} viewer="maker" />,
    { client: fakeClient({ order: async () => order }), session, market: MARKET, locale });
  expect(await screen.findByText(locale === 'ar' ? 'المبلغ الأصلي للطباخ' : 'Original maker amount')).toBeTruthy();
  expect(screen.queryByText('You receive')).toBeNull();
});

describe.each(['expired', 'declined'] as const)('%s unpaid order', status => {
  const unpaid: Order = { ...order, status, paymentStatus: 'none', cancelReason: null,
    payment: { attempts: [], refunds: [] }, confirmedAt: null };
  it.each(['en', 'ar'] as const)('shows no proceeds to the maker in %s', async locale => {
    await renderWithProviders(<OrderDetail orderId={order.id} viewer="maker" />,
      { client: fakeClient({ order: async () => unpaid }), session, market: MARKET, locale });
    await screen.findByTestId('order-charge');
    expect(screen.queryByText(locale === 'ar' ? 'صافي مستحقاتك' : 'You receive')).toBeNull();
    expect(screen.getByText(locale === 'ar' ? 'لم يُخصم أي مبلغ من المشتري.' : 'The buyer was not charged.')).toBeTruthy();
  });
  it('keeps buyer copy', async () => {
    await renderWithProviders(<OrderDetail orderId={order.id} />,
      { client: fakeClient({ order: async () => unpaid }), session, market: MARKET });
    expect(await screen.findByText('You were not charged.')).toBeTruthy();
  });
});
