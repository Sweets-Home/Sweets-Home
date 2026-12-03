/** Fixes for the Q3 day-12 rehearsal findings F-Q3-01 and F-Q3-03 (docs/delivery/qa/day12-rehearsal-2026-12-02.md). */
import { fixtureIntent, memoryCheckoutStore, type CheckoutResult, type PublicListing } from '@sah/contracts';
import { basketContentsDigest, basketDigest } from '@sah/domain';
import { fireEvent, screen, waitFor } from '@testing-library/react-native';
import { BasketProvider, useBasket } from '../src/basket';
import { LocalizedText } from '../src/locale';
import { BasketScreen } from '../src/screens/BasketScreen';
import { CheckoutResult as CheckoutResultScreen } from '../src/screens/CheckoutResult';
import { fakeClient, MARKET, renderWithProviders } from './helpers';

const router = jest.requireMock('expo-router').__router;
const buyer = { personId: 'p1', token: 'fixture-test-token', displayName: 'Buyer One (sandbox)' };
const brownies: PublicListing = {
  listingId: 'lA', versionId: 'lA-v1', title: 'Brownie tray', description: '', priceMinor: 2000, currency: 'USD', portion: '', ingredients: [],
  allergensDeclared: [], crossContact: [], storage: '', methods: ['pickup'], orderTypes: ['ready'], available: 3,
  maker: { id: 'mA', publicName: 'Maker A Sweets (sandbox)', locality: 'Perry Hall, MD' },
};

/** Seeds the basket and shows the cart's repeat link, through the same provider the screens use. */
function Basket() {
  const { add, cart } = useBasket();
  return (
    <>
      <LocalizedText accessibilityRole="button" onPress={() => void add(brownies)}>{`seed ${cart?.lines.length ?? 0}`}</LocalizedText>
      <LocalizedText testID="repeat-of">{cart?.repeatOf ?? 'none'}</LocalizedText>
    </>
  );
}

beforeEach(() => { jest.clearAllMocks(); });

describe('F-Q3-01: basket quantity', () => {
  it('changes a line quantity with − and +, updating the maker total, and never goes below one', async () => {
    await renderWithProviders(<BasketProvider store={memoryCheckoutStore()}><Basket /><BasketScreen /></BasketProvider>,
      { client: fakeClient(), session: buyer, market: MARKET });
    await fireEvent.press(await screen.findByText('seed 0'));
    expect(await screen.findByText('1 × Brownie tray')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Decrease Brownie tray' }).props.accessibilityState.disabled).toBe(true);

    await fireEvent.press(screen.getByRole('button', { name: 'Increase Brownie tray' }));
    expect(await screen.findByText('2 × Brownie tray')).toBeTruthy();
    expect(screen.getByText('⁨$42.40⁩')).toBeTruthy(); // 2 × $20.00 + 6% service fee

    await fireEvent.press(screen.getByRole('button', { name: 'Decrease Brownie tray' }));
    expect(await screen.findByText('1 × Brownie tray')).toBeTruthy();
    expect(screen.getByText('⁨$21.20⁩')).toBeTruthy();
  });
});

describe('F-Q3-03: a way forward from a claimed, fully rejected result', () => {
  const earlierId = '00000000-0000-8000-8000-0000000000e9';
  const seller = { makerId: brownies.maker.id, lines: [{ listingId: brownies.listingId, listingVersionId: brownies.versionId, quantity: 1 }] };
  const claimedRejection: CheckoutResult = fixtureIntent({
    marketId: MARKET.id, clientIntentId: earlierId, claimedBy: earlierId, orders: [],
    basketDigest: basketDigest([seller]), basketContentsDigest: basketContentsDigest([seller]),
    rejected: [{ makerId: 'mA', code: 'insufficient_stock' }],
  });

  it('offers Send a new request, links the basket to the earlier purchase and returns to the basket', async () => {
    await renderWithProviders(
      <BasketProvider store={memoryCheckoutStore()}><Basket /><CheckoutResultScreen intent={earlierId} /></BasketProvider>,
      { client: fakeClient({ intent: jest.fn(async () => claimedRejection) }), session: buyer, market: MARKET },
    );
    await fireEvent.press(await screen.findByText('seed 0'));
    await screen.findByText('seed 1');
    expect(await screen.findByText('This request was already sent from your other device.')).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Send a new request' }));
    await waitFor(() => expect(screen.getByTestId('repeat-of')).toHaveTextContent(earlierId));
    expect(router.replace).toHaveBeenCalledWith('/basket');
  });

  it('does not offer it when the earlier purchase placed an order', async () => {
    const placed = fixtureIntent({ marketId: MARKET.id, clientIntentId: earlierId, claimedBy: earlierId });
    await renderWithProviders(
      <BasketProvider store={memoryCheckoutStore()}><Basket /><CheckoutResultScreen intent={earlierId} /></BasketProvider>,
      { client: fakeClient({ intent: jest.fn(async () => placed) }), session: buyer, market: MARKET },
    );
    expect(await screen.findByText('This request was already sent from your other device.')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Send a new request' })).toBeNull();
  });
});
