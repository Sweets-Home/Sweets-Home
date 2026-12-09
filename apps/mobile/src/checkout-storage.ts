import AsyncStorage from '@react-native-async-storage/async-storage';
import { ApiError, asyncStorageCheckoutStore } from '@sah/contracts';
import { customerApiOrigin, localSandboxOrigin } from './config';

/** Backend identity is stable across app restarts; buyer and market are scoped by the shared store. */
export function mobileCheckoutNamespace(mode: 'fixture' | 'real', apiUrl?: string, customerApp = false): string {
  if (mode === 'fixture') return 'sah.mobile.checkout:v1:fixture';
  const origin = (customerApp ? customerApiOrigin : localSandboxOrigin)(apiUrl ?? '');
  if (!origin) throw new ApiError(0, 'sandbox_backend_invalid');
  return `sah.mobile.checkout:v1:${customerApp ? 'customer' : 'real'}:${encodeURIComponent(origin)}`;
}

/** Every instance reads native persisted records under the shared process-wide transaction mutex. */
export function createMobileCheckoutStore(mode: 'fixture' | 'real', apiUrl?: string, customerApp = false) {
  return asyncStorageCheckoutStore(AsyncStorage, mobileCheckoutNamespace(mode, apiUrl, customerApp));
}
