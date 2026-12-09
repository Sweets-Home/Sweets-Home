import { ApiError } from '@sah/contracts';
import { act, fireEvent, screen } from '@testing-library/react-native';
import { useApi } from '../src/api';
import { LocalizedText } from '../src/locale';
import { AccountScreen } from '../src/screens/AccountScreen';
import { deferred, fakeClient, renderWithProviders } from './helpers';

const router = jest.requireMock('expo-router').__router;
const session = { personId: 'customer', displayName: 'Synthetic Customer', token: 'sah_session_synthetic', expiresAt: '2026-12-10T00:00:00Z' };
function SessionProbe() { const { session } = useApi(); return <LocalizedText>{session?.personId ?? 'signed out'}</LocalizedText>; }
beforeEach(() => jest.clearAllMocks());
async function fill(password = 'Synthetic-password-123') {
  await fireEvent.changeText(screen.getByLabelText('Email'), 'synthetic@example.test');
  await fireEvent.changeText(screen.getByLabelText('Password'), password);
}

test('real account login sends credentials once, clears the password and opens home', async () => {
  const pending = deferred<typeof session>();
  const accountLogin = jest.fn(() => pending.promise);
  const client = fakeClient({ accountLogin });
  await renderWithProviders(<><AccountScreen /><SessionProbe /></>, { client });
  await fill();
  await fireEvent.press(screen.getByRole('button', { name: 'Sign in' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Sign in' }));
  expect(accountLogin).toHaveBeenCalledTimes(1);
  await act(() => pending.resolve(session));
  expect(screen.getByText('customer')).toBeTruthy();
  expect(screen.getByLabelText('Password').props.value).toBe('');
  expect(router.replace).toHaveBeenCalledWith('/home');
  expect(client.signIn).not.toHaveBeenCalled();
});

test('signup validates the password and reports a rejected account without navigating', async () => {
  const accountSignup = jest.fn(async () => { throw new ApiError(409, 'account_unavailable'); });
  await renderWithProviders(<AccountScreen signup />, { client: fakeClient({ accountSignup }) });
  await fill('short'); await fireEvent.changeText(screen.getByLabelText('Name'), 'Synthetic');
  await fireEvent.press(screen.getByRole('button', { name: 'Create account' }));
  expect(accountSignup).not.toHaveBeenCalled();
  await fireEvent.changeText(screen.getByLabelText('Password'), 'Synthetic-password-123');
  await fireEvent.press(screen.getByRole('button', { name: 'Create account' }));
  expect(await screen.findByText('Unable to create this account. Try signing in.')).toBeTruthy();
  expect(router.replace).not.toHaveBeenCalled();
});

test('ignores a successful account response after unmount', async () => {
  const pending = deferred<typeof session>();
  const view = await renderWithProviders(<AccountScreen />, { client: fakeClient({ accountLogin: () => pending.promise }) });
  await fill(); await fireEvent.press(screen.getByRole('button', { name: 'Sign in' }));
  await view.unmount(); await act(() => pending.resolve(session));
  expect(router.replace).not.toHaveBeenCalled();
});
