import { ApiError, fixtureIntent, memoryCheckoutStore, type Order } from '@sah/contracts';
import { act, fireEvent, screen, waitFor } from '@testing-library/react-native';
import { useApi } from '../src/api';
import { BasketProvider } from '../src/basket';
import { LocalizedText } from '../src/locale';
import { CheckoutResult } from '../src/screens/CheckoutResult';
import { deferred, fakeClient, MARKET, renderWithProviders } from './helpers';

const buyer = { personId: 'p1', token: 'fixture-test-token', displayName: 'Buyer One (sandbox)' };
const receipt = fixtureIntent({ marketId: MARKET.id, orders: [
  { sellerOrderId: 'oA', makerId: 'a', status: 'held', currentStatus: 'confirmed', totalMinor: 1908, chargedMinor: 1908, bufferEndsAt: '2026-12-07T15:05:00.000Z' },
  { sellerOrderId: 'oB', makerId: 'b', status: 'held', currentStatus: 'declined', totalMinor: 1590, chargedMinor: 0, bufferEndsAt: '2026-12-07T15:05:00.000Z' },
] });
const names = { a: 'Maker A Sweets (sandbox)', b: 'Maker B Bakery (sandbox)' };
function order(id: string, patch: Partial<Order> = {}): Order {
  const makerId = id === 'oA' ? 'a' : 'b';
  return { id, sessionId: receipt.sessionId, maker: { id: makerId, publicName: names[makerId], locality: 'Synthetic MD' }, ...patch } as Order;
}
async function open(client: ReturnType<typeof fakeClient>, locale: 'en' | 'ar' = 'en') {
  return renderWithProviders(<BasketProvider store={memoryCheckoutStore()}><CheckoutResult intent={receipt.clientIntentId} /></BasketProvider>,
    { client, session: buyer, market: MARKET, locale });
}
beforeEach(() => jest.clearAllMocks());

it.each(['en', 'ar'] as const)('recovers both maker names and distinct order actions with an empty basket: %s', async locale => {
  const getOrder = jest.fn(async (id: string) => order(id));
  await open(fakeClient({ intent: jest.fn(async () => receipt), order: getOrder }), locale);
  expect(await screen.findByRole('header', { name: names.a })).toBeTruthy();
  expect(screen.getByRole('header', { name: names.b })).toBeTruthy();
  expect(screen.getAllByRole('button').filter(x => x.props.accessibilityLabel?.includes('Maker '))).toHaveLength(2);
  expect(screen.getByTestId('charge-a')).toHaveTextContent(locale === 'en' ? /Charged/ : /تم خصم/);
  expect(screen.getByTestId('charge-b')).toHaveTextContent(locale === 'en' ? /Not charged/ : /لم يُخصم/);
  expect(getOrder.mock.calls.map(([id]) => id).sort()).toEqual(['oA', 'oB']);
});

it.each(['id', 'session', 'maker'] as const)('rejects a maker-name reply with mismatched %s', async mismatch => {
  const wrong = order('oA', mismatch === 'id' ? { id: 'other-order' }
    : mismatch === 'session' ? { sessionId: 'other-checkout' }
      : { maker: { id: 'other-maker', publicName: 'Wrong maker', locality: '' } });
  wrong.maker = { ...wrong.maker, publicName: 'Wrong maker' };
  await open(fakeClient({ intent: jest.fn(async () => receipt), order: jest.fn(async id => id === 'oA' ? wrong : order(id)) }));
  expect(await screen.findByRole('header', { name: names.b })).toBeTruthy();
  expect(screen.queryByText('Wrong maker')).toBeNull();
  expect(screen.getByTestId('total-charged')).toHaveTextContent(/19\.08/);
});

it('keeps outcomes available when a name read fails and lets the buyer retry it', async () => {
  let available = false;
  const getOrder = jest.fn(async (id: string) => {
    if (!available) throw new ApiError(503, 'network_error');
    return order(id);
  });
  await open(fakeClient({ intent: jest.fn(async () => receipt), order: getOrder }));
  expect(await screen.findByTestId('total-charged')).toHaveTextContent(/19\.08/);
  expect(await screen.findByTestId('error-banner')).toBeTruthy();
  available = true;
  await fireEvent.press(await screen.findByRole('button', { name: 'Refresh' }));
  expect(await screen.findByRole('header', { name: names.a })).toBeTruthy();
});

it('discards an old buyer’s outstanding name replies after a scope change', async () => {
  const pending = deferred<Order>();
  let switched = false;
  function Switch() {
    const { setSession } = useApi();
    return <LocalizedText accessibilityRole="button" onPress={() => { switched = true; setSession({ ...buyer, personId: 'p2' }); }}>Switch buyer</LocalizedText>;
  }
  const getOrder = jest.fn(async (id: string) => switched ? order(id, { maker: { ...order(id).maker, publicName: `New ${id}` } }) : pending.promise);
  await renderWithProviders(<BasketProvider store={memoryCheckoutStore()}><Switch /><CheckoutResult intent={receipt.clientIntentId} /></BasketProvider>,
    { client: fakeClient({ intent: jest.fn(async () => receipt), order: getOrder }), session: buyer, market: MARKET });
  await waitFor(() => expect(getOrder).toHaveBeenCalledTimes(2));
  await fireEvent.press(screen.getByRole('button', { name: 'Switch buyer' }));
  expect(await screen.findByRole('header', { name: 'New oA' })).toBeTruthy();
  await act(() => pending.resolve(order('oA', { maker: { ...order('oA').maker, publicName: 'Old buyer maker' } })));
  expect(screen.queryByText('Old buyer maker')).toBeNull();
  expect(screen.getByRole('header', { name: 'New oA' })).toBeTruthy();
});
