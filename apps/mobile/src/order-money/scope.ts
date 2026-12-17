import type { Market } from '@sah/contracts';
import type { ApiMode, Session } from '../api';
import { localSandboxOrigin } from '../config';

export function localMoneyView(mode: ApiMode, session: Session | null, market: Market | null, currency: string) {
  return mode === 'real' && !!session?.personId && !!session.token && !!market?.id &&
    market.currency === currency && !!localSandboxOrigin(process.env.EXPO_PUBLIC_API_URL ?? '');
}
