import { fireEvent, renderRouter, screen, waitFor } from 'expo-router/testing-library';
import RootLayout from '../app/_layout';
import HomeRoute from '../app/home';
import IndexRoute from '../app/index';

jest.unmock('expo-router');

const routes = { _layout: RootLayout, index: IndexRoute, home: HomeRoute };
const runtime = globalThis as typeof globalThis & { __DEV__: boolean };
const originalDev = runtime.__DEV__;
const previousUrl = process.env.EXPO_PUBLIC_API_URL;

beforeEach(() => {
  runtime.__DEV__ = true;
  delete process.env.EXPO_PUBLIC_API_URL;
});

afterEach(() => {
  runtime.__DEV__ = originalDev;
  if (previousUrl !== undefined) process.env.EXPO_PUBLIC_API_URL = previousUrl;
  else delete process.env.EXPO_PUBLIC_API_URL;
  jest.restoreAllMocks();
});

test('opens the fixture app, routes a synthetic persona to Home and switches back without fetching', async () => {
  const fetch = jest.spyOn(globalThis, 'fetch');
  await renderRouter(routes, { initialUrl: '/home' });
  await waitFor(() => expect(screen).toHavePathname('/'));
  expect(await screen.findByText('API build fixture · Maryland pilot (sandbox)')).toBeTruthy();
  await fireEvent.press(await screen.findByRole('button', { name: 'Buyer One (sandbox)' }));
  await waitFor(() => expect(screen).toHavePathname('/home'));
  expect(await screen.findByRole('header', { name: 'Buyer One (sandbox)' })).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Switch persona' }));
  await waitFor(() => expect(screen).toHavePathname('/'));
  expect(await screen.findByRole('button', { name: 'Buyer One (sandbox)' })).toBeTruthy();
  expect(fetch).not.toHaveBeenCalled();
});

test('ignores a configured URL and redirects Home in the production shell', async () => {
  runtime.__DEV__ = false;
  process.env.EXPO_PUBLIC_API_URL = 'http://localhost:3000';
  const fetch = jest.spyOn(globalThis, 'fetch');
  await renderRouter(routes, { initialUrl: '/home' });
  await waitFor(() => expect(screen).toHavePathname('/'));
  expect(await screen.findByRole('header', { name: 'Online Cook Portal' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Buyer One (sandbox)' })).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});

test('rejects a nonlocal sandbox origin without sending a request', async () => {
  process.env.EXPO_PUBLIC_API_URL = 'https://portal.example.invalid';
  const fetch = jest.spyOn(globalThis, 'fetch');
  await renderRouter(routes);
  expect(await screen.findAllByRole('alert')).toHaveLength(2);
  expect(screen.queryByRole('button', { name: 'Buyer One (sandbox)' })).toBeNull();
  expect(fetch).not.toHaveBeenCalled();
});
