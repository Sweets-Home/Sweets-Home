import { randomId } from '@sah/contracts';
import * as ExpoCrypto from 'expo-crypto';
import { installSecureRandom } from '../src/secure-random';

test('preserves available Web Crypto', () => {
  const existing = globalThis.crypto;
  installSecureRandom();
  expect(globalThis.crypto).toBe(existing);
});

test('uses Expo cryptographic values where native Web Crypto is unavailable', () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'crypto');
  const getRandomValues = jest.spyOn(ExpoCrypto, 'getRandomValues');
  Object.defineProperty(globalThis, 'crypto', { configurable: true, value: {} });
  try {
    installSecureRandom();
    expect(randomId()).toMatch(/^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/);
    expect(getRandomValues).toHaveBeenCalledTimes(1);
    getRandomValues.mockImplementation(() => { throw new Error('secure_random_unavailable'); });
    expect(() => randomId()).toThrow('secure_random_unavailable');
  } finally {
    getRandomValues.mockRestore();
    if (original) Object.defineProperty(globalThis, 'crypto', original);
    else Reflect.deleteProperty(globalThis, 'crypto');
  }
});
