import { memoryCheckoutStore, type PublicListing } from '@sah/contracts';
import { act, fireEvent, screen, waitFor } from '@testing-library/react-native';
import { BasketProvider } from '../src/basket';
import { AllergenList } from '../src/components/AllergenList';
import { Countdown } from '../src/components/Countdown';
import { BasketScreen } from '../src/screens/BasketScreen';
import { Discover } from '../src/screens/Discover';
import { ListingDetail } from '../src/screens/ListingDetail';
import { fakeClient, MARKET, renderWithProviders } from './helpers';

const router = jest.requireMock('expo-router').__router;
const buyer = { personId: 'p1', token: 'fixture-test-token', displayName: 'Buyer One (sandbox)' };

const listing: PublicListing = {
  listingId: 'l1', versionId: 'v1', title: 'Brownie tray', description: 'Twelve fudge brownies', priceMinor: 2000, currency: 'USD', portion: '12 pieces',
  ingredients: ['flour', 'cocoa'], allergensDeclared: ['wheat', 'milk', 'egg'], crossContact: ['sesame'], storage: 'Room temperature', methods: ['pickup'], orderTypes: ['ready'],
  available: 1, maker: { id: 'm1', publicName: 'Maker A Sweets (sandbox)', locality: 'Perry Hall, MD' },
};
const other: PublicListing = {
  ...listing, listingId: 'l2', versionId: 'v2', title: 'Ghorayeba box', priceMinor: 1500, allergensDeclared: [], crossContact: [],
  maker: { id: 'm2', publicName: 'Maker B Bakery (sandbox)', locality: 'Kingsville, MD' },
};

beforeEach(() => { jest.clearAllMocks(); });
afterEach(() => { jest.useRealTimers(); });

describe('allergens and countdown', () => {
  it('keeps declared allergens, possible cross-contact and "none declared" distinct', async () => {
    await renderWithProviders(<AllergenList declared={['wheat']} crossContact={['sesame']} ingredients={['flour']} />, { client: fakeClient() });
    expect(screen.getByTestId('allergens-declared')).toHaveTextContent('wheat');
    expect(screen.getByTestId('allergens-cross')).toHaveTextContent('sesame');
    await renderWithProviders(<AllergenList declared={[]} crossContact={[]} ingredients={['flour']} />, { client: fakeClient() });
    expect(screen.getByText('The maker declared no allergens. Ask the maker if you are unsure.')).toBeTruthy();
    expect(screen.queryByTestId('allergens-cross')).toBeNull();
  });

  it('counts down on server time and shows the absolute deadline in the market time zone', async () => {
    jest.useFakeTimers();
    const fetchedAt = Date.now();
    await renderWithProviders(<Countdown untilIso="2026-12-07T15:05:00.000Z" labelKey="countdown.free_cancel_buffer"
      serverNowIso="2026-12-07T15:00:01.000Z" fetchedAtMs={fetchedAt} timeZone="America/New_York" />, { client: fakeClient() });
    expect(screen.getByTestId('countdown-remaining')).toHaveTextContent('4:59');
    await act(async () => { jest.advanceTimersByTime(2000); });
    expect(screen.getByTestId('countdown-remaining')).toHaveTextContent('4:57');
    expect(screen.getByTestId('countdown-absolute').props.children.replace(/ /g, ' ')).toContain('10:05');
  });
});

describe('discover and listing', () => {
  it('lets a guest browse while ordering is paused, and marks sold-out items', async () => {
    const client = fakeClient({ discovery: jest.fn(async () => ({ market: { ...MARKET, checkoutEnabled: false }, listings: [{ ...listing, available: 0 }] })) });
    await renderWithProviders(<Discover />, { client, session: null });
    expect(await screen.findByText('Ordering is paused in this area. You can still browse.')).toBeTruthy();
    expect(screen.getByText('Sold out')).toBeTruthy();
  });

  it('opens a listing from discovery', async () => {
    const client = fakeClient({ discovery: jest.fn(async () => ({ market: MARKET, listings: [listing] })) });
    await renderWithProviders(<Discover />, { client, session: buyer });
    await fireEvent.press(await screen.findByRole('button', { name: /Brownie tray/ }));
    expect(router.push).toHaveBeenCalledWith('/listing/l1');
  });

  it('shows the price bidi-isolated, the maker and the allergens on the listing', async () => {
    await renderWithProviders(<BasketProvider store={memoryCheckoutStore()}><ListingDetail listingId="l1" /></BasketProvider>,
      { client: fakeClient({ listing: jest.fn(async () => listing) }), session: buyer, market: MARKET });
    expect(await screen.findByText('⁨$20.00⁩')).toBeTruthy();
    expect(screen.getByText('Maker A Sweets (sandbox)')).toBeTruthy();
    expect(screen.getByTestId('allergens-declared')).toHaveTextContent('wheat, milk, egg');
  });

  it('adds a listing to the basket instead of buying it on its own', async () => {
    await renderWithProviders(<BasketProvider store={memoryCheckoutStore()}><ListingDetail listingId="l1" /></BasketProvider>,
      { client: fakeClient({ listing: jest.fn(async () => listing) }), session: buyer, market: MARKET });
    await fireEvent.press(await screen.findByRole('button', { name: 'Add to basket' }));
    expect(await screen.findByText('Added to basket')).toBeTruthy();
  });

  it('does not offer a sold-out listing for the basket', async () => {
    await renderWithProviders(<BasketProvider store={memoryCheckoutStore()}><ListingDetail listingId="l1" /></BasketProvider>,
      { client: fakeClient({ listing: jest.fn(async () => ({ ...listing, available: 0 })) }), session: buyer, market: MARKET });
    expect(await screen.findByText('Sold out')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Add to basket' })).toBeNull();
  });
});

describe('basket', () => {
  it('groups lines by maker, with an estimated total for each, and removes a line', async () => {
    const store = memoryCheckoutStore();
    const client = fakeClient({ listing: jest.fn(async (id: string) => (id === 'l1' ? listing : other)) });
    await renderWithProviders(
      <BasketProvider store={store}>
        <ListingDetail listingId="l1" />
        <ListingDetail listingId="l2" />
        <BasketScreen />
      </BasketProvider>,
      { client, session: buyer, market: MARKET },
    );
    for (const button of await screen.findAllByRole('button', { name: 'Add to basket' })) await fireEvent.press(button);
    expect(await screen.findByText('Total for Maker A Sweets (sandbox)')).toBeTruthy();
    expect(screen.getByText('Total for Maker B Bakery (sandbox)')).toBeTruthy();
    expect(screen.getByText('⁨$21.20⁩')).toBeTruthy(); // $20.00 + 6% service fee estimate
    expect(screen.getByText('⁨$15.90⁩')).toBeTruthy();
    await fireEvent.press(screen.getByRole('button', { name: 'Remove Ghorayeba box' }));
    await waitFor(() => expect(screen.queryByText('Total for Maker B Bakery (sandbox)')).toBeNull());
  });

  it('shows an empty basket', async () => {
    await renderWithProviders(<BasketProvider store={memoryCheckoutStore()}><BasketScreen /></BasketProvider>,
      { client: fakeClient(), session: buyer, market: MARKET });
    expect(await screen.findByText('Your basket is empty.')).toBeTruthy();
  });
});
