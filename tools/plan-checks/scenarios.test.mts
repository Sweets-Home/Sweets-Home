// Runs historical scenarios against extracted plan code and R3 regressions against current checkout code.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  ApiError as RuntimeApiError, asyncStorageCheckoutStore, createCheckoutFlow,
  fixtureIntent as runtimeIntent, fixtureMixed as runtimeMixed, fixtureMixedPreview as runtimeMixedPreview,
  fixtureOffer as runtimeOffer, fixturePreview as runtimePreview, getOrCreateCart,
  purchaseIntentId as runtimeIntentId, replaceCartLines,
  type ApiClient, type CartLine, type CheckoutRequest, type CheckoutResult, type Preview, type PreviewRequest,
} from '../../packages/contracts/src/index.ts';
import { basketDigest as runtimeBasketDigest } from '../../packages/domain/src/index.ts';
import { ApiError } from './work/run/shim-client.mts';
import { purchaseIntentId, randomId } from './work/run/ids.mts';
import {
  checkRecentDuplicate, currentDraft, memoryCheckoutStore, mergeIntents, purchaseState, revisionOf, startRepeatPurchase, submitCheckoutOnce,
} from './work/run/checkout-once.mts';
import { prepareCheckout } from './work/run/checkout-flow.mts';
import { describeChanges, priceDifferences } from './work/run/basket.mts';
import { fixtureIntent, fixtureOffer, fixturePreview } from './work/run/fixtures.mts';
import { lineChanges, termChanges } from './work/run/term-changes.mts';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const draft = { draftId: '11111111-1111-4111-8111-111111111111', generation: 1 };
const person = 'buyer-1';
const intentId = purchaseIntentId(person, draft);
const input = { personId: person, draft, marketId: 'm1', paymentMethodRef: 'pm_fake_visa', offers: [{ offerId: 'offer-a', digest: 'd' }] };

/** A fake server with the real per-intent rule: same body replays, another body under the same purchase is refused. */
function server(delayMs = 10) {
  let committed: { id: string; offers: string; result: any } | null = null;
  let commits = 0; const calls: any[] = [];
  const client: any = {
    checkout: async (b: any) => {
      calls.push(b); await new Promise((r) => setTimeout(r, delayMs));
      const key = JSON.stringify(b.offers);
      if (committed?.id === b.clientIntentId) {
        if (committed.offers === key) return committed.result;
        throw new ApiError(409, 'intent_body_changed', { clientIntentId: b.clientIntentId });
      }
      commits += 1; committed = { id: b.clientIntentId, offers: key, result: fixtureIntent({ clientIntentId: b.clientIntentId }) };
      return committed.result;
    },
    intent: async (id: string) => { if (committed?.id !== id) throw new ApiError(404, 'intent_not_found'); return committed.result; },
  };
  return { client, calls, commits: () => commits };
}

test('purchase ID: stable per buyer and draft, a valid UUID, different for a new generation', () => {
  assert.match(intentId, UUID);
  assert.equal(purchaseIntentId(person, { ...draft }), intentId);
  assert.notEqual(purchaseIntentId(person, { ...draft, generation: 2 }), intentId);
  assert.notEqual(purchaseIntentId('buyer-2', draft), intentId);
});

test('randomId works without crypto.randomUUID and refuses without secure randomness', () => {
  const real = globalThis.crypto;
  try {
    Object.defineProperty(globalThis, 'crypto', { value: { getRandomValues: (b: Uint8Array) => real.getRandomValues(b) }, configurable: true });
    const id = randomId();
    assert.match(id, UUID);
    assert.equal(id[14], '4');
    Object.defineProperty(globalThis, 'crypto', { value: undefined, configurable: true });
    assert.throws(() => randomId(), /secure_random_unavailable/);
  } finally { Object.defineProperty(globalThis, 'crypto', { value: real, configurable: true }); }
});

for (const locks of [true, false]) {
  test(`two tabs with their own previews make one purchase (Web Locks ${locks ? 'available' : 'unavailable'})`, async () => {
    const shared = memoryCheckoutStore({ locks });
    const { client, calls, commits } = server();
    const [a, b] = await Promise.all([
      submitCheckoutOnce(client, shared, { ...input, offers: [{ offerId: 'tab-a', digest: 'd' }] }, () => 'k-a'),
      submitCheckoutOnce(client, shared, { ...input, offers: [{ offerId: 'tab-b', digest: 'd' }] }, () => 'k-b'),
    ]);
    assert.equal(commits(), 1);
    assert.deepEqual([...new Set(calls.map((c) => c.clientIntentId))], [intentId]);
    assert.equal(a.result.clientIntentId, intentId);
    assert.equal(b.result.clientIntentId, intentId);
  });
}

test('a stale tab is shown the earlier result; only an explicit repeat makes a second purchase', async () => {
  const shared = memoryCheckoutStore();
  const { client, commits } = server();
  await submitCheckoutOnce(client, shared, input, () => 'k-a');
  const stale = await submitCheckoutOnce(client, shared, input, () => 'k-b');
  assert.equal(stale.alreadySent, true);
  assert.equal(commits(), 1);
  const next = await startRepeatPurchase(shared);
  await submitCheckoutOnce(client, shared, { ...input, draft: next }, () => 'k-c');
  assert.equal(commits(), 2);
});

test('a lost reply is recovered under the original purchase ID and never resent when it committed', async () => {
  const shared = memoryCheckoutStore();
  const { client, calls, commits } = server(0);
  const realCheckout = client.checkout;
  client.checkout = async (b: any) => { await realCheckout(b); throw new ApiError(0, 'network_error'); }; // committed, reply lost
  await assert.rejects(submitCheckoutOnce(client, shared, input, () => 'k-1'), /network_error/);
  assert.equal(await purchaseState(shared, person, draft), 'pending');
  client.checkout = realCheckout;
  const again = await submitCheckoutOnce(client, shared, input, () => 'k-2');
  assert.equal(again.result.clientIntentId, intentId);
  assert.equal(commits(), 1);
  assert.equal(calls.length, 1); // looked up, not sent again
});

test('a late reply never clears a newer attempt saved by another tab', async () => {
  const shared = memoryCheckoutStore();
  const newer = { key: 'k-new', body: { marketId: 'm1', clientIntentId: purchaseIntentId(person, { ...draft, generation: 2 }), offers: [] }, startedAt: 'x' };
  await shared.save(newer);
  await shared.clearIf(intentId);
  assert.deepEqual(await shared.load(), newer);
});

test('a failed duplicate lookup is "unavailable", never "no duplicate"; a pending purchase skips preview and lookup', async () => {
  assert.deepEqual(await checkRecentDuplicate({ recentIntents: async () => { throw new ApiError(0, 'network_error'); } } as any, [fixtureOffer()], intentId), { state: 'unavailable' });
  const groups = [{ makerId: 'a', makerName: 'A', lines: [], netProductMinor: 2000, serviceFeeMinor: 120, totalMinor: 2120 }];
  const base = { personId: person, draft, groups, previewRequest: { marketId: 'm1', sellers: [] } };
  const step = await prepareCheckout({ preview: async () => fixturePreview(), recentIntents: async () => { throw new ApiError(503, 'x'); } } as any, memoryCheckoutStore(), base);
  assert.equal(step.step, 'duplicate_check_unavailable');
  const pendingStore = memoryCheckoutStore();
  await pendingStore.save({ key: 'k', body: { marketId: 'm1', clientIntentId: intentId, offers: [] }, startedAt: 'x' });
  let previewed = false;
  const recovered = await prepareCheckout({ preview: async () => { previewed = true; return fixturePreview(); } } as any, pendingStore, base);
  assert.deepEqual(recovered, { step: 'send', offers: [] });
  assert.equal(previewed, false);
  const match = await checkRecentDuplicate({ recentIntents: async () => ({ matches: [fixtureIntent({ clientIntentId: 'earlier' })] }) } as any, [fixtureOffer()], intentId);
  assert.equal(match.state, 'match');
});

test('server change detection names the allergen added, the price and the pickup place, and keeps reasons on expiry', () => {
  const line = { listingId: 'l1', listingVersionId: 'v1', title: 'Brownie tray', unitPriceMinor: 2000, allergensDeclared: ['wheat', 'milk', 'egg'], crossContact: ['sesame'] };
  assert.deepEqual(lineChanges(line, { ...line, listingVersionId: 'v2', allergensDeclared: ['wheat', 'milk', 'egg', 'peanut'] }),
    [{ kind: 'allergens', listingId: 'l1', title: 'Brownie tray', added: ['peanut'], removed: [], crossContactAdded: [], crossContactRemoved: [] }]);
  assert.deepEqual(lineChanges(line, { ...line, listingVersionId: 'v2' }),
    [{ kind: 'item_details', listingId: 'l1', title: 'Brownie tray', beforeTitle: 'Brownie tray', beforeVersionId: 'v1', afterVersionId: 'v2' }]);
  const before = { pickup: { method: 'pickup', locality: 'Perry Hall, MD' }, lines: [line] };
  const after = { pickup: { method: 'pickup', locality: 'Nottingham, MD' }, lines: [{ ...line, unitPriceMinor: 2200 }] };
  assert.deepEqual(termChanges(before as any, after as any).map((c: any) => c.kind), ['price', 'pickup']);
});

test('both clients say each change with its values', () => {
  const t = (k: string, v: Record<string, string | number> = {}) => `${k}(${Object.values(v).join(';')})`;
  const peanut = { kind: 'allergens' as const, listingId: 'l1', title: 'Brownie tray', added: ['peanut'], removed: [], crossContactAdded: [], crossContactRemoved: [] };
  assert.deepEqual(describeChanges(t, [peanut], (m) => String(m)), ['change.allergens_added(Brownie tray;peanut)']);
  const groups = [{ makerId: 'A', makerName: 'A', lines: [], netProductMinor: 2000, serviceFeeMinor: 120, totalMinor: 2120 }];
  assert.deepEqual(priceDifferences(groups as any, [{ makerId: 'A', totalMinor: 2120, changes: [peanut] }]), [{ makerId: 'A', wasMinor: 2120, nowMinor: 2120, changes: [peanut] }]);
  assert.deepEqual(priceDifferences(groups as any, [{ makerId: 'A', totalMinor: 2120, changes: [] }]), []);
});

test('a revision has one ID per original purchase and maker, and the merged view prefers the newest outcome', () => {
  const original = fixtureIntent({ clientIntentId: intentId, rejected: [{ makerId: 'b', code: 'offer_changed' }] });
  const r1 = revisionOf(original, 'b');
  assert.equal(purchaseIntentId(person, r1.draft, r1.revises), purchaseIntentId(person, revisionOf(original, 'b').draft, revisionOf(original, 'b').revises));
  assert.notEqual(purchaseIntentId(person, r1.draft, r1.revises), purchaseIntentId(person, revisionOf(original, 'c').draft, revisionOf(original, 'c').revises));
  const merged = mergeIntents([original, fixtureIntent({ clientIntentId: 'rev', status: 'processing', orders: [], rejected: [], pendingMakers: ['b'] })]);
  assert.equal(merged.status, 'processing');
  assert.deepEqual(merged.orders.map((o: any) => o.makerId), ['a']);
  assert.deepEqual(merged.rejected, []);
  assert.deepEqual(merged.pendingMakers, ['b']);
});

test('a draft is created once and only an explicit repeat moves to the next generation', async () => {
  const store = memoryCheckoutStore();
  const d = await currentDraft(store);
  assert.deepEqual(await currentDraft(store), d);
  assert.deepEqual(await startRepeatPurchase(store), { draftId: d.draftId, generation: 2 });
});

// ---------------------------------------------------------------------------------------------------------------------
// R3-A1 and R3-A2 now run against the current transactional store and checkout controller.
import { fixtureMixed } from './work/run/fixtures.mts';

const runtimeBuyer = 'buyer-r3';
const runtimeMarket = 'm1';
const runtimeCard = 'pm_fake_visa';

function runtimeStores(namespace: string) {
  const records = new Map<string, string>();
  const writes: string[] = [];
  const storage = {
    async getItem(key: string) { return records.get(key) ?? null; },
    async setItem(key: string, value: string) { writes.push(key); records.set(key, value); },
  };
  return { open: () => asyncStorageCheckoutStore(storage, namespace), writes };
}

function cartLines(quote: Preview): CartLine[] {
  return quote.offers.flatMap((offer) => offer.lines.map((line) => ({
    listingId: line.listingId, versionId: line.listingVersionId, title: line.title,
    makerId: offer.makerId, makerName: `Maker ${offer.makerId.toUpperCase()}`, currency: offer.currency,
    quantity: line.quantity, unitPriceMinor: line.unitPriceMinor,
  })));
}

const offerReferences = (quote: Preview) => quote.offers.map(({ offerId, digest }) => ({ offerId, digest }));
const recentResults = (matches: CheckoutResult[]) => ({ matches, since: '2026-12-07T14:30:00Z', serverNow: '2026-12-07T15:00:00Z' });

function runtimeServer(quotes: readonly Preview[], recentLookup?: ApiClient['recentIntents']) {
  const previewCalls: PreviewRequest[] = [];
  const posts: CheckoutRequest[] = [];
  const commits = new Map<string, { body: CheckoutRequest; result: CheckoutResult }>();
  const intent = async (id: string) => {
    const stored = commits.get(id);
    if (!stored) throw new RuntimeApiError(404, 'intent_not_found');
    return stored.result;
  };
  const client: Pick<ApiClient, 'preview' | 'recentIntents' | 'checkout' | 'intent' | 'checkoutReceipt'> = {
    async preview(request) {
      const quote = quotes[previewCalls.length];
      assert.ok(quote, 'unexpected preview');
      previewCalls.push(request);
      return quote;
    },
    recentIntents: recentLookup ?? (async (digest) => recentResults(
      [...commits.values()].map(({ result }) => result).filter((result) => result.basketDigest === digest),
    )),
    async checkout(body) {
      posts.push(body);
      const stored = commits.get(body.clientIntentId);
      if (stored) {
        if (JSON.stringify(stored.body) !== JSON.stringify(body)) throw new RuntimeApiError(409, 'intent_body_changed');
        return stored.result;
      }
      const quote = quotes[previewCalls.length - 1];
      assert.ok(quote, 'checkout must follow preview');
      assert.equal(body.marketId, quote.marketId);
      assert.equal(body.basketDigest, runtimeBasketDigest(quote.offers));
      assert.deepEqual(body.offers, offerReferences(quote));
      const template = runtimeIntent();
      const result = runtimeIntent({
        clientIntentId: body.clientIntentId, marketId: body.marketId,
        basketDigest: body.basketDigest, paymentMethodRef: body.paymentMethodRef,
        orders: quote.offers.map((offer) => ({
          ...template.orders[0], sellerOrderId: `${body.clientIntentId}-${offer.makerId}`,
          makerId: offer.makerId, totalMinor: offer.totalMinor,
        })),
      });
      commits.set(body.clientIntentId, { body, result });
      return result;
    },
    intent,
    checkoutReceipt: (_lookup, id) => intent(id),
  };
  return { client, previewCalls, posts, commits };
}

test('R3-A1: simultaneous fresh checkout stores create one cart without Web Locks', async (t) => {
  t.mock.getter(Object.getPrototypeOf(navigator), 'locks', () => undefined);
  assert.equal(navigator.locks, undefined);
  const { open, writes } = runtimeStores('r3-fresh');
  const [a, b] = await Promise.all([
    getOrCreateCart(open(), runtimeBuyer, runtimeMarket),
    getOrCreateCart(open(), runtimeBuyer, runtimeMarket),
  ]);
  assert.match(a.cartId, UUID);
  assert.deepEqual(a, b);
  assert.equal(writes.length, 1);
  assert.deepEqual(await getOrCreateCart(open(), runtimeBuyer, runtimeMarket), a);
  assert.equal(writes.length, 1);
});

test('R3-A1: a cake basket in another view is its own purchase, with its own result', async () => {
  const brownieQuote = runtimePreview();
  const cakeOffer = runtimeOffer({
    offerId: '00000000-0000-4000-8000-0000000000f9', digest: 'f'.repeat(64),
    lines: [{
      ...brownieQuote.offers[0].lines[0], listingId: 'cake', listingVersionId: 'cake-v1', title: 'Cake',
      unitPriceMinor: 2500, netMinor: 2500, serviceFeeMinor: 150,
    }],
    netProductMinor: 2500, serviceFeeMinor: 150, totalMinor: 2650,
  });
  const cakeQuote = runtimePreview({ offers: [cakeOffer], totals: [{ currency: 'USD', totalMinor: 2650 }] });
  const { client, previewCalls, posts, commits } = runtimeServer([brownieQuote, cakeQuote]);
  const { open } = runtimeStores('r3-different-basket');
  const first = open();
  const second = open();
  const empty = await getOrCreateCart(first, runtimeBuyer, runtimeMarket);
  const brownieCart = await replaceCartLines(first, runtimeBuyer, empty, cartLines(brownieQuote));
  const brownieFlow = createCheckoutFlow(client, first, runtimeBuyer);
  brownieFlow.setSelection(brownieCart, runtimeCard);
  const brownieReview = await brownieFlow.prepareCheckout();
  assert.ok(brownieReview.step === 'review');
  const brownie = await brownieFlow.placeRequest(brownieReview);
  assert.ok(brownie.step === 'result');
  assert.equal(brownie.disposition, 'own');

  const shared = await getOrCreateCart(second, runtimeBuyer, runtimeMarket);
  assert.deepEqual(shared, brownieCart);
  const cakeCart = await replaceCartLines(second, runtimeBuyer, shared, cartLines(cakeQuote));
  assert.equal(cakeCart.cartId, brownieCart.cartId);
  assert.equal(cakeCart.version, brownieCart.version + 1);
  assert.equal(cakeCart.generation, brownieCart.generation);
  const cakeFlow = createCheckoutFlow(client, second, runtimeBuyer);
  cakeFlow.setSelection(cakeCart, runtimeCard);
  const cakeReview = await cakeFlow.prepareCheckout();
  assert.ok(cakeReview.step === 'review');
  const cake = await cakeFlow.placeRequest(cakeReview);
  assert.ok(cake.step === 'result');
  assert.equal(cake.disposition, 'own');
  assert.equal(cake.alreadySent, false);

  const brownieId = runtimeIntentId(runtimeBuyer, brownieCart);
  const cakeId = runtimeIntentId(runtimeBuyer, cakeCart);
  assert.notEqual(brownieId, cakeId);
  assert.deepEqual([brownie.result.clientIntentId, cake.result.clientIntentId], [brownieId, cakeId]);
  assert.deepEqual([brownie.result.orders[0].totalMinor, cake.result.orders[0].totalMinor], [2120, 2650]);
  assert.deepEqual(previewCalls.map(({ sellers }) => sellers[0].lines[0].listingVersionId), ['v1', 'cake-v1']);
  assert.deepEqual(posts.map(({ clientIntentId, offers }) => ({ clientIntentId, offers })), [
    { clientIntentId: brownieId, offers: offerReferences(brownieQuote) },
    { clientIntentId: cakeId, offers: offerReferences(cakeQuote) },
  ]);
  assert.equal(commits.size, 2);
});

test('R3-A2: removing maker B invalidates both prompts and requires fresh maker A consent', async () => {
  const mixed = runtimeMixedPreview();
  const single = runtimePreview();
  const earlier = runtimeMixed();
  const cases = [['duplicate', 'send_new_request'], ['duplicate_check_unavailable', 'send_anyway']] as const;
  for (const [step, action] of cases) {
    const store = runtimeStores(`r3-consent-${step}`).open();
    const { client, previewCalls, posts, commits } = runtimeServer([mixed, single], async (digest) => {
      if (digest !== earlier.basketDigest) return recentResults([]);
      if (step === 'duplicate_check_unavailable') throw new RuntimeApiError(503, 'unavailable');
      return recentResults([earlier]);
    });
    const empty = await getOrCreateCart(store, runtimeBuyer, runtimeMarket);
    const fullCart = await replaceCartLines(store, runtimeBuyer, empty, cartLines(mixed));
    const flow = createCheckoutFlow(client, store, runtimeBuyer);
    flow.setSelection(fullCart, runtimeCard);
    const stale = await flow.prepareCheckout();
    assert.ok(stale.step === step, `expected ${step}`);
    assert.deepEqual(stale.offers.map(({ makerId }) => makerId), ['a', 'b']);

    const edited = await replaceCartLines(store, runtimeBuyer, fullCart, fullCart.lines.filter(({ makerId }) => makerId !== 'b'));
    flow.setSelection(edited, runtimeCard);
    assert.equal(flow.currentPrompt(), null);
    assert.deepEqual(await flow.placeRequest(stale, action), { step: 'stale' });
    assert.equal(posts.length, 0);

    const review = await flow.prepareCheckout();
    assert.ok(review.step === 'review');
    assert.equal(review.binding.cartVersion, edited.version);
    assert.deepEqual(review.offers.map(({ makerId }) => makerId), ['a']);
    assert.deepEqual(previewCalls.map(({ sellers }) => sellers.map(({ makerId }) => makerId)), [['a', 'b'], ['a']]);
    assert.equal(posts.length, 0);
    const outcome = await flow.placeRequest(review);
    assert.ok(outcome.step === 'result');
    assert.equal(outcome.disposition, 'own');
    assert.deepEqual(outcome.result.orders.map(({ makerId }) => makerId), ['a']);
    assert.deepEqual(posts.map(({ offers }) => offers), [offerReferences(single)]);
    assert.equal(commits.size, 1);
  }
});

test('the corrected mixed fixture is consistent: seller, listing, changed value and sums agree (R3)', () => {
  const r = fixtureMixed().rejected[0];
  assert.equal(r.offer.makerId, r.makerId);
  const change: any = r.changes[0];
  const line = r.offer.lines.find((l: any) => l.listingId === change.listingId);
  assert.equal(line.title, change.title);
  for (const a of change.added) assert.ok(line.allergensDeclared.includes(a));
  assert.equal(r.offer.netProductMinor + r.offer.serviceFeeMinor + r.offer.deliveryMinor + r.offer.taxMinor, r.offer.totalMinor);
  assert.equal(r.offer.lines.reduce((n: number, l: any) => n + l.netMinor, 0), r.offer.netProductMinor);
});
