// Runs Codex's R2 client and change-detection scenarios against the code extracted from the plans.
import assert from 'node:assert/strict';
import { test } from 'node:test';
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
// R3 (Codex, 29 November 2026): three behaviours of the R2 client code that the checkout amendments R3-A1 and R3-A2
// replace. They are expected to reproduce until those amendments are built, so they are tracked as `todo`: node reports
// each one's outcome without failing the run. When an amendment lands, remove its `todo` and the test must pass.
import { fixtureMixed } from './work/run/fixtures.mts';

test('R3-A1: two fresh tabs opening at the same moment get one draft (no Web Locks)', { todo: 'closed by R3-A1 (transactional cart store)' }, async () => {
  const shared = memoryCheckoutStore({ locks: false });
  const [a, b] = await Promise.all([currentDraft(shared), currentDraft(shared)]);
  assert.deepEqual(a, b);
});

test('R3-A1: a cake basket in another tab is its own purchase, not the brownie result', { todo: 'closed by R3-A1 (purchase bound to cart version)' }, async () => {
  const shared = memoryCheckoutStore();
  const { client, commits } = server();
  await submitCheckoutOnce(client, shared, { ...input, offers: [{ offerId: 'brownies', digest: 'd' }] }, () => 'k-a');
  const cake = await submitCheckoutOnce(client, shared, { ...input, offers: [{ offerId: 'cake', digest: 'd' }] }, () => 'k-b');
  assert.equal(cake.alreadySent, false);
  assert.equal(commits(), 2);
});

test('R3-A2: removing maker B after a prompt never sends B with the old offers', { todo: 'closed by R3-A2 (consent bound to cart version)' }, async () => {
  const groupsAOnly = [{ makerId: 'a', makerName: 'A', lines: [], netProductMinor: 2000, serviceFeeMinor: 120, totalMinor: 2120 }];
  const accepted = [fixtureOffer({ makerId: 'a' }), fixtureOffer({ offerId: '00000000-0000-4000-8000-0000000000f9', makerId: 'b' })];
  const step = await prepareCheckout({ preview: async () => fixturePreview(), recentIntents: async () => ({ matches: [] }) } as any, memoryCheckoutStore(),
    { personId: person, draft, groups: groupsAOnly, previewRequest: { marketId: 'm1', sellers: [] }, accepted, skipDuplicateCheck: true });
  assert.ok(step.step !== 'send' || step.offers.every((o: any) => o.makerId === 'a'));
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
