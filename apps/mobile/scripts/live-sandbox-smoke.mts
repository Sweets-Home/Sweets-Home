/**
 * Drives the mobile app's own client and checkout controller against a running local sandbox API.
 * Run from the repository root while `npm run dev -w @sah/api` serves a freshly seeded sandbox:
 *   node --import tsx apps/mobile/scripts/live-sandbox-smoke.mts
 * It refuses anything but a loopback sandbox, prints no tokens, and uses only the fake payment provider.
 */
import {
  addToBasket, createApiClient, createCheckoutFlow, getOrCreateCart, memoryCheckoutStore, replaceCartLines,
  type ApiClient, type CheckoutOutcome, type Order,
} from '@sah/contracts';
// Same values as src/config.ts, which imports React Native and so cannot load under Node.
const PILOT_MARKET_ID = '00000000-0000-4000-8000-000000000101';
const url = new URL(process.env.LIVE_API_URL ?? 'http://127.0.0.1:3000');
if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || url.protocol !== 'http:') throw new Error('LIVE_API_URL must be a loopback sandbox origin');
const origin = url.origin;

const anonymous = createApiClient({ baseUrl: origin, getToken: () => null, fetchImpl: fetch });
const step = (label: string, detail = '') => console.log(`ok  ${label}${detail ? `: ${detail}` : ''}`);

async function signIn(displayName: string): Promise<{ client: ApiClient; personId: string }> {
  const { personas } = await anonymous.personas();
  const persona = personas.find((entry) => entry.displayName === displayName);
  if (!persona) throw new Error(`persona not seeded: ${displayName}`);
  const session = await anonymous.signIn(persona.id);
  return { client: createApiClient({ baseUrl: origin, getToken: () => session.token, fetchImpl: fetch }), personId: session.personId };
}

async function until(read: () => Promise<Order>, done: (order: Order) => boolean, drain: () => Promise<unknown>): Promise<Order> {
  for (let i = 0; i < 20; i++) {
    await drain();
    const order = await read();
    if (done(order)) return order;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error('order did not reach the expected state');
}

const health = await anonymous.health();
if (health.environment !== 'sandbox') throw new Error('not a sandbox API');
step('health', `${health.status}, build ${health.build}`);

const buyer = await signIn('Buyer One (sandbox)');
const maker = await signIn('Maker A (sandbox)');
const founder = await signIn('Founder A (sandbox)');
const drain = () => founder.client.dev.drain();
step('signed in', 'Buyer One, Maker A, Founder A');

const owned = await maker.client.ownedMaker();
const { listings } = await buyer.client.discovery(PILOT_MARKET_ID);
const listing = listings.find((entry) => entry.maker.id === owned.id && entry.available > 0);
if (!listing) throw new Error('no available listing for Maker A');
step('discovery', `${listings.length} listings; ordering ${listing.title} (${listing.available} available)`);

const setup = await buyer.client.setupPayment();
if (setup.provider !== 'fake') throw new Error('sandbox provider is not fake');
const { paymentMethodRef } = await buyer.client.completePayment(setup.setupId);
step('test card registered by the server', paymentMethodRef);

const store = memoryCheckoutStore();
const cart = await getOrCreateCart(store, buyer.personId, PILOT_MARKET_ID);
const updated = await replaceCartLines(store, buyer.personId, cart, addToBasket([], listing));
const flow = createCheckoutFlow(buyer.client, store, buyer.personId);
flow.setSelection(updated, paymentMethodRef);
const prompt = await flow.prepareCheckout();
if (!('binding' in prompt) || prompt.step !== 'review') throw new Error(`expected a review prompt, got ${prompt.step}`);
step('server review', `total ${prompt.offers[0].totalMinor} minor units`);
const outcome = await flow.placeRequest(prompt) as CheckoutOutcome;
if (outcome.step !== 'result' || outcome.result.orders.length !== 1) throw new Error('checkout did not place one order');
const orderId = outcome.result.orders[0].sellerOrderId;
step('placed', `status ${outcome.result.orders[0].status}`);

const held = await buyer.client.order(orderId);
const waitMs = Date.parse(held.deadlines.bufferEndsAt) - Date.parse(held.serverNow) + 1_000;
await founder.client.dev.advanceClock(Math.max(waitMs, 1));
const queued = await until(() => maker.client.order(orderId), (order) => order.status === 'maker_pending', drain);
step('free-cancel buffer ended', `maker sees ${queued.status}, actions ${queued.nextActions.join('/')}`);

await maker.client.accept(orderId, queued.version);
const confirmed = await until(() => buyer.client.order(orderId), (order) => order.status === 'confirmed', drain);
step('maker accepted and payment captured', `${confirmed.paymentStatus}, ${confirmed.payment.attempts.length} attempt(s)`);

const { code } = await buyer.client.handoffCode(orderId);
const handoff = await maker.client.submitCode(orderId, code);
step('pickup code accepted', handoff.status);

const completed = await until(() => buyer.client.order(orderId), (order) => order.status === 'completed', drain);
const statement = await maker.client.statement();
const line = statement.lines.find((entry) => entry.sellerOrderId === orderId);
step('completed', completed.status);
step('maker statement', line ? `${line.earningReason}, payable ${line.makerPayableMinor}, commission ${line.commissionMinor}` : 'line missing');
const receipt = await buyer.client.intent(outcome.result.clientIntentId);
step('buyer receipt', `${receipt.orders[0].currentStatus}, charged ${receipt.orders[0].chargedMinor}`);
