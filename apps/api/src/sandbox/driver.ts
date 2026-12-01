import { basketDigest } from '@sah/domain';
import { SANDBOX_IDS } from './seed';
import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { isSandboxEnvironment, loadConfig, type Config } from '../config';
import type { Pool } from '../db/pool';
import { issueDevToken } from '../http/auth';
import { jobHandlers } from '../jobs/registry';
import { FakePaymentProvider } from '../modules/payments/fake-provider';
import { FakeClock } from '../platform/clock';
import { drainJobs } from '../platform/jobs';
import { ORDER_POLICY } from '../policy';
import { buildServer } from '../server';
import type { AppDeps } from '../worker-deps';

export interface Sandbox { app: FastifyInstance; deps: AppDeps; clock: FakeClock; fake: FakePaymentProvider }
export interface ApiResponse<T = any> { status: number; body: T | undefined; headers: Record<string, unknown> }

export async function createSandbox(opts: { pool: Pool; config?: Config; clock?: FakeClock; fake?: FakePaymentProvider }): Promise<Sandbox> {
  const config = opts.config ?? loadConfig();
  if (!isSandboxEnvironment(config.APP_ENV) || config.PAYMENT_PROVIDER !== 'fake') {
    throw new Error('The sandbox driver requires a sandbox or test environment and the fake provider');
  }
  const clock = opts.clock ?? new FakeClock();
  const fake = opts.fake ?? new FakePaymentProvider({ now: () => clock.now() });
  const deps: AppDeps = { pool: opts.pool, clock, config, payments: fake };
  return { app: await buildServer(deps), deps, clock, fake };
}

export function tokenFor(sb: Sandbox, personId: string): Promise<string> {
  return issueDevToken(sb.deps.config.DEV_TOKEN_SECRET, personId, sb.clock.now());
}

export async function api<T = any>(
  sb: Sandbox, personId: string | null, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown, opts: { idempotencyKey?: string } = {},
): Promise<ApiResponse<T>> {
  const headers: Record<string, string> = {};
  if (personId) headers.authorization = `Bearer ${await tokenFor(sb, personId)}`;
  if (method !== 'GET') headers['idempotency-key'] = opts.idempotencyKey ?? randomUUID();
  const res = await sb.app.inject({ method, url, payload: body as Record<string, unknown> | undefined, headers });
  return { status: res.statusCode, body: res.body ? res.json<T>() : undefined, headers: res.headers };
}

/** Run every due job until none are left at the current fake time. */
export function drain(sb: Sandbox, opts: { fenced?: boolean } = {}): Promise<number> {
  return drainJobs(sb.deps, jobHandlers, opts);
}

export async function setupPayment(sb: Sandbox, personId: string): Promise<string> {
  const setup = await api(sb, personId, 'POST', '/v1/payment-methods/setup');
  const done = await api(sb, personId, 'POST', '/v1/payment-methods/complete', { setupId: setup.body.setupId });
  return done.body.paymentMethodRef;
}

export interface SellerInput { makerId: string; expectedTotalMinor: number; lines: { listingVersionId: string; quantity: number }[] }

/** Side-effect-free quote: one offer per maker (A07). */
export function preview(sb: Sandbox, personId: string, body: { marketId?: string; sellers: { makerId: string; lines: { listingVersionId: string; quantity: number }[] }[] }) {
  return api(sb, personId, 'POST', '/v1/checkout/preview', { marketId: body.marketId ?? SANDBOX_IDS.markets.pilot, sellers: body.sellers });
}

/**
 * Test shortcut for the client flow: preview, check each maker's total against what the test expects, accept every offer
 * and submit them as one intent. Returns the preview's response when the preview itself fails (for example a paused market).
 */
export async function checkout(sb: Sandbox, personId: string, body: { marketId?: string; paymentMethodRef?: string; clientIntentId?: string; repeatOf?: string; sellers: SellerInput[] }, opts: { idempotencyKey?: string } = {}) {
  const marketId = body.marketId ?? SANDBOX_IDS.markets.pilot;
  const quote = await preview(sb, personId, { marketId, sellers: body.sellers.map(({ makerId, lines }) => ({ makerId, lines })) });
  if (quote.status !== 200) return quote;
  if (quote.body.unavailable.length) throw new Error(`preview refused a maker: ${JSON.stringify(quote.body.unavailable)}`);
  for (const s of body.sellers) {
    const offer = quote.body.offers.find((o: { makerId: string }) => o.makerId === s.makerId);
    if (offer.totalMinor !== s.expectedTotalMinor) throw new Error(`preview priced maker ${s.makerId} at ${offer.totalMinor}, the test expected ${s.expectedTotalMinor}`);
  }
  return api(sb, personId, 'POST', '/v1/checkouts', {
    marketId, clientIntentId: body.clientIntentId ?? randomUUID(), paymentMethodRef: body.paymentMethodRef,
    basketDigest: basketDigest(quote.body.offers), repeatOf: body.repeatOf,
    offers: quote.body.offers.map((o: { offerId: string; digest: string }) => ({ offerId: o.offerId, digest: o.digest })),
  }, opts);
}

export function checkoutOne(sb: Sandbox, personId: string, o: { makerId: string; listingVersionId: string; expectedTotalMinor: number; quantity?: number; paymentMethodRef?: string }) {
  return checkout(sb, personId, {
    paymentMethodRef: o.paymentMethodRef,
    sellers: [{ makerId: o.makerId, expectedTotalMinor: o.expectedTotalMinor, lines: [{ listingVersionId: o.listingVersionId, quantity: o.quantity ?? 1 }] }],
  });
}

export function getOrderAs(sb: Sandbox, personId: string, orderId: string) {
  return api(sb, personId, 'GET', `/v1/orders/${orderId}`);
}

export async function releaseToMaker(sb: Sandbox): Promise<void> {
  sb.clock.advance(ORDER_POLICY.bufferMs);
  await drain(sb, { fenced: true });
}

export async function accept(sb: Sandbox, makerPersonId: string, orderId: string) {
  const view = await getOrderAs(sb, makerPersonId, orderId);
  if (view.status !== 200) return view;
  return api(sb, makerPersonId, 'POST', `/v1/orders/${orderId}/accept`, { expectedVersion: view.body.version });
}

export async function deliverEvent(sb: Sandbox, type: 'charge.updated' | 'refund.updated', objectId: string, eventId?: string) {
  const { rawBody, headers } = sb.fake.signEvent(type, objectId, eventId);
  const res = await sb.app.inject({ method: 'POST', url: `/v1/provider-events/${sb.fake.name}`, payload: rawBody, headers });
  return { status: res.statusCode, body: res.json() };
}

export async function placeConfirmedOrder(sb: Sandbox, buyerId: string, item: {
  makerId: string; makerPersonId: string; listingVersionId: string; expectedTotalMinor: number; quantity?: number;
}): Promise<string> {
  const checkout = await checkoutOne(sb, buyerId, item);
  const orderId = checkout.body?.orders?.[0]?.sellerOrderId;
  if (!orderId) throw new Error('fixture checkout did not create an order');
  await releaseToMaker(sb);
  const accepted = await accept(sb, item.makerPersonId, orderId);
  if (accepted.status !== 202) throw new Error('fixture order was not accepted');
  await drain(sb);
  const order = await getOrderAs(sb, buyerId, orderId);
  if (order.body?.status !== 'confirmed') throw new Error('fixture order was not confirmed');
  return orderId as string;
}
