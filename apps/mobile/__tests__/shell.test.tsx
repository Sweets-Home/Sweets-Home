import { ApiError, type Market, type Personas } from '@sah/contracts';
import { act, fireEvent, render, renderHook, screen, waitFor } from '@testing-library/react-native';
import { AccessibilityInfo, AppState, Pressable, Text } from 'react-native';
import HomeRoute from '../app/home';
import IndexRoute from '../app/index';
import { ApiProvider, useApi } from '../src/api';
import { ErrorBanner } from '../src/components/ErrorBanner';
import { SandboxBanner } from '../src/components/SandboxBanner';
import { useAnnounce, usePolling } from '../src/hooks';
import { LocaleProvider } from '../src/locale';
import { PersonaPicker } from '../src/screens/PersonaPicker';
import { deferred, fakeClient, MARKET, PERSONA, renderWithProviders } from './helpers';

const router = jest.requireMock('expo-router').__router;
const expoFetch = jest.requireMock<{ fetch: jest.MockedFunction<typeof fetch> }>('expo/fetch').fetch;
const runtime = globalThis as typeof globalThis & { __DEV__: boolean };
const originalDev = runtime.__DEV__;
const originalGlobalFetch = globalThis.fetch;
const originalApiUrl = process.env.EXPO_PUBLIC_API_URL;
const originalRnFetch = process.env.EXPO_PUBLIC_USE_RN_FETCH;

beforeEach(() => {
  runtime.__DEV__ = true;
  delete process.env.EXPO_PUBLIC_API_URL;
  delete process.env.EXPO_PUBLIC_USE_RN_FETCH;
  jest.clearAllMocks();
  expoFetch.mockReset();
});

afterEach(() => {
  runtime.__DEV__ = originalDev;
  globalThis.fetch = originalGlobalFetch;
  if (originalApiUrl === undefined) delete process.env.EXPO_PUBLIC_API_URL;
  else process.env.EXPO_PUBLIC_API_URL = originalApiUrl;
  if (originalRnFetch === undefined) delete process.env.EXPO_PUBLIC_USE_RN_FETCH;
  else process.env.EXPO_PUBLIC_USE_RN_FETCH = originalRnFetch;
  jest.useRealTimers();
  jest.restoreAllMocks();
});

test('shows the sandbox label, API build and market from the contract', async () => {
  await renderWithProviders(<SandboxBanner />, { client: fakeClient() });
  expect(await screen.findByText('API build local · Maryland pilot (sandbox)')).toBeTruthy();
  expect(screen.getByText('Sandbox: test data and test payments only')).toBeTruthy();
});

test('signs in once while the request is pending and routes home with the selected persona locale', async () => {
  const pending = deferred<{ personId: string; token: string }>();
  const arabicPersona = { ...PERSONA, preferredLanguage: 'ar' as const };
  const signIn = jest.fn(() => pending.promise);
  const client = fakeClient({ personas: async () => ({ personas: [arabicPersona] }), signIn });

  await renderWithProviders(<><PersonaPicker /><CurrentSession /></>, { client });
  const button = await screen.findByRole('button', { name: PERSONA.displayName });
  await fireEvent.press(button);
  await fireEvent.press(button);
  expect(signIn).toHaveBeenCalledTimes(1);
  expect(signIn).toHaveBeenCalledWith(PERSONA.id);

  await act(() => { pending.resolve({ personId: PERSONA.id, token: 'fixture-test-token' }); });
  expect(router.replace).toHaveBeenCalledWith('/home');
  expect(screen.getByText(PERSONA.id)).toBeTruthy();
  expect(screen.getByTestId('locale-layout')).toHaveStyle({ direction: 'rtl' });
});

test('switches EN/AR from the first screen and applies logical direction immediately', async () => {
  await renderWithProviders(<PersonaPicker />, { client: fakeClient() });
  expect(await screen.findByText('Choose a sandbox persona')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'العربية' }));
  expect(screen.getByText('اختر شخصية تجريبية')).toBeTruthy();
  expect(screen.getByTestId('locale-layout')).toHaveStyle({ direction: 'rtl' });
  await fireEvent.press(screen.getByRole('button', { name: 'English' }));
  expect(screen.getByTestId('locale-layout')).toHaveStyle({ direction: 'ltr' });
});

test('shows a localized paused market and announces the paused status once across language changes', async () => {
  const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
  await renderWithProviders(<><SandboxBanner /><PersonaPicker /></>, {
    client: fakeClient(),
    market: { ...MARKET, checkoutEnabled: false },
  });
  expect(screen.getByText('Ordering is paused in this area. You can still browse.')).toBeTruthy();
  expect(announce).toHaveBeenCalledTimes(1);
  await fireEvent.press(screen.getByRole('button', { name: 'العربية' }));
  expect(screen.getByText('بيئة تجريبية: بيانات ومدفوعات اختبارية فقط')).toBeTruthy();
  expect(screen.getByText('الطلب متوقف مؤقتًا في هذه المنطقة. يمكنك التصفح.')).toBeTruthy();
  expect(announce).toHaveBeenCalledTimes(1);
});

test('maps known errors and hides unknown codes and details from the alert', async () => {
  await renderWithProviders(<>
    <ErrorBanner error={new ApiError(0, 'network_error', { privateDetail: 'private' })} />
    <ErrorBanner error={new ApiError(500, 'unpublished_code')} />
  </>, { client: fakeClient() });
  expect(screen.getAllByRole('alert')).toHaveLength(2);
  expect(screen.getByText('Connection problem. Check your connection and try again.')).toBeTruthy();
  expect(screen.getByText('Something went wrong on our side.')).toBeTruthy();
  expect(screen.queryByText(/private|unpublished_code/)).toBeNull();
});

test('ignores old client market, health and persona replies after the client changes', async () => {
  const market = deferred<Market>();
  const health = deferred<{ status: 'ok'; build: string; environment: string }>();
  const personas = deferred<Personas>();
  const previous = fakeClient({
    market: () => market.promise,
    health: () => health.promise,
    personas: () => personas.promise,
  });
  const next = fakeClient();
  const shell = (client: typeof previous) => (
    <ApiProvider client={client}>
      <LocaleProvider><SandboxBanner /><PersonaPicker /></LocaleProvider>
    </ApiProvider>
  );
  const view = await render(shell(previous));
  await view.rerender(shell(next));
  expect(await screen.findByText('API build local · Maryland pilot (sandbox)')).toBeTruthy();
  await act(() => {
    market.resolve({ ...MARKET, name: 'Old market', checkoutEnabled: false });
    health.resolve({ status: 'ok', build: 'old', environment: 'sandbox' });
    personas.resolve({ personas: [{ ...PERSONA, displayName: 'Old persona' }] });
  });
  expect(screen.getByText('API build local · Maryland pilot (sandbox)')).toBeTruthy();
  expect(screen.getByRole('button', { name: PERSONA.displayName })).toBeTruthy();
  expect(screen.queryByText(/Old market|Old persona|Ordering is paused/)).toBeNull();
});

test('ignores a sign-in response after the selected picker unmounts', async () => {
  const pending = deferred<{ personId: string; token: string }>();
  const client = fakeClient({ signIn: () => pending.promise });
  const view = await renderWithProviders(<PersonaPicker />, { client });
  await fireEvent.press(await screen.findByRole('button', { name: PERSONA.displayName }));
  await view.unmount();
  await act(() => { pending.resolve({ personId: PERSONA.id, token: 'fixture-test-token' }); });
  expect(router.replace).not.toHaveBeenCalled();
});

test('renders a session home and returns to the chooser when switching personas', async () => {
  await renderWithProviders(<><HomeRoute /><CurrentSession /></>, {
    client: fakeClient(),
    session: { personId: PERSONA.id, displayName: PERSONA.displayName, token: 'fixture-test-token' },
  });
  expect(screen.getByRole('header', { name: PERSONA.displayName })).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Switch persona' }));
  expect(screen.getByText('no session')).toBeTruthy();
  expect(screen.queryByRole('header', { name: PERSONA.displayName })).toBeNull();
});

test('blocks fixture routes and persona calls in production mode', async () => {
  runtime.__DEV__ = false;
  const client = fakeClient();
  await renderWithProviders(<><IndexRoute /><HomeRoute /></>, { client });
  expect(screen.queryByRole('button')).toBeNull();
  expect(screen.getByText('Online Cook Portal')).toBeTruthy();
  expect(client.personas).not.toHaveBeenCalled();
  expect(client.signIn).not.toHaveBeenCalled();
});

test('the default local client reads the latest session token without being recreated', async () => {
  process.env.EXPO_PUBLIC_API_URL = 'http://localhost:3000';
  const healthResponse = () => new Response(JSON.stringify({ status: 'ok', build: 'local', environment: 'test' }));
  const globalFetch = jest.fn(async () => healthResponse());
  globalThis.fetch = globalFetch;
  expoFetch.mockImplementation(async () => healthResponse());
  function Probe() {
    const { client, setSession } = useApi();
    return <Pressable accessibilityRole="button" accessibilityLabel="probe" onPress={async () => {
      setSession({ personId: PERSONA.id, displayName: PERSONA.displayName, token: 'fixture-test-token' });
      await client.health();
      setSession(null);
      await client.health();
    }} />;
  }
  await render(<ApiProvider initialMarket={MARKET}><Probe /></ApiProvider>);
  await fireEvent.press(screen.getByRole('button', { name: 'probe' }));
  await waitFor(() => expect(expoFetch).toHaveBeenCalledTimes(2));
  expect(expoFetch).toHaveBeenNthCalledWith(1, 'http://localhost:3000/health',
    expect.objectContaining({ headers: expect.objectContaining({ authorization: 'Bearer fixture-test-token' }) }));
  expect(expoFetch).toHaveBeenNthCalledWith(2, 'http://localhost:3000/health',
    expect.objectContaining({ headers: { accept: 'application/json' } }));
  expect(globalFetch).not.toHaveBeenCalled();
});

test('the opted-in local client rejects redirects through Expo fetch with the RN global fetch enabled', async () => {
  process.env.EXPO_PUBLIC_API_URL = 'http://localhost:3000';
  process.env.EXPO_PUBLIC_USE_RN_FETCH = '1';
  const globalFetch = jest.fn(async () => new Response(
    JSON.stringify({ status: 'ok', build: 'redirected', environment: 'test' }),
  ));
  globalThis.fetch = globalFetch;
  expoFetch.mockRejectedValueOnce(new TypeError('Redirect is not allowed'));

  const { result } = await renderHook(useApi, {
    wrapper: ({ children }) => <ApiProvider initialMarket={MARKET}>{children}</ApiProvider>,
  });
  await expect(result.current.client.health()).rejects.toMatchObject({ status: 0, code: 'network_error' });
  expect(expoFetch).toHaveBeenCalledTimes(1);
  expect(expoFetch).toHaveBeenCalledWith('http://localhost:3000/health', expect.objectContaining({
    redirect: 'error',
  }));
  expect(globalFetch).not.toHaveBeenCalled();
});

test('keeps the paused market visible on refresh failure and announces it only once through recovery', async () => {
  jest.useFakeTimers();
  const initialState = AppState.currentState;
  AppState.currentState = 'active';
  try {
    const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
    const paused = { ...MARKET, checkoutEnabled: false };
    const market = jest.fn(async () => ({ ...paused }))
      .mockResolvedValueOnce(paused)
      .mockRejectedValueOnce(new ApiError(0, 'network_error'));
    await renderWithProviders(<SandboxBanner />, { client: fakeClient({ market }) });
    const status = 'Ordering is paused in this area. You can still browse.';
    expect(screen.getByText(status)).toBeTruthy();

    await act(() => jest.advanceTimersByTimeAsync(30_000));
    expect(screen.getByRole('alert')).toBeTruthy();
    expect(screen.getByText(status)).toBeTruthy();

    await act(() => jest.advanceTimersByTimeAsync(30_000));
    expect(market).toHaveBeenCalledTimes(3);
    expect(screen.queryByRole('alert')).toBeNull();
    expect(screen.getByText(status)).toBeTruthy();
    expect(announce).toHaveBeenCalledTimes(1);
  } finally {
    AppState.currentState = initialState;
  }
});

test('polls on the interval and foreground event, uses the latest callback and cleans up', async () => {
  jest.useFakeTimers();
  const initialState = AppState.currentState;
  AppState.currentState = 'active';
  try {
    const remove = jest.fn();
    let changeAppState: (state: 'active' | 'background') => void = () => {};
    jest.spyOn(AppState, 'addEventListener').mockImplementation((_event, listener) => {
      changeAppState = listener;
      return { remove };
    });
    const first = jest.fn();
    const next = jest.fn();
    const handle = await renderHook((callback: () => void) => usePolling(callback, 1000), { initialProps: first });
    await handle.rerender(next);
    await act(() => { jest.advanceTimersByTime(1000); });
    expect(first).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
    await act(() => { changeAppState('background'); changeAppState('active'); });
    expect(next).toHaveBeenCalledTimes(2);
    await handle.unmount();
    await act(() => { jest.advanceTimersByTime(2000); changeAppState('active'); });
    expect(remove).toHaveBeenCalledTimes(1);
    expect(next).toHaveBeenCalledTimes(2);
  } finally {
    AppState.currentState = initialState;
  }
});

test('announces a changed status once and announces the same message again after it clears', async () => {
  const announce = jest.spyOn(AccessibilityInfo, 'announceForAccessibility');
  const handle = await renderHook((message: string | null) => useAnnounce(message), { initialProps: 'Ready' });
  await handle.rerender('Ready');
  expect(announce).toHaveBeenCalledTimes(1);
  await handle.rerender(null);
  await handle.rerender('Ready');
  expect(announce).toHaveBeenCalledTimes(2);
});

function CurrentSession() {
  return <Text>{useApi().session?.personId ?? 'no session'}</Text>;
}
