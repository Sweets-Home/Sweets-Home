import { fireEvent, renderRouter, screen, waitFor } from 'expo-router/testing-library';
import RootLayout from '../app/_layout';
import HomeRoute from '../app/home';
import IndexRoute from '../app/index';
import LoginRoute from '../app/login';
import SignupRoute from '../app/signup';

jest.unmock('expo-router');

const routes = { _layout: RootLayout, index: IndexRoute, home: HomeRoute, login: LoginRoute, signup: SignupRoute };
const expoFetch = jest.requireMock<{ fetch: jest.Mock }>('expo/fetch').fetch;
const runtime = globalThis as typeof globalThis & { __DEV__: boolean };
const originalDev = runtime.__DEV__;
const originalGlobalFetch = globalThis.fetch;
const previousUrl = process.env.EXPO_PUBLIC_API_URL;
const previousMode = process.env.EXPO_PUBLIC_APP_MODE;
const globalFetch = jest.fn(async () => { throw new Error('Unexpected request'); });

beforeEach(() => {
  runtime.__DEV__ = true;
  process.env.EXPO_PUBLIC_APP_MODE = 'sandbox';
  globalThis.fetch = globalFetch;
  delete process.env.EXPO_PUBLIC_API_URL;
  globalFetch.mockClear();
  expoFetch.mockClear();
});

afterEach(() => {
  runtime.__DEV__ = originalDev;
  if (previousMode !== undefined) process.env.EXPO_PUBLIC_APP_MODE = previousMode;
  else delete process.env.EXPO_PUBLIC_APP_MODE;
  globalThis.fetch = originalGlobalFetch;
  if (previousUrl !== undefined) process.env.EXPO_PUBLIC_API_URL = previousUrl;
  else delete process.env.EXPO_PUBLIC_API_URL;
  jest.restoreAllMocks();
});

test('opens the fixture app, routes a synthetic persona to Home and switches back without fetching', async () => {
  await renderRouter(routes, { initialUrl: '/home' });
  await waitFor(() => expect(screen).toHavePathname('/'));
  expect(await screen.findByText('API build fixture · Maryland pilot (sandbox)')).toBeTruthy();
  await fireEvent.press(await screen.findByRole('button', { name: 'Buyer One (sandbox)' }));
  await waitFor(() => expect(screen).toHavePathname('/home'));
  expect(await screen.findByRole('header', { name: 'Buyer One (sandbox)' })).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Switch persona' }));
  await waitFor(() => expect(screen).toHavePathname('/'));
  expect(await screen.findByRole('button', { name: 'Buyer One (sandbox)' })).toBeTruthy();
  expect(globalFetch).not.toHaveBeenCalled();
  expect(expoFetch).not.toHaveBeenCalled();
});

test('ignores a configured URL and redirects Home in the production shell', async () => {
  runtime.__DEV__ = false;
  process.env.EXPO_PUBLIC_API_URL = 'http://localhost:3000';
  await renderRouter(routes, { initialUrl: '/home' });
  await waitFor(() => expect(screen).toHavePathname('/'));
  expect(await screen.findByRole('header', { name: 'Online Cook Portal' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Buyer One (sandbox)' })).toBeNull();
  expect(globalFetch).not.toHaveBeenCalled();
  expect(expoFetch).not.toHaveBeenCalled();
});

test('rejects a nonlocal sandbox origin without sending a request', async () => {
  process.env.EXPO_PUBLIC_API_URL = 'https://portal.example.invalid';
  await renderRouter(routes);
  expect(await screen.findAllByRole('alert')).toHaveLength(2);
  expect(screen.queryByRole('button', { name: 'Buyer One (sandbox)' })).toBeNull();
  expect(globalFetch).not.toHaveBeenCalled();
  expect(expoFetch).not.toHaveBeenCalled();
});

test('customer release deep links require login and provide working signup navigation without personas', async () => {
  runtime.__DEV__ = false;
  process.env.EXPO_PUBLIC_APP_MODE = 'customer';
  await renderRouter(routes, { initialUrl: '/home' });
  await waitFor(() => expect(screen).toHavePathname('/login'));
  expect(await screen.findByRole('header', { name: 'Sign in' })).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Buyer One (sandbox)' })).toBeNull();
  await fireEvent.press(screen.getByRole('button', { name: 'Create a new account' }));
  await waitFor(() => expect(screen).toHavePathname('/signup'));
  expect(await screen.findByLabelText('Name')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Already have an account? Sign in' }));
  await waitFor(() => expect(screen).toHavePathname('/login'));
  expect(globalFetch).not.toHaveBeenCalled();
  expect(expoFetch).not.toHaveBeenCalled();
});
