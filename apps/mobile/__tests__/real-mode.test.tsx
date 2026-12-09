import { memoryCheckoutStore, type CheckoutRequest, type PreviewRequest, type PublicListing } from '@sah/contracts';
import { basketDigest } from '@sah/domain';
import { act, fireEvent, screen, waitFor } from '@testing-library/react-native';
import { BasketProvider, useBasket } from '../src/basket';
import { CardPicker } from '../src/components/CardPicker';
import { LocalizedText } from '../src/locale';
import { BasketScreen } from '../src/screens/BasketScreen';
import { deferred, fakeClient, MARKET, renderWithProviders } from './helpers';

const router = jest.requireMock('expo-router').__router;
const buyer = { personId: 'p1', token: 'real-token', displayName: 'Buyer One (sandbox)' };
const brownies: PublicListing = {
  listingId: 'lA', versionId: 'lA-v1', title: 'Brownie tray', description: '', priceMinor: 2000, currency: 'USD', portion: '', ingredients: [],
  allergensDeclared: [], crossContact: [], storage: '', methods: ['pickup'], orderTypes: ['ready'], available: 3,
  maker: { id: 'mA', publicName: 'Maker A Sweets (sandbox)', locality: 'Perry Hall, MD' },
};

function realClient(overrides: Record<string, unknown> = {}) {
  const setupPayment = jest.fn(async () => ({ provider: 'fake' as const, customerRef: 'cus_fake_1', setupId: 'seti_fake_1', clientSecret: 'seti_fake_1_secret_sandbox' }));
  const completePayment = jest.fn(async () => ({ paymentMethodRef: 'pm_fake_visa' }));
  const preview = jest.fn(async (body: PreviewRequest) => {
    const offers = body.sellers.map((seller) => ({
      offerId: 'offer-mA', digest: 'digest-mA', expiresAt: '2026-12-07T15:15:00.000Z', makerId: seller.makerId, currency: 'USD', changes: [],
      pickup: { method: 'pickup', locality: 'Perry Hall, MD' },
      lines: [{ listingId: 'lA', listingVersionId: 'lA-v1', title: 'Brownie tray', quantity: 1, unitPriceMinor: 2000, netMinor: 2000, serviceFeeMinor: 120, allergensDeclared: [], crossContact: [], available: 3 }],
      netProductMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 0, taxMinor: 0, totalMinor: 2120,
    }));
    return { marketId: body.marketId, offers, unavailable: [], totals: [{ currency: 'USD', totalMinor: 2120 }] };
  });
  const checkout = jest.fn(async (body: CheckoutRequest) => ({
    clientIntentId: body.clientIntentId, sessionId: 's1', marketId: body.marketId, createdAt: '2026-12-07T15:00:00.000Z', basketDigest: body.basketDigest,
    paymentMethodRef: body.paymentMethodRef, status: 'complete' as const, orders: [{ sellerOrderId: 'o1', makerId: 'mA', status: 'held' as const, currentStatus: 'held' as const, totalMinor: 2120, chargedMinor: 0, bufferEndsAt: '2026-12-07T15:05:00.000Z' }],
    rejected: [], pendingMakers: [],
  }));
  const recentIntents = jest.fn(async () => ({ matches: [], since: '2026-12-07T14:30:00.000Z', serverNow: '2026-12-07T15:00:00.000Z' }));
  const client = fakeClient({ setupPayment, completePayment, preview, checkout, recentIntents, ...overrides } as never);
  return { client, setupPayment, completePayment, checkout };
}

function Seed() {
  const { add, cart } = useBasket();
  return <LocalizedText accessibilityRole="button" onPress={() => void add(brownies)}>{`seed ${cart?.lines.length ?? 0}`}</LocalizedText>;
}

beforeEach(() => { jest.clearAllMocks(); });

describe('cards against the real sandbox API', () => {
  it('registers a test card through the server instead of offering sandbox card names', async () => {
    const api = realClient();
    const onChange = jest.fn();
    await renderWithProviders(<CardPicker value={undefined} onChange={onChange} />, { client: api.client, session: buyer, market: MARKET, mode: 'real' });
    expect(screen.queryByRole('radio', { name: 'Test card that succeeds' })).toBeNull();
    await fireEvent.press(screen.getByRole('button', { name: 'Add a sandbox test card' }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith('pm_fake_visa'));
    expect(api.completePayment).toHaveBeenCalledWith('seti_fake_1');
  });

  it('refuses a non-fake provider in the sandbox', async () => {
    const api = realClient({ setupPayment: jest.fn(async () => ({ provider: 'stripe' as const, customerRef: 'cus_1', setupId: 'seti_1', clientSecret: 'x' })) });
    const onChange = jest.fn();
    await renderWithProviders(<CardPicker value={undefined} onChange={onChange} />, { client: api.client, session: buyer, market: MARKET, mode: 'real' });
    await fireEvent.press(screen.getByRole('button', { name: 'Add a sandbox test card' }));
    expect(await screen.findByTestId('error-banner')).toBeTruthy();
    expect(onChange).not.toHaveBeenCalled();
  });

  it('checks out with the server-registered card', async () => {
    const api = realClient();
    await renderWithProviders(<BasketProvider store={memoryCheckoutStore()}><Seed /><BasketScreen /></BasketProvider>,
      { client: api.client, session: buyer, market: MARKET, mode: 'real' });
    await fireEvent.press(await screen.findByText('seed 0'));
    await screen.findByText('seed 1');
    await fireEvent.press(screen.getByRole('button', { name: 'Add a sandbox test card' }));
    expect(await screen.findByText('Sandbox test card registered')).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Review request' }));
    await fireEvent.press(await screen.findByRole('button', { name: 'Place request' }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith(expect.stringMatching(/^\/checkout-result\?intent=/)));
    const [body] = api.checkout.mock.calls[0] as unknown as [CheckoutRequest];
    expect(body.paymentMethodRef).toBe('pm_fake_visa');
    expect(body.basketDigest).toBe(basketDigest([{ makerId: 'mA', lines: [{ listingVersionId: 'lA-v1', quantity: 1 }] }]));
  });
});

describe('cards in fixture mode', () => {
  it('still offers the three sandbox cards without calling the server', async () => {
    const api = realClient();
    await renderWithProviders(<CardPicker value={undefined} onChange={jest.fn()} />, { client: api.client, session: buyer, market: MARKET });
    expect(screen.getByRole('radio', { name: 'Test card that succeeds' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add a sandbox test card' })).toBeNull();
    expect(api.setupPayment).not.toHaveBeenCalled();
  });
});

it('replacing a registered card clears the old review before setup and requires fresh assent', async () => {
  const secondSetup = deferred<{ provider: 'fake'; customerRef: string; setupId: string; clientSecret: string }>();
  const api = realClient();
  api.setupPayment.mockImplementationOnce(async () => ({ provider: 'fake', customerRef: 'cus_fake_1', setupId: 'seti_fake_1', clientSecret: 'seti_fake_1_secret_synthetic' }));
  api.setupPayment.mockImplementationOnce(() => secondSetup.promise);
  api.completePayment.mockResolvedValueOnce({ paymentMethodRef: 'pm_old' }).mockResolvedValueOnce({ paymentMethodRef: 'pm_new' });
  await renderWithProviders(<BasketProvider store={memoryCheckoutStore()}><Seed /><BasketScreen /></BasketProvider>,
    { client: api.client, session: buyer, market: MARKET, mode: 'real' });
  await fireEvent.press(await screen.findByText('seed 0'));
  await screen.findByText('seed 1');
  await fireEvent.press(screen.getByRole('button', { name: 'Add a sandbox test card' }));
  await screen.findByText('Sandbox test card registered');
  await fireEvent.press(screen.getByRole('button', { name: 'Review request' }));
  await screen.findByRole('button', { name: 'Place request' });
  await fireEvent.press(screen.getByRole('button', { name: 'Replace test card' }));
  expect(screen.queryByRole('button', { name: 'Place request' })).toBeNull();
  expect(screen.getByRole('button', { name: 'Review request' })).toBeDisabled();
  await act(async () => {
    secondSetup.resolve({ provider: 'fake', customerRef: 'cus_fake_1', setupId: 'seti_fake_2', clientSecret: 'seti_fake_2_secret_synthetic' });
  });
  expect(screen.queryByRole('button', { name: 'Place request' })).toBeNull();
  expect(api.checkout).not.toHaveBeenCalled();
  await fireEvent.press(screen.getByRole('button', { name: 'Review request' }));
  await fireEvent.press(await screen.findByRole('button', { name: 'Place request' }));
  await waitFor(() => expect(api.checkout).toHaveBeenCalledWith(expect.objectContaining({ paymentMethodRef: 'pm_new' }), expect.anything()));
});
