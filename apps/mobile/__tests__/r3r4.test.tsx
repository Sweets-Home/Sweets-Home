/**
 * The named R3/R4 mobile cases left open in docs/delivery/handoffs/M2.md:
 * prompt binding to the cart and card (R3-A2), late previews (R3-A2), revision replies in either order (R3-A3),
 * needs_attention (R3-A4), purchase_in_progress (R4-A6) and claimedBy (R4-A6).
 */
import {
  ApiError, fixtureIntent, memoryCheckoutStore, type CheckoutRequest, type CheckoutResult, type Offer, type PreviewRequest, type PublicListing,
} from '@sah/contracts';
import { basketContentsDigest, basketDigest } from '@sah/domain';
import { fireEvent, screen, waitFor } from '@testing-library/react-native';
import { useEffect } from 'react';
import { BasketProvider, useBasket } from '../src/basket';
import { LocalizedText } from '../src/locale';
import { BasketScreen } from '../src/screens/BasketScreen';
import { CheckoutResult as CheckoutResultScreen } from '../src/screens/CheckoutResult';
import { deferred, fakeClient, MARKET, renderWithProviders } from './helpers';

const buyer = { personId: 'p1', token: 'fixture-test-token', displayName: 'Buyer One (sandbox)' };

function listing(id: 'lA' | 'lB'): PublicListing {
  const maker = id === 'lA' ? { id: 'mA', publicName: 'Maker A Sweets (sandbox)', locality: 'Perry Hall, MD' } : { id: 'mB', publicName: 'Maker B Bakery (sandbox)', locality: 'Kingsville, MD' };
  return {
    listingId: id, versionId: `${id}-v1`, title: id === 'lA' ? 'Brownie tray' : 'Ghorayeba box', description: '', priceMinor: id === 'lA' ? 2000 : 1500,
    currency: 'USD', portion: '', ingredients: [], allergensDeclared: [], crossContact: [], storage: '', methods: ['pickup'], orderTypes: ['ready'], available: 3, maker,
  };
}

function offerFor(makerId: string, listingVersionId: string, quantity = 1, patch: Partial<Offer> = {}): Offer {
  const listingId = listingVersionId.replace(/-v\d+$/, '');
  const unit = listingId === 'lA' ? 2000 : 1500;
  const net = unit * quantity;
  const fee = Math.round(net * 0.06);
  return {
    offerId: `offer-${makerId}`, digest: `digest-${makerId}`, expiresAt: '2026-12-07T15:15:00.000Z', makerId, currency: 'USD', changes: [],
    pickup: { method: 'pickup', locality: 'Perry Hall, MD' },
    lines: [{ listingId, listingVersionId, title: listingId === 'lA' ? 'Brownie tray' : 'Ghorayeba box', quantity, unitPriceMinor: unit, netMinor: net, serviceFeeMinor: fee, allergensDeclared: [], crossContact: [], available: 3 }],
    netProductMinor: net, serviceFeeMinor: fee, deliveryMinor: 0, taxMinor: 0, totalMinor: net + fee, ...patch,
  };
}

function previewFor(body: PreviewRequest) {
  const offers = body.sellers.map((seller) => offerFor(seller.makerId, seller.lines[0].listingVersionId, seller.lines[0].quantity));
  return { marketId: body.marketId, offers, unavailable: [], totals: [{ currency: 'USD', totalMinor: offers.reduce((n, o) => n + o.totalMinor, 0) }] };
}

function receiptFor(body: CheckoutRequest, offers: Offer[], patch: Partial<CheckoutResult> = {}): CheckoutResult {
  return {
    clientIntentId: body.clientIntentId, sessionId: 's1', marketId: body.marketId, createdAt: '2026-12-07T15:00:00.000Z', basketDigest: body.basketDigest,
    paymentMethodRef: body.paymentMethodRef, status: 'complete',
    orders: offers.filter((offer) => body.offers.some((ref) => ref.digest === offer.digest)).map((offer) => ({
      sellerOrderId: `order-${offer.makerId}`, makerId: offer.makerId, status: 'held' as const, currentStatus: 'held' as const,
      totalMinor: offer.totalMinor, chargedMinor: 0, bufferEndsAt: '2026-12-07T15:05:00.000Z',
    })),
    rejected: [], pendingMakers: [], ...patch,
  };
}

function api(overrides: Record<string, unknown> = {}) {
  let quoted: Offer[] = [];
  const preview = jest.fn(async (body: PreviewRequest) => { const q = previewFor(body); quoted = q.offers; return q; });
  const checkout = jest.fn(async (body: CheckoutRequest) => receiptFor(body, quoted));
  const recentIntents = jest.fn(async () => ({ matches: [] as CheckoutResult[], since: '2026-12-07T14:30:00.000Z', serverNow: '2026-12-07T15:00:00.000Z' }));
  const client = fakeClient({ preview, checkout, recentIntents, intent: jest.fn(async () => { throw new ApiError(404, 'intent_not_found'); }), ...overrides } as never);
  return { client, preview, checkout, recentIntents, quoted: () => quoted };
}

/** Seeds and edits the basket through the same provider the screen uses. */
function Basket({ items }: { items: PublicListing[] }) {
  const { add, remove, cart } = useBasket();
  return (
    <>
      <LocalizedText accessibilityRole="button" onPress={async () => { for (const item of items) await add(item); }}>{`seed ${cart?.lines.length ?? 0}`}</LocalizedText>
      <LocalizedText accessibilityRole="button" onPress={() => void remove('lB')}>drop maker B</LocalizedText>
    </>
  );
}

async function renderBasket(client: ReturnType<typeof api>['client'], items: PublicListing[]) {
  await renderWithProviders(<BasketProvider store={memoryCheckoutStore()}><Basket items={items} /><BasketScreen /></BasketProvider>, { client, session: buyer, market: MARKET });
  await fireEvent.press(await screen.findByText('seed 0'));
  await screen.findByText(`seed ${items.length}`);
}

async function chooseCard(name = 'Test card that succeeds') {
  await fireEvent.press(await screen.findByRole('radio', { name }));
}

const review = () => fireEvent.press(screen.getByRole('button', { name: 'Review request' }));

beforeEach(() => { jest.clearAllMocks(); });

describe('R3-A2: a prompt is bound to the cart version and card it was made for', () => {
  it('removing a maker while the duplicate prompt is shown removes Send a new request; only maker A is sent after a fresh review', async () => {
    const a = api();
    a.recentIntents.mockImplementation(async () => {
      const offers = a.quoted();
      const body = { clientIntentId: '00000000-0000-8000-8000-0000000000e1', marketId: MARKET.id, basketDigest: basketDigest(offers), paymentMethodRef: 'pm_fake_visa', offers: [] };
      return { matches: offers.length === 2 ? [receiptFor(body, offers)] : [], since: '2026-12-07T14:30:00.000Z', serverNow: '2026-12-07T15:00:00.000Z' };
    });
    await renderBasket(a.client, [listing('lA'), listing('lB')]);
    await chooseCard();
    await review();
    expect(await screen.findByText(/You already sent this request at/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Send a new request' })).toBeTruthy();

    await fireEvent.press(screen.getByText('drop maker B'));
    await screen.findByText('seed 1');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Send a new request' })).toBeNull());
    expect(screen.queryByText(/You already sent this request at/)).toBeNull();
    expect(a.checkout).not.toHaveBeenCalled();

    await review();
    await fireEvent.press(await screen.findByRole('button', { name: 'Place request' }));
    await waitFor(() => expect(a.checkout).toHaveBeenCalledTimes(1));
    const [body] = a.checkout.mock.calls[0] as unknown as [CheckoutRequest];
    expect(body.offers).toEqual([{ offerId: 'offer-mA', digest: 'digest-mA' }]);
  });

  it('drops a preview response that arrives after the cart changed', async () => {
    const late = deferred<ReturnType<typeof previewFor>>();
    let first = true;
    const a = api();
    a.preview.mockImplementation(async (body: PreviewRequest) => {
      if (first) { first = false; await late.promise; }
      return previewFor(body);
    });
    await renderBasket(a.client, [listing('lA'), listing('lB')]);
    await chooseCard();
    await review();
    await fireEvent.press(screen.getByText('drop maker B'));
    await screen.findByText('seed 1');
    late.resolve(previewFor({ marketId: MARKET.id, sellers: [
      { makerId: 'mA', lines: [{ listingVersionId: 'lA-v1', quantity: 1 }] },
      { makerId: 'mB', lines: [{ listingVersionId: 'lB-v1', quantity: 1 }] },
    ] }));
    expect(await screen.findByText('Your basket changed. Review it again.')).toBeTruthy();
    expect(screen.queryByText('Review your request')).toBeNull(); // the two-maker terms are never shown for the one-maker cart
    expect(screen.queryByRole('button', { name: 'Place request' })).toBeNull();
  });

  it('asks for review again after the card changes, and sends with the new card', async () => {
    const a = api();
    await renderBasket(a.client, [listing('lA')]);
    await chooseCard('Test card that succeeds');
    await review();
    expect(await screen.findByRole('button', { name: 'Place request' })).toBeTruthy();
    await chooseCard('Test card that declines');
    await waitFor(() => expect(screen.queryByRole('button', { name: 'Place request' })).toBeNull());
    await review();
    await fireEvent.press(await screen.findByRole('button', { name: 'Place request' }));
    await waitFor(() => expect(a.checkout).toHaveBeenCalledTimes(1));
    expect((a.checkout.mock.calls[0] as unknown as [CheckoutRequest])[0].paymentMethodRef).toBe('pm_fake_declined');
  });
});

describe('R4-A6: the server claim on a basket', () => {
  it('shows what differs beside the earlier purchase on purchase_in_progress, sends nothing more, then sends a new request on request', async () => {
    const a = api();
    let call = 0;
    a.checkout.mockImplementation(async (body: CheckoutRequest) => {
      call += 1;
      if (call > 1) return receiptFor(body, a.quoted());
      const offers = a.quoted();
      const earlier = receiptFor({ ...body, clientIntentId: '00000000-0000-8000-8000-0000000000e2', paymentMethodRef: 'pm_fake_declined' }, offers,
        { basketContentsDigest: basketContentsDigest(offers), paymentMethodRef: 'pm_fake_declined' });
      throw new ApiError(409, 'purchase_in_progress', { purchase: earlier, differs: ['payment_method'] });
    });
    await renderBasket(a.client, [listing('lA')]);
    await chooseCard();
    await review();
    await fireEvent.press(await screen.findByRole('button', { name: 'Place request' }));
    expect(await screen.findByText(/An earlier request for this basket is still on record\..*payment method/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'View it' })).toBeTruthy();
    expect(a.checkout).toHaveBeenCalledTimes(1);
    await fireEvent.press(screen.getByRole('button', { name: 'Send a new request' }));
    await waitFor(() => expect(a.checkout).toHaveBeenCalledTimes(2));
    const second = (a.checkout.mock.calls[1] as unknown as [CheckoutRequest])[0];
    expect(second.repeatOf).toBe('00000000-0000-8000-8000-0000000000e2');
    expect(second.clientIntentId).not.toBe((a.checkout.mock.calls[0] as unknown as [CheckoutRequest])[0].clientIntentId);
  });

  it('shows the other device\'s purchase when the server reports claimedBy', async () => {
    const claimed = fixtureIntent({ marketId: MARKET.id, clientIntentId: '00000000-0000-8000-8000-0000000000c2', claimedBy: '00000000-0000-8000-8000-0000000000c2' });
    await renderWithProviders(<BasketProvider store={memoryCheckoutStore()}><CheckoutResultScreen intent={claimed.clientIntentId} /></BasketProvider>,
      { client: fakeClient({ intent: jest.fn(async () => claimed) }), session: buyer, market: MARKET });
    expect(await screen.findByText('This request was already sent from your other device.')).toBeTruthy();
  });
});

describe('R3-A4: server end states', () => {
  it('shows needs_attention per maker and stops polling', async () => {
    const base = fixtureIntent({ marketId: MARKET.id });
    const attention: CheckoutResult = {
      ...base, status: 'needs_attention', pendingMakers: [],
      orders: [{ ...base.orders[0], currentStatus: 'confirmed', chargedMinor: 2120 }],
      needsAttention: [{ makerId: 'b', status: 'needs_attention', chargedMinor: 0 }],
    };
    const intent = jest.fn(async () => attention);
    await renderWithProviders(<BasketProvider store={memoryCheckoutStore()}><CheckoutResultScreen intent={attention.clientIntentId} /></BasketProvider>,
      { client: fakeClient({ intent, checkoutReceipt: jest.fn(async () => attention) }), session: buyer, market: MARKET });
    expect(await screen.findByText('Our team is checking this maker’s request.')).toBeTruthy();
    expect(screen.getByTestId('total-charged')).toHaveTextContent('Total captured before refunds: ⁨$21.20⁩');
    await new Promise((resolve) => setTimeout(resolve, 2_000)); // longer than the 1.5 s processing poll
    expect(intent).toHaveBeenCalledTimes(1);
  });
});

describe('R3-A3: revisions are tracked by identity', () => {
  it('shows both revised makers when their replies arrive in reverse order', async () => {
    const parent = fixtureIntent({ marketId: MARKET.id, clientIntentId: '00000000-0000-8000-8000-0000000000d0', orders: [], rejected: [] });
    const revision = (makerId: string, n: number): CheckoutResult => fixtureIntent({
      marketId: MARKET.id, clientIntentId: `00000000-0000-8000-8000-0000000000d${n}`,
      revises: { clientIntentId: parent.clientIntentId, makerId, offerDigest: `digest-${makerId}` },
      orders: [{ sellerOrderId: `order-${makerId}`, makerId, status: 'held', currentStatus: 'held', totalMinor: 1000 * n, chargedMinor: 0, bufferEndsAt: '2026-12-07T15:05:00.000Z' }],
    });
    function Replies() {
      const { rememberReceipt } = useBasket();
      // The parent first, then maker B's revision, then maker A's: the reverse of the order they were sent.
      useEffect(() => { rememberReceipt(parent); rememberReceipt(revision('b', 2)); rememberReceipt(revision('a', 1)); }, [rememberReceipt]);
      return null;
    }
    await renderWithProviders(
      <BasketProvider store={memoryCheckoutStore()}><Replies /><CheckoutResultScreen intent={parent.clientIntentId} /></BasketProvider>,
      { client: fakeClient({ intent: jest.fn(async () => parent) }), session: buyer, market: MARKET },
    );
    expect(await screen.findByTestId('charge-a')).toBeTruthy();
    expect(screen.getByTestId('charge-b')).toBeTruthy();
  });
});
