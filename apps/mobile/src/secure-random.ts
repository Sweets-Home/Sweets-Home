import { getRandomValues } from 'expo-crypto';
import { Platform } from 'react-native';

/** Bridge W1's secure UUID fallback to the SDK 58 native random source. */
export function installSecureRandom(): void {
  const existing: Partial<Crypto> | undefined = globalThis.crypto;
  if (Platform.OS === 'web' || existing?.randomUUID || existing?.getRandomValues) return;
  const crypto = existing ?? (globalThis.crypto = {} as Crypto);
  Object.defineProperty(crypto, 'getRandomValues', { configurable: true, value: getRandomValues });
}

installSecureRandom();
