import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ApiError, type PublicListing } from '@sah/contracts';
import { ApiProvider, useApi } from '../lib/api';
import { LocaleProvider } from '../lib/locale';
import { ListingPage } from './catalog';

const { edit } = vi.hoisted(() => ({ edit: vi.fn() }));
vi.mock('../lib/cart', () => ({ useBasket: () => ({ cart: {}, edit }) }));

const marketId = '00000000-0000-4000-8000-000000000101';
const personA = '00000000-0000-4000-8000-000000000021';
const personB = '00000000-0000-4000-8000-000000000022';
const listing: PublicListing = {
  listingId: '00000000-0000-4000-8000-000000000041',
  versionId: '00000000-0000-4000-8000-000000000042',
  title: 'Test tray', description: 'Synthetic listing', priceMinor: 1100, currency: 'USD',
  portion: '1 tray', ingredients: [], allergensDeclared: [], crossContact: [], storage: 'Cool',
  methods: ['pickup'], orderTypes: ['ready'], available: 1,
  maker: { id: '00000000-0000-4000-8000-000000000031', publicName: 'Test maker', locality: 'Test town' },
};
const market = {
  id: marketId, code: 'LOCAL', name: 'Test market', currency: 'USD', currencyExponent: 2,
  timezone: 'UTC', languages: ['en'], checkoutEnabled: true,
};
const backend = { kind: 'real', origin: 'http://127.0.0.1:3100', marketId } as const;

afterEach(() => {
  vi.unstubAllGlobals();
  edit.mockReset();
  sessionStorage.clear();
});

it.each(['success', 'failure'] as const)('keeps a prior persona’s %s and pending state out of the current listing', async (result) => {
  let finish!: () => void;
  edit.mockImplementationOnce(() => new Promise<void>((resolve, reject) => {
    finish = () => result === 'success' ? resolve() : reject(new ApiError(409, 'cart_changed'));
  })).mockResolvedValueOnce(undefined);
  vi.stubGlobal('fetch', vi.fn<typeof fetch>(async (input, init) => {
    const path = new URL(String(input)).pathname;
    const personId = new Headers(init?.headers).get('authorization')?.replace('Bearer test-', '');
    if (path === '/health') return Response.json({ status: 'ok', environment: 'test', build: 'test' });
    if (path === '/v1/dev/sessions') {
      const { personId } = JSON.parse(String(init?.body));
      return Response.json({ personId, token: `test-${personId}` });
    }
    if (path === '/v1/me') return Response.json({ personId, displayName: personId, preferredLanguage: 'en', grants: [] });
    if (path === '/v1/makers/me') return Response.json({ error: { code: 'maker_not_found' } }, { status: 404 });
    if (path === '/v1/markets/' + marketId) return Response.json(market);
    if (path === '/v1/discovery') return Response.json({ market, listings: [listing] });
    if (path === '/v1/listings/' + listing.listingId) return Response.json(listing);
    throw new Error(`Unexpected test request: ${path}`);
  }));

  let api!: ReturnType<typeof useApi>;
  function View() {
    api = useApi();
    return <ListingPage id={listing.listingId} />;
  }
  render(<ApiProvider backend={backend}><LocaleProvider locale="en"><View /></LocaleProvider></ApiProvider>);
  await act(async () => { await api.signIn(personA); });
  fireEvent.click(await screen.findByRole('button', { name: 'Add to basket' }));
  expect(edit).toHaveBeenCalledTimes(1);
  await act(async () => { await api.signIn(personB); });
  expect(api.person?.personId).toBe(personB);
  const newButton = await screen.findByRole('button', { name: 'Add to basket' });
  const busyWhileOldWritePending = newButton.hasAttribute('disabled');
  await act(async () => { finish(); });
  expect(screen.queryByText('Added to basket')).toBeNull();
  expect(screen.queryByRole('link', { name: 'Basket' })).toBeNull();
  expect(screen.queryByRole('alert')).toBeNull();
  expect(busyWhileOldWritePending).toBe(false);

  fireEvent.click(newButton);
  expect(await screen.findByText('Added to basket')).toBeTruthy();
  expect(screen.getByRole('link', { name: 'Basket' })).toBeTruthy();
});
