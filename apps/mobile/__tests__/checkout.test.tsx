import {
  ApiError, memoryCheckoutStore, type CheckoutRequest, type CheckoutResult, type Offer, type PendingCheckoutStore, type PreviewRequest, type PublicListing,
} from '@sah/contracts';
import { basketDigest } from '@sah/domain';
import { fireEvent, screen, waitFor } from '@testing-library/react-native';
import { BasketProvider, useBasket } from '../src/basket';
import { BasketScreen } from '../src/screens/BasketScreen';
import { CheckoutResult as CheckoutResultScreen } from '../src/screens/CheckoutResult';
import { LocalizedText } from '../src/locale';
import { fakeClient, MARKET, renderWithProviders } from './helpers';

const router = jest.requireMock('expo-router').__router;
const buyer = { personId: 'p1', token: 'fixture-test-token', displayName: 'Buyer One (sandbox)' };

function listing(id: string, makerId: string, makerName: string, priceMinor: number): PublicListing {
  return {
    listingId: id, versionId: `${id}-v1`, title: id === 'lA' ? 'Brownie tray' : 'Ghorayeba box', description: '', priceMinor, currency: 'USD', portion: '',
    ingredients: [], allergensDeclared: ['wheat'], crossContact: [], storage: '', methods: ['pickup'], orderTypes: ['ready'], available: 3,
    maker: { id: makerId, publicName: makerName, locality: 'Perry Hall, MD' },
  };
}
const brownies = listing('lA', 'mA', 'Maker A Sweets (sandbox)', 2000);
const cookies = listing('lB', 'mB', 'Maker B Bakery (sandbox)', 1500);

/** A server offer priced like the server: 6% service fee, half up. `prices` overrides a listing's current price. */
function previewFor(body: PreviewRequest, prices: Record<string, number> = {}, changes: Offer['changes'] = []) {
  const base: Record<string, number> = { lA: 2000, lB: 1500, ...prices };
  const offers: Offer[] = body.sellers.map((seller) => {
    const lines = seller.lines.map((line) => {
      const listingId = line.listingVersionId.replace(/-v1$/, '');
      const unitPriceMinor = base[listingId];
      const netMinor = unitPriceMinor * line.quantity;
      return {
        listingId, listingVersionId: line.listingVersionId, title: listingId === 'lA' ? 'Brownie tray' : 'Ghorayeba box', quantity: line.quantity,
        unitPriceMinor, netMinor, serviceFeeMinor: Math.round(netMinor * 0.06), allergensDeclared: ['wheat'], crossContact: [], available: 3,
      };
    });
    const net = lines.reduce((sum, line) => sum + line.netMinor, 0);
    const fee = lines.reduce((sum, line) => sum + line.serviceFeeMinor, 0);
    return {
      offerId: `offer-${seller.makerId}`, digest: `digest-${seller.makerId}`, expiresAt: '2026-12-07T15:15:00.000Z', makerId: seller.makerId, currency: 'USD',
      changes, pickup: { method: 'pickup', locality: 'Perry Hall, MD' }, lines,
      netProductMinor: net, serviceFeeMinor: fee, deliveryMinor: 0, taxMinor: 0, totalMinor: net + fee,
    };
  });
  return { marketId: body.marketId, offers, unavailable: [], totals: [{ currency: 'USD', totalMinor: offers.reduce((n, o) => n + o.totalMinor, 0) }] };
}

/** The server's receipt for the exact submitted body: one held seller order per accepted offer. */
function receiptFor(body: CheckoutRequest, offers: Offer[]): CheckoutResult {
  return {
    clientIntentId: body.clientIntentId, sessionId: 's1', marketId: body.marketId, createdAt: '2026-12-07T15:00:00.000Z',
    basketDigest: body.basketDigest, paymentMethodRef: body.paymentMethodRef, status: 'complete',
    orders: offers.filter((offer) => body.offers.some((ref) => ref.digest === offer.digest)).map((offer) => ({
      sellerOrderId: `order-${offer.makerId}`, makerId: offer.makerId, status: 'held', currentStatus: 'held',
      totalMinor: offer.totalMinor, chargedMinor: 0, bufferEndsAt: '2026-12-07T15:05:00.000Z',
    })),
    rejected: [], pendingMakers: [],
  };
}

function checkoutClient(overrides: Record<string, unknown> = {}) {
  let lastPreview: Offer[] = [];
  const preview = jest.fn(async (body: PreviewRequest) => { const quote = previewFor(body); lastPreview = quote.offers; return quote; });
  const checkout = jest.fn(async (body: CheckoutRequest) => receiptFor(body, lastPreview));
  const recentIntents = jest.fn(async () => ({ matches: [], since: '2026-12-07T14:30:00.000Z', serverNow: '2026-12-07T15:00:00.000Z' }));
  const client = fakeClient({ preview, checkout, recentIntents, intent: jest.fn(async () => { throw new ApiError(404, 'intent_not_found'); }), ...overrides } as never);
  return { client, preview, checkout, recentIntents, offers: () => lastPreview };
}

/** Puts the given listings in the basket through the same provider the screen uses. */
function Seed({ items }: { items: PublicListing[] }) {
  const { add, cart } = useBasket();
  return <LocalizedText accessibilityRole="button" onPress={async () => { for (const item of items) await add(item); }}>{`seed ${cart?.lines.length ?? 0}`}</LocalizedText>;
}

async function renderBasket(client: ReturnType<typeof checkoutClient>['client'], items: PublicListing[], store: PendingCheckoutStore = memoryCheckoutStore()) {
  await renderWithProviders(<BasketProvider store={store}><Seed items={items} /><BasketScreen /></BasketProvider>, { client, session: buyer, market: MARKET });
  await fireEvent.press(await screen.findByText('seed 0'));
  await screen.findByText(`seed ${items.length}`);
}

async function review() {
  await fireEvent.press(await screen.findByRole('radio', { name: 'Test card that succeeds' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Review request' }));
}

beforeEach(() => { jest.clearAllMocks(); });

describe('checkout', () => {
  it('prices the basket on the server, then places one request that becomes one order per maker (A07)', async () => {
    const api = checkoutClient();
    await renderBasket(api.client, [brownies, cookies]);
    await review();
    expect(await screen.findByText('Review your request')).toBeTruthy();
    expect(screen.getAllByText('⁨$21.20⁩').length).toBeGreaterThan(0);
    expect(api.checkout).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByRole('button', { name: 'Place request' }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith(expect.stringMatching(/^\/checkout-result\?intent=/)));
    expect(api.checkout).toHaveBeenCalledTimes(1);
    const [body, call] = api.checkout.mock.calls[0] as unknown as [CheckoutRequest, { idempotencyKey: string }];
    expect(body.paymentMethodRef).toBe('pm_fake_visa');
    expect(body.offers).toEqual([{ offerId: 'offer-mA', digest: 'digest-mA' }, { offerId: 'offer-mB', digest: 'digest-mB' }]);
    expect(body.basketDigest).toBe(basketDigest(api.offers()));
    expect(call.idempotencyKey).toEqual(expect.any(String));
  });

  // F-A07-01 (docs/delivery/qa/a07-two-maker-2026-12-03.md): A07 expects the displayed combined estimate (2,120 + 1,590 = 3,710).
  it('shows the combined estimate for a two-maker review, and none for a single maker (A07)', async () => {
    const api = checkoutClient();
    await renderBasket(api.client, [brownies, cookies]);
    await review();
    expect(await screen.findByText('Review your request')).toBeTruthy();
    expect(screen.getByText('Estimated total')).toBeTruthy();
    expect(screen.getByText('⁨$37.10⁩')).toBeTruthy();
    expect(api.checkout).not.toHaveBeenCalled();
  });

  it('does not repeat the total as an estimate when only one maker is in the review', async () => {
    const api = checkoutClient();
    await renderBasket(api.client, [brownies]);
    await review();
    expect(await screen.findByText('Review your request')).toBeTruthy();
    expect(screen.queryByText('Estimated total')).toBeNull();
  });

  it('shows a changed server price before anything is sent (A07)', async () => {
    let quoted: Offer[] = [];
    const api = checkoutClient({ preview: jest.fn(async (body: PreviewRequest) => { const q = previewFor(body, { lA: 2200 }); quoted = q.offers; return q; }) });
    api.checkout.mockImplementation(async (body: CheckoutRequest) => receiptFor(body, quoted));
    await renderBasket(api.client, [brownies]);
    await review();
    expect(await screen.findByText('The price for Maker A Sweets (sandbox) changed from ⁨$21.20⁩ to ⁨$23.32⁩.')).toBeTruthy();
    expect(api.checkout).not.toHaveBeenCalled();
    await fireEvent.press(screen.getByRole('button', { name: 'Place request' }));
    await waitFor(() => expect(api.checkout).toHaveBeenCalledTimes(1));
  });

  it('names an added allergen before the buyer accepts the same price (A07)', async () => {
    const peanut = { kind: 'allergens' as const, listingId: 'lA', title: 'Brownie tray', added: ['peanut'], removed: [], crossContactAdded: [], crossContactRemoved: [] };
    const api = checkoutClient({ preview: jest.fn(async (body: PreviewRequest) => previewFor(body, {}, [peanut])) });
    await renderBasket(api.client, [brownies]);
    await review();
    expect(await screen.findByText('The maker’s allergen declaration for Brownie tray now lists: peanut.')).toBeTruthy();
    expect(api.checkout).not.toHaveBeenCalled();
  });

  it('after a lost reply, looks the same request up instead of making a second order (A01)', async () => {
    const api = checkoutClient();
    let sent: CheckoutRequest | null = null;
    api.checkout.mockImplementationOnce(async (body: CheckoutRequest) => { sent = body; throw new ApiError(0, 'network_error'); });
    const intent = jest.fn(async (id: string) => { if (!sent || id !== sent.clientIntentId) throw new ApiError(404, 'intent_not_found'); return receiptFor(sent, api.offers()); });
    (api.client as { intent: unknown }).intent = intent;
    await renderBasket(api.client, [brownies]);
    await review();
    await fireEvent.press(await screen.findByRole('button', { name: 'Place request' }));
    expect(await screen.findByText('Connection problem. Check your connection and try again.')).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Check my request' }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith(expect.stringMatching(/^\/checkout-result\?intent=/)));
    expect(intent).toHaveBeenCalledWith(sent!.clientIntentId);
    expect(api.checkout).toHaveBeenCalledTimes(1);
  });

  it('warns about the same basket sent earlier from another device, and still allows a new one', async () => {
    const api = checkoutClient();
    api.recentIntents.mockImplementation(async () => ({
      matches: [{ ...receiptFor({ clientIntentId: '00000000-0000-8000-8000-0000000000e1', marketId: MARKET.id, basketDigest: basketDigest(api.offers()), paymentMethodRef: 'pm_fake_visa', offers: [] }, api.offers()), createdAt: '2026-12-07T14:50:00.000Z' }],
      since: '2026-12-07T14:30:00.000Z', serverNow: '2026-12-07T15:00:00.000Z',
    }) as never);
    await renderBasket(api.client, [brownies]);
    await review();
    expect(await screen.findByText(/You already sent this request at/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Place request' })).toBeNull();
    await fireEvent.press(screen.getByRole('button', { name: 'Send a new request' }));
    await waitFor(() => expect(api.checkout).toHaveBeenCalledTimes(1));
  });

  it('says when the duplicate check could not run, and never treats that as "no duplicate"', async () => {
    const api = checkoutClient();
    api.recentIntents.mockRejectedValueOnce(new ApiError(0, 'network_error'));
    await renderBasket(api.client, [brownies]);
    await review();
    expect(await screen.findByText("We couldn't check for an earlier request.")).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Place request' })).toBeNull();
    await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByRole('button', { name: 'Place request' })).toBeTruthy();
    expect(api.recentIntents).toHaveBeenCalledTimes(2);
  });

  it('explains a lost last-tray race in plain words', async () => {
    const api = checkoutClient({ preview: jest.fn(async (body: PreviewRequest) => ({ ...previewFor(body), offers: [], unavailable: [{ makerId: 'mA', code: 'insufficient_stock' }] })) });
    await renderBasket(api.client, [brownies]);
    await review();
    expect(await screen.findByText(/Someone else just took the last one\./)).toBeTruthy();
    expect(api.checkout).not.toHaveBeenCalled();
  });
});

describe('checkout result', () => {
  it('shows each maker\'s outcome and what was actually charged', async () => {
    const intent = '00000000-0000-8000-8000-0000000000c1';
    const offers = previewFor({ marketId: MARKET.id, sellers: [
      { makerId: 'mA', lines: [{ listingVersionId: 'lA-v1', quantity: 1 }] },
      { makerId: 'mB', lines: [{ listingVersionId: 'lB-v1', quantity: 1 }] },
    ] }).offers;
    const body: CheckoutRequest = {
      clientIntentId: intent, marketId: MARKET.id, basketDigest: basketDigest(offers), paymentMethodRef: 'pm_fake_visa',
      offers: offers.map(({ offerId, digest }) => ({ offerId, digest })),
    };
    const receipt = receiptFor(body, offers);
    // Maker A accepted and was charged; maker B declined, so only maker A's money counts.
    receipt.orders = [{ ...receipt.orders[0], currentStatus: 'confirmed', chargedMinor: 2120 }, { ...receipt.orders[1], currentStatus: 'declined' }];
    await renderWithProviders(<BasketProvider store={memoryCheckoutStore()}><CheckoutResultScreen intent={intent} /></BasketProvider>,
      { client: fakeClient({ intent: jest.fn(async () => receipt) }), session: buyer, market: MARKET });
    expect(await screen.findByTestId('charge-mA')).toHaveTextContent('Charged ⁨$21.20⁩');
    expect(screen.getByTestId('charge-mB')).toHaveTextContent('Not charged');
    expect(screen.getByTestId('total-charged')).toHaveTextContent('Total captured before refunds: ⁨$21.20⁩');
  });
});
