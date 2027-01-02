import { resolveSandboxBackend } from './sandbox-backend';

/**
 * The plan screens need their own switch as well as the local real backend, so
 * an ordinary sandbox, the fixture demo and every production build leave them out.
 * The server has a separate switch. This one only decides what is drawn.
 */
export function subscriptionScreens(env: Record<string, string | undefined>): boolean {
  return env.SAH_WEB_SUBSCRIPTIONS === 'sandbox-v1' && resolveSandboxBackend({
    environment: env.NODE_ENV, mode: env.SAH_WEB_BACKEND, apiUrl: env.SAH_WEB_API_URL, marketId: env.SAH_WEB_MARKET_ID,
  }).kind === 'real';
}
