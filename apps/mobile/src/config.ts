import { Platform } from 'react-native';

export const PILOT_MARKET_ID = '00000000-0000-4000-8000-000000000101';
export const API_URL = Platform.OS === 'android' ? 'http://10.0.2.2:3000' : 'http://localhost:3000';
export const SANDBOX_POLL_MS = 30_000;

export function localSandboxOrigin(value: string): string | null {
  try {
    const url = new URL(value);
    const local = ['localhost', '127.0.0.1', '[::1]', '10.0.2.2'].includes(url.hostname);
    if (!local || !['http:', 'https:'].includes(url.protocol)
      || url.username || url.password || url.pathname !== '/' || url.search || url.hash) {
      return null;
    }
    return url.origin;
  } catch {
    return null;
  }
}

/** Customer builds accept an explicit HTTPS API or a local USB-forwarded test API. */
export function customerApiOrigin(value: string): string | null {
  const local = localSandboxOrigin(value);
  if (local) return local;
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash) return null;
    return url.origin;
  } catch { return null; }
}
