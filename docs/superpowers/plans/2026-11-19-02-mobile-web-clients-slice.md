# Plan 02 — Mobile and Web Clients for the Ready-Stock Pickup Slice

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Put the Plan 01 order journey in founders' hands on an Expo mobile app (customer and maker) and a Next.js web app (customer, maker and staff console). Both clients use the same accounts and the same API. Both recover the same server state, in English and Arabic, with accessible status, countdowns and errors.

**Architecture:** Three shared packages carry everything the two clients must agree on. `packages/contracts` holds zod response schemas, a typed API client that adds idempotency keys, and a pure order presenter that maps server state to status keys, a countdown and next actions. `packages/i18n` holds EN/AR catalogs, money and time formatting, and bidi isolation. Native and web screens are drawn independently (architecture §1) but render the same presenter output. Clients never compute prices or decide order state. They render what the server returns and re-fetch after every action.

**Tech Stack:** Expo (latest SDK at kickoff, expo-router, React Native), Jest + `jest-expo` + React Native Testing Library. Next.js (latest at kickoff, App Router), Vitest + React Testing Library, Playwright + `@axe-core/playwright`. zod 3, TypeScript strict.

**Spec:** `Online-Cook-Portal-Implementation-Specification-2.pdf` p.1–2 (mobile first plus web on shared services), p.7 (allergen display), p.8–10 (checkout content, separate seller outcomes, payment states), p.13 (handoff), p.25 (cross-device, RTL, accessible alternatives). Tickets: `first-30-days.md` T04, T07 (client), T10, T16. Server: `docs/superpowers/plans/2026-11-19-01-server-core-ready-pickup.md`.

**Sequencing (R2, per the approved agent playbook):** client work does **not** wait for Plan 01 to finish. In week one the mobile customer slice and the maker-web slice start against the published example responses in `packages/contracts/src/fixtures.ts` (Task 1), next to foundation T01. Each screen's contract test against the real API (`apps/api/test/contracts.test.ts`) is switched on when the server task it reads has merged: checkout after Plan 01 Task 8, maker queue after Task 9, payments after Tasks 11–12, staff console after Tasks 14–15b. The Stripe test-mode client lane (Task 10) starts once the Plan 01 Task 16 provider contract is ready. The server settings shared by both clients (browser origins `CORS_ORIGINS`, the server clock `serverNow`) are owned by Plan 01; this plan consumes them and never edits `apps/api/src/config.ts`, `server.ts` or `view.ts`.

## Global Constraints

- Mobile is the priority client. Web gives customers, makers and staff the same accounts, orders, receipts and actions (p.2, D01).
- Never show a whole-basket success when seller orders differ. Each seller order has its own card, total and next action (p.8, requirements journeys).
- Clients send no authoritative price, role, status or time. Checkout first asks the server to price each maker (`POST /v1/checkout/preview`), shows those totals, then sends only the accepted offer references. The server re-checks each one and returns a fresh offer to accept if anything changed (p.24, A07).
- Show an absolute deadline time beside every countdown. Announce status changes to assistive technology, never every second (requirements "Client conventions").
- English and Arabic from the first screen. Use logical start/end layout and mirror only directional controls. Isolate codes, prices and reference numbers with Unicode FSI/PDI (D13).
- Arabic copy in this plan is a draft. Transactional, legal and safety strings need a bilingual reviewer's approval before any live use (D13). `AR_REVIEW_STATUS` records this.
- Lock-screen-visible notification text never includes the pickup code, exact address or allergy notes (requirements "Client conventions").
- Show "Payment being verified" while `paymentStatus` is `unknown`. Show "Cancellation requested" while a cancel is pending against an in-flight payment (p.10).
- Synthetic personas only. The sandbox persona picker must not ship in a production build (Plan 07 replaces it).
- Every API write goes through the shared client, which adds an `Idempotency-Key`.
- A purchase is one buyer intent (`clientIntentId`) **derived from the buyer's purchase draft** (`purchaseIntentId(personId, draft)`, R2, DL-41), so every tab, retry and restart of that draft uses the same ID. The attempt is saved on the device per person before the first send and kept until the server's answer is known. After a lost reply or restart the app first looks the intent up on the server (`GET /v1/checkout-intents/:id`) and resends the same body and key only if it never arrived. Only a definite answer ends the attempt; an expired sign-in (401), a timeout or a server error keeps it. A known result is kept per purchase ID, so a stale tab shows it instead of sending. A second purchase of the same basket needs the buyer's explicit "Send a new request". Any device can list every checkout (`GET /v1/checkout-intents`), with each maker's outcome. Before a new purchase the app asks the server for an identical basket from the last 30 minutes (`GET /v1/checkout-intents/recent`); if that lookup fails it says so and offers "Try again" or "Send anyway", and never treats the failure as "no duplicate" (A01, DL-31).
- Any change of terms is shown with its values ("Brownie tray now lists: peanut", old and new price, old and new pickup place) before the buyer accepts, even at the same total. Accepting a revised offer keeps the card of the original purchase (A07, DL-38, R2).
- Checkout is a basket that can hold several makers. The result shows one row per maker order, with its own status, total and actual charge. Nothing is charged until that maker accepts.
- Retry after a failed payment lets the customer choose a different card. A bank-verification request is finished on the same charge (DL-07).

## File Structure

```
packages/contracts/src/
  schemas.ts        zod schemas for every response the clients read
  client.ts         createApiClient(), ApiError
  ids.ts            randomId(), purchaseIntentId() (R2)
  checkout-once.ts  one purchase per draft: store, submit, recover, duplicate check, mergeIntents
  checkout-flow.ts  prepareCheckout(): what Submit does before anything is sent (Task 3)
  fixtures.ts       example responses for week-one client slices (R2)
  present.ts        presentOrder(), remainingMs(), formatRemaining()
  index.ts
packages/i18n/src/
  en.ts, ar.ts      catalogs (same keys; ar marked draft)
  translate.ts      createTranslator(), direction()
  format.ts         formatMoney(), formatInstant(), isolate()
  index.ts
apps/mobile/                      Expo app (expo-router)
  app/_layout.tsx, index.tsx, discover.tsx, listing/[id].tsx, orders/index.tsx, orders/[id].tsx,
  maker/queue.tsx, maker/orders/[id].tsx, maker/statement.tsx
  src/api.tsx, src/locale.tsx, src/components/{Countdown,OrderCard,Money,AllergenList,ErrorBanner}.tsx
  __tests__/*.test.tsx
apps/web/                         Next.js app (App Router)
  src/app/[locale]/layout.tsx, page.tsx, sign-in/page.tsx, listings/[id]/page.tsx, orders/[id]/page.tsx,
  maker/page.tsx, maker/statement/page.tsx, ops/page.tsx
  src/lib/{api,i18n}.tsx, src/components/{Countdown,OrderPanel,ErrorBanner}.tsx
  src/components/*.test.tsx, e2e/cross-client.spec.ts, playwright.config.ts
apps/api/
  scripts/e2e-reset.ts            (new: create or reset this browser-test run's own database, then seed it)
  test/contracts.test.ts          (new: API responses parse with the shared schemas)
docs/qa/p1-device-checklist.md    manual device and assistive-technology checks
docs/runbooks/founder-demo.md     the day-12 and day-30 demo scripts
```

---

### Task 1: Shared contracts and typed API client

> **R3 amendments to the checkout client contract (Codex engineering review, 29 November 2026). Binding for Tasks 1, 3, 5 and 7: where they differ from the code in those tasks, the amendment wins.** Orders, Mobile and Web agree these together with the server amendments in Plan 01 Task 8 before checkout implementation starts. The fixtures in this task are already corrected and can be used now.
>
> | ID | Owner / reviewer | Required change (clients) | Acceptance tests (write first; both clients unless stated) |
> |---|---|---|---|
> | R3-A1 | Web, Mobile, shared client / Orders | **Bind the purchase to the actual cart, claimed atomically.** The basket is no longer React-local. One cart per buyer and market lives in a transactional store: an IndexedDB read-write transaction on web (serialized across tabs, with or without Web Locks), AsyncStorage behind one in-process mutex on mobile. The record is `{ cartId, marketId, version, generation, lines }`. `getOrCreateCart(personId, marketId)` creates or loads it in one transaction, so two fresh tabs get the same `cartId`. Every edit increments `version` in the same transaction. The purchase ID is `purchaseIntentId(personId, { cartId, marketId, version, generation })`: two views of the same cart version share it; different carts or versions never do. A stored result carries its cart version and is shown only to a screen on that version. After an acknowledged result, `clearCartIfVersion(cartId, version)` clears only that version, so items added meanwhile survive. A 409 `intent_body_changed` (Plan 01 R3-A1) is shown as "This request was already sent from another tab or device" with what differs (card, contents or terms), never as this screen's own new result | "two fresh tabs with Web Locks disabled create one cart and one purchase"; "a cart in another market, or on another device, is a separate purchase and each screen shows its own result"; "the same cart with two different cards makes one purchase and tells the second tab the card differs"; "a late result clears only the acknowledged cart version and keeps items added since"; "a lost reply recovers the original purchase ID"; "Send a new request moves to the next generation and makes a second purchase" |
> | R3-A2 | Mobile, Web / Orders | **Consent is bound to what the buyer sees now.** Submit becomes two steps: **Review** asks the server for offers and shows each maker's concrete terms (items, server totals, allergens and possible cross-contact, pickup place, the selected card); **Place request** then sends exactly those offers with one tap. Every prompt (review, changes, duplicate warning, lookup outage) is stored with `{ cartVersion, paymentMethodRef, offerDigests }`. Editing the cart or changing the card discards the prompt and disables its buttons. A preview response for an older cart version is dropped (request token). `prepareCheckout` refuses `accepted` offers whose binding does not match the current cart version and card, and previews again | "removing maker B while the duplicate prompt is shown removes Send anyway and sends only maker A after a fresh review"; the same with the lookup-outage prompt; "drops a preview response that arrives after the cart changed"; "shows the new pickup place before assent when the maker moved before the first preview, at the same price"; "asks for review again after the card changes" |
> | R3-A3 | Mobile, Web / Orders | **Show every rejection and track revisions by identity.** On 409 `checkout_rejected` both basket screens open the result screen with the authoritative view: every maker, its reason, its change values, its fresh offer and the card. The generation advances only when the buyer, having seen that, chooses **Send again** with the cart unchanged. In a mixed checkout only the selected rejected maker is retried, as a revision `{ parent, makerId, offerDigest }` (Plan 01 R3-A3) whose new terms are reviewed first. Tracking keys each revision by parent, maker and offer digest and applies responses by `clientIntentId` with functional state updates, so a reply that arrives late never overwrites a newer one. An unrelated resumed purchase is shown on its own ("We finished your earlier request first"), never merged. `send()` parses a 409 body with `safeParse`; a malformed body keeps the error and clears only the matching attempt | "shows both rejected makers with their own reasons and new terms"; "a revision rejected again for a new allergen shows that change and asks again"; "two revisions whose replies arrive in reverse order both end up shown correctly"; "an unrelated resumed purchase is not merged into this result" |
> | R3-A4 | Mobile, Web / Orders, OPS | **Show the server's end states.** The result and history screens show `needs_attention` ("We couldn't finish placing this request. Nothing was charged; our team is checking.") and keep polling a processing receipt from `lookup` | "shows needs_attention and stops polling" |
> | R3-A5 | Shared client / Orders | **Use the fixed-length digest.** `checkRecentDuplicate` sends `basketDigest(offers)` from `@sah/domain`, the same function as the server | "a 200-line basket is checked with a 64-character digest" |
> | R4-A6 | Mobile, Web / Orders, QA | **Handle the server's purchase claim.** Send `basketDigest` with every submission and `repeatOf` only when the buyer chose "Send a new request". A reply with `claimedBy` is shown as "This request was already sent from your other device", with that purchase's outcome; it is never this device's own new result. A 409 `purchase_in_progress` shows what differs (card, allergen, pickup or price) beside the claimed purchase, with "View it" and "Send a new request"; nothing is sent until the buyer chooses | Both clients: "shows the other device's purchase when the server reports claimedBy"; "shows what differs and sends nothing on purchase_in_progress"; "Send a new request sends repeatOf and shows the new purchase" |
> | R4-A7 | Mobile, Web / Orders, OPS | **Per-maker recovery message.** Result and history screens show each maker's portion with its status and actual charge, for example: "Maker A's order is confirmed. You were charged $21.20. We're checking Maker B's order. No charge for B." When OPS's retry produces a fresh offer, the buyer reviews and accepts it like any revised offer. The outcome is retrievable after closing and reopening the app (history) | "shows each maker's status and charge when one maker needs attention"; "offers the fresh terms for review when the retried maker's offer expired"; "shows the same per-maker outcome after the app is reopened" |

**Files:**
- Create: `packages/contracts/package.json`, `tsconfig.json`, `src/schemas.ts`, `src/client.ts`, `src/ids.ts`, `src/checkout-once.ts`, `src/fixtures.ts`, `src/index.ts`
- Test: `packages/contracts/test/client.test.ts`, `packages/contracts/test/checkout-once.test.ts`
- Modify: `apps/api/package.json` (devDependency `@sah/contracts`)
- Test: `apps/api/test/contracts.test.ts`

**Interfaces:**
- Consumes: Plan 01 HTTP API (routes listed in Plan 01 Tasks 5–18).
- Produces: schemas `Order`, `OrderStatus`, `PaymentStatus`, `NextAction`, `PublicListing`, `Discovery`, `CheckoutResult`, `AcceptResult`, `Statement`, `Market`, `Me`, `Personas`, `PaymentSetup`, `HandoffCodeResult`, `HandoffConfirmResult`, `PaymentReview`, `ReconciliationRun`, `Timeline`, `PaymentAction`, with inferred TS types of the same names. `class ApiError { status; code; details }`. `createApiClient({ baseUrl, getToken, fetchImpl?, newKey? }) → ApiClient` with the methods listed in `client.ts`; `checkout(body, { idempotencyKey })` accepts a caller-held key. `newIdempotencyKey()`.
- Produces (ids.ts, R2): `randomId()` (UUID v4 from `crypto.randomUUID` or `crypto.getRandomValues`; throws `secure_random_unavailable` otherwise), `PurchaseDraft { draftId; generation }`, `purchaseIntentId(personId, draft, revises?)`.
- Produces (checkout-once.ts): `PendingCheckoutStore` (pending attempt, draft and results per buyer; `clearIf` clears only the matching purchase; optional `lock`), `memoryCheckoutStore({ locks? })`, `currentDraft`, `startRepeatPurchase`, `startNewBasket`, `purchaseState(store, personId, draft) → 'new'|'pending'|'sent'`, `submitCheckoutOnce(client, store, { personId, draft, revises?, marketId, paymentMethodRef?, offers }, newKey?) → { result; resumed; alreadySent }`, `resumePendingCheckout(client, store)`, `checkRecentDuplicate(client, offers, ownIntentId) → {state:'none'} | {state:'match', earlier} | {state:'unavailable'}`, `revisionOf(original, makerId)`, `mergeIntents(intents)`. Both apps must check out only through `prepareCheckout` (Task 3) and `submitCheckoutOnce`.
- Produces (fixtures.ts, R2): `fixtureOffer`, `fixturePreview`, `fixtureIntent`, `fixtureProcessing`, `fixtureMixed`, `fixtureIntentList`. The week-one client slices build against these before the server tasks merge.
- Produces (client): `preview(body) → Preview`, `checkout(body, {idempotencyKey})` (`POST /v1/checkouts`), `intents(cursor?) → IntentList`, `intent(clientIntentId) → CheckoutResult`, `recentIntents(fingerprint) → RecentIntents` (R2), `ops.reconcile(marketId, localDate)` and `makerCancel(id, expectedVersion, reason, disposition)` (used by Plan 02 Tasks 5–8). `CheckoutResult` is the server's intent view: `{ clientIntentId, sessionId, marketId, createdAt, basketFingerprint, paymentMethodRef?, status, lookup?, orders (each with `currentStatus`), rejected (each with `changes: TermChange[]`), pendingMakers }`. `TermChange` carries values (see Plan 01 Task 8).

- [ ] **Step 1: Create the package**

`packages/contracts/package.json`:
```json
{
  "name": "@sah/contracts",
  "private": true,
  "type": "module",
  "main": "./src/index.ts",
  "types": "./src/index.ts",
  "exports": { ".": "./src/index.ts" },
  "scripts": { "test": "vitest run", "typecheck": "tsc -p tsconfig.json" }
}
```

`packages/contracts/tsconfig.json`:
```json
{ "extends": "../../tsconfig.base.json", "compilerOptions": { "lib": ["ES2023", "DOM"] }, "include": ["src", "test"] }
```

Run:
```bash
npm install -w @sah/contracts zod@3 @noble/hashes@1.4.0
npm pkg set dependencies.@sah/domain="*" -w @sah/contracts
npm install -D -w @sah/contracts vitest typescript @types/node
npm pkg set devDependencies.@sah/contracts="*" -w @sah/api
npm install
```

- [ ] **Step 2: Write the failing client test**

`packages/contracts/test/client.test.ts`:
```ts
import { describe, expect, it, vi } from 'vitest';
import { ApiError, createApiClient } from '../src';

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

describe('createApiClient', () => {
  it('adds bearer token and an idempotency key on writes only', async () => {
    const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => json(200, { now: '2026-12-07T15:00:00.000Z' }));
    const client = createApiClient({ baseUrl: 'http://api.test', getToken: () => 'tok', fetchImpl: fetchImpl as unknown as typeof fetch, newKey: () => 'key-00000001' });
    await client.dev.advanceClock(1000);
    const [url, init] = fetchImpl.mock.calls[0];
    expect(url).toBe('http://api.test/v1/dev/clock/advance');
    expect(init?.headers).toMatchObject({ authorization: 'Bearer tok', 'idempotency-key': 'key-00000001', 'content-type': 'application/json' });
    await client.dev.clock();
    expect(fetchImpl.mock.calls[1][1]?.headers).not.toHaveProperty('idempotency-key');
  });

  it('throws ApiError with the server code and details', async () => {
    const fetchImpl = vi.fn(async () => json(409, { error: { code: 'insufficient_stock', messageKey: 'errors.insufficient_stock', available: 0 } }));
    const client = createApiClient({ baseUrl: 'http://api.test', getToken: () => null, fetchImpl: fetchImpl as unknown as typeof fetch });
    const failure = await client.discovery('m1').catch((e) => e);
    expect(failure).toBeInstanceOf(ApiError);
    expect(failure).toMatchObject({ status: 409, code: 'insufficient_stock', details: { available: 0 } });
  });

  it('maps a network failure to ApiError network_error', async () => {
    const client = createApiClient({ baseUrl: 'http://api.test', getToken: () => null, fetchImpl: (async () => { throw new TypeError('fetch failed'); }) as unknown as typeof fetch });
    await expect(client.health()).rejects.toMatchObject({ status: 0, code: 'network_error' });
  });
});
```

Run: `npm test -w @sah/contracts` → Expected: FAIL, `../src` has no exports.

- [ ] **Step 3: Implement schemas and client**

`packages/contracts/src/schemas.ts`:
```ts
import { z } from 'zod';

const iso = z.string();
const minor = z.number().int();

export const OrderStatus = z.enum(['held', 'maker_pending', 'accepted', 'confirmed', 'completed', 'canceled', 'declined', 'expired']);
export const PaymentStatus = z.enum(['none', 'processing', 'succeeded', 'definite_failure', 'unknown', 'action_required']);
export const NextAction = z.enum(['cancel', 'retry_payment', 'complete_payment_action', 'show_handoff_code', 'confirm_handoff', 'accept', 'decline', 'enter_handoff_code', 'maker_cancel']);

export const OrderItem = z.object({
  lineId: z.string(), listingId: z.string(), listingVersionId: z.string(), title: z.string(), quantity: z.number().int(),
  unitPriceMinor: minor, netMinor: minor, ingredients: z.array(z.string()), allergensDeclared: z.array(z.string()), crossContact: z.array(z.string()),
});

export const Order = z.object({
  id: z.string(), sessionId: z.string(), status: OrderStatus, paymentStatus: PaymentStatus,
  cancellationRequested: z.boolean(), cancelReason: z.string().nullable(),
  maker: z.object({ id: z.string(), publicName: z.string(), locality: z.string() }),
  method: z.literal('pickup'), currency: z.string(), items: z.array(OrderItem),
  totals: z.object({
    netProductMinor: minor, serviceFeeMinor: minor, deliveryMinor: minor, taxMinor: minor, totalMinor: minor,
    commissionMinor: minor.optional(), makerPayableMinor: minor.optional(),
  }),
  deadlines: z.object({ bufferEndsAt: iso, responseDeadlineAt: iso.nullable(), retryDeadlineAt: iso.nullable() }),
  payment: z.object({
    attempts: z.array(z.object({ attemptNo: z.number().int(), status: z.string(), failureCode: z.string().nullable(), providerRef: z.string().nullable(), amountMinor: minor })),
    refunds: z.array(z.object({ amountMinor: minor, status: z.enum(['due', 'processing', 'settled', 'failed']), reason: z.string(), settledAt: iso.nullable() })),
  }),
  pickup: z.object({ instructions: z.string().nullable() }).nullable(),
  version: z.number().int(), createdAt: iso, confirmedAt: iso.nullable(), completedAt: iso.nullable(),
  nextActions: z.array(NextAction), serverNow: iso,
});

export const PublicListing = z.object({
  listingId: z.string(), versionId: z.string(), title: z.string(), description: z.string(), priceMinor: minor, currency: z.string(), portion: z.string(),
  ingredients: z.array(z.string()), allergensDeclared: z.array(z.string()), crossContact: z.array(z.string()), storage: z.string(),
  methods: z.array(z.string()), orderTypes: z.array(z.string()), available: z.number().int(),
  maker: z.object({ id: z.string(), publicName: z.string(), locality: z.string() }),
});

export const Market = z.object({
  id: z.string(), code: z.string(), name: z.string(), currency: z.string(), currencyExponent: z.number().int(), timezone: z.string(),
  languages: z.array(z.string()), checkoutEnabled: z.boolean(),
}).passthrough();

export const Discovery = z.object({ market: Market, listings: z.array(PublicListing) });

/** R2: what changed, with its values, so both clients can say it before the buyer accepts (A07, DL-38). */
export const TermChange = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('price'), listingId: z.string(), title: z.string(), beforeMinor: minor, afterMinor: minor }),
  z.object({ kind: z.literal('allergens'), listingId: z.string(), title: z.string(), added: z.array(z.string()), removed: z.array(z.string()), crossContactAdded: z.array(z.string()), crossContactRemoved: z.array(z.string()) }),
  z.object({ kind: z.literal('pickup'), before: z.object({ method: z.string(), locality: z.string() }), after: z.object({ method: z.string(), locality: z.string() }) }),
  z.object({ kind: z.literal('item_details'), listingId: z.string(), title: z.string(), beforeTitle: z.string(), beforeVersionId: z.string(), afterVersionId: z.string() }),
]);

/** One maker's server-priced terms. The buyer accepts exactly these; the server re-checks them at admission (A07). */
export const Offer = z.object({
  offerId: z.string(), digest: z.string(), expiresAt: iso, makerId: z.string(), currency: z.string(),
  changes: z.array(TermChange), pickup: z.object({ method: z.string(), locality: z.string() }),
  lines: z.array(z.object({
    listingId: z.string(), listingVersionId: z.string(), title: z.string(), quantity: z.number().int(), unitPriceMinor: minor, netMinor: minor,
    serviceFeeMinor: minor, allergensDeclared: z.array(z.string()), crossContact: z.array(z.string()), available: z.number().int(),
  })),
  netProductMinor: minor, serviceFeeMinor: minor, deliveryMinor: minor, taxMinor: minor, totalMinor: minor,
});
export const Preview = z.object({
  marketId: z.string(), offers: z.array(Offer),
  unavailable: z.array(z.object({ makerId: z.string(), code: z.string() }).passthrough()),
  totals: z.array(z.object({ currency: z.string(), totalMinor: minor })),
});
/** The server's view of one buyer intent: the same on the first reply, a replay, a lookup and another device (A01). */
export const CheckoutResult = z.object({
  clientIntentId: z.string(), sessionId: z.string(), marketId: z.string(), createdAt: iso, basketFingerprint: z.string(), status: z.enum(['processing', 'complete']),
  /** R2: the card of this purchase, reused when the buyer accepts a revised offer. `lookup`: where to poll while `processing`. */
  paymentMethodRef: z.string().optional(), lookup: z.string().optional(),
  /** Each maker's admission outcome never changes; `currentStatus` is where that order is now. */
  orders: z.array(z.object({ sellerOrderId: z.string(), makerId: z.string(), status: OrderStatus, currentStatus: OrderStatus.nullable(), totalMinor: minor, bufferEndsAt: iso })),
  rejected: z.array(z.object({ makerId: z.string().nullable(), code: z.string(), previousTotalMinor: minor.optional(), changes: z.array(TermChange).optional(), offer: Offer.optional() }).passthrough()),
  pendingMakers: z.array(z.string().nullable()),
});
export const IntentList = z.object({ intents: z.array(CheckoutResult), nextCursor: z.string().nullable(), serverNow: iso });
/** R2, DL-31: the server's answer to "was this basket sent in the last 30 minutes?" in one lookup. */
export const RecentIntents = z.object({ matches: z.array(CheckoutResult), since: iso, serverNow: iso });
/** A08: one order's charges, refunds, provider balance transactions, journals and reconciliation runs. */
export const MoneyTrail = z.object({
  orderId: z.string(), status: OrderStatus, totalMinor: minor,
  charges: z.array(z.object({ providerObjectId: z.string().nullable(), amountMinor: minor, status: z.string() }).passthrough()),
  refunds: z.array(z.object({ providerRefundId: z.string().nullable(), amountMinor: minor, status: z.string() }).passthrough()),
  providerTransactions: z.array(z.object({ transactionId: z.string(), kind: z.string(), amountMinor: minor, feeMinor: minor, netMinor: minor }).passthrough()),
  reconciliationRuns: z.array(z.object({ runId: z.string(), localDate: z.string() }).passthrough()),
  openExceptions: z.array(z.object({ id: z.string(), kind: z.string() }).passthrough()),
}).passthrough();

export const AcceptResult = z.object({ operationId: z.string(), operationUrl: z.string(), order: Order });

export const Statement = z.object({
  currency: z.string(),
  lines: z.array(z.object({
    sellerOrderId: z.string(), createdAt: iso, orderStatus: OrderStatus, productNetMinor: minor, commissionMinor: minor, deliveryMinor: minor,
    makerPayableMinor: minor, payableStatus: z.enum(['pending', 'earned', 'reversed']), payableMinor: minor, eligibleAt: iso.nullable(),
    providerRef: z.string().nullable(), earningReason: z.string(),
  })),
  adjustments: z.array(z.object({ sellerOrderId: z.string().nullable(), amountMinor: minor, reason: z.string(), createdAt: iso })),
  totals: z.object({ pendingMinor: minor, earnedMinor: minor, adjustmentsMinor: minor, ledgerOwedToMakerMinor: minor }),
});

export const Me = z.object({
  personId: z.string(), displayName: z.string(), preferredLanguage: z.enum(['en', 'ar']),
  grants: z.array(z.object({ role: z.string(), marketId: z.string().nullable(), expiresAt: iso.nullable() })),
});
export const Personas = z.object({ personas: z.array(z.object({ id: z.string(), displayName: z.string(), preferredLanguage: z.enum(['en', 'ar']) })) });
export const Session = z.object({ personId: z.string(), token: z.string() });
export const Health = z.object({ status: z.literal('ok'), build: z.string(), environment: z.string() });
export const PaymentSetup = z.object({ provider: z.enum(['fake', 'stripe']), customerRef: z.string(), setupId: z.string(), clientSecret: z.string() });
export const HandoffCodeResult = z.object({ status: z.literal('completed'), method: z.string().nullable(), alreadyCompleted: z.boolean() });
export const HandoffConfirmResult = z.object({ status: z.enum(['pending_other_party', 'completed']), confirmedBy: z.array(z.string()) });
export const PaymentReview = z.object({
  unresolvedPayments: z.array(z.object({ id: z.string(), sellerOrderId: z.string(), status: z.string(), since: iso }).passthrough()),
  refundsNeedingAttention: z.array(z.object({ id: z.string() }).passthrough()),
  deadJobs: z.array(z.object({ id: z.string(), kind: z.string() }).passthrough()),
  handoffReviews: z.array(z.object({ sellerOrderId: z.string() }).passthrough()),
  pendingApprovals: z.array(z.object({ id: z.string() }).passthrough()),
  reconciliationExceptions: z.array(z.object({ id: z.string(), kind: z.string() }).passthrough()),
});
export const ReconciliationRun = z.object({
  runId: z.string(), marketId: z.string(), localDate: z.string(), timeZone: z.string(), rangeFrom: iso, rangeTo: iso, imported: z.boolean(), matched: z.number().int(),
  openExceptions: z.array(z.object({ id: z.string(), kind: z.string() }).passthrough()),
}).passthrough();
export const Timeline = z.object({ orderId: z.string(), status: OrderStatus, paymentStatus: PaymentStatus, entries: z.array(z.object({ source: z.string(), type: z.string(), at: iso }).passthrough()) });
export const PaymentAction = z.object({ provider: z.enum(['fake', 'stripe']), clientSecret: z.string(), paymentMethodRef: z.string(), until: iso });
export const Operation202 = z.object({ operationId: z.string().nullable() }).passthrough();

export type Order = z.infer<typeof Order>;
export type OrderStatus = z.infer<typeof OrderStatus>;
export type PaymentStatus = z.infer<typeof PaymentStatus>;
export type NextAction = z.infer<typeof NextAction>;
export type PublicListing = z.infer<typeof PublicListing>;
export type Discovery = z.infer<typeof Discovery>;
export type CheckoutResult = z.infer<typeof CheckoutResult>;
export type Statement = z.infer<typeof Statement>;
export type Market = z.infer<typeof Market>;
export type Me = z.infer<typeof Me>;
export type PaymentReview = z.infer<typeof PaymentReview>;
export type Offer = z.infer<typeof Offer>;
export type Preview = z.infer<typeof Preview>;
export type IntentList = z.infer<typeof IntentList>;
export type RecentIntents = z.infer<typeof RecentIntents>;
export type TermChange = z.infer<typeof TermChange>;
```

`packages/contracts/src/ids.ts`:
```ts
import { sha256 } from '@noble/hashes/sha256';
import { utf8ToBytes } from '@noble/hashes/utils';

const hex = (b: Uint8Array) => [...b].map((x) => x.toString(16).padStart(2, '0')).join('');
const asUuid = (b: Uint8Array) => { const h = hex(b); return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`; };

/**
 * A random UUID v4. Uses `crypto.randomUUID` when present, else `crypto.getRandomValues` (installed on mobile by
 * `react-native-get-random-values`). Never falls back to Math.random and never returns a non-UUID (R2).
 */
export function randomId(): string {
  const c = (globalThis as { crypto?: { randomUUID?: () => string; getRandomValues?: (b: Uint8Array) => Uint8Array } }).crypto;
  if (c?.randomUUID) return c.randomUUID();
  if (c?.getRandomValues) {
    const b = c.getRandomValues(new Uint8Array(16));
    b[6] = (b[6] & 0x0f) | 0x40;
    b[8] = (b[8] & 0x3f) | 0x80;
    return asUuid(b);
  }
  throw new Error('secure_random_unavailable');
}

export interface PurchaseDraft { draftId: string; generation: number }

/**
 * R2, DL-41: the purchase ID is derived, not invented, so every tab, retry and restart of one draft agrees on it.
 * A revision (the buyer accepting one maker's new terms) gets its own ID, derived from the purchase it revises.
 * Shaped as an RFC 9562 version-8 UUID, which the server's UUID column and validator accept.
 */
export function purchaseIntentId(personId: string, draft: PurchaseDraft, revisesClientIntentId?: string): string {
  const b = sha256(utf8ToBytes(['sah-purchase-v1', personId, draft.draftId, String(draft.generation), revisesClientIntentId ?? ''].join('|'))).slice(0, 16);
  b[6] = (b[6] & 0x0f) | 0x80;
  b[8] = (b[8] & 0x3f) | 0x80;
  return asUuid(b);
}
```

`packages/contracts/src/client.ts`:
```ts
import { z } from 'zod';
import { randomId } from './ids';
import * as S from './schemas';

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, readonly details: Record<string, unknown> = {}) { super(code); }
}

export interface ClientOptions {
  baseUrl: string;
  getToken: () => string | null;
  fetchImpl?: typeof fetch;
  /** Idempotency keys only need uniqueness, not secrecy. */
  newKey?: () => string;
}

/** R2: keys and IDs come from `randomId()` (ids.ts). The earlier `k-…` fallback was not a valid UUID and is gone. */
export const newIdempotencyKey = randomId;

export interface PreviewRequest { marketId: string; sellers: { makerId: string; lines: { listingVersionId: string; quantity: number }[] }[] }
/** Saved on the device before sending (A01). Holds offer references only, never card data. */
export interface CheckoutRequest { marketId: string; clientIntentId: string; paymentMethodRef?: string; offers: { offerId: string; digest: string }[] }

export function createApiClient(opts: ClientOptions) {
  const doFetch = opts.fetchImpl ?? fetch;
  /** Pass `idempotencyKey` to resend the same purchase attempt; otherwise each call gets a fresh key. */
  async function request<T>(method: 'GET' | 'POST' | 'PUT', path: string, schema: z.ZodType<T>, body?: unknown, call: { idempotencyKey?: string } = {}): Promise<T> {
    const headers: Record<string, string> = { accept: 'application/json' };
    const token = opts.getToken();
    if (token) headers.authorization = `Bearer ${token}`;
    if (method !== 'GET') {
      headers['content-type'] = 'application/json';
      headers['idempotency-key'] = call.idempotencyKey ?? (opts.newKey ?? randomId)();
    }
    let res: Response;
    try {
      res = await doFetch(`${opts.baseUrl}${path}`, { method, headers, body: method === 'GET' ? undefined : JSON.stringify(body ?? {}) });
    } catch {
      throw new ApiError(0, 'network_error');
    }
    const json = await res.json().catch(() => null);
    if (!res.ok) {
      const e = (json?.error ?? { code: 'internal_error' }) as { code: string } & Record<string, unknown>;
      throw new ApiError(res.status, e.code, e);
    }
    return schema.parse(json);
  }
  const q = encodeURIComponent;
  return {
    health: () => request('GET', '/health', S.Health),
    personas: () => request('GET', '/v1/dev/personas', S.Personas),
    signIn: (personId: string) => request('POST', '/v1/dev/sessions', S.Session, { personId }),
    me: () => request('GET', '/v1/me', S.Me),
    market: (id: string) => request('GET', `/v1/markets/${q(id)}`, S.Market),
    discovery: (marketId: string, text?: string) => request('GET', `/v1/discovery?marketId=${q(marketId)}${text ? `&q=${q(text)}` : ''}`, S.Discovery),
    listing: (id: string) => request('GET', `/v1/listings/${q(id)}`, S.PublicListing),
    setupPayment: () => request('POST', '/v1/payment-methods/setup', S.PaymentSetup, {}),
    completePayment: (setupId: string) => request('POST', '/v1/payment-methods/complete', z.object({ paymentMethodRef: z.string() }), { setupId }),
    preview: (body: PreviewRequest) => request('POST', '/v1/checkout/preview', S.Preview, body),
    checkout: (body: CheckoutRequest, call: { idempotencyKey?: string } = {}) => request('POST', '/v1/checkouts', S.CheckoutResult, body, call),
    intents: (cursor?: string) => request('GET', `/v1/checkout-intents${cursor ? `?cursor=${q(cursor)}` : ''}`, S.IntentList),
    intent: (clientIntentId: string) => request('GET', `/v1/checkout-intents/${q(clientIntentId)}`, S.CheckoutResult),
    /** R2, DL-31: one server lookup for an identical basket in the last 30 minutes. */
    recentIntents: (fingerprint: string) => request('GET', `/v1/checkout-intents/recent?fingerprint=${q(fingerprint)}`, S.RecentIntents),
    orders: () => request('GET', '/v1/orders', z.object({ orders: z.array(S.Order) })),
    order: (id: string) => request('GET', `/v1/orders/${q(id)}`, S.Order),
    cancel: (id: string, expectedVersion: number) => request('POST', `/v1/orders/${q(id)}/cancel`, S.Order, { expectedVersion }),
    retryPayment: (id: string, paymentMethodRef?: string) => request('POST', `/v1/orders/${q(id)}/payment-retry`, S.AcceptResult, paymentMethodRef ? { paymentMethodRef } : {}),
    paymentAction: (id: string) => request('GET', `/v1/orders/${q(id)}/payment-action`, S.PaymentAction),
    completePaymentAction: (id: string) => request('POST', `/v1/orders/${q(id)}/payment-action/complete`, S.Operation202, {}),
    handoffCode: (id: string) => request('GET', `/v1/orders/${q(id)}/handoff-code`, z.object({ code: z.string() })),
    confirmHandoff: (id: string) => request('POST', `/v1/orders/${q(id)}/handoffs/confirm`, S.HandoffConfirmResult, {}),
    makerQueue: () => request('GET', '/v1/maker/orders', z.object({ orders: z.array(S.Order) })),
    makerCancel: (id: string, expectedVersion: number, reason: string, disposition: 'return_to_stock' | 'waste') =>
      request('POST', `/v1/orders/${q(id)}/maker-cancel`, S.Order, { expectedVersion, reason, disposition }),
    accept: (id: string, expectedVersion: number) => request('POST', `/v1/orders/${q(id)}/accept`, S.AcceptResult, { expectedVersion }),
    decline: (id: string, expectedVersion: number, reason: string) => request('POST', `/v1/orders/${q(id)}/decline`, S.Order, { expectedVersion, reason }),
    submitCode: (id: string, code: string) => request('POST', `/v1/orders/${q(id)}/handoffs/code`, S.HandoffCodeResult, { code }),
    statement: () => request('GET', '/v1/maker/statement', S.Statement),
    ops: {
      pause: (marketId: string, reason: string) => request('POST', `/v1/ops/markets/${q(marketId)}/pause`, S.Market, { reason }),
      resume: (marketId: string, reason: string) => request('POST', `/v1/ops/markets/${q(marketId)}/resume`, S.Market, { reason }),
      paymentReview: (marketId: string) => request('GET', `/v1/ops/payment-review?marketId=${q(marketId)}`, S.PaymentReview),
      timeline: (orderId: string) => request('GET', `/v1/ops/orders/${q(orderId)}/timeline`, S.Timeline),
      moneyTrail: (orderId: string) => request('GET', `/v1/ops/orders/${q(orderId)}/money-trail`, S.MoneyTrail),
      /** One market-local business day; the server resolves it to UTC in the market's zone (A12). */
      reconcile: (marketId: string, localDate: string) => request('POST', '/v1/ops/reconciliation/runs', S.ReconciliationRun, { marketId, localDate }),
    },
    dev: {
      clock: () => request('GET', '/v1/dev/clock', z.object({ now: z.string() })),
      advanceClock: (ms: number) => request('POST', '/v1/dev/clock/advance', z.object({ now: z.string() }), { ms }),
      drain: () => request('POST', '/v1/dev/jobs/drain', z.object({ processed: z.number() }), {}),
      approvePaymentAction: (orderId: string, outcome: 'succeeded' | 'failed') =>
        request('POST', `/v1/dev/orders/${q(orderId)}/payment-action/approve`, z.object({ outcome: z.string() }), { outcome }),
    },
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;
```

`packages/contracts/src/index.ts`:
```ts
export * from './schemas';
export * from './ids';
export * from './client';
```

Run: `npm test -w @sah/contracts` → Expected: PASS, 3 tests.

- [ ] **Step 4: Prove the API honours the contracts**

`serverNow` in the order view and the checkout list is provided by Plan 01 Task 8 (single server owner, R2). This step only proves the server's responses parse with the shared schemas.

`apps/api/test/contracts.test.ts`:
```ts
import { AcceptResult, CheckoutResult, Discovery, IntentList, Order, PaymentReview, Preview, Statement, Timeline } from '@sah/contracts';
import { describe, expect, it } from 'vitest';
import { handoffCodeFor } from '../src/modules/handoff/code';
import { api, checkoutOne, drain, getOrderAs, preview, releaseToMaker, setupPayment } from '../src/sandbox/driver';
import { CATALOG_IDS, SANDBOX_IDS } from '../src/sandbox/seed';
import { freshWorld } from './helpers/sandbox';

const P = SANDBOX_IDS.people;
const C = CATALOG_IDS;

describe('API responses match the shared client contracts', () => {
  it('parses every response the clients read across the full pickup journey', async () => {
    const { sb } = await freshWorld();
    await setupPayment(sb, P.buyer1);
    expect(() => Discovery.parse((await api(sb, null, 'GET', `/v1/discovery?marketId=${SANDBOX_IDS.markets.pilot}`)).body)).not.toThrow();
    Preview.parse((await preview(sb, P.buyer1, { sellers: [{ makerId: C.makers.a, lines: [{ listingVersionId: C.versions.brownies, quantity: 1 }] }] })).body);
    const placed = await checkoutOne(sb, P.buyer1, { makerId: C.makers.a, listingVersionId: C.versions.brownies, expectedTotalMinor: 2120 });
    const id = CheckoutResult.parse(placed.body).orders[0].sellerOrderId;
    expect(IntentList.parse((await api(sb, P.buyer1, 'GET', '/v1/checkout-intents')).body).intents).toHaveLength(1);
    CheckoutResult.parse((await api(sb, P.buyer1, 'GET', `/v1/checkout-intents/${placed.body.clientIntentId}`)).body);
    Order.parse((await getOrderAs(sb, P.buyer1, id)).body);
    await releaseToMaker(sb);
    const v = (await getOrderAs(sb, P.makerA, id)).body.version;
    AcceptResult.parse((await api(sb, P.makerA, 'POST', `/v1/orders/${id}/accept`, { expectedVersion: v })).body);
    await drain(sb);
    const confirmed = Order.parse((await getOrderAs(sb, P.buyer1, id)).body);
    expect(confirmed.serverNow).toBe(sb.clock.now().toISOString());
    await api(sb, P.makerA, 'POST', `/v1/orders/${id}/handoffs/code`, { code: handoffCodeFor(sb.deps.config.HANDOFF_CODE_SECRET, id) });
    Statement.parse((await api(sb, P.makerA, 'GET', '/v1/maker/statement')).body);
    PaymentReview.parse((await api(sb, P.founderA, 'GET', `/v1/ops/payment-review?marketId=${SANDBOX_IDS.markets.pilot}`)).body);
    Timeline.parse((await api(sb, P.founderA, 'GET', `/v1/ops/orders/${id}/timeline`)).body);
  });
});
```

Run: `npm test` (root) → Expected: PASS, including `contracts.test.ts`.

- [ ] **Step 4b: One purchase identity per draft, kept until the answer is known (A01, R2)**

Problems this prevents:
- The server saved the order but the reply was lost. A fresh ID on the next tap would create a second order whenever stock allows. A last-unit test hides this, because the second order fails for lack of stock, so the tests below use a listing with two in stock.
- Two browser tabs, each with its own preview, both press Submit. If each tab invents its own purchase ID, the server sees two different purchases. Codex rejected "server uniqueness per intent" as the fallback for this, because it only helps when both sends use the same ID.

The rule (R2, DL-41):
- A **purchase draft** is `{ draftId, generation }`, stored per signed-in buyer. Both tabs of one browser share it. The purchase ID is **derived** from it: `clientIntentId = purchaseIntentId(personId, draft)`, a SHA-256 of those values shaped as a UUID. Two tabs, a late reply and a restart therefore all compute the same ID without any coordination, so the server's per-intent uniqueness now holds across tabs. The Web Locks API stays as an optimization that saves a request.
- A screen captures the draft when it opens, so a stale tab still submits under the draft it showed.
- A definite result is kept per purchase ID. A stale tab that submits later is shown that result and sends nothing. Only the matching saved attempt is cleared, never another tab's newer one.
- A new generation is created only by an explicit buyer action: "Send a new request" after a duplicate warning, or starting a new purchase after the previous one was settled. Accepting a revised offer for one maker is a **revision** of that purchase: `purchaseIntentId(personId, draft, revisesClientIntentId)`, again the same in every tab.
- If a send's outcome is unknown, the app recovers the original purchase ID: it looks the intent up and resends the same body under the same key only after an authoritative "not found". It never offers "Send anyway" for that purchase.
- The duplicate warning is one server lookup (`GET /v1/checkout-intents/recent`). If that lookup fails, the screen says so and offers "Try again" or "Send anyway". "Send anyway" appears only for a genuinely new purchase (nothing pending or sent under this draft).
- IDs never depend on `crypto.randomUUID`. `randomId()` uses it when present, else `crypto.getRandomValues` (the mobile app installs `react-native-get-random-values`), and otherwise fails loudly. The old `k-…` fallback, which was not a valid UUID, is gone.

`packages/contracts/test/checkout-once.test.ts`:
```ts
import { describe, expect, it, vi } from 'vitest';
import {
  ApiError, checkRecentDuplicate, currentDraft, memoryCheckoutStore, mergeIntents, purchaseIntentId, purchaseState, randomId,
  resumePendingCheckout, revisionOf, startRepeatPurchase, submitCheckoutOnce, type ApiClient, type CheckoutResult,
} from '../src';
import { fixtureIntent, fixtureMixed, fixtureOffer, fixturePreview, fixtureProcessing } from '../src/fixtures';
import { CheckoutResult as CheckoutResultSchema, Preview as PreviewSchema } from '../src/schemas';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const draft = { draftId: '11111111-1111-4111-8111-111111111111', generation: 1 };
const person = 'buyer-1';
const intentId = purchaseIntentId(person, draft);
const offers = [{ offerId: 'offer-a', digest: 'digest-a-0000000000' }];
const input = { personId: person, draft, marketId: 'm1', paymentMethodRef: 'pm_fake_visa', offers };
const result: CheckoutResult = fixtureIntent({ clientIntentId: intentId });
const notFound = () => { throw new ApiError(404, 'intent_not_found'); };

describe('purchase identity (R2)', () => {
  it('derives the same valid UUID for the same buyer and draft, and a different one for a new generation or another buyer', () => {
    expect(intentId).toMatch(UUID);
    expect(purchaseIntentId(person, { ...draft })).toBe(intentId);
    expect(purchaseIntentId(person, { ...draft, generation: 2 })).not.toBe(intentId);
    expect(purchaseIntentId('buyer-2', draft)).not.toBe(intentId);
    expect(purchaseIntentId(person, draft, intentId)).not.toBe(intentId); // a revision is its own purchase, the same in every tab
  });

  it('makes valid IDs without crypto.randomUUID, and refuses to invent one without secure randomness', () => {
    const real = globalThis.crypto;
    try {
      vi.stubGlobal('crypto', { getRandomValues: (b: Uint8Array) => real.getRandomValues(b) }); // like a device build without randomUUID
      expect(randomId()).toMatch(UUID);
      vi.stubGlobal('crypto', undefined);
      expect(() => randomId()).toThrow(/secure_random_unavailable/);
    } finally { vi.unstubAllGlobals(); }
  });
});

describe('submitCheckoutOnce', () => {
  it('saves the attempt first, and after a lost reply finds the committed intent instead of sending again (A01)', async () => {
    const checkout = vi.fn(async () => { throw new ApiError(0, 'network_error'); });
    const intent = vi.fn(async () => result); // the server did commit it
    const store = memoryCheckoutStore();
    await expect(submitCheckoutOnce({ checkout, intent } as unknown as ApiClient, store, input, () => 'k-1')).rejects.toMatchObject({ code: 'network_error' });
    expect(await store.load()).toMatchObject({ key: 'k-1', body: { clientIntentId: intentId, offers } });
    expect(await purchaseState(store, person, draft)).toBe('pending'); // never "Send anyway" for this purchase
    expect(await submitCheckoutOnce({ checkout, intent } as unknown as ApiClient, store, input, () => 'k-2')).toEqual({ result, resumed: false, alreadySent: true });
    expect(intent).toHaveBeenCalledWith(intentId);
    expect(checkout).toHaveBeenCalledTimes(1);
    expect(await store.load()).toBeNull();
    expect(await purchaseState(store, person, draft)).toBe('sent');
  });

  it('resends with the original ID, body and key only when the server says the intent never arrived', async () => {
    const sent: { id: string; key: string }[] = [];
    const checkout = vi.fn(async (b: { clientIntentId: string }, c: { idempotencyKey?: string }) => {
      sent.push({ id: b.clientIntentId, key: c.idempotencyKey! });
      if (sent.length === 1) throw new ApiError(0, 'network_error');
      return result;
    });
    const store = memoryCheckoutStore();
    const client = { checkout, intent: vi.fn(notFound) } as unknown as ApiClient;
    await expect(submitCheckoutOnce(client, store, input, () => 'k-1')).rejects.toMatchObject({ code: 'network_error' });
    expect((await submitCheckoutOnce(client, store, input, () => 'k-2')).result).toEqual(result);
    expect(sent).toEqual([{ id: intentId, key: 'k-1' }, { id: intentId, key: 'k-1' }]);
  });

  it('ends the attempt on a definite rejection and keeps the outcome for other tabs', async () => {
    const store = memoryCheckoutStore();
    const rejected = fixtureIntent({ clientIntentId: intentId, orders: [], rejected: [{ makerId: 'a', code: 'insufficient_stock' }] });
    const checkout = vi.fn(async () => { throw new ApiError(409, 'checkout_rejected', { ...rejected }); });
    await expect(submitCheckoutOnce({ checkout } as unknown as ApiClient, store, input, () => 'k-1')).rejects.toMatchObject({ code: 'checkout_rejected' });
    expect(await store.load()).toBeNull();
    expect(await store.loadResult(intentId)).toMatchObject({ orders: [], rejected: [{ code: 'insufficient_stock' }] });
  });

  it('keeps the attempt when the sign-in expired (401), a timeout or a server error left the answer unknown', async () => {
    for (const status of [401, 408, 429, 503]) {
      const store = memoryCheckoutStore();
      const checkout = vi.fn(async () => { throw new ApiError(status, 'x', {}); });
      await expect(submitCheckoutOnce({ checkout } as unknown as ApiClient, store, input, () => 'k-1')).rejects.toMatchObject({ status });
      expect((await store.load())?.key).toBe('k-1');
      // Looking it up after a new sign-in can also fail for now; the attempt still stays.
      await expect(resumePendingCheckout({ intent: vi.fn(async () => { throw new ApiError(status, 'x'); }) } as unknown as ApiClient, store)).rejects.toMatchObject({ status });
      expect((await store.load())?.key).toBe('k-1');
    }
  });

  it('finishes an earlier unresolved attempt before starting a new purchase', async () => {
    const store = memoryCheckoutStore();
    const older = { draftId: '22222222-2222-4222-8222-222222222222', generation: 1 };
    const olderBody = { marketId: 'm1', clientIntentId: purchaseIntentId(person, older), paymentMethodRef: 'pm_fake_visa', offers };
    await store.save({ key: 'k-old', body: olderBody, startedAt: '2026-12-07T15:00:00.000Z' });
    const checkout = vi.fn(async () => result);
    const out = await submitCheckoutOnce({ checkout, intent: vi.fn(notFound) } as unknown as ApiClient, store, input, () => 'k-new');
    expect(checkout).toHaveBeenCalledWith(olderBody, { idempotencyKey: 'k-old' });
    expect(out.resumed).toBe(true);
  });
});

describe('two tabs of one browser (A01, R2)', () => {
  /** A fake server with the real rule: one purchase per ID; the same body replays, another body is refused. */
  const twoTabs = (withLocks: boolean) => {
    const shared = memoryCheckoutStore({ locks: withLocks }); // both tabs read and write the same storage
    let committed: { id: string; offers: string; result: CheckoutResult } | null = null;
    let commits = 0;
    const checkout = vi.fn(async (b: { clientIntentId: string; offers: { offerId: string }[] }) => {
      await new Promise((r) => setTimeout(r, 10));
      const offersKey = JSON.stringify(b.offers);
      if (committed?.id === b.clientIntentId) {
        if (committed.offers === offersKey) return committed.result;
        throw new ApiError(409, 'intent_body_changed', { clientIntentId: b.clientIntentId });
      }
      commits += 1;
      committed = { id: b.clientIntentId, offers: offersKey, result: fixtureIntent({ clientIntentId: b.clientIntentId }) };
      return committed.result;
    });
    const intent = vi.fn(async (id: string) => { if (committed?.id !== id) throw new ApiError(404, 'intent_not_found'); return committed.result; });
    return { shared, checkout, client: { checkout, intent } as unknown as ApiClient, commits: () => commits };
  };

  for (const withLocks of [true, false]) {
    it(`makes one purchase when both tabs submit their own previews at once (Web Locks ${withLocks ? 'available' : 'unavailable'})`, async () => {
      const { shared, checkout, client, commits } = twoTabs(withLocks);
      const tabA = submitCheckoutOnce(client, shared, { ...input, offers: [{ offerId: 'offer-tab-a', digest: 'digest-a-0000000000' }] }, () => 'k-tab-a');
      const tabB = submitCheckoutOnce(client, shared, { ...input, offers: [{ offerId: 'offer-tab-b', digest: 'digest-b-0000000000' }] }, () => 'k-tab-b');
      const [a, b] = await Promise.all([tabA, tabB]);
      expect(new Set(checkout.mock.calls.map((c) => c[0].clientIntentId))).toEqual(new Set([intentId])); // one purchase ID, whatever happened
      expect(commits()).toBe(1); // one seller order for the shared draft
      expect(a.result.clientIntentId).toBe(intentId);
      expect(b.result.clientIntentId).toBe(intentId);
      if (withLocks) expect(checkout.mock.calls.every((c) => c[0].offers[0].offerId === 'offer-tab-a')).toBe(true); // tab B finished tab A's attempt
    });
  }

  it('shows a stale tab the earlier result instead of sending, and makes a second purchase only on the explicit action', async () => {
    const { shared, checkout, client } = twoTabs(true);
    await submitCheckoutOnce(client, shared, input, () => 'k-tab-a'); // tab A completes
    const stale = await submitCheckoutOnce(client, shared, input, () => 'k-tab-b'); // tab B resumes later with the same draft
    expect(stale).toMatchObject({ alreadySent: true, result: { clientIntentId: intentId } });
    expect(checkout).toHaveBeenCalledTimes(1);
    const next = await startRepeatPurchase(shared); // the buyer chose "Send a new request"
    const second = await submitCheckoutOnce(client, shared, { ...input, draft: next }, () => 'k-again');
    expect(second.result.clientIntentId).toBe(purchaseIntentId(person, next));
    expect(checkout).toHaveBeenCalledTimes(2);
  });

  it('keeps a newer attempt from another tab when an older reply arrives late', async () => {
    const store = memoryCheckoutStore();
    const newer = { key: 'k-newer', body: { marketId: 'm1', clientIntentId: purchaseIntentId(person, { ...draft, generation: 2 }), offers }, startedAt: '2026-12-07T15:01:00.000Z' };
    await store.save(newer);
    await store.clearIf(intentId); // the late reply for generation 1
    expect(await store.load()).toEqual(newer);
  });
});

describe('checkRecentDuplicate (DL-31, R2)', () => {
  const offerFixture = () => fixtureOffer();

  it('finds an identical basket from the last 30 minutes with one server lookup', async () => {
    const earlier = fixtureIntent({ clientIntentId: 'intent-earlier' });
    const recentIntents = vi.fn(async () => ({ matches: [earlier], since: '2026-12-07T14:50:00.000Z', serverNow: '2026-12-07T15:20:00.000Z' }));
    expect(await checkRecentDuplicate({ recentIntents } as unknown as ApiClient, [offerFixture()], intentId)).toEqual({ state: 'match', earlier });
    expect(recentIntents).toHaveBeenCalledTimes(1);
    expect(recentIntents).toHaveBeenCalledWith('a:v1:1');
    const none = vi.fn(async () => ({ matches: [], since: '2026-12-07T14:50:00.000Z', serverNow: '2026-12-07T15:20:00.000Z' }));
    expect(await checkRecentDuplicate({ recentIntents: none } as unknown as ApiClient, [offerFixture()], intentId)).toEqual({ state: 'none' });
  });

  it('reports a failed lookup as unavailable, never as "no duplicate"', async () => {
    const recentIntents = vi.fn(async () => { throw new ApiError(0, 'network_error'); });
    expect(await checkRecentDuplicate({ recentIntents } as unknown as ApiClient, [offerFixture()], intentId)).toEqual({ state: 'unavailable' });
  });

});

describe('mergeIntents', () => {
  it('shows a revised maker from the newer purchase and every other maker from the original', () => {
    const original = fixtureIntent({ clientIntentId: 'i1', orders: [fixtureIntent().orders[0]], rejected: [{ makerId: 'b', code: 'offer_changed' }] });
    const revision = fixtureIntent({ clientIntentId: 'i2', status: 'processing', orders: [], rejected: [], pendingMakers: ['b'] });
    const merged = mergeIntents([original, revision]);
    expect(merged).toMatchObject({ status: 'processing', orders: [expect.objectContaining({ makerId: 'a' })], rejected: [], pendingMakers: ['b'] });
  });
});

describe('revisions and fixtures (R2)', () => {
  it('derives one revision ID per original purchase and maker, the same in every tab', () => {
    const original = fixtureIntent({ clientIntentId: intentId });
    const one = revisionOf(original, 'b');
    expect(purchaseIntentId(person, one.draft, one.revises)).toBe(purchaseIntentId(person, revisionOf(original, 'b').draft, revisionOf(original, 'b').revises));
    expect(purchaseIntentId(person, one.draft, one.revises)).not.toBe(purchaseIntentId(person, revisionOf(original, 'c').draft, revisionOf(original, 'c').revises));
  });

  it('publishes fixtures that parse with the real schemas, including currentStatus and pendingMakers', () => {
    for (const f of [fixtureIntent(), fixtureProcessing(), fixtureMixed()]) expect(CheckoutResultSchema.parse(f)).toEqual(f);
    expect(PreviewSchema.parse(fixturePreview())).toEqual(fixturePreview());
    expect(fixtureProcessing()).toMatchObject({ status: 'processing', pendingMakers: ['b'], orders: [expect.objectContaining({ currentStatus: 'held' })] });
  });

  it('keeps every fixture consistent: seller, listing, changed value and arithmetic agree (R3)', () => {
    const offers = [fixtureOffer(), ...fixturePreview().offers];
    for (const intent of [fixtureIntent(), fixtureProcessing(), fixtureMixed()]) {
      for (const r of intent.rejected) {
        if (!r.offer) continue;
        expect(r.offer.makerId).toBe(r.makerId); // the replacement offer belongs to the rejected seller
        for (const c of r.changes ?? []) {
          if (c.kind === 'pickup') continue;
          const line = r.offer.lines.find((l) => l.listingId === c.listingId);
          expect(line?.title).toBe(c.title); // the change names a line of this offer
          if (c.kind === 'allergens') {
            for (const a of c.added) expect(line?.allergensDeclared).toContain(a); // the new terms show the added allergen
            for (const a of c.removed) expect(line?.allergensDeclared).not.toContain(a);
          }
          if (c.kind === 'price') expect(line?.unitPriceMinor).toBe(c.afterMinor);
        }
        offers.push(r.offer);
      }
      for (const o of intent.orders) expect(intent.pendingMakers).not.toContain(o.makerId);
    }
    for (const o of offers) {
      expect(o.lines.reduce((n, l) => n + l.netMinor, 0)).toBe(o.netProductMinor);
      expect(o.lines.reduce((n, l) => n + l.serviceFeeMinor, 0)).toBe(o.serviceFeeMinor);
      expect(o.netProductMinor + o.serviceFeeMinor + o.deliveryMinor + o.taxMinor).toBe(o.totalMinor);
      for (const l of o.lines) expect(l.unitPriceMinor * l.quantity).toBe(l.netMinor);
    }
  });
});

describe('drafts', () => {
  it('creates one draft per buyer and keeps it until a new generation is chosen', async () => {
    const store = memoryCheckoutStore();
    const first = await currentDraft(store);
    expect(await currentDraft(store)).toEqual(first);
    expect(await startRepeatPurchase(store)).toEqual({ draftId: first.draftId, generation: first.generation + 1 });
  });
});
```

`packages/contracts/src/checkout-once.ts`:
```ts
import { basketFingerprint } from '@sah/domain';
import { ApiError, type ApiClient, type CheckoutRequest } from './client';
import { purchaseIntentId, randomId, type PurchaseDraft } from './ids';
import { CheckoutResult as CheckoutResultSchema, type CheckoutResult, type Offer } from './schemas';

export interface PendingCheckout { key: string; body: CheckoutRequest; startedAt: string }

/**
 * Per signed-in buyer. Must survive a restart: AsyncStorage on mobile, localStorage on web (shared by every tab).
 * Holds offer references and purchase IDs only, never card data.
 */
export interface PendingCheckoutStore {
  load(): Promise<PendingCheckout | null>;
  save(p: PendingCheckout): Promise<void>;
  /** Clears the saved attempt only if it is still this purchase; another tab's newer attempt stays (R2). */
  clearIf(clientIntentId: string): Promise<void>;
  loadDraft(): Promise<PurchaseDraft | null>;
  saveDraft(d: PurchaseDraft): Promise<void>;
  /** The definite result of a purchase, kept so a stale tab shows it instead of sending (R2). */
  loadResult(clientIntentId: string): Promise<CheckoutResult | null>;
  saveResult(r: CheckoutResult): Promise<void>;
  /** Optional: runs `fn` alone across every tab (Web Locks). An optimization only; correctness comes from the derived ID. */
  lock?<T>(fn: () => Promise<T>): Promise<T>;
}

export function memoryCheckoutStore(opts: { locks?: boolean } = {}): PendingCheckoutStore {
  let pending: PendingCheckout | null = null;
  let draft: PurchaseDraft | null = null;
  const results = new Map<string, CheckoutResult>();
  let chain: Promise<unknown> = Promise.resolve();
  return {
    load: async () => pending, save: async (p) => { pending = p; },
    clearIf: async (id) => { if (pending?.body.clientIntentId === id) pending = null; },
    loadDraft: async () => draft, saveDraft: async (d) => { draft = d; },
    loadResult: async (id) => results.get(id) ?? null, saveResult: async (r) => { results.set(r.clientIntentId, r); },
    ...(opts.locks === false ? {} : { lock: <T>(fn: () => Promise<T>) => { const run = chain.then(fn); chain = run.catch(() => undefined); return run; } }),
  };
}

const withLock = <T>(store: PendingCheckoutStore, fn: () => Promise<T>) => (store.lock ? store.lock(fn) : fn());

/** The buyer's current draft, created on first use. */
export function currentDraft(store: PendingCheckoutStore): Promise<PurchaseDraft> {
  return withLock(store, async () => {
    const d = await store.loadDraft();
    if (d) return d;
    const fresh = { draftId: randomId(), generation: 1 };
    await store.saveDraft(fresh);
    return fresh;
  });
}
/** The buyer explicitly asked for another purchase of a basket that was already sent ("Send a new request"). */
export function startRepeatPurchase(store: PendingCheckoutStore): Promise<PurchaseDraft> {
  return withLock(store, async () => {
    const d = (await store.loadDraft()) ?? { draftId: randomId(), generation: 0 };
    const next = { draftId: d.draftId, generation: d.generation + 1 };
    await store.saveDraft(next);
    return next;
  });
}
/** After a purchase was settled and the basket emptied, the next basket is a new draft. */
export function startNewBasket(store: PendingCheckoutStore): Promise<PurchaseDraft> {
  return withLock(store, async () => { const d = { draftId: randomId(), generation: 1 }; await store.saveDraft(d); return d; });
}

/** 'pending': an attempt with an unknown outcome is saved. 'sent': a result is known. 'new': nothing has been sent. */
export async function purchaseState(store: PendingCheckoutStore, personId: string, draft: PurchaseDraft): Promise<'new' | 'pending' | 'sent'> {
  if (await store.load()) return 'pending';
  return (await store.loadResult(purchaseIntentId(personId, draft))) ? 'sent' : 'new';
}

/**
 * Only a definite answer ends an attempt: 2xx, or 400 / 403 / 404 / 409 / 410 / 422 (such as checkout_rejected).
 * An unknown outcome keeps it: no connection (0), expired sign-in (401: sign in again, then the same attempt resumes),
 * timeout (408), rate limit (429), 5xx.
 */
const DEFINITE_REJECTIONS = new Set([400, 403, 404, 409, 410, 422]);

async function settle(store: PendingCheckoutStore, result: CheckoutResult): Promise<CheckoutResult> {
  await store.saveResult(result);
  await store.clearIf(result.clientIntentId);
  return result;
}

async function send(client: ApiClient, store: PendingCheckoutStore, attempt: PendingCheckout): Promise<CheckoutResult> {
  try {
    return await settle(store, await client.checkout(attempt.body, { idempotencyKey: attempt.key }));
  } catch (error) {
    if (error instanceof ApiError && error.code === 'intent_body_changed') {
      // The same purchase already reached the server from another tab, with that tab's offers. Show it; never send a second one.
      return settle(store, await client.intent(attempt.body.clientIntentId));
    }
    if (error instanceof ApiError && error.code === 'checkout_rejected') {
      await settle(store, CheckoutResultSchema.parse(error.details)); // every maker was rejected: a definite outcome, kept for other tabs
      throw error;
    }
    if (error instanceof ApiError && DEFINITE_REJECTIONS.has(error.status)) await store.clearIf(attempt.body.clientIntentId);
    throw error;
  }
}

/**
 * Finishes a saved attempt under its original purchase ID. First ask the server whether that intent already exists (it
 * may have committed while the reply was lost, or from another tab or device). Only an authoritative "not found" allows
 * resending, with the original body and key.
 */
async function finish(client: ApiClient, store: PendingCheckoutStore, pending: PendingCheckout): Promise<CheckoutResult> {
  try {
    return await settle(store, await client.intent(pending.body.clientIntentId));
  } catch (error) {
    if (!(error instanceof ApiError) || error.status !== 404) throw error; // unknown: keep the attempt for later
  }
  return send(client, store, pending);
}

export interface SubmitInput {
  personId: string;
  /** The draft the screen captured when it opened. */
  draft: PurchaseDraft;
  /** Set when accepting one maker's revised offer from the result of purchase `revises`. */
  revises?: string;
  marketId: string;
  paymentMethodRef?: string;
  offers: { offerId: string; digest: string }[];
}

export async function submitCheckoutOnce(client: ApiClient, store: PendingCheckoutStore, input: SubmitInput, newKey: () => string = randomId): Promise<{ result: CheckoutResult; resumed: boolean; alreadySent: boolean }> {
  const clientIntentId = purchaseIntentId(input.personId, input.draft, input.revises);
  const claimed = await withLock(store, async () => {
    const pending = await store.load();
    if (pending) return { kind: 'pending' as const, pending };
    const done = await store.loadResult(clientIntentId);
    if (done) return { kind: 'done' as const, done };
    const attempt: PendingCheckout = {
      key: newKey(), startedAt: new Date().toISOString(),
      body: { marketId: input.marketId, clientIntentId, paymentMethodRef: input.paymentMethodRef, offers: input.offers.map((o) => ({ offerId: o.offerId, digest: o.digest })) },
    };
    await store.save(attempt); // saved before the first network call
    return { kind: 'new' as const, attempt };
  });
  if (claimed.kind === 'done') return { result: claimed.done, resumed: false, alreadySent: true };
  if (claimed.kind === 'pending') {
    const same = claimed.pending.body.clientIntentId === clientIntentId;
    return { result: await finish(client, store, claimed.pending), resumed: !same, alreadySent: same };
  }
  try {
    return { result: await send(client, store, claimed.attempt), resumed: false, alreadySent: false };
  } catch (error) {
    // Two tabs without Web Locks can both save before either sends; the slower one may meet a 409 that settle() handled.
    const known = await store.loadResult(clientIntentId);
    if (known && !(error instanceof ApiError && error.code === 'checkout_rejected')) return { result: known, resumed: false, alreadySent: true };
    throw error;
  }
}

/** Called when the basket or checkout result screen opens: finishes an attempt left over from a lost connection or closed app. */
export async function resumePendingCheckout(client: ApiClient, store: PendingCheckoutStore): Promise<CheckoutResult | null> {
  const pending = await store.load();
  if (!pending) return null;
  return finish(client, store, pending);
}

export type DuplicateCheck = { state: 'none' } | { state: 'match'; earlier: CheckoutResult } | { state: 'unavailable' };

/**
 * DL-31, R2: a key saved on one device cannot stop the same basket being sent from another (phone, then web). The server
 * looks for an identical basket from the last 30 minutes in one indexed lookup. A failed lookup is reported as
 * `unavailable`, never as "no duplicate".
 */
export async function checkRecentDuplicate(client: ApiClient, offers: Pick<Offer, 'makerId' | 'lines'>[], ownIntentId: string): Promise<DuplicateCheck> {
  const fingerprint = basketFingerprint(offers.map((o) => ({ makerId: o.makerId, lines: o.lines.map((l) => ({ listingVersionId: l.listingVersionId, quantity: l.quantity })) })));
  try {
    const { matches } = await client.recentIntents(fingerprint);
    const earlier = matches.find((m) => m.clientIntentId !== ownIntentId);
    return earlier ? { state: 'match', earlier } : { state: 'none' };
  } catch {
    return { state: 'unavailable' };
  }
}

/**
 * R2: accepting one maker's revised offer is a revision of that purchase. Its ID is derived from the original purchase
 * ID and the maker, so two tabs accepting the same revised offer agree on it.
 */
export function revisionOf(original: CheckoutResult, makerId: string | null): { draft: PurchaseDraft; revises: string } {
  return { draft: { draftId: original.clientIntentId, generation: 1 }, revises: `maker:${makerId ?? 'unknown'}` };
}

/**
 * One view of a purchase and its revisions. For each maker the newest purchase that mentions it wins, so a maker whose
 * revised offer was accepted shows its new outcome and every other maker keeps its original one.
 */
export function mergeIntents(intents: CheckoutResult[]): CheckoutResult {
  const latest = new Map<string, { kind: 'order'; v: CheckoutResult['orders'][number] } | { kind: 'rejected'; v: CheckoutResult['rejected'][number] } | { kind: 'pending'; v: string | null }>();
  intents.forEach((intent, i) => {
    for (const o of intent.orders) latest.set(o.makerId, { kind: 'order', v: o });
    intent.rejected.forEach((r, j) => latest.set(r.makerId ?? `unknown-${i}-${j}`, { kind: 'rejected', v: r }));
    for (const m of intent.pendingMakers) latest.set(m ?? `unknown-${i}`, { kind: 'pending', v: m });
  });
  const all = [...latest.values()];
  const pendingMakers = all.flatMap((e) => (e.kind === 'pending' ? [e.v] : []));
  return {
    ...intents[0],
    status: pendingMakers.length ? 'processing' : 'complete',
    orders: all.flatMap((e) => (e.kind === 'order' ? [e.v] : [])),
    rejected: all.flatMap((e) => (e.kind === 'rejected' ? [e.v] : [])),
    pendingMakers,
  };
}
```

`packages/contracts/src/fixtures.ts`:
```ts
import type { CheckoutResult, IntentList, Offer, Preview } from './schemas';

/**
 * R2: example responses published with the contract, so the week-one mobile and maker-web slices can be built and tested
 * before the server tasks land. Every fixture parses with the real schema (see client.test.ts), including the required
 * `currentStatus` and `pendingMakers` fields. Update a fixture in the same change as its schema.
 */
export function fixtureOffer(patch: Partial<Offer> = {}): Offer {
  return {
    offerId: '00000000-0000-4000-8000-0000000000f1', digest: 'digest-a-0000000000', expiresAt: '2026-12-07T15:15:00.000Z', makerId: 'a', currency: 'USD',
    changes: [], pickup: { method: 'pickup', locality: 'Perry Hall, MD' },
    lines: [{ listingId: 'l1', listingVersionId: 'v1', title: 'Brownie tray', quantity: 1, unitPriceMinor: 2000, netMinor: 2000, serviceFeeMinor: 120,
      allergensDeclared: ['wheat', 'milk', 'egg'], crossContact: ['sesame'], available: 1 }],
    netProductMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 0, taxMinor: 0, totalMinor: 2120, ...patch,
  };
}

export function fixturePreview(patch: Partial<Preview> = {}): Preview {
  return { marketId: 'm1', offers: [fixtureOffer()], unavailable: [], totals: [{ currency: 'USD', totalMinor: 2120 }], ...patch };
}

export function fixtureIntent(patch: Partial<CheckoutResult> = {}): CheckoutResult {
  return {
    clientIntentId: 'intent-1', sessionId: 's1', marketId: 'm1', createdAt: '2026-12-07T15:00:00.000Z', basketFingerprint: 'a:v1:1',
    paymentMethodRef: 'pm_fake_visa', status: 'complete', lookup: '/v1/checkout-intents/intent-1',
    orders: [{ sellerOrderId: 'o1', makerId: 'a', status: 'held', currentStatus: 'held', totalMinor: 2120, bufferEndsAt: '2026-12-07T15:05:00.000Z' }],
    rejected: [], pendingMakers: [], ...patch,
  };
}

/** A 202 while one maker is still being placed (R2: the bounded reply). */
export const fixtureProcessing = (): CheckoutResult => fixtureIntent({ status: 'processing', pendingMakers: ['b'] });
/** A mixed checkout: one maker placed, one rejected with new terms that need fresh consent. */
/**
 * A mixed checkout: maker A placed, maker B rejected because peanut was added to its Ghorayeba box at the same price.
 * R3: the replacement offer is maker B's own Ghorayeba line, it lists the added peanut, and its parts add up to its total.
 */
export const fixtureMixed = (): CheckoutResult => fixtureIntent({
  rejected: [{ makerId: 'b', code: 'offer_changed', previousTotalMinor: 1590,
    changes: [{ kind: 'allergens', listingId: 'l2', title: 'Ghorayeba box', added: ['peanut'], removed: [], crossContactAdded: [], crossContactRemoved: [] }],
    offer: fixtureOffer({
      offerId: '00000000-0000-4000-8000-0000000000f2', makerId: 'b', pickup: { method: 'pickup', locality: 'Kingsville, MD' },
      changes: [{ kind: 'allergens', listingId: 'l2', title: 'Ghorayeba box', added: ['peanut'], removed: [], crossContactAdded: [], crossContactRemoved: [] }],
      lines: [{ listingId: 'l2', listingVersionId: 'v2-2', title: 'Ghorayeba box', quantity: 1, unitPriceMinor: 1500, netMinor: 1500, serviceFeeMinor: 90,
        allergensDeclared: ['wheat', 'milk', 'peanut'], crossContact: [], available: 3 }],
      netProductMinor: 1500, serviceFeeMinor: 90, deliveryMinor: 0, taxMinor: 0, totalMinor: 1590,
    }) }],
});
export const fixtureIntentList = (intents: CheckoutResult[] = [fixtureIntent()]): IntentList => ({ intents, nextCursor: null, serverNow: '2026-12-07T15:01:00.000Z' });
```

Append to `packages/contracts/src/index.ts`: `export * from './checkout-once';`, `export * from './fixtures';`. (`ids.ts`, `randomId` and `recentIntents` were added in Step 3.)

Add to `apps/api/test/contracts.test.ts` (new `it` in the same `describe`, plus imports `createApiClient, currentDraft, memoryCheckoutStore, submitCheckoutOnce` from `@sah/contracts`, `tokenFor` from the driver, and `getAvailability` from `../src/modules/inventory/stock`):
```ts
  it('finds a checkout whose reply was lost instead of sending it again: one order, even with stock to spare (A01)', async () => {
    const { sb } = await freshWorld();
    await setupPayment(sb, P.buyer1);
    await api(sb, P.makerA, 'POST', `/v1/listings/${C.listings.brownies}/stock`, { quantity: 1, reason: 'second tray' }); // 2 in stock
    const token = await tokenFor(sb, P.buyer1);
    let dropCheckoutReply = true;
    let checkoutPosts = 0;
    const fetchImpl = (async (url: string, init: RequestInit) => {
      const res = await sb.app.inject({ method: init.method as 'POST', url: url.replace('http://sandbox', ''), headers: init.headers as Record<string, string>, payload: init.body as string });
      if (url.endsWith('/v1/checkouts')) {
        checkoutPosts += 1;
        if (dropCheckoutReply) { dropCheckoutReply = false; throw new TypeError('connection reset after the server answered'); }
      }
      return new Response(res.body, { status: res.statusCode, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const client = createApiClient({ baseUrl: 'http://sandbox', getToken: () => token, fetchImpl });
    const store = memoryCheckoutStore();
    const draft = await currentDraft(store);
    const quote = await client.preview({ marketId: SANDBOX_IDS.markets.pilot, sellers: [{ makerId: C.makers.a, lines: [{ listingVersionId: C.versions.brownies, quantity: 1 }] }] });
    const input = { personId: P.buyer1, draft, marketId: SANDBOX_IDS.markets.pilot, offers: quote.offers };
    await expect(submitCheckoutOnce(client, store, input)).rejects.toMatchObject({ code: 'network_error' });
    const { result } = await submitCheckoutOnce(client, store, input);
    expect(result.orders).toHaveLength(1);
    expect(checkoutPosts).toBe(1); // found by lookup, not sent twice
    expect((await sb.deps.pool.query(`SELECT count(*)::int AS n FROM seller_orders`)).rows[0].n).toBe(1);
    expect((await getAvailability(sb.deps.pool, C.listings.brownies)).available).toBe(1);
  });

  it('accepts the derived purchase ID and two tabs with their own previews make one seller order (A01, R2)', async () => {
    const { sb } = await freshWorld();
    await setupPayment(sb, P.buyer1);
    await api(sb, P.makerA, 'POST', `/v1/listings/${C.listings.brownies}/stock`, { quantity: 1, reason: 'second tray' }); // stock for two
    const token = await tokenFor(sb, P.buyer1);
    const fetchImpl = (async (url: string, init: RequestInit) => {
      const res = await sb.app.inject({ method: (init.method ?? 'GET') as 'GET', url: url.replace('http://sandbox', ''), headers: init.headers as Record<string, string>, payload: init.body as string });
      return new Response(res.body, { status: res.statusCode, headers: { 'content-type': 'application/json' } });
    }) as unknown as typeof fetch;
    const client = createApiClient({ baseUrl: 'http://sandbox', getToken: () => token, fetchImpl });
    const shared = memoryCheckoutStore({ locks: false }); // the harder case: no Web Locks
    const draft = await currentDraft(shared);
    const sellers = [{ makerId: C.makers.a, lines: [{ listingVersionId: C.versions.brownies, quantity: 1 }] }];
    const [tabA, tabB] = await Promise.all([client.preview({ marketId: SANDBOX_IDS.markets.pilot, sellers }), client.preview({ marketId: SANDBOX_IDS.markets.pilot, sellers })]);
    const send = (offers: typeof tabA.offers) => submitCheckoutOnce(client, shared, { personId: P.buyer1, draft, marketId: SANDBOX_IDS.markets.pilot, offers });
    const [a, b] = await Promise.all([send(tabA.offers), send(tabB.offers)]);
    expect(a.result.clientIntentId).toBe(b.result.clientIntentId);
    expect((await sb.deps.pool.query(`SELECT count(*)::int AS n FROM seller_orders`)).rows[0].n).toBe(1);
  });
```

Run: `npm test -w @sah/contracts` and `npm test -w @sah/api` → Expected: PASS (contracts gains 18 tests, api gains 2). The pre-send flow (`prepareCheckout`) is added in Task 3, once the basket helpers exist.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(contracts): shared response schemas, idempotent client, and one key per purchase attempt"
```

---

### Task 2: EN/AR catalogs, formatting and bidi isolation

**Files:**
- Create: `packages/i18n/package.json`, `tsconfig.json`, `src/en.ts`, `src/ar.ts`, `src/translate.ts`, `src/format.ts`, `src/index.ts`
- Test: `packages/i18n/test/i18n.test.ts`

**Interfaces:**
- Produces: `type Locale = 'en' | 'ar'`, `type MessageKey = keyof typeof en`, `createTranslator(locale, { onMissing? }) → (key: string, vars?) => string`, `direction(locale) → 'ltr' | 'rtl'`, `formatMoney(locale, minor, currency, exponent) → string`, `formatInstant(locale, iso, timeZone) → string`, `isolate(text) → string` (FSI … PDI), `AR_REVIEW_STATUS`.

- [ ] **Step 1: Create the package and the failing test**

`packages/i18n/package.json`:
```json
{
  "name": "@sah/i18n",
  "private": true,
  "type": "module",
  "main": "./src/index.ts",
  "types": "./src/index.ts",
  "exports": { ".": "./src/index.ts" },
  "scripts": { "test": "vitest run", "typecheck": "tsc -p tsconfig.json" }
}
```
`packages/i18n/tsconfig.json`:
```json
{ "extends": "../../tsconfig.base.json", "include": ["src", "test"] }
```
Run: `npm install -D -w @sah/i18n vitest typescript @types/node`

`packages/i18n/test/i18n.test.ts`:
```ts
import { describe, expect, it, vi } from 'vitest';
import { ar, createTranslator, direction, en, formatInstant, formatMoney, isolate, localDateOf, normalizeDigits } from '../src';

describe('catalogs', () => {
  it('has an Arabic entry for every English key', () => {
    expect(Object.keys(ar).sort()).toEqual(Object.keys(en).sort());
  });
  it('keeps every {placeholder} in both languages', () => {
    for (const key of Object.keys(en) as (keyof typeof en)[]) {
      const vars = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort();
      expect(vars(ar[key])).toEqual(vars(en[key]));
    }
  });
});

describe('translate', () => {
  it('substitutes variables and falls back to English with a missing-key report', () => {
    const onMissing = vi.fn();
    const t = createTranslator('ar', { onMissing });
    expect(createTranslator('en')('listing.available', { count: 3 })).toBe('3 available');
    expect(t('does.not.exist')).toBe('does.not.exist');
    expect(onMissing).toHaveBeenCalledWith('ar', 'does.not.exist');
  });
  it('maps locale to direction', () => {
    expect(direction('en')).toBe('ltr');
    expect(direction('ar')).toBe('rtl');
  });
});

describe('format', () => {
  it('formats integer minor units by currency exponent', () => {
    expect(formatMoney('en', 2120, 'USD', 2)).toBe('$21.20');
    expect(formatMoney('en', 5, 'JPY', 0)).toBe('¥5');
    expect(formatMoney('ar', 2120, 'USD', 2)).not.toBe(formatMoney('en', 2120, 'USD', 2));
  });
  it('accepts Arabic digits in codes and keeps the leading zero, and dates by the market zone', () => {
    expect(normalizeDigits('٠٤٨٢٩١')).toBe('048291');
    expect(normalizeDigits('۰۴۸۲۹۱')).toBe('048291');
    expect(normalizeDigits('482913')).toBe('482913');
    expect(localDateOf(new Date('2026-12-08T04:59:00Z'), 'America/New_York')).toBe('2026-12-07');
  });
  it('shows an absolute time in the market timezone', () => {
    // Newer ICU versions put a narrow no-break space before AM/PM.
    expect(formatInstant('en', '2026-12-07T15:05:00.000Z', 'America/New_York').replace(/\u202f/g, ' ')).toBe('10:05 AM');
  });
  it('wraps codes and prices in first-strong isolates', () => {
    expect(isolate('482913')).toBe('\u2068482913\u2069');
  });
});
```

Run: `npm test -w @sah/i18n` → Expected: FAIL, `../src` missing.

- [ ] **Step 2: Implement catalogs and helpers**

`packages/i18n/src/en.ts`:
```ts
export const en = {
  'app.sandbox_banner': 'Sandbox: test data and test payments only',
  'app.build': 'API build {build} · {market}',
  'persona.title': 'Choose a sandbox persona',
  'nav.discover': 'Discover', 'nav.orders': 'My orders', 'nav.queue': 'Requests', 'nav.statement': 'Money', 'nav.ops': 'Operations', 'nav.language': 'العربية',
  'discover.title': 'Desserts near you', 'discover.search': 'Search desserts',
  'discover.empty': 'Nothing matches right now. Try another dessert or check back later.',
  'discover.paused': 'Ordering is paused in this area. You can still browse.',
  'listing.sold_out': 'Sold out', 'listing.available': '{count} available', 'listing.ingredients': 'Ingredients',
  'listing.allergens_declared': 'Contains (declared by the maker)', 'listing.cross_contact': 'May contain (possible cross-contact)',
  'listing.no_allergens_declared': 'The maker declared no allergens. Ask the maker if you are unsure.',
  'listing.pickup_only': 'Pickup', 'listing.order': 'Order for pickup',
  'checkout.title': 'Review and submit', 'checkout.products': 'Products', 'checkout.service_fee': 'Service fee (6%)', 'checkout.total': 'Total',
  'checkout.terms': 'Free cancellation until the maker confirms. Your card is charged in full only after the maker accepts.',
  'checkout.submit': 'Submit request', 'checkout.pay_test_card': 'Test card that succeeds', 'checkout.pay_test_declined': 'Test card that declines',
  'order.title.submitted': 'Request submitted', 'order.detail.free_cancel_buffer': 'You can cancel free. The maker sees your request when this timer ends.',
  'order.title.waiting_for_maker': 'Waiting for the maker', 'order.detail.free_cancel_until_confirmed': 'Free cancellation until the maker confirms.',
  'order.title.new_request': 'New request', 'order.detail.reply_by': 'Accept or decline before the deadline.',
  'order.title.payment_processing': 'Taking payment', 'order.detail.payment_processing': 'The maker accepted. We are charging your card.',
  'order.title.payment_verifying': 'Payment being verified', 'order.detail.payment_verifying': 'We are confirming the result with the payment provider. You will not be charged twice.',
  'order.title.payment_failed': 'Payment failed', 'order.detail.retry_window': 'Your item is held while you retry.',
  'order.title.payment_failed_customer': "The customer's payment failed", 'order.detail.waiting_customer_retry': 'The customer can retry until the timer ends.',
  'order.title.cancel_requested': 'Cancellation requested', 'order.detail.cancel_requested': 'We are resolving the payment. Any charge will be refunded in full.',
  'order.title.confirmed': 'Confirmed', 'order.detail.show_code_at_pickup': 'Show this code to the maker at pickup.',
  'order.title.confirmed_maker': 'Confirmed: ready for pickup', 'order.detail.enter_code': "Enter the customer's code at handoff.",
  'order.title.completed': 'Picked up', 'order.detail.completed': 'Thank you. Your receipt is below.',
  'order.title.canceled': 'Canceled', 'order.title.declined': 'Declined by the maker', 'order.detail.declined': 'You were not charged.',
  'order.title.expired': 'No reply from the maker', 'order.detail.expired': 'You were not charged.',
  'order.cancel_reason.customer_free_cancel': 'You canceled. You were not charged.',
  'order.cancel_reason.payment_failed': 'Payment failed. Start a new order to try again.',
  'order.cancel_reason.payment_retry_expired': 'The retry time ended. Start a new order to try again.',
  'order.cancel_reason.maker_canceled': 'The maker canceled. You will receive a full refund.',
  'order.cancel_reason.capacity_unavailable': 'The item is no longer available. Any charge is refunded in full.',
  'order.cancel_reason.unknown': 'This order was canceled.',
  'countdown.free_cancel_buffer': 'Maker sees request in', 'countdown.maker_reply': 'Maker replies within', 'countdown.retry_payment': 'Retry payment within',
  'countdown.ends_at': 'until {time}',
  'action.cancel': 'Cancel order', 'action.retry_payment': 'Retry payment', 'action.show_handoff_code': 'Show pickup code', 'action.confirm_handoff': 'Confirm handoff',
  'action.accept': 'Accept', 'action.decline': 'Decline', 'action.enter_handoff_code': 'Enter pickup code', 'action.maker_cancel': 'Cancel this order',
  'handoff.code_label': 'Pickup code', 'handoff.enter_code': 'Customer code', 'handoff.submit': 'Complete pickup', 'handoff.pending_other': 'Waiting for the other party to confirm.',
  'handoff.attempts_left': '{count} attempts left',
  'receipt.title': 'Receipt', 'receipt.refunds': 'Refunds',
  'refund.status.settled': 'Refunded', 'refund.status.processing': 'Refund in progress', 'refund.status.due': 'Refund queued', 'refund.status.failed': 'Refund needs attention',
  'statement.title': 'Earnings', 'statement.pending': 'Awaiting pickup', 'statement.earned': 'Earned', 'statement.adjustments': 'Adjustments',
  'statement.earning_reason.awaiting_handoff': 'Awaiting pickup', 'statement.earning_reason.verified_handoff': 'Pickup verified', 'statement.earning_reason.order_reversed': 'Order reversed',
  'statement.commission': 'Commission', 'statement.you_receive': 'You receive', 'statement.eligible_on': 'Eligible for payout {time}',
  'ops.pause': 'Pause new orders', 'ops.resume': 'Resume new orders', 'ops.reason': 'Reason', 'ops.review_inbox': 'Payment review', 'ops.reconcile': 'Run reconciliation',
  'errors.market_paused': 'Ordering is paused in this area right now.', 'errors.price_changed': 'The price changed. Review the new total.',
  'errors.insufficient_stock': 'Someone else just took the last one.', 'errors.listing_version_changed': 'The maker updated this item. Review the new details.',
  'errors.retry_window_expired': 'The retry time has ended.', 'errors.invalid_code': 'That code is not right.', 'errors.code_locked': 'Too many attempts. Try again later.',
  'errors.stale_version': 'This order changed. We refreshed it.', 'errors.checkout_rejected': 'We could not submit this request.',
  'errors.payment_method_required': 'Add a payment method first.', 'errors.network_error': 'Connection problem. Check your connection and try again.',
  'errors.internal_error': 'Something went wrong on our side.', 'errors.unauthenticated': 'Please sign in again.', 'errors.attempt_in_progress': 'A payment is already being processed.',
  'errors.no_payment_action': 'There is nothing to confirm right now.',
  'errors.offer_changed': 'The price changed. Review the new total.', 'errors.offer_expired': 'This price is no longer held. Review the current total.',
  'errors.intent_body_changed': 'This request was already sent with a different basket.', 'errors.offer_used': 'This price was already used. Review the basket again.',
  'errors.listing_unavailable': 'This item is not available right now.', 'errors.maker_unavailable': 'This maker is not taking orders right now.',
  'basket.price_changed': 'The price for {maker} changed from {was} to {now}.', 'basket.accept_new_price': 'Accept new price',
  'checkout.checking': "We're checking your request. You can wait here or come back later.", 'ops.business_day': 'Business day (market time)',
  'basket.terms_changed': 'Details for {maker} changed: {what}. Review them before you accept.',
  'change.price': 'price', 'change.allergens': 'allergens', 'change.pickup': 'pickup', 'change.item_details': 'item details',
  'basket.review_changes': 'Review what changed for {maker} before you accept:',
  'change.price_line': 'The price of {item} changed from {was} to {now}.', 'change.allergens_added': '{item} now lists: {list}.', 'change.allergens_removed': '{item} no longer lists: {list}.',
  'change.cross_contact_added': '{item} may now have been in contact with: {list}.', 'change.cross_contact_removed': '{item} no longer lists possible contact with: {list}.',
  'change.pickup_place': 'Pickup moved from {was} to {now}.', 'change.item_details_line': 'The description of {item} was updated.',
  'duplicate.unavailable': "We couldn't check for an earlier request.", 'duplicate.try_again': 'Try again', 'duplicate.send_anyway': 'Send anyway',
  'result.already_sent': 'This request was already sent from another tab or device. This is what happened to it.',
  'orders.checkout_mixed': 'Some makers not placed', 'orders.maker_placed': 'Placed', 'orders.maker_not_placed': 'Not placed', 'orders.maker_pending': 'Still being placed', 'orders.load_more': 'Show older checkouts',
  'result.processing': 'Some makers are still being placed. This page updates by itself.',
  'orders.checkouts': 'Recent checkouts', 'orders.checkout_processing': 'Still being placed', 'orders.checkout_rejected': 'Not placed', 'orders.view_checkout': 'View',
  'ops.money_trail': 'Money trail', 'errors.terms_changed': 'The terms changed. Review and decide again.', 'errors.exceeds_refundable': 'That is more than is left to refund on this order.',
  'order.title.payment_action_required': 'Confirm with your bank', 'order.detail.payment_action_required': 'Your bank asked you to confirm this payment. Nothing has been charged yet.',
  'order.title.payment_action_customer': "Waiting for the customer's bank check", 'countdown.payment_action': 'Confirm within',
  'action.complete_payment_action': 'Confirm with bank', 'payment.choose_card': 'Choose a card to retry',
  'payment.approve_test_verification': 'Approve test bank check', 'payment.reject_test_verification': 'Fail test bank check',
  'charge.not_yet': 'Not charged yet', 'charge.charged': 'Charged {amount}', 'charge.refunded': 'Refunded {amount}', 'charge.none': 'Not charged',
  'nav.basket': 'Basket', 'basket.title': 'Basket', 'basket.add': 'Add to basket', 'basket.added': 'Added to basket', 'basket.empty': 'Your basket is empty.',
  'basket.remove': 'Remove', 'basket.maker_total': 'Total for {maker}',
  'basket.separate_orders': 'Each maker gets a separate order. Each one is accepted, charged and refunded on its own.',
  'result.title': 'Your requests', 'result.rejected': 'Not submitted', 'result.earlier_request': 'We finished your earlier request first. Your basket is still here.',
  'result.total_charged': 'Total charged: {amount}',
  'duplicate.title': 'You already sent this request at {time}.', 'duplicate.view': 'View it', 'duplicate.send_new': 'Send a new request',
  'maker_cancel.title': 'Cancel this order before pickup?',
  'maker_cancel.explain': 'The customer gets a full refund of {amount}. The card processing fee is charged to you.',
  'maker_cancel.return_to_stock': 'Put the item back in stock', 'maker_cancel.waste': 'The item cannot be sold',
  'maker_cancel.confirm': 'Yes, cancel and refund', 'maker_cancel.keep': 'Keep the order',
} as const;

export type MessageKey = keyof typeof en;
```

`packages/i18n/src/ar.ts`:
```ts
import type { MessageKey } from './en';

/** Draft Arabic. A bilingual reviewer must approve transactional, legal and safety strings before live use (README D13). */
export const AR_REVIEW_STATUS = 'draft_pending_bilingual_review' as const;

export const ar: Record<MessageKey, string> = {
  'app.sandbox_banner': 'بيئة تجريبية: بيانات ومدفوعات اختبارية فقط',
  'app.build': 'إصدار الخادم {build} · {market}',
  'persona.title': 'اختر شخصية تجريبية',
  'nav.discover': 'اكتشف', 'nav.orders': 'طلباتي', 'nav.queue': 'الطلبات الواردة', 'nav.statement': 'الأرباح', 'nav.ops': 'العمليات', 'nav.language': 'English',
  'discover.title': 'حلويات بالقرب منك', 'discover.search': 'ابحث عن حلوى',
  'discover.empty': 'لا توجد نتائج الآن. جرّب حلوى أخرى أو عُد لاحقًا.',
  'discover.paused': 'الطلب متوقف مؤقتًا في هذه المنطقة. يمكنك التصفح.',
  'listing.sold_out': 'نفدت الكمية', 'listing.available': 'متوفر {count}', 'listing.ingredients': 'المكوّنات',
  'listing.allergens_declared': 'يحتوي على (حسب إفادة الصانع)', 'listing.cross_contact': 'قد يحتوي على (تلامس محتمل)',
  'listing.no_allergens_declared': 'لم يُفِد الصانع بوجود مسببات حساسية. اسأل الصانع إن لم تكن متأكدًا.',
  'listing.pickup_only': 'استلام', 'listing.order': 'اطلب للاستلام',
  'checkout.title': 'راجع وأرسل', 'checkout.products': 'المنتجات', 'checkout.service_fee': 'رسوم الخدمة (6%)', 'checkout.total': 'الإجمالي',
  'checkout.terms': 'الإلغاء مجاني حتى يؤكد الصانع. تُخصم القيمة كاملة من بطاقتك فقط بعد قبول الصانع.',
  'checkout.submit': 'أرسل الطلب', 'checkout.pay_test_card': 'بطاقة اختبار ناجحة', 'checkout.pay_test_declined': 'بطاقة اختبار مرفوضة',
  'order.title.submitted': 'تم إرسال الطلب', 'order.detail.free_cancel_buffer': 'يمكنك الإلغاء مجانًا. يرى الصانع طلبك عند انتهاء هذا المؤقت.',
  'order.title.waiting_for_maker': 'بانتظار الصانع', 'order.detail.free_cancel_until_confirmed': 'الإلغاء مجاني حتى يؤكد الصانع.',
  'order.title.new_request': 'طلب جديد', 'order.detail.reply_by': 'اقبل أو ارفض قبل الموعد النهائي.',
  'order.title.payment_processing': 'جارٍ الدفع', 'order.detail.payment_processing': 'قبل الصانع الطلب. نقوم بخصم المبلغ من بطاقتك.',
  'order.title.payment_verifying': 'جارٍ التحقق من الدفع', 'order.detail.payment_verifying': 'نتأكد من النتيجة مع مزوّد الدفع. لن يُخصم المبلغ مرتين.',
  'order.title.payment_failed': 'فشل الدفع', 'order.detail.retry_window': 'نحتفظ بطلبك بينما تعيد المحاولة.',
  'order.title.payment_failed_customer': 'فشل دفع العميل', 'order.detail.waiting_customer_retry': 'يمكن للعميل إعادة المحاولة حتى انتهاء المؤقت.',
  'order.title.cancel_requested': 'طُلب الإلغاء', 'order.detail.cancel_requested': 'نعالج عملية الدفع. سيُسترد أي مبلغ مخصوم بالكامل.',
  'order.title.confirmed': 'تم التأكيد', 'order.detail.show_code_at_pickup': 'أظهر هذا الرمز للصانع عند الاستلام.',
  'order.title.confirmed_maker': 'تم التأكيد: جاهز للاستلام', 'order.detail.enter_code': 'أدخل رمز العميل عند التسليم.',
  'order.title.completed': 'تم الاستلام', 'order.detail.completed': 'شكرًا لك. الإيصال أدناه.',
  'order.title.canceled': 'أُلغي الطلب', 'order.title.declined': 'رفض الصانع الطلب', 'order.detail.declined': 'لم يُخصم أي مبلغ.',
  'order.title.expired': 'لم يرد الصانع', 'order.detail.expired': 'لم يُخصم أي مبلغ.',
  'order.cancel_reason.customer_free_cancel': 'ألغيت الطلب. لم يُخصم أي مبلغ.',
  'order.cancel_reason.payment_failed': 'فشل الدفع. ابدأ طلبًا جديدًا للمحاولة مرة أخرى.',
  'order.cancel_reason.payment_retry_expired': 'انتهى وقت إعادة المحاولة. ابدأ طلبًا جديدًا.',
  'order.cancel_reason.maker_canceled': 'ألغى الصانع الطلب. ستسترد المبلغ كاملًا.',
  'order.cancel_reason.capacity_unavailable': 'لم يعد المنتج متوفرًا. يُسترد أي مبلغ مخصوم بالكامل.',
  'order.cancel_reason.unknown': 'أُلغي هذا الطلب.',
  'countdown.free_cancel_buffer': 'يرى الصانع الطلب خلال', 'countdown.maker_reply': 'يرد الصانع خلال', 'countdown.retry_payment': 'أعد الدفع خلال',
  'countdown.ends_at': 'حتى {time}',
  'action.cancel': 'إلغاء الطلب', 'action.retry_payment': 'إعادة الدفع', 'action.show_handoff_code': 'إظهار رمز الاستلام', 'action.confirm_handoff': 'تأكيد التسليم',
  'action.accept': 'قبول', 'action.decline': 'رفض', 'action.enter_handoff_code': 'إدخال رمز الاستلام', 'action.maker_cancel': 'إلغاء هذا الطلب',
  'handoff.code_label': 'رمز الاستلام', 'handoff.enter_code': 'رمز العميل', 'handoff.submit': 'إتمام الاستلام', 'handoff.pending_other': 'بانتظار تأكيد الطرف الآخر.',
  'handoff.attempts_left': 'المحاولات المتبقية: {count}',
  'receipt.title': 'الإيصال', 'receipt.refunds': 'المبالغ المستردة',
  'refund.status.settled': 'تم الاسترداد', 'refund.status.processing': 'الاسترداد قيد التنفيذ', 'refund.status.due': 'الاسترداد في الانتظار', 'refund.status.failed': 'الاسترداد يحتاج إلى متابعة',
  'statement.title': 'الأرباح', 'statement.pending': 'بانتظار الاستلام', 'statement.earned': 'مستحق', 'statement.adjustments': 'التعديلات',
  'statement.earning_reason.awaiting_handoff': 'بانتظار الاستلام', 'statement.earning_reason.verified_handoff': 'تم التحقق من الاستلام', 'statement.earning_reason.order_reversed': 'أُلغي الطلب',
  'statement.commission': 'العمولة', 'statement.you_receive': 'صافي مستحقاتك', 'statement.eligible_on': 'متاح للصرف {time}',
  'ops.pause': 'إيقاف الطلبات الجديدة', 'ops.resume': 'استئناف الطلبات الجديدة', 'ops.reason': 'السبب', 'ops.review_inbox': 'مراجعة المدفوعات', 'ops.reconcile': 'تشغيل المطابقة',
  'errors.market_paused': 'الطلب متوقف مؤقتًا في هذه المنطقة الآن.', 'errors.price_changed': 'تغيّر السعر. راجع الإجمالي الجديد.',
  'errors.insufficient_stock': 'سبقك شخص آخر إلى آخر قطعة.', 'errors.listing_version_changed': 'حدّث الصانع هذا المنتج. راجع التفاصيل الجديدة.',
  'errors.retry_window_expired': 'انتهى وقت إعادة المحاولة.', 'errors.invalid_code': 'الرمز غير صحيح.', 'errors.code_locked': 'محاولات كثيرة. حاول لاحقًا.',
  'errors.stale_version': 'تغيّر هذا الطلب. قمنا بتحديثه.', 'errors.checkout_rejected': 'تعذّر إرسال هذا الطلب.',
  'errors.payment_method_required': 'أضف وسيلة دفع أولًا.', 'errors.network_error': 'مشكلة في الاتصال. تحقق من اتصالك وحاول مجددًا.',
  'errors.internal_error': 'حدث خطأ من جهتنا.', 'errors.unauthenticated': 'يرجى تسجيل الدخول مجددًا.', 'errors.attempt_in_progress': 'هناك عملية دفع قيد المعالجة بالفعل.',
  'errors.no_payment_action': 'لا يوجد ما يلزم تأكيده الآن.',
  'errors.offer_changed': 'تغيّر السعر. راجع الإجمالي الجديد.', 'errors.offer_expired': 'لم يعد هذا السعر محجوزًا. راجع الإجمالي الحالي.',
  'errors.intent_body_changed': 'أُرسل هذا الطلب من قبل بسلة مختلفة.', 'errors.offer_used': 'استُخدم هذا السعر من قبل. راجع السلة مرة أخرى.',
  'errors.listing_unavailable': 'هذا المنتج غير متاح الآن.', 'errors.maker_unavailable': 'هذا الصانع لا يستقبل طلبات الآن.',
  'basket.price_changed': 'تغيّر سعر {maker} من {was} إلى {now}.', 'basket.accept_new_price': 'قبول السعر الجديد',
  'checkout.checking': 'نتحقق من طلبك. يمكنك الانتظار هنا أو العودة لاحقًا.', 'ops.business_day': 'يوم العمل (بتوقيت السوق)',
  'basket.terms_changed': 'تغيّرت تفاصيل {maker}: {what}. راجعها قبل الموافقة.',
  'change.price': 'السعر', 'change.allergens': 'مسببات الحساسية', 'change.pickup': 'الاستلام', 'change.item_details': 'تفاصيل المنتج',
  'basket.review_changes': 'راجع ما تغيّر لدى {maker} قبل الموافقة:',
  'change.price_line': 'تغيّر سعر {item} من {was} إلى {now}.', 'change.allergens_added': 'يذكر {item} الآن: {list}.', 'change.allergens_removed': 'لم يعد {item} يذكر: {list}.',
  'change.cross_contact_added': 'قد يكون {item} قد لامس الآن: {list}.', 'change.cross_contact_removed': 'لم يعد {item} يذكر احتمال ملامسة: {list}.',
  'change.pickup_place': 'تغيّر مكان الاستلام من {was} إلى {now}.', 'change.item_details_line': 'تم تحديث وصف {item}.',
  'duplicate.unavailable': 'تعذّر علينا التحقق من وجود طلب سابق.', 'duplicate.try_again': 'حاول مرة أخرى', 'duplicate.send_anyway': 'أرسل على أي حال',
  'result.already_sent': 'أُرسل هذا الطلب بالفعل من علامة تبويب أو جهاز آخر. هذا ما حدث له.',
  'orders.checkout_mixed': 'لم يُسجَّل بعض الصانعين', 'orders.maker_placed': 'سُجّل', 'orders.maker_not_placed': 'لم يُسجَّل', 'orders.maker_pending': 'قيد التسجيل', 'orders.load_more': 'عرض عمليات الشراء الأقدم',
  'result.processing': 'ما زال بعض الصانعين قيد التسجيل. تتحدث هذه الصفحة تلقائيًا.',
  'orders.checkouts': 'عمليات الشراء الأخيرة', 'orders.checkout_processing': 'قيد التسجيل', 'orders.checkout_rejected': 'لم يُسجَّل', 'orders.view_checkout': 'عرض',
  'ops.money_trail': 'مسار المال', 'errors.terms_changed': 'تغيّرت الشروط. راجعها وقرّر من جديد.', 'errors.exceeds_refundable': 'هذا أكثر مما تبقى للاسترداد في هذا الطلب.',
  'order.title.payment_action_required': 'أكّد مع البنك', 'order.detail.payment_action_required': 'طلب البنك تأكيد هذه الدفعة. لم يُخصم أي مبلغ بعد.',
  'order.title.payment_action_customer': 'بانتظار تحقق بنك العميل', 'countdown.payment_action': 'أكّد خلال',
  'action.complete_payment_action': 'التأكيد مع البنك', 'payment.choose_card': 'اختر بطاقة لإعادة المحاولة',
  'payment.approve_test_verification': 'الموافقة على تحقق البنك التجريبي', 'payment.reject_test_verification': 'رفض تحقق البنك التجريبي',
  'charge.not_yet': 'لم يُخصم بعد', 'charge.charged': 'تم خصم {amount}', 'charge.refunded': 'تم استرداد {amount}', 'charge.none': 'لم يُخصم أي مبلغ',
  'nav.basket': 'السلة', 'basket.title': 'السلة', 'basket.add': 'أضف إلى السلة', 'basket.added': 'أُضيف إلى السلة', 'basket.empty': 'سلتك فارغة.',
  'basket.remove': 'إزالة', 'basket.maker_total': 'الإجمالي لدى {maker}',
  'basket.separate_orders': 'لكل صانع طلب منفصل. يُقبل كل طلب ويُخصم ويُسترد بشكل مستقل.',
  'result.title': 'طلباتك', 'result.rejected': 'لم يُرسل', 'result.earlier_request': 'أكملنا طلبك السابق أولًا. ما زالت سلتك كما هي.',
  'result.total_charged': 'إجمالي المبلغ المخصوم: {amount}',
  'duplicate.title': 'لقد أرسلت هذا الطلب بالفعل الساعة {time}.', 'duplicate.view': 'عرض الطلب', 'duplicate.send_new': 'إرسال طلب جديد',
  'maker_cancel.title': 'إلغاء هذا الطلب قبل الاستلام؟',
  'maker_cancel.explain': 'يسترد العميل المبلغ كاملًا ({amount}). تُخصم رسوم معالجة البطاقة من رصيدك.',
  'maker_cancel.return_to_stock': 'إعادة المنتج إلى المخزون', 'maker_cancel.waste': 'لا يمكن بيع المنتج',
  'maker_cancel.confirm': 'نعم، ألغِ الطلب واسترد المبلغ', 'maker_cancel.keep': 'الإبقاء على الطلب',
};
```

`packages/i18n/src/translate.ts`:
```ts
import { ar } from './ar';
import { en } from './en';

export type Locale = 'en' | 'ar';
const catalogs: Record<Locale, Record<string, string>> = { en, ar };

export function direction(locale: Locale): 'ltr' | 'rtl' {
  return locale === 'ar' ? 'rtl' : 'ltr';
}

export function createTranslator(locale: Locale, opts: { onMissing?: (locale: Locale, key: string) => void } = {}) {
  return (key: string, vars: Record<string, string | number> = {}): string => {
    let text = catalogs[locale][key];
    if (text === undefined) {
      opts.onMissing?.(locale, key);
      text = en[key as keyof typeof en] ?? key;
    }
    return text.replace(/\{(\w+)\}/g, (_, name: string) => String(vars[name] ?? `{${name}}`));
  };
}
```

`packages/i18n/src/format.ts`:
```ts
import type { Locale } from './translate';

const FSI = '\u2068';
const PDI = '\u2069';

/** Keeps codes, prices and references readable inside right-to-left text. */
export function isolate(text: string): string {
  return `${FSI}${text}${PDI}`;
}

export function formatMoney(locale: Locale, minor: number, currency: string, exponent: number): string {
  return new Intl.NumberFormat(locale, { style: 'currency', currency, minimumFractionDigits: exponent, maximumFractionDigits: exponent })
    .format(minor / 10 ** exponent);
}

/** Absolute time shown beside every countdown, in the market's timezone. */
export function formatInstant(locale: Locale, iso: string, timeZone: string): string {
  return new Intl.DateTimeFormat(locale, { hour: 'numeric', minute: '2-digit', timeZone }).format(new Date(iso));
}

/** Arabic-Indic (٠–٩) and Eastern Arabic-Indic (۰–۹) digits become 0–9, keeping leading zeros. Used for pickup codes. */
export function normalizeDigits(text: string): string {
  return text.replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660)).replace(/[\u06f0-\u06f9]/g, (d) => String(d.charCodeAt(0) - 0x06f0));
}

/** Today's (or any instant's) calendar date in the market's zone, as YYYY-MM-DD. Never the device's zone (A12). */
export function localDateOf(instant: Date, timeZone: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(instant);
}
```

`packages/i18n/src/index.ts`:
```ts
export * from './en';
export * from './ar';
export * from './translate';
export * from './format';
```

- [ ] **Step 3: Run tests to verify they pass**

Run: `npm test -w @sah/i18n`
Expected: PASS, 8 tests.

- [ ] **Step 4: Commit**

```bash
git add -A
git commit -m "feat(i18n): EN/AR catalogs with completeness checks, money/time formatting and bidi isolation"
```

---

### Task 3: Shared order presenter, countdown math, charge labels and basket

**Files:**
- Create: `packages/contracts/src/present.ts`, `packages/contracts/src/basket.ts`; Modify: `packages/contracts/src/index.ts`, `packages/contracts/package.json`
- Test: `packages/contracts/test/present.test.ts`, `packages/contracts/test/basket.test.ts`

**Interfaces:**
- Consumes: `Order`, `NextAction` (Task 1). Message keys from Task 2.
- Produces: `type Tone = 'waiting' | 'action' | 'success' | 'problem'`, `interface OrderPresentation { titleKey; detailKey; tone; countdown: { untilIso; labelKey } | null; actions: NextAction[]; announceKey }`, `presentOrder(order, viewer)`, `remainingMs(untilIso, serverNowIso, fetchedAtMs, deviceNowMs)`, `formatRemaining(ms) → 'm:ss'`, `chargeStatus(order) → { key; amountMinor }`.
- Produces (basket.ts): `Basket`, `BasketLine`, `MakerGroup`, `addToBasket`, `removeFromBasket`, `groupByMaker`, `basketToPreview(basket, marketId) → PreviewRequest`, `offersToCheckout(offers, marketId, clientIntentId, paymentMethodRef?) → CheckoutRequest`, `priceDifferences(groups, offers) → {makerId, wasMinor, nowMinor, changes: TermChange[]}[]`, `describeChanges(t, changes, money) → string[]` (R2: one sentence per change, with values), `DISPLAY_SERVICE_FEE_BPS`.
- Produces (checkout-flow.ts, R2): `prepareCheckout(client, store, { personId, draft, groups, previewRequest, accepted?, skipDuplicateCheck? }) → CheckoutStep` (`unavailable` | `review_changes` | `duplicate` | `duplicate_check_unavailable` | `send`).

- [ ] **Step 1: Write the failing test**

`packages/contracts/test/present.test.ts`:
```ts
import { describe, expect, it } from 'vitest';
import { chargeStatus, formatRemaining, presentOrder, remainingMs, totalChargedMinor, type Order } from '../src';

const base: Order = {
  id: 'o1', sessionId: 's1', status: 'held', paymentStatus: 'none', cancellationRequested: false, cancelReason: null,
  maker: { id: 'm1', publicName: 'Maker A', locality: 'Perry Hall, MD' }, method: 'pickup', currency: 'USD', items: [],
  totals: { netProductMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 0, taxMinor: 0, totalMinor: 2120 },
  deadlines: { bufferEndsAt: '2026-12-07T15:05:00.000Z', responseDeadlineAt: null, retryDeadlineAt: null },
  payment: { attempts: [], refunds: [] }, pickup: null, version: 1, createdAt: '2026-12-07T15:00:00.000Z', confirmedAt: null, completedAt: null,
  nextActions: ['cancel'], serverNow: '2026-12-07T15:00:00.000Z',
};

describe('presentOrder', () => {
  it('shows the free-cancel buffer countdown to the customer', () => {
    expect(presentOrder(base, 'customer')).toEqual({
      titleKey: 'order.title.submitted', detailKey: 'order.detail.free_cancel_buffer', tone: 'waiting',
      countdown: { untilIso: '2026-12-07T15:05:00.000Z', labelKey: 'countdown.free_cancel_buffer' }, actions: ['cancel'], announceKey: 'order.title.submitted',
    });
  });

  it('distinguishes verifying, failed-with-retry and cancellation-requested payment states', () => {
    expect(presentOrder({ ...base, status: 'accepted', paymentStatus: 'unknown', nextActions: ['cancel'] }, 'customer').titleKey).toBe('order.title.payment_verifying');
    const failed = presentOrder({ ...base, status: 'accepted', paymentStatus: 'definite_failure', deadlines: { ...base.deadlines, retryDeadlineAt: '2026-12-07T15:10:00.000Z' }, nextActions: ['cancel', 'retry_payment'] }, 'customer');
    expect(failed).toMatchObject({ titleKey: 'order.title.payment_failed', tone: 'action', countdown: { labelKey: 'countdown.retry_payment', untilIso: '2026-12-07T15:10:00.000Z' } });
    expect(presentOrder({ ...base, status: 'accepted', paymentStatus: 'processing', cancellationRequested: true, nextActions: [] }, 'customer').titleKey).toBe('order.title.cancel_requested');
  });

  it('gives the maker an action-toned request with the reply deadline', () => {
    const p = presentOrder({ ...base, status: 'maker_pending', deadlines: { ...base.deadlines, responseDeadlineAt: '2026-12-07T15:35:00.000Z' }, nextActions: ['accept', 'decline'] }, 'maker');
    expect(p).toMatchObject({ titleKey: 'order.title.new_request', tone: 'action', countdown: { untilIso: '2026-12-07T15:35:00.000Z' } });
  });

  it('explains a cancellation by its reason', () => {
    expect(presentOrder({ ...base, status: 'canceled', cancelReason: 'maker_canceled', nextActions: [] }, 'customer').detailKey).toBe('order.cancel_reason.maker_canceled');
  });

  it('asks the customer to confirm with the bank, with the window countdown', () => {
    const p = presentOrder({ ...base, status: 'accepted', paymentStatus: 'action_required', deadlines: { ...base.deadlines, retryDeadlineAt: '2026-12-07T15:10:00.000Z' }, nextActions: ['cancel', 'complete_payment_action'] }, 'customer');
    expect(p).toMatchObject({ titleKey: 'order.title.payment_action_required', tone: 'action', countdown: { labelKey: 'countdown.payment_action' }, actions: ['cancel', 'complete_payment_action'] });
  });
});

describe('chargeStatus', () => {
  it('says "not charged yet" before acceptance, "charged" once paid, and "not charged" when closed unpaid', () => {
    expect(chargeStatus(base)).toEqual({ key: 'charge.not_yet', amountMinor: null });
    expect(chargeStatus({ ...base, status: 'confirmed', payment: { attempts: [{ attemptNo: 1, status: 'succeeded', failureCode: null, providerRef: 'pi', amountMinor: 2120 }], refunds: [] } }))
      .toEqual({ key: 'charge.charged', amountMinor: 2120 });
    expect(chargeStatus({ ...base, status: 'declined' })).toEqual({ key: 'charge.none', amountMinor: null });
  });

  it('totals only what was charged when one maker accepts and the other declines', () => {
    const paid = { ...base, status: 'confirmed' as const, payment: { attempts: [{ attemptNo: 1, status: 'succeeded', failureCode: null, providerRef: 'pi', amountMinor: 2120 }], refunds: [] } };
    expect(totalChargedMinor([paid, { ...base, id: 'o2', status: 'declined', totals: { ...base.totals, totalMinor: 1590 } }])).toBe(2120);
  });
});

describe('countdown math', () => {
  it('counts from server time, not the device clock', () => {
    // Device clock is 2 hours off; server said 15:04:00 when we fetched at device time T.
    const fetchedAt = Date.parse('2026-12-07T17:00:00.000Z');
    const ms = remainingMs('2026-12-07T15:05:00.000Z', '2026-12-07T15:04:00.000Z', fetchedAt, fetchedAt + 1_000);
    expect(ms).toBe(59_000);
    expect(formatRemaining(ms)).toBe('0:59');
    expect(remainingMs('2026-12-07T15:05:00.000Z', '2026-12-07T15:06:00.000Z', fetchedAt, fetchedAt)).toBe(0);
  });
});
```

Run: `npm test -w @sah/contracts` → Expected: FAIL, `presentOrder` not exported.

- [ ] **Step 2: Implement the presenter**

`packages/contracts/src/present.ts`:
```ts
import type { NextAction, Order } from './schemas';

export type Tone = 'waiting' | 'action' | 'success' | 'problem';
export interface OrderPresentation {
  titleKey: string;
  detailKey: string;
  tone: Tone;
  countdown: { untilIso: string; labelKey: string } | null;
  actions: NextAction[];
  /** Announced once to assistive technology when it changes, never per second. */
  announceKey: string;
}

export function presentOrder(order: Order, viewer: 'customer' | 'maker'): OrderPresentation {
  const p = (titleKey: string, detailKey: string, tone: Tone, countdown: OrderPresentation['countdown'] = null): OrderPresentation =>
    ({ titleKey, detailKey, tone, countdown, actions: order.nextActions, announceKey: titleKey });
  const d = order.deadlines;
  if (order.status === 'accepted' && order.cancellationRequested) return p('order.title.cancel_requested', 'order.detail.cancel_requested', 'waiting');
  switch (order.status) {
    case 'held':
      return p('order.title.submitted', 'order.detail.free_cancel_buffer', 'waiting', { untilIso: d.bufferEndsAt, labelKey: 'countdown.free_cancel_buffer' });
    case 'maker_pending': {
      const countdown = d.responseDeadlineAt ? { untilIso: d.responseDeadlineAt, labelKey: 'countdown.maker_reply' } : null;
      return viewer === 'maker'
        ? p('order.title.new_request', 'order.detail.reply_by', 'action', countdown)
        : p('order.title.waiting_for_maker', 'order.detail.free_cancel_until_confirmed', 'waiting', countdown);
    }
    case 'accepted': {
      if (order.paymentStatus === 'definite_failure') {
        const countdown = d.retryDeadlineAt ? { untilIso: d.retryDeadlineAt, labelKey: 'countdown.retry_payment' } : null;
        return viewer === 'customer'
          ? p('order.title.payment_failed', 'order.detail.retry_window', 'action', countdown)
          : p('order.title.payment_failed_customer', 'order.detail.waiting_customer_retry', 'waiting', countdown);
      }
      if (order.paymentStatus === 'action_required') {
        const countdown = d.retryDeadlineAt ? { untilIso: d.retryDeadlineAt, labelKey: 'countdown.payment_action' } : null;
        return viewer === 'customer'
          ? p('order.title.payment_action_required', 'order.detail.payment_action_required', 'action', countdown)
          : p('order.title.payment_action_customer', 'order.detail.waiting_customer_retry', 'waiting', countdown);
      }
      if (order.paymentStatus === 'unknown') return p('order.title.payment_verifying', 'order.detail.payment_verifying', 'waiting');
      return p('order.title.payment_processing', 'order.detail.payment_processing', 'waiting');
    }
    case 'confirmed':
      return viewer === 'customer'
        ? p('order.title.confirmed', 'order.detail.show_code_at_pickup', 'success')
        : p('order.title.confirmed_maker', 'order.detail.enter_code', 'action');
    case 'completed':
      return p('order.title.completed', 'order.detail.completed', 'success');
    case 'canceled':
      return p('order.title.canceled', `order.cancel_reason.${order.cancelReason ?? 'unknown'}`, 'problem');
    case 'declined':
      return p('order.title.declined', 'order.detail.declined', 'problem');
    case 'expired':
      return p('order.title.expired', 'order.detail.expired', 'problem');
  }
}

/** Remaining time measured on the server's clock: serverNow at fetch + device time elapsed since fetch. */
export function remainingMs(untilIso: string, serverNowIso: string, fetchedAtMs: number, deviceNowMs: number): number {
  const serverNowMs = Date.parse(serverNowIso) + (deviceNowMs - fetchedAtMs);
  return Math.max(0, Date.parse(untilIso) - serverNowMs);
}

export function formatRemaining(ms: number): string {
  const s = Math.ceil(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** What this one seller order has actually cost the customer. Nothing is charged before that maker accepts. */
export function chargeStatus(order: Order): { key: 'charge.not_yet' | 'charge.charged' | 'charge.refunded' | 'charge.none'; amountMinor: number | null } {
  const charged = order.payment.attempts.some((a) => a.status === 'succeeded');
  const refundedMinor = order.payment.refunds.filter((r) => r.status === 'settled').reduce((s, r) => s + r.amountMinor, 0);
  if (charged && refundedMinor >= order.totals.totalMinor) return { key: 'charge.refunded', amountMinor: refundedMinor };
  if (charged) return { key: 'charge.charged', amountMinor: order.totals.totalMinor - refundedMinor };
  if (order.status === 'canceled' || order.status === 'declined' || order.status === 'expired') return { key: 'charge.none', amountMinor: null };
  return { key: 'charge.not_yet', amountMinor: null };
}

/** What the whole basket has actually cost: only accepted and paid makers count, less settled refunds (p.8). */
export function totalChargedMinor(orders: Order[]): number {
  return orders.reduce((sum, o) => {
    const c = chargeStatus(o);
    return c.key === 'charge.charged' ? sum + (c.amountMinor ?? 0) : sum;
  }, 0);
}
```

`packages/contracts/src/basket.ts`:
```ts
import { priceSellerOrder } from '@sah/domain';
import type { CheckoutRequest, PreviewRequest } from './client';
import type { Offer, PublicListing, TermChange } from './schemas';

/** Display only. The server's preview is the price the buyer accepts; any difference is shown before sending (p.24, A07). */
export const DISPLAY_SERVICE_FEE_BPS = 600;
const MAX_QUANTITY = 20;

export interface BasketLine { listingId: string; versionId: string; makerId: string; makerName: string; title: string; unitPriceMinor: number; currency: string; quantity: number }
export type Basket = BasketLine[];
export interface MakerGroup { makerId: string; makerName: string; lines: BasketLine[]; netProductMinor: number; serviceFeeMinor: number; totalMinor: number }

export function addToBasket(basket: Basket, l: PublicListing, quantity = 1): Basket {
  const existing = basket.find((b) => b.listingId === l.listingId);
  if (existing) return basket.map((b) => (b === existing ? { ...b, versionId: l.versionId, quantity: Math.min(MAX_QUANTITY, b.quantity + quantity) } : b));
  return [...basket, { listingId: l.listingId, versionId: l.versionId, makerId: l.maker.id, makerName: l.maker.publicName, title: l.title, unitPriceMinor: l.priceMinor, currency: l.currency, quantity }];
}

export function removeFromBasket(basket: Basket, listingId: string): Basket {
  return basket.filter((b) => b.listingId !== listingId);
}

/** One group per maker: each becomes its own seller order with its own acceptance, charge and refund (p.8). */
export function groupByMaker(basket: Basket): MakerGroup[] {
  const makers = [...new Set(basket.map((b) => b.makerId))];
  return makers.map((makerId) => {
    const lines = basket.filter((b) => b.makerId === makerId);
    const priced = priceSellerOrder({
      lines: lines.map((l) => ({ lineId: l.listingId, unitPriceMinor: l.unitPriceMinor, quantity: l.quantity })),
      orderDiscountMinor: 0, serviceFeeBps: DISPLAY_SERVICE_FEE_BPS, commissionBps: 0, deliveryMinor: 0, taxMinor: 0,
    });
    return { makerId, makerName: lines[0].makerName, lines, netProductMinor: priced.netProductMinor, serviceFeeMinor: priced.serviceFeeMinor, totalMinor: priced.totalMinor };
  });
}

/** What to ask the server to price. Sends no amounts at all. */
export function basketToPreview(basket: Basket, marketId: string): PreviewRequest {
  return { marketId, sellers: groupByMaker(basket).map((g) => ({ makerId: g.makerId, lines: g.lines.map((l) => ({ listingVersionId: l.versionId, quantity: l.quantity })) })) };
}

/** The accepted offers as one buyer intent. The caller saves the result before sending it (A01). */
export function offersToCheckout(offers: Pick<Offer, 'offerId' | 'digest'>[], marketId: string, clientIntentId: string, paymentMethodRef?: string): CheckoutRequest {
  return { marketId, clientIntentId, paymentMethodRef, offers: offers.map((o) => ({ offerId: o.offerId, digest: o.digest })) };
}

export interface PriceDifference { makerId: string; wasMinor: number; nowMinor: number; changes: TermChange[] }

/**
 * Makers whose server terms differ from what the basket showed: a different total, or changes the server reports with
 * their values (price, allergens, pickup, item details), even at the same total. The buyer accepts those before
 * anything is sent (A07, R2).
 */
export function priceDifferences(groups: MakerGroup[], offers: (Pick<Offer, 'makerId' | 'totalMinor'> & { changes?: TermChange[] })[]): PriceDifference[] {
  return offers.flatMap((o) => {
    const g = groups.find((x) => x.makerId === o.makerId);
    if (!g) return [];
    const changes = o.changes ?? [];
    return g.totalMinor !== o.totalMinor || changes.length ? [{ makerId: o.makerId, wasMinor: g.totalMinor, nowMinor: o.totalMinor, changes }] : [];
  });
}

export type Translate = (key: string, vars?: Record<string, string | number>) => string;

/** R2: one plain sentence per change, with the actual values, for both clients ("Brownie tray now lists: peanut."). */
export function describeChanges(t: Translate, changes: TermChange[], money: (minor: number) => string): string[] {
  return changes.flatMap((c): string[] => {
    switch (c.kind) {
      case 'price': return [t('change.price_line', { item: c.title, was: money(c.beforeMinor), now: money(c.afterMinor) })];
      case 'allergens': return [
        ...(c.added.length ? [t('change.allergens_added', { item: c.title, list: c.added.join(', ') })] : []),
        ...(c.removed.length ? [t('change.allergens_removed', { item: c.title, list: c.removed.join(', ') })] : []),
        ...(c.crossContactAdded.length ? [t('change.cross_contact_added', { item: c.title, list: c.crossContactAdded.join(', ') })] : []),
        ...(c.crossContactRemoved.length ? [t('change.cross_contact_removed', { item: c.title, list: c.crossContactRemoved.join(', ') })] : []),
      ];
      case 'pickup': return [t('change.pickup_place', { was: c.before.locality, now: c.after.locality })];
      case 'item_details': return [t('change.item_details_line', { item: c.title })];
    }
  });
}
```

`@sah/domain` is already a dependency of `packages/contracts` (Task 1). Append to `packages/contracts/src/index.ts`: `export * from './basket';`

`packages/contracts/test/basket.test.ts`:
```ts
import { describe, expect, it } from 'vitest';
import { addToBasket, basketToPreview, describeChanges, groupByMaker, offersToCheckout, priceDifferences, removeFromBasket, type PublicListing } from '../src';

const listing = (id: string, makerId: string, price: number): PublicListing => ({
  listingId: id, versionId: `${id}-v1`, title: id, description: '', priceMinor: price, currency: 'USD', portion: '', ingredients: [], allergensDeclared: [], crossContact: [],
  storage: '', methods: ['pickup'], orderTypes: ['ready'], available: 5, maker: { id: makerId, publicName: `Maker ${makerId}`, locality: '' },
});

describe('basket', () => {
  it('groups lines by maker into separate seller orders with their own totals', () => {
    let b = addToBasket([], listing('brownies', 'A', 2000));
    b = addToBasket(b, listing('ghorayeba', 'B', 1500));
    b = addToBasket(b, listing('brownies', 'A', 2000));
    expect(groupByMaker(b).map((g) => [g.makerId, g.totalMinor])).toEqual([['A', 4240], ['B', 1590]]);
    expect(basketToPreview(b, 'm1')).toEqual({ marketId: 'm1', sellers: [
      { makerId: 'A', lines: [{ listingVersionId: 'brownies-v1', quantity: 2 }] },
      { makerId: 'B', lines: [{ listingVersionId: 'ghorayeba-v1', quantity: 1 }] },
    ] });
    expect(groupByMaker(removeFromBasket(b, 'ghorayeba')).map((g) => g.makerId)).toEqual(['A']);
  });

  it('flags a maker whose server price differs, and builds the accepted offers into one intent', () => {
    const groups = groupByMaker(addToBasket(addToBasket([], listing('brownies', 'A', 2000)), listing('ghorayeba', 'B', 1500)));
    expect(priceDifferences(groups, [{ makerId: 'A', totalMinor: 2332 }, { makerId: 'B', totalMinor: 1590 }])).toEqual([{ makerId: 'A', wasMinor: 2120, nowMinor: 2332, changes: [] }]);
    const peanut = { kind: 'allergens' as const, listingId: 'brownies', title: 'Brownie tray', added: ['peanut'], removed: [], crossContactAdded: [], crossContactRemoved: [] };
    expect(priceDifferences(groups, [{ makerId: 'A', totalMinor: 2120, changes: [peanut] }])).toEqual([{ makerId: 'A', wasMinor: 2120, nowMinor: 2120, changes: [peanut] }]);
    expect(offersToCheckout([{ offerId: 'o1', digest: 'd1' }], 'm1', 'intent-1', 'pm_fake_visa'))
      .toEqual({ marketId: 'm1', clientIntentId: 'intent-1', paymentMethodRef: 'pm_fake_visa', offers: [{ offerId: 'o1', digest: 'd1' }] });
  });

  it('says each change with its values (R2)', () => {
    const t = (key: string, v: Record<string, string | number> = {}) => `${key} ${Object.entries(v).map(([k, x]) => `${k}=${x}`).join(' ')}`.trim();
    const money = (m: number) => `$${(m / 100).toFixed(2)}`;
    expect(describeChanges(t, [
      { kind: 'allergens', listingId: 'l1', title: 'Brownie tray', added: ['peanut'], removed: [], crossContactAdded: [], crossContactRemoved: [] },
      { kind: 'price', listingId: 'l1', title: 'Brownie tray', beforeMinor: 2000, afterMinor: 2200 },
      { kind: 'pickup', before: { method: 'pickup', locality: 'Perry Hall, MD' }, after: { method: 'pickup', locality: 'Nottingham, MD' } },
    ], money)).toEqual([
      'change.allergens_added item=Brownie tray list=peanut',
      'change.price_line item=Brownie tray was=$20.00 now=$22.00',
      'change.pickup_place was=Perry Hall, MD now=Nottingham, MD',
    ]);
  });
});
```

Append to `packages/contracts/src/index.ts`: `export * from './present';`

`packages/contracts/src/checkout-flow.ts`:
```ts
import { priceDifferences, type MakerGroup, type PriceDifference } from './basket';
import { checkRecentDuplicate, purchaseState, type PendingCheckoutStore } from './checkout-once';
import type { ApiClient, PreviewRequest } from './client';
import { purchaseIntentId, type PurchaseDraft } from './ids';
import type { CheckoutResult, Offer } from './schemas';

export type CheckoutStep =
  | { step: 'unavailable'; code: string }
  | { step: 'review_changes'; offers: Offer[]; differences: PriceDifference[] }
  | { step: 'duplicate'; earlier: CheckoutResult; offers: Offer[] }
  | { step: 'duplicate_check_unavailable'; offers: Offer[] }
  | { step: 'send'; offers: Offer[] };

/**
 * What the Submit button does before anything is sent, shared by mobile and web.
 * - A purchase already pending or sent under this draft is recovered under its own ID: no preview, no duplicate check,
 *   and no "Send anyway".
 * - Otherwise the server prices each maker (A07). Any difference stops for review, with its values.
 * - Then the duplicate check. A match asks "View it / Send a new request"; an unavailable check asks "Try again / Send anyway".
 */
export async function prepareCheckout(client: ApiClient, store: PendingCheckoutStore, input: {
  personId: string; draft: PurchaseDraft; groups: MakerGroup[]; previewRequest: PreviewRequest; accepted?: Offer[]; skipDuplicateCheck?: boolean;
}): Promise<CheckoutStep> {
  if ((await purchaseState(store, input.personId, input.draft)) !== 'new') return { step: 'send', offers: input.accepted ?? [] };
  let offers = input.accepted;
  if (!offers) {
    const quote = await client.preview(input.previewRequest);
    if (quote.unavailable[0]) return { step: 'unavailable', code: quote.unavailable[0].code };
    const differences = priceDifferences(input.groups, quote.offers);
    if (differences.length) return { step: 'review_changes', offers: quote.offers, differences };
    offers = quote.offers;
  }
  if (!input.skipDuplicateCheck) {
    const dup = await checkRecentDuplicate(client, offers, purchaseIntentId(input.personId, input.draft));
    if (dup.state === 'match') return { step: 'duplicate', earlier: dup.earlier, offers };
    if (dup.state === 'unavailable') return { step: 'duplicate_check_unavailable', offers };
  }
  return { step: 'send', offers };
}
```

`packages/contracts/test/checkout-flow.test.ts`:
```ts
import { describe, expect, it, vi } from 'vitest';
import { ApiError, memoryCheckoutStore, prepareCheckout, purchaseIntentId, type ApiClient } from '../src';
import { fixtureOffer, fixturePreview } from '../src/fixtures';

const draft = { draftId: '11111111-1111-4111-8111-111111111111', generation: 1 };
const person = 'buyer-1';
const intentId = purchaseIntentId(person, draft);
const offers = [{ offerId: 'offer-a', digest: 'digest-a-0000000000' }];
const groups = [{ makerId: 'a', makerName: 'A', lines: [], netProductMinor: 2000, serviceFeeMinor: 120, totalMinor: 2120 }];
const offerFixture = () => fixtureOffer();
const quote = fixturePreview();
const base = { personId: person, draft, groups, previewRequest: { marketId: 'm1', sellers: [] } };

describe('prepareCheckout (A07, DL-31, R2)', () => {
  it('turns a failed duplicate lookup into a visible choice, never a silent send', async () => {
    const recentIntents = vi.fn(async () => { throw new ApiError(0, 'network_error'); });
    const step = await prepareCheckout({ preview: vi.fn(async () => quote), recentIntents } as unknown as ApiClient, memoryCheckoutStore(), base);
    expect(step).toMatchObject({ step: 'duplicate_check_unavailable' }); // the screen offers Try again / Send anyway
  });

  it('recovers a pending purchase without a preview, a duplicate check or a "Send anyway" choice', async () => {
    const store = memoryCheckoutStore();
    await store.save({ key: 'k-1', body: { marketId: 'm1', clientIntentId: intentId, offers }, startedAt: '2026-12-07T15:00:00.000Z' });
    const preview = vi.fn();
    const recentIntents = vi.fn();
    expect(await prepareCheckout({ preview, recentIntents } as unknown as ApiClient, store, base)).toEqual({ step: 'send', offers: [] });
    expect(preview).not.toHaveBeenCalled();
    expect(recentIntents).not.toHaveBeenCalled();
  });

  it('stops for review when the server reports a change, with its values', async () => {
    const peanut = { kind: 'allergens' as const, listingId: 'l1', title: 'Brownie tray', added: ['peanut'], removed: [], crossContactAdded: [], crossContactRemoved: [] };
    const preview = vi.fn(async () => ({ ...quote, offers: [{ ...offerFixture(), changes: [peanut] }] }));
    const step = await prepareCheckout({ preview } as unknown as ApiClient, memoryCheckoutStore(), base);
    expect(step).toMatchObject({ step: 'review_changes', differences: [{ makerId: 'a', wasMinor: 2120, nowMinor: 2120, changes: [peanut] }] });
  });
});
```

Append to `packages/contracts/src/index.ts`: `export * from './checkout-flow';`

- [ ] **Step 3: Run tests to verify they pass**

Run: `npm test -w @sah/contracts`
Expected: PASS, 35 tests (client 3, checkout-once 18, checkout-flow 3, presenter 8, basket 3).

- [ ] **Step 4: Commit**

```bash
git add -A
git commit -m "feat(contracts): shared order presenter and server-anchored countdown"
```

---

### Task 4: Expo app shell — providers, persona sign-in, build and market banner (T01, T04)

**Files:**
- Create (generated): `apps/mobile/` via `create-expo-app`, then modify `apps/mobile/package.json`
- Create: `apps/mobile/jest.setup.ts`, `apps/mobile/src/api.tsx`, `apps/mobile/src/locale.tsx`, `apps/mobile/src/hooks.ts`, `apps/mobile/src/components/ErrorBanner.tsx`, `apps/mobile/src/components/SandboxBanner.tsx`, `apps/mobile/src/screens/PersonaPicker.tsx`, `apps/mobile/src/screens/Home.tsx`
- Create: `apps/mobile/app/_layout.tsx`, `apps/mobile/app/index.tsx`, `apps/mobile/app/home.tsx`
- Test: `apps/mobile/__tests__/helpers.tsx`, `apps/mobile/__tests__/shell.test.tsx`

**Interfaces:**
- Consumes: `createApiClient`, `ApiClient`, `ApiError`, `Market` (Task 1); `createTranslator`, `direction`, `Locale` (Task 2).
- Produces: `ApiProvider({ client?, initialSession?, initialMarket? })` and `useApi() → { client, session, setSession, market }`. `LocaleProvider({ initial? })` and `useLocale() → { locale, setLocale, t, dir }`. `usePolling(fn, intervalMs | null)`, `useAnnounce(message | null)`. Components `ErrorBanner({ error })`, `SandboxBanner()`. Constants `API_URL`, `PILOT_MARKET_ID`. Test helper `renderWithProviders(ui, { client, locale?, session?, market? })` and `fakeClient(overrides)`.

- [ ] **Step 1: Generate the app and wire it into the workspace**

```bash
npx create-expo-app@latest apps/mobile --template default --no-install
```
In `apps/mobile/package.json` set `"name": "@sah/mobile"` and add to `dependencies`: `"@sah/contracts": "*"`, `"@sah/i18n": "*"`, `"@sah/domain": "*"`. Then, from the repo root:
```bash
npm install
cd apps/mobile
npm run reset-project
npx expo install jest-expo jest @types/jest -- --save-dev
npm install -D @testing-library/react-native
```
Answer "no" to keeping the example (or delete `apps/mobile/app-example`). Record the generated Expo SDK and React versions in `docs/decision-log.md` as `DL-25 Client framework versions`.

Add to `apps/mobile/package.json`:
```json
"scripts": { "start": "expo start", "test": "jest", "typecheck": "tsc --noEmit" },
"jest": { "preset": "jest-expo", "setupFiles": ["./jest.setup.ts"] }
```
Check one React copy per app: `npm ls react`. If Expo and Next.js need different React majors, keep each app's `react` in its own `dependencies` so npm nests them. Never force one version across both.

- [ ] **Step 2: Write the failing shell test**

`apps/mobile/jest.setup.ts`:
```ts
jest.mock('expo-router', () => {
  const push = jest.fn();
  const replace = jest.fn();
  return { useRouter: () => ({ push, replace, back: jest.fn() }), useLocalSearchParams: () => ({}), Stack: () => null, Link: ({ children }: { children: unknown }) => children, __router: { push, replace } };
});
```

`apps/mobile/__tests__/helpers.tsx`:
```tsx
import { ApiError, type ApiClient, type Market } from '@sah/contracts';
import type { Locale } from '@sah/i18n';
import { render } from '@testing-library/react-native';
import type { ReactElement } from 'react';
import { ApiProvider } from '../src/api';
import { LocaleProvider } from '../src/locale';

export const MARKET: Market = { id: 'mk1', code: 'US-MD-PILOT', name: 'Maryland pilot (sandbox)', currency: 'USD', currencyExponent: 2, timezone: 'America/New_York', languages: ['en', 'ar'], checkoutEnabled: true };

export function fakeClient(overrides: Record<string, unknown> = {}): ApiClient {
  const base = {
    health: jest.fn(async () => ({ status: 'ok', build: 'local', environment: 'sandbox' })),
    market: jest.fn(async () => MARKET),
    personas: jest.fn(async () => ({ personas: [{ id: 'p1', displayName: 'Buyer One (sandbox)', preferredLanguage: 'en' }] })),
    signIn: jest.fn(async (personId: string) => ({ personId, token: 'tok' })),
    intents: jest.fn(async () => ({ intents: [], nextCursor: null, serverNow: '2026-12-07T15:00:00.000Z' })),
    recentIntents: jest.fn(async () => ({ matches: [], since: '2026-12-07T14:30:00.000Z', serverNow: '2026-12-07T15:00:00.000Z' })), // no earlier checkout unless a test says so
    intent: jest.fn(async () => { throw new ApiError(404, 'intent_not_found'); }), // a saved attempt never reached the server unless a test says so
    ops: {}, dev: {},
  };
  return { ...base, ...overrides } as unknown as ApiClient;
}

export function renderWithProviders(ui: ReactElement, opts: { client: ApiClient; locale?: Locale; session?: { personId: string; token: string; displayName: string } | null; market?: Market | null }) {
  return render(
    <ApiProvider client={opts.client} initialSession={opts.session ?? { personId: 'p1', token: 'tok', displayName: 'Buyer One (sandbox)' }} initialMarket={opts.market === undefined ? MARKET : opts.market}>
      <LocaleProvider initial={opts.locale ?? 'en'}>{ui}</LocaleProvider>
    </ApiProvider>,
  );
}
```

`apps/mobile/__tests__/shell.test.tsx`:
```tsx
import { fireEvent, screen, waitFor } from '@testing-library/react-native';
import { SandboxBanner } from '../src/components/SandboxBanner';
import { PersonaPicker } from '../src/screens/PersonaPicker';
import { fakeClient, renderWithProviders } from './helpers';

const router = jest.requireMock('expo-router').__router;

describe('mobile shell', () => {
  it('shows the sandbox label, API build and test market', async () => {
    renderWithProviders(<SandboxBanner />, { client: fakeClient() });
    expect(await screen.findByText('API build local · Maryland pilot (sandbox)')).toBeTruthy();
    expect(screen.getByText('Sandbox: test data and test payments only')).toBeTruthy();
  });

  it('signs in as a persona and goes home', async () => {
    const client = fakeClient();
    renderWithProviders(<PersonaPicker />, { client, session: null });
    fireEvent.press(await screen.findByRole('button', { name: 'Buyer One (sandbox)' }));
    await waitFor(() => expect(router.replace).toHaveBeenCalledWith('/home'));
    expect(client.signIn).toHaveBeenCalledWith('p1');
  });

  it('lays out right-to-left in Arabic', async () => {
    const { toJSON } = renderWithProviders(<SandboxBanner />, { client: fakeClient(), locale: 'ar' });
    await screen.findByText('بيئة تجريبية: بيانات ومدفوعات اختبارية فقط');
    expect(JSON.stringify(toJSON())).toContain('"direction":"rtl"');
  });
});
```

Run (from `apps/mobile`): `npm test` → Expected: FAIL, `../src/api` missing.

- [ ] **Step 3: Implement providers, hooks and shell components**

`apps/mobile/src/api.tsx`:
```tsx
import { createApiClient, type ApiClient, type Market } from '@sah/contracts';
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Platform } from 'react-native';

export const API_URL = process.env.EXPO_PUBLIC_API_URL ?? (Platform.OS === 'android' ? 'http://10.0.2.2:3000' : 'http://localhost:3000');
export const PILOT_MARKET_ID = '00000000-0000-4000-8000-000000000101';

export interface Session { personId: string; token: string; displayName: string }
interface ApiState { client: ApiClient; session: Session | null; setSession: (s: Session | null) => void; market: Market | null }
const ApiContext = createContext<ApiState | null>(null);

/** Sandbox session lives in memory only. Plan 07 replaces it with the production identity provider and secure storage. */
export function ApiProvider({ children, client: injected, initialSession = null, initialMarket = null }: {
  children: ReactNode; client?: ApiClient; initialSession?: Session | null; initialMarket?: Market | null;
}) {
  const [session, setSession] = useState<Session | null>(initialSession);
  const [market, setMarket] = useState<Market | null>(initialMarket);
  const tokenRef = useRef<string | null>(initialSession?.token ?? null);
  tokenRef.current = session?.token ?? null;
  const client = useMemo(() => injected ?? createApiClient({ baseUrl: API_URL, getToken: () => tokenRef.current }), [injected]);
  useEffect(() => {
    if (!initialMarket) client.market(PILOT_MARKET_ID).then(setMarket).catch(() => setMarket(null));
  }, [client, initialMarket]);
  return <ApiContext.Provider value={{ client, session, setSession, market }}>{children}</ApiContext.Provider>;
}

export function useApi(): ApiState {
  const value = useContext(ApiContext);
  if (!value) throw new Error('useApi outside ApiProvider');
  return value;
}
```

`apps/mobile/src/locale.tsx`:
```tsx
import { createTranslator, direction, type Locale } from '@sah/i18n';
import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';
import { View } from 'react-native';

interface LocaleState { locale: Locale; setLocale: (l: Locale) => void; t: ReturnType<typeof createTranslator>; dir: 'ltr' | 'rtl' }
const LocaleContext = createContext<LocaleState | null>(null);

/** Direction is applied as a layout style so switching language needs no app restart (logical start/end everywhere). */
export function LocaleProvider({ children, initial = 'en' }: { children: ReactNode; initial?: Locale }) {
  const [locale, setLocale] = useState<Locale>(initial);
  const value = useMemo<LocaleState>(() => ({
    locale, setLocale, dir: direction(locale),
    t: createTranslator(locale, { onMissing: (l, k) => console.warn(`[i18n] missing ${l}:${k}`) }),
  }), [locale]);
  return (
    <LocaleContext.Provider value={value}>
      <View style={{ flex: 1, direction: value.dir }}>{children}</View>
    </LocaleContext.Provider>
  );
}

export function useLocale(): LocaleState {
  const value = useContext(LocaleContext);
  if (!value) throw new Error('useLocale outside LocaleProvider');
  return value;
}
```

`apps/mobile/src/hooks.ts`:
```ts
import { useEffect, useRef } from 'react';
import { AccessibilityInfo, AppState } from 'react-native';

/** Re-fetch on an interval and whenever the app returns to the foreground (cross-device recovery, T10). */
export function usePolling(fn: () => unknown, intervalMs: number | null): void {
  useEffect(() => {
    if (intervalMs === null) return undefined;
    const id = setInterval(() => void fn(), intervalMs);
    const sub = AppState.addEventListener('change', (s) => { if (s === 'active') void fn(); });
    return () => { clearInterval(id); sub.remove(); };
  }, [fn, intervalMs]);
}

/** Announce a status change once. Never announce the ticking timer. */
export function useAnnounce(message: string | null): void {
  const last = useRef<string | null>(null);
  useEffect(() => {
    if (message && message !== last.current) {
      last.current = message;
      AccessibilityInfo.announceForAccessibility(message);
    }
  }, [message]);
}
```

`apps/mobile/src/components/ErrorBanner.tsx`:
```tsx
import { ApiError } from '@sah/contracts';
import { StyleSheet, Text } from 'react-native';
import { useLocale } from '../locale';

export function errorCode(error: unknown): string {
  return error instanceof ApiError ? error.code : 'internal_error';
}

export function ErrorBanner({ error, code }: { error?: unknown; code?: string | null }) {
  const { t } = useLocale();
  const key = code ?? (error ? errorCode(error) : null);
  if (!key) return null;
  const message = t(`errors.${key}`);
  return <Text accessibilityRole="alert" testID="error-banner" style={styles.error}>{message.startsWith('errors.') ? t('errors.internal_error') : message}</Text>;
}

const styles = StyleSheet.create({ error: { color: '#8a1c1c', backgroundColor: '#fdecec', padding: 12, marginVertical: 8, borderRadius: 6 } });
```

`apps/mobile/src/components/SandboxBanner.tsx`:
```tsx
import { useEffect, useState } from 'react';
import { StyleSheet, Text, View } from 'react-native';
import { useApi } from '../api';
import { useLocale } from '../locale';

export function SandboxBanner() {
  const { client, market } = useApi();
  const { t } = useLocale();
  const [build, setBuild] = useState<string | null>(null);
  useEffect(() => { client.health().then((h) => setBuild(h.build)).catch(() => setBuild('unreachable')); }, [client]);
  return (
    <View style={styles.bar} accessibilityRole="summary">
      <Text style={styles.strong}>{t('app.sandbox_banner')}</Text>
      {build && <Text>{t('app.build', { build, market: market?.name ?? '—' })}</Text>}
    </View>
  );
}

const styles = StyleSheet.create({ bar: { backgroundColor: '#fff4d6', paddingHorizontal: 12, paddingVertical: 6 }, strong: { fontWeight: '700' } });
```

`apps/mobile/src/screens/PersonaPicker.tsx`:
```tsx
import { useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text } from 'react-native';
import { useApi } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { useLocale } from '../locale';

export function PersonaPicker() {
  const { client, setSession } = useApi();
  const { t, setLocale } = useLocale();
  const router = useRouter();
  const [personas, setPersonas] = useState<{ id: string; displayName: string; preferredLanguage: 'en' | 'ar' }[]>([]);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => { client.personas().then((r) => setPersonas(r.personas), setError); }, [client]);
  const choose = async (p: (typeof personas)[number]) => {
    try {
      const s = await client.signIn(p.id);
      setSession({ personId: s.personId, token: s.token, displayName: p.displayName });
      setLocale(p.preferredLanguage);
      router.replace('/home');
    } catch (e) { setError(e); }
  };
  return (
    <ScrollView contentContainerStyle={styles.page}>
      <Text accessibilityRole="header" style={styles.h1}>{t('persona.title')}</Text>
      <ErrorBanner error={error} />
      {personas.map((p) => (
        <Pressable key={p.id} accessibilityRole="button" accessibilityLabel={p.displayName} onPress={() => void choose(p)} style={styles.row}>
          <Text>{p.displayName}</Text>
        </Pressable>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({ page: { padding: 16, gap: 8 }, h1: { fontSize: 22, fontWeight: '700' }, row: { padding: 14, borderWidth: 1, borderColor: '#ccc', borderRadius: 8, minHeight: 48 } });
```

`apps/mobile/src/screens/Home.tsx`:
```tsx
import { useRouter } from 'expo-router';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useApi } from '../api';
import { useLocale } from '../locale';

export function Home() {
  const router = useRouter();
  const { session } = useApi();
  const { t, locale, setLocale } = useLocale();
  const links: [string, string][] = [['nav.discover', '/discover'], ['nav.orders', '/orders'], ['nav.queue', '/maker/queue'], ['nav.statement', '/maker/statement']];
  return (
    <View style={styles.page}>
      <Text accessibilityRole="header" style={styles.h1}>{session?.displayName}</Text>
      {links.map(([key, href]) => (
        <Pressable key={href} accessibilityRole="button" onPress={() => router.push(href)} style={styles.row}><Text>{t(key)}</Text></Pressable>
      ))}
      <Pressable accessibilityRole="button" onPress={() => setLocale(locale === 'en' ? 'ar' : 'en')} style={styles.row}><Text>{t('nav.language')}</Text></Pressable>
    </View>
  );
}

const styles = StyleSheet.create({ page: { padding: 16, gap: 8 }, h1: { fontSize: 22, fontWeight: '700' }, row: { padding: 14, borderWidth: 1, borderColor: '#ccc', borderRadius: 8, minHeight: 48 } });
```

`apps/mobile/app/_layout.tsx`:
```tsx
import 'react-native-get-random-values'; // R2: secure IDs on devices without crypto.randomUUID; must be the first import
import { Stack } from 'expo-router';
import { ApiProvider } from '../src/api';
import { SandboxBanner } from '../src/components/SandboxBanner';
import { LocaleProvider } from '../src/locale';

export default function RootLayout() {
  return (
    <ApiProvider>
      <LocaleProvider>
        <SandboxBanner />
        <Stack screenOptions={{ headerShown: true, title: 'Online Cook Portal' }} />
      </LocaleProvider>
    </ApiProvider>
  );
}
```

`apps/mobile/app/index.tsx`:
```tsx
import { PersonaPicker } from '../src/screens/PersonaPicker';
export default PersonaPicker;
```

`apps/mobile/app/home.tsx`:
```tsx
import { Home } from '../src/screens/Home';
export default Home;
```

- [ ] **Step 4: Run tests and a manual smoke**

Run (from `apps/mobile`): `npm test` → Expected: PASS, 3 tests.
Manual: with Plan 01's API running (`npm run dev -w @sah/api`), run `npx expo start` and open the app on a simulator or Expo Go. Expected: the sandbox banner shows `API build local · Maryland pilot (sandbox)`, and tapping a persona lands on Home.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(mobile): Expo shell with shared API client, EN/AR direction, persona sign-in and build banner"
```

---

### Task 5: Mobile customer journey — discover, allergens, multi-maker basket, order status, recovery (T04, T06 client, T10)

**Files:**
- Create: `apps/mobile/src/components/Money.tsx`, `AllergenList.tsx`, `Countdown.tsx`, `OrderCard.tsx`, `PaymentMethodPicker.tsx`, `PaymentVerification.tsx`
- Create: `apps/mobile/src/basket.tsx`, `apps/mobile/src/pending-store.ts`
- Create: `apps/mobile/src/screens/Discover.tsx`, `ListingDetail.tsx`, `BasketScreen.tsx`, `CheckoutResult.tsx`, `OrderDetail.tsx`, `MyOrders.tsx`
- Create: `apps/mobile/app/discover.tsx`, `app/listing/[id].tsx`, `app/basket.tsx`, `app/checkout-result.tsx`, `app/orders/index.tsx`, `app/orders/[id].tsx`
- Modify: `apps/mobile/app/_layout.tsx` (BasketProvider), `apps/mobile/jest.setup.ts` (AsyncStorage mock), `apps/mobile/src/screens/Home.tsx` (basket link)
- Test: `apps/mobile/__tests__/customer.test.tsx`

**Interfaces:**
- Consumes: `presentOrder`, `chargeStatus`, `remainingMs`, `formatRemaining`, basket helpers, `submitCheckoutOnce`, `resumePendingCheckout`, `ApiError`, `Order`, `PublicListing` (Tasks 1, 3); providers and hooks (Task 4).
- Produces: `Money`, `AllergenList`, `Countdown`, `OrderCard`, `PaymentMethodPicker({ chosen, onChoose(paymentMethodRef) })`, `PaymentVerification({orderId, onDone})`, `BasketProvider({ initial?, initialResult? })` / `useBasket()`, `asyncStorageCheckoutStore(personId)`, `BasketScreen({ store? })`, `CheckoutResult()`, `OrderDetail({orderId, viewer, footer?})` (used by Task 6 for makers).
- Behavior: a basket holds items from several makers and submits them as one request that becomes one seller order per maker. Submit first gets the server's price for each maker; if one differs from what the basket showed, the buyer sees old and new side by side and accepts before anything is sent (A07). Checkout goes only through `submitCheckoutOnce`, whose intent and key are stored per person in AsyncStorage until the answer arrives; after a lost reply the screen says it is checking, and the next tap or app start looks the intent up before resending (A01). With nothing pending on this device, the screen first asks the server whether the same basket was sent in the last 30 minutes (for example from the web) and offers "View it" or "Send a new request" (DL-31). The result screen shows each maker's status, total and actual charge, and the basket's total charged. Retry opens a card chooser. "Confirm with bank" finishes verification on the same charge.

- [ ] **Step 1: Write the failing test**

`apps/mobile/__tests__/customer.test.tsx`:
```tsx
import { ApiError, type Order } from '@sah/contracts';
import { act, fireEvent, screen, waitFor } from '@testing-library/react-native';
import { AllergenList } from '../src/components/AllergenList';
import { Countdown } from '../src/components/Countdown';
import { memoryCheckoutStore } from '@sah/contracts';
import { BasketProvider } from '../src/basket';
import { BasketScreen } from '../src/screens/BasketScreen';
import { CheckoutResult } from '../src/screens/CheckoutResult';
import { Discover } from '../src/screens/Discover';
import { ListingDetail } from '../src/screens/ListingDetail';
import { MyOrders } from '../src/screens/MyOrders';
import { OrderDetail } from '../src/screens/OrderDetail';
import { fakeClient, MARKET, renderWithProviders } from './helpers';

const router = jest.requireMock('expo-router').__router;
const listing = {
  listingId: 'l1', versionId: 'v1', title: 'Brownie tray', description: 'Twelve fudge brownies', priceMinor: 2000, currency: 'USD', portion: '12 pieces',
  ingredients: ['flour', 'cocoa'], allergensDeclared: ['wheat', 'milk', 'egg'], crossContact: ['sesame'], storage: 'Room temperature', methods: ['pickup'], orderTypes: ['ready'],
  available: 1, maker: { id: 'm1', publicName: 'Maker A Sweets (sandbox)', locality: 'Perry Hall, MD' },
};
const order = (patch: Partial<Order> = {}): Order => ({
  id: 'o1', sessionId: 's1', status: 'held', paymentStatus: 'none', cancellationRequested: false, cancelReason: null,
  maker: { id: 'm1', publicName: 'Maker A Sweets (sandbox)', locality: 'Perry Hall, MD' }, method: 'pickup', currency: 'USD', items: [],
  totals: { netProductMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 0, taxMinor: 0, totalMinor: 2120 },
  deadlines: { bufferEndsAt: '2026-12-07T15:05:00.000Z', responseDeadlineAt: null, retryDeadlineAt: null },
  payment: { attempts: [], refunds: [] }, pickup: null, version: 1, createdAt: '2026-12-07T15:00:00.000Z', confirmedAt: null, completedAt: null,
  nextActions: ['cancel'], serverNow: '2026-12-07T15:00:01.000Z', ...patch,
});

describe('allergens and countdown', () => {
  it('keeps declared allergens, possible cross-contact and "none declared" distinct', () => {
    renderWithProviders(<AllergenList declared={['wheat']} crossContact={['sesame']} ingredients={['flour']} />, { client: fakeClient() });
    expect(screen.getByTestId('allergens-declared').props.children).toBe('wheat');
    expect(screen.getByTestId('allergens-cross').props.children).toBe('sesame');
    renderWithProviders(<AllergenList declared={[]} crossContact={[]} ingredients={['flour']} />, { client: fakeClient() });
    expect(screen.getByText('The maker declared no allergens. Ask the maker if you are unsure.')).toBeTruthy();
  });

  it('counts down on server time and shows the absolute deadline', () => {
    jest.useFakeTimers();
    const fetchedAt = Date.now();
    renderWithProviders(<Countdown untilIso="2026-12-07T15:05:00.000Z" labelKey="countdown.free_cancel_buffer" serverNowIso="2026-12-07T15:00:01.000Z" fetchedAtMs={fetchedAt} timeZone="America/New_York" />, { client: fakeClient() });
    expect(screen.getByTestId('countdown-remaining').props.children).toBe('4:59');
    act(() => { jest.advanceTimersByTime(2000); });
    expect(screen.getByTestId('countdown-remaining').props.children).toBe('4:57');
    expect(String(screen.getByTestId('countdown-absolute').props.children).replace(/\u202f/g, ' ')).toBe('until 10:05 AM');
    jest.useRealTimers();
  });
});

describe('discover and checkout', () => {
  it('lets a guest browse while ordering is paused, and marks sold-out items', async () => {
    const client = fakeClient({ discovery: jest.fn(async () => ({ market: { ...MARKET, checkoutEnabled: false }, listings: [{ ...listing, available: 0 }] })) });
    renderWithProviders(<Discover />, { client, session: null });
    expect(await screen.findByText('Ordering is paused in this area. You can still browse.')).toBeTruthy();
    expect(screen.getByText('Sold out')).toBeTruthy();
  });

  it('adds a listing to the basket instead of buying it on its own', async () => {
    renderWithProviders(<BasketProvider><ListingDetail listingId="l1" /></BasketProvider>, { client: fakeClient({ listing: jest.fn(async () => listing) }) });
    fireEvent.press(await screen.findByRole('button', { name: 'Add to basket' }));
    expect(await screen.findByText('Added to basket')).toBeTruthy();
  });

  it('prices the basket on the server, then submits the accepted offers as one request with two seller orders (A07)', async () => {
    const checkout = jest.fn(async () => intentResult([
      { sellerOrderId: 'oA', makerId: 'mA', status: 'held', totalMinor: 2120, bufferEndsAt: '2026-12-07T15:05:00.000Z' },
      { sellerOrderId: 'oB', makerId: 'mB', status: 'held', totalMinor: 1590, bufferEndsAt: '2026-12-07T15:05:00.000Z' },
    ]));
    const preview = jest.fn(fakePreview());
    renderWithProviders(<BasketProvider initial={twoMakerBasket}><BasketScreen store={memoryCheckoutStore()} /></BasketProvider>, { client: paymentClient({ checkout, preview }) });
    expect(await screen.findByText('Total for Maker A Sweets (sandbox)')).toBeTruthy();
    expect(screen.getByText('\u2068$21.20\u2069')).toBeTruthy(); // money is bidi-isolated
    expect(screen.getByText('\u2068$15.90\u2069')).toBeTruthy();
    await choosePassingCard();
    fireEvent.press(screen.getByRole('button', { name: 'Submit request' }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/checkout-result'));
    expect(preview).toHaveBeenCalledWith({ marketId: 'mk1', sellers: [
      { makerId: 'mA', lines: [{ listingVersionId: 'vA', quantity: 1 }] },
      { makerId: 'mB', lines: [{ listingVersionId: 'vB', quantity: 1 }] },
    ] });
    expect(checkout).toHaveBeenCalledWith({
      marketId: 'mk1', clientIntentId: expect.any(String), paymentMethodRef: 'pm_fake_visa',
      offers: [{ offerId: 'offer-mA', digest: 'digest-mA-00000000' }, { offerId: 'offer-mB', digest: 'digest-mB-00000000' }],
    }, { idempotencyKey: expect.any(String) });
  });

  it('asks the buyer to accept a server price that differs from the basket before sending anything (A07)', async () => {
    const checkout = jest.fn(async () => intentResult([{ sellerOrderId: 'oA', makerId: 'mA', status: 'held', totalMinor: 2332, bufferEndsAt: '2026-12-07T15:05:00.000Z' }]));
    renderWithProviders(<BasketProvider initial={[twoMakerBasket[0]]}><BasketScreen store={memoryCheckoutStore()} /></BasketProvider>,
      { client: paymentClient({ checkout, preview: jest.fn(fakePreview({ vA: 2200 })) }) });
    await choosePassingCard();
    fireEvent.press(screen.getByRole('button', { name: 'Submit request' }));
    expect(await screen.findByText('The price for Maker A Sweets (sandbox) changed from \u2068$21.20\u2069 to \u2068$23.32\u2069.')).toBeTruthy();
    expect(checkout).not.toHaveBeenCalled();
    fireEvent.press(screen.getByRole('button', { name: 'Accept new price' }));
    await waitFor(() => expect(checkout).toHaveBeenCalledWith(expect.objectContaining({ offers: [{ offerId: 'offer-mA', digest: 'digest-mA-00000000' }] }), expect.anything()));
  });

  it('after a lost reply, finishes the same request on the next tap instead of making a second order (A01)', async () => {
    const checkout = jest.fn().mockRejectedValueOnce(new ApiError(0, 'network_error'));
    const intent = jest.fn(async () => intentResult([{ sellerOrderId: 'oA', makerId: 'mA', status: 'held', totalMinor: 2120, bufferEndsAt: '2026-12-07T15:05:00.000Z' }]));
    const preview = jest.fn(fakePreview());
    renderWithProviders(<BasketProvider initial={[twoMakerBasket[0]]}><BasketScreen store={memoryCheckoutStore()} /></BasketProvider>, { client: paymentClient({ checkout, intent, preview }) });
    await choosePassingCard();
    fireEvent.press(screen.getByRole('button', { name: 'Submit request' }));
    expect(await screen.findByText('Connection problem. Check your connection and try again.')).toBeTruthy();
    expect(screen.getByText("We're checking your request. You can wait here or come back later.")).toBeTruthy();
    fireEvent.press(screen.getByRole('button', { name: 'Submit request' }));
    await waitFor(() => expect(router.push).toHaveBeenCalledWith('/checkout-result'));
    expect(intent).toHaveBeenCalledWith(checkout.mock.calls[0][0].clientIntentId); // looked up, not resent
    expect(checkout).toHaveBeenCalledTimes(1);
    expect(preview).toHaveBeenCalledTimes(1);
  });

  it('shows each maker\'s outcome and what was actually charged', async () => {
    const paid = { attempts: [{ attemptNo: 1, status: 'succeeded', failureCode: null, providerRef: 'pi_1', amountMinor: 2120 }], refunds: [] };
    const get = jest.fn(async (id: string) => (id === 'oA'
      ? order({ id: 'oA', status: 'confirmed', paymentStatus: 'succeeded', payment: paid, nextActions: ['show_handoff_code', 'confirm_handoff'] })
      : order({ id: 'oB', maker: { id: 'mB', publicName: 'Maker B Bakery (sandbox)', locality: 'Kingsville, MD' }, status: 'declined', totals: { netProductMinor: 1500, serviceFeeMinor: 90, deliveryMinor: 0, taxMinor: 0, totalMinor: 1590 }, nextActions: [] })));
    const lastResult = {
      resumed: false, makerNames: { mA: 'Maker A Sweets (sandbox)', mB: 'Maker B Bakery (sandbox)' },
      result: intentResult([
        { sellerOrderId: 'oA', makerId: 'mA', status: 'held' as const, totalMinor: 2120, bufferEndsAt: '2026-12-07T15:05:00.000Z' },
        { sellerOrderId: 'oB', makerId: 'mB', status: 'held' as const, totalMinor: 1590, bufferEndsAt: '2026-12-07T15:05:00.000Z' },
      ]),
    };
    renderWithProviders(<BasketProvider initialResult={lastResult}><CheckoutResult /></BasketProvider>, { client: fakeClient({ order: get }) });
    await waitFor(() => expect(screen.getByTestId('charge-mA').props.children).toBe('Charged \u2068$21.20\u2069'));
    expect(screen.getByTestId('charge-mB').props.children).toBe('Not charged');
    expect(screen.getByTestId('total-charged').props.children).toBe('Total charged: \u2068$21.20\u2069'); // only the accepting maker is charged
    expect(screen.getByText('Confirmed')).toBeTruthy();
    expect(screen.getByText('Declined by the maker')).toBeTruthy();
  });

  it('lets the buyer accept a maker\'s changed price from the result screen as a new request (A07)', async () => {
    const offer = { ...offerFor('mA', 2200, 'vA'), offerId: 'offer-mA-2' };
    const lastResult = {
      resumed: false, makerNames: { mA: 'Maker A Sweets (sandbox)', mB: 'Maker B Bakery (sandbox)' },
      result: { ...intentResult([{ sellerOrderId: 'oB', makerId: 'mB', status: 'held' as const, totalMinor: 1590, bufferEndsAt: '2026-12-07T15:05:00.000Z' }]),
        rejected: [{ makerId: 'mA', code: 'offer_changed', previousTotalMinor: 2120, offer }] },
    };
    const checkout = jest.fn(async () => intentResult([{ sellerOrderId: 'oA2', makerId: 'mA', status: 'held', totalMinor: 2332, bufferEndsAt: '2026-12-07T15:09:00.000Z' }]));
    renderWithProviders(<BasketProvider initialResult={lastResult}><CheckoutResult store={memoryCheckoutStore()} /></BasketProvider>,
      { client: fakeClient({ order: jest.fn(async (id: string) => order({ id })), checkout }) });
    expect(await screen.findByText('The price for Maker A Sweets (sandbox) changed from \u2068$21.20\u2069 to \u2068$23.32\u2069.')).toBeTruthy();
    fireEvent.press(screen.getByRole('button', { name: 'Accept new price' }));
    await waitFor(() => expect(checkout).toHaveBeenCalledWith(expect.objectContaining({ offers: [{ offerId: 'offer-mA-2', digest: offer.digest }], paymentMethodRef: 'pm_fake_visa' }), expect.anything())); // R2: the original card
    expect(await screen.findByTestId('charge-mA')).toBeTruthy(); // maker B's order is untouched; maker A now has its own row
  });

  it('shows a checkout still being placed, and fills it in once every maker has an outcome (A01)', async () => {
    const processing = { ...intentResult([{ sellerOrderId: 'oA', makerId: 'mA', status: 'held' as const, totalMinor: 2120, bufferEndsAt: '2026-12-07T15:05:00.000Z' }]), status: 'processing' as const, pendingMakers: ['mB'] };
    const done = { ...intentResult([
      { sellerOrderId: 'oA', makerId: 'mA', status: 'held' as const, totalMinor: 2120, bufferEndsAt: '2026-12-07T15:05:00.000Z' },
      { sellerOrderId: 'oB', makerId: 'mB', status: 'held' as const, totalMinor: 1590, bufferEndsAt: '2026-12-07T15:05:00.000Z' },
    ]), pendingMakers: [] };
    const intent = jest.fn(async () => done);
    renderWithProviders(<BasketProvider initialResult={{ resumed: false, makerNames: {}, result: processing }}><CheckoutResult store={memoryCheckoutStore()} /></BasketProvider>,
      { client: fakeClient({ intent, order: jest.fn(async (id: string) => order({ id })) }) });
    expect(await screen.findByText('Some makers are still being placed. This page updates by itself.')).toBeTruthy();
    expect(await screen.findByTestId('charge-mB')).toBeTruthy();
    expect(intent).toHaveBeenCalledWith('intent-1');
  });

  it('finds a checkout from the account after a reinstall, even before any order exists (A01)', async () => {
    const pendingCheckout = { ...intentResult([]), status: 'processing' as const, pendingMakers: ['mA'] };
    const client = fakeClient({ orders: jest.fn(async () => ({ orders: [] })), intents: jest.fn(async () => ({ intents: [pendingCheckout], nextCursor: null, serverNow: '2026-12-07T15:01:00.000Z' })) });
    renderWithProviders(<BasketProvider><MyOrders /></BasketProvider>, { client });
    fireEvent.press(await screen.findByRole('button', { name: 'Still being placed, View' }));
    expect(router.push).toHaveBeenCalledWith('/checkout-result');
  });

  it('names the added allergen before asking again at the same price (A07, R2)', async () => {
    const peanut = { kind: 'allergens', listingId: 'lA', title: 'Brownie tray', added: ['peanut'], removed: [], crossContactAdded: [], crossContactRemoved: [] };
    const preview = jest.fn(async (body: Parameters<ReturnType<typeof fakePreview>>[0]) => {
      const quote = await fakePreview()(body);
      return { ...quote, offers: quote.offers.map((o) => ({ ...o, changes: [peanut] })) };
    });
    const checkout = jest.fn(async () => intentResult([{ sellerOrderId: 'oA', makerId: 'mA', status: 'held', totalMinor: 2120, bufferEndsAt: '2026-12-07T15:05:00.000Z' }]));
    renderWithProviders(<BasketProvider initial={[twoMakerBasket[0]]}><BasketScreen store={memoryCheckoutStore()} /></BasketProvider>, { client: paymentClient({ checkout, preview }) });
    await choosePassingCard();
    fireEvent.press(screen.getByRole('button', { name: 'Submit request' }));
    expect(await screen.findByText('Review what changed for Maker A Sweets (sandbox) before you accept:')).toBeTruthy();
    expect(screen.getByText('Brownie tray now lists: peanut.')).toBeTruthy(); // the specific allergen, before assent
    expect(checkout).not.toHaveBeenCalled();
    fireEvent.press(screen.getByRole('button', { name: 'Accept new price' }));
    await waitFor(() => expect(checkout).toHaveBeenCalledTimes(1));
  });

  it('warns before sending a basket that was already sent from another device, and still allows a new one', async () => {
    const earlier = { ...intentResult([{ sellerOrderId: 'oA', makerId: 'mA', status: 'held' as const, totalMinor: 2120, bufferEndsAt: '2026-12-07T15:05:00.000Z' }]),
      clientIntentId: 'intent-earlier', basketFingerprint: 'mA:vA:1', createdAt: '2026-12-07T15:00:00.000Z' };
    const recentIntents = jest.fn(async () => ({ matches: [earlier], since: '2026-12-07T14:40:00.000Z', serverNow: '2026-12-07T15:10:00.000Z' }));
    const checkout = jest.fn(async () => intentResult([{ sellerOrderId: 'oN', makerId: 'mA', status: 'held', totalMinor: 2120, bufferEndsAt: '2026-12-07T15:15:00.000Z' }]));
    renderWithProviders(<BasketProvider initial={[twoMakerBasket[0]]}><BasketScreen store={memoryCheckoutStore()} /></BasketProvider>, { client: paymentClient({ checkout, recentIntents }) });
    await choosePassingCard();
    fireEvent.press(screen.getByRole('button', { name: 'Submit request' }));
    expect(await screen.findByText(/You already sent this request at/)).toBeTruthy();
    expect(checkout).not.toHaveBeenCalled();
    fireEvent.press(screen.getByRole('button', { name: 'Send a new request' }));
    await waitFor(() => expect(checkout).toHaveBeenCalledTimes(1));
  });

  it('says when the duplicate check could not run, and offers Try again or Send anyway for a new purchase (R2)', async () => {
    const recentIntents = jest.fn().mockRejectedValueOnce(new ApiError(0, 'network_error')).mockResolvedValue({ matches: [], since: '2026-12-07T14:30:00.000Z', serverNow: '2026-12-07T15:00:00.000Z' });
    const checkout = jest.fn(async () => intentResult([{ sellerOrderId: 'oA', makerId: 'mA', status: 'held', totalMinor: 2120, bufferEndsAt: '2026-12-07T15:05:00.000Z' }]));
    renderWithProviders(<BasketProvider initial={[twoMakerBasket[0]]}><BasketScreen store={memoryCheckoutStore()} /></BasketProvider>, { client: paymentClient({ checkout, recentIntents }) });
    await choosePassingCard();
    fireEvent.press(screen.getByRole('button', { name: 'Submit request' }));
    expect(await screen.findByText("We couldn't check for an earlier request.")).toBeTruthy();
    expect(checkout).not.toHaveBeenCalled(); // a failed lookup is never treated as "no duplicate"
    fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
    await waitFor(() => expect(checkout).toHaveBeenCalledTimes(1));
    expect(recentIntents).toHaveBeenCalledTimes(2);
  });

  it('shows every checkout on a fresh device, including an older mixed one, with each maker\'s outcome (A01, R2)', async () => {
    const recent = { ...intentResult([{ sellerOrderId: 'oA', makerId: 'mA', status: 'held' as const, totalMinor: 2120, bufferEndsAt: '2026-12-07T15:05:00.000Z' }]), clientIntentId: 'intent-new' };
    const mixed = { ...intentResult([{ sellerOrderId: 'oOld', makerId: 'mA', status: 'held' as const, totalMinor: 2120, bufferEndsAt: '2026-12-06T15:05:00.000Z' }]),
      clientIntentId: 'intent-mixed', createdAt: '2026-12-06T15:00:00.000Z', rejected: [{ makerId: 'mB', code: 'insufficient_stock' }] };
    const intents = jest.fn(async (cursor?: string) => (cursor
      ? { intents: [mixed], nextCursor: null, serverNow: '2026-12-07T15:01:00.000Z' }
      : { intents: [recent], nextCursor: 'c1', serverNow: '2026-12-07T15:01:00.000Z' }));
    renderWithProviders(<BasketProvider><MyOrders /></BasketProvider>, { client: fakeClient({ orders: jest.fn(async () => ({ orders: [] })), intents }) });
    fireEvent.press(await screen.findByRole('button', { name: 'Show older checkouts' }));
    expect(await screen.findByRole('button', { name: 'Some makers not placed, View' })).toBeTruthy(); // no longer filtered out
    expect(screen.getByText('Not placed: Someone else just took the last one.')).toBeTruthy();
    expect(intents).toHaveBeenCalledWith('c1');
  });

  it('explains a lost last-tray race in plain words', async () => {
    const checkout = jest.fn(async () => { throw new ApiError(409, 'checkout_rejected', { rejected: [{ makerId: 'mA', code: 'insufficient_stock', available: 0 }] }); });
    renderWithProviders(<BasketProvider initial={[twoMakerBasket[0]]}><BasketScreen store={memoryCheckoutStore()} /></BasketProvider>, { client: paymentClient({ checkout }) });
    await choosePassingCard();
    fireEvent.press(screen.getByRole('button', { name: 'Submit request' }));
    expect(await screen.findByText('Someone else just took the last one.')).toBeTruthy();
  });
});

const twoMakerBasket = [
  { listingId: 'lA', versionId: 'vA', makerId: 'mA', makerName: 'Maker A Sweets (sandbox)', title: 'Brownie tray', unitPriceMinor: 2000, currency: 'USD', quantity: 1 },
  { listingId: 'lB', versionId: 'vB', makerId: 'mB', makerName: 'Maker B Bakery (sandbox)', title: 'Ghorayeba box', unitPriceMinor: 1500, currency: 'USD', quantity: 1 },
];

/** A server offer for one maker and one line, priced like the server: 6% service fee, half up. */
function offerFor(makerId: string, unitPriceMinor: number, versionId: string, quantity = 1) {
  const net = unitPriceMinor * quantity;
  const fee = Math.round(net * 0.06);
  return {
    offerId: `offer-${makerId}`, digest: `digest-${makerId}-00000000`, expiresAt: '2026-12-07T15:15:00.000Z', makerId, currency: 'USD',
    lines: [{ listingId: `l-${versionId}`, listingVersionId: versionId, title: versionId, quantity, unitPriceMinor, netMinor: net, serviceFeeMinor: fee, available: 1 }],
    netProductMinor: net, serviceFeeMinor: fee, deliveryMinor: 0, taxMinor: 0, totalMinor: net + fee, changes: [] as never[], pickup: { method: 'pickup', locality: 'Perry Hall, MD' },
  };
}

/** Fake POST /v1/checkout/preview. `prices` overrides a listing version's current server price. */
function fakePreview(prices: Record<string, number> = {}) {
  const base: Record<string, number> = { vA: 2000, vB: 1500, ...prices };
  return async (body: { marketId: string; sellers: { makerId: string; lines: { listingVersionId: string; quantity: number }[] }[] }) => {
    const offers = body.sellers.map((s) => offerFor(s.makerId, base[s.lines[0].listingVersionId], s.lines[0].listingVersionId, s.lines[0].quantity));
    return { marketId: body.marketId, offers, unavailable: [], totals: [{ currency: 'USD', totalMinor: offers.reduce((n, o) => n + o.totalMinor, 0) }] };
  };
}

function intentResult(orders: { sellerOrderId: string; makerId: string; status: 'held'; totalMinor: number; bufferEndsAt: string }[]) {
  return {
    clientIntentId: 'intent-1', sessionId: 's1', marketId: 'mk1', createdAt: '2026-12-07T15:00:00.000Z', basketFingerprint: 'x', status: 'complete' as 'complete' | 'processing',
    paymentMethodRef: 'pm_fake_visa',
    orders: orders.map((o) => ({ ...o, currentStatus: o.status })), rejected: [] as Record<string, unknown>[], pendingMakers: [] as (string | null)[],
  };
}

function paymentClient(overrides: Record<string, unknown>) {
  return fakeClient({
    setupPayment: jest.fn(async () => ({ provider: 'fake', customerRef: 'cus', setupId: 'seti_1', clientSecret: 'x' })),
    completePayment: jest.fn(async () => ({ paymentMethodRef: 'pm_fake_visa' })),
    preview: jest.fn(fakePreview()),
    ...overrides,
  });
}

/** Picks the fake succeeding card and waits until Submit is enabled. */
async function choosePassingCard() {
  fireEvent.press(await screen.findByRole('radio', { name: 'Test card that succeeds' }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Submit request' }).props.accessibilityState.disabled).toBe(false));
}

describe('order status and recovery', () => {
  it('cancels with the current version and shows the server outcome', async () => {
    const cancel = jest.fn(async () => order({ status: 'canceled', cancelReason: 'customer_free_cancel', nextActions: [], version: 2 }));
    const get = jest.fn().mockResolvedValueOnce(order()).mockResolvedValue(order({ status: 'canceled', cancelReason: 'customer_free_cancel', nextActions: [], version: 2 }));
    renderWithProviders(<OrderDetail orderId="o1" viewer="customer" />, { client: fakeClient({ order: get, cancel }) });
    expect(await screen.findByRole('header', { name: 'Request submitted' })).toBeTruthy();
    fireEvent.press(screen.getByRole('button', { name: 'Cancel order' }));
    expect(await screen.findByText('You canceled. You were not charged.')).toBeTruthy();
    expect(cancel).toHaveBeenCalledWith('o1', 1);
  });

  it('shows "Payment being verified" and "Cancellation requested" states', async () => {
    renderWithProviders(<OrderDetail orderId="o1" viewer="customer" />, { client: fakeClient({ order: jest.fn(async () => order({ status: 'accepted', paymentStatus: 'unknown' })) }) });
    expect(await screen.findByText('Payment being verified')).toBeTruthy();
    renderWithProviders(<OrderDetail orderId="o1" viewer="customer" />, { client: fakeClient({ order: jest.fn(async () => order({ status: 'accepted', paymentStatus: 'processing', cancellationRequested: true, nextActions: [] })) }) });
    expect(await screen.findByText('Cancellation requested')).toBeTruthy();
  });

  it('reveals the pickup code only on request and isolates it for RTL', async () => {
    const client = fakeClient({ order: jest.fn(async () => order({ status: 'confirmed', nextActions: ['show_handoff_code', 'confirm_handoff'] })), handoffCode: jest.fn(async () => ({ code: '482913' })) });
    renderWithProviders(<OrderDetail orderId="o1" viewer="customer" />, { client, locale: 'ar' });
    fireEvent.press(await screen.findByRole('button', { name: 'إظهار رمز الاستلام' }));
    expect((await screen.findByTestId('pickup-code')).props.children).toBe('\u2068482913\u2069');
  });

  it('refreshes after a stale-version conflict and says why', async () => {
    const get = jest.fn().mockResolvedValueOnce(order()).mockResolvedValue(order({ status: 'maker_pending', version: 2, deadlines: { bufferEndsAt: '2026-12-07T15:05:00.000Z', responseDeadlineAt: '2026-12-07T15:35:00.000Z', retryDeadlineAt: null } }));
    const cancel = jest.fn(async () => { throw new ApiError(409, 'stale_version', { version: 2 }); });
    renderWithProviders(<OrderDetail orderId="o1" viewer="customer" />, { client: fakeClient({ order: get, cancel }) });
    fireEvent.press(await screen.findByRole('button', { name: 'Cancel order' }));
    expect(await screen.findByText('This order changed. We refreshed it.')).toBeTruthy();
    expect(await screen.findByText('Waiting for the maker')).toBeTruthy();
  });

  it('lets the customer retry with a different card', async () => {
    const retryPayment = jest.fn(async () => ({ operationId: 'op2', operationUrl: '/v1/operations/op2', order: order() }));
    const failed = order({ status: 'accepted', paymentStatus: 'definite_failure', deadlines: { bufferEndsAt: '2026-12-07T15:05:00.000Z', responseDeadlineAt: null, retryDeadlineAt: '2026-12-07T15:10:00.000Z' }, nextActions: ['cancel', 'retry_payment'] });
    renderWithProviders(<OrderDetail orderId="o1" viewer="customer" />, { client: paymentClient({ order: jest.fn(async () => failed), retryPayment }) });
    fireEvent.press(await screen.findByRole('button', { name: 'Retry payment' }));
    expect(await screen.findByText('Choose a card to retry')).toBeTruthy();
    fireEvent.press(await screen.findByRole('radio', { name: 'Test card that succeeds' }));
    await waitFor(() => expect(retryPayment).toHaveBeenCalledWith('o1', 'pm_fake_visa'));
  });

  it('completes bank verification on the same charge', async () => {
    const pending = order({ status: 'accepted', paymentStatus: 'action_required', deadlines: { bufferEndsAt: '2026-12-07T15:05:00.000Z', responseDeadlineAt: null, retryDeadlineAt: '2026-12-07T15:10:00.000Z' }, nextActions: ['cancel', 'complete_payment_action'] });
    const approve = jest.fn(async () => ({ outcome: 'succeeded' }));
    const completePaymentAction = jest.fn(async () => ({ operationId: 'op1' }));
    const client = fakeClient({
      order: jest.fn(async () => pending), completePaymentAction,
      paymentAction: jest.fn(async () => ({ provider: 'fake', clientSecret: 'pi_1_secret_sandbox', paymentMethodRef: 'pm_fake_visa', until: '2026-12-07T15:10:00.000Z' })),
      dev: { approvePaymentAction: approve },
    });
    renderWithProviders(<OrderDetail orderId="o1" viewer="customer" />, { client });
    expect(await screen.findByText('Confirm with your bank')).toBeTruthy();
    fireEvent.press(screen.getByRole('button', { name: 'Confirm with bank' }));
    fireEvent.press(await screen.findByRole('button', { name: 'Approve test bank check' }));
    await waitFor(() => expect(completePaymentAction).toHaveBeenCalledWith('o1'));
    expect(approve).toHaveBeenCalledWith('o1', 'succeeded');
  });
});
```

Run (from `apps/mobile`): `npm test` → Expected: FAIL, components missing.

- [ ] **Step 2: Implement display components**

`apps/mobile/src/components/Money.tsx`:
```tsx
import { formatMoney, isolate } from '@sah/i18n';
import { Text, type TextProps } from 'react-native';
import { useLocale } from '../locale';

export function Money({ minor, currency, exponent = 2, ...rest }: { minor: number; currency: string; exponent?: number } & TextProps) {
  const { locale } = useLocale();
  return <Text {...rest}>{isolate(formatMoney(locale, minor, currency, exponent))}</Text>;
}
```

`apps/mobile/src/components/AllergenList.tsx`:
```tsx
import { StyleSheet, Text, View } from 'react-native';
import { useLocale } from '../locale';

/** Declared presence, possible cross-contact and "nothing declared" are never merged (p.7). */
export function AllergenList({ declared, crossContact, ingredients }: { declared: string[]; crossContact: string[]; ingredients: string[] }) {
  const { t } = useLocale();
  return (
    <View style={styles.box}>
      <Text style={styles.h}>{t('listing.ingredients')}</Text>
      <Text>{ingredients.join(', ')}</Text>
      <Text style={styles.h}>{t('listing.allergens_declared')}</Text>
      {declared.length ? <Text testID="allergens-declared">{declared.join(', ')}</Text> : <Text>{t('listing.no_allergens_declared')}</Text>}
      {crossContact.length > 0 && (
        <>
          <Text style={styles.h}>{t('listing.cross_contact')}</Text>
          <Text testID="allergens-cross">{crossContact.join(', ')}</Text>
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create({ box: { gap: 4, paddingVertical: 8 }, h: { fontWeight: '700', marginTop: 6 } });
```

`apps/mobile/src/components/Countdown.tsx`:
```tsx
import { formatRemaining, remainingMs } from '@sah/contracts';
import { formatInstant } from '@sah/i18n';
import { useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import { useLocale } from '../locale';

export function Countdown({ untilIso, labelKey, serverNowIso, fetchedAtMs, timeZone }: {
  untilIso: string; labelKey: string; serverNowIso: string; fetchedAtMs: number; timeZone: string;
}) {
  const { t, locale } = useLocale();
  const [deviceNow, setDeviceNow] = useState(() => Date.now());
  useEffect(() => {
    const id = setInterval(() => setDeviceNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, []);
  const remaining = formatRemaining(remainingMs(untilIso, serverNowIso, fetchedAtMs, deviceNow));
  const absolute = t('countdown.ends_at', { time: formatInstant(locale, untilIso, timeZone) });
  // The accessible label carries the absolute time, so screen readers are not re-read every second.
  return (
    <View accessible accessibilityLabel={`${t(labelKey)} ${absolute}`}>
      <Text>{t(labelKey)} <Text testID="countdown-remaining">{remaining}</Text></Text>
      <Text testID="countdown-absolute">{absolute}</Text>
    </View>
  );
}
```

`apps/mobile/src/components/OrderCard.tsx`:
```tsx
import { presentOrder, type NextAction, type Order } from '@sah/contracts';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useApi } from '../api';
import { useLocale } from '../locale';
import { Countdown } from './Countdown';
import { Money } from './Money';

/** Actions rendered as plain buttons. maker_cancel is rendered by MakerCancelConfirm (Task 6), which asks for a stock choice and a confirmation first. */
const RENDERED: NextAction[] = ['cancel', 'retry_payment', 'complete_payment_action', 'show_handoff_code', 'confirm_handoff', 'accept', 'decline'];

export function OrderCard({ order, viewer, fetchedAtMs, onAction, busy = false }: {
  order: Order; viewer: 'customer' | 'maker'; fetchedAtMs: number; onAction?: (a: NextAction) => void; busy?: boolean;
}) {
  const { t } = useLocale();
  const { market } = useApi();
  const view = presentOrder(order, viewer);
  return (
    <View style={[styles.card, styles[view.tone]]} testID={`order-${order.id}`}>
      <Text accessibilityRole="header" style={styles.title}>{t(view.titleKey)}</Text>
      <Text>{order.maker.publicName}</Text>
      <Text>{t(view.detailKey)}</Text>
      {view.countdown && market && (
        <Countdown untilIso={view.countdown.untilIso} labelKey={view.countdown.labelKey} serverNowIso={order.serverNow} fetchedAtMs={fetchedAtMs} timeZone={market.timezone} />
      )}
      <View style={styles.row}>
        <Text>{t('checkout.total')}</Text>
        <Money minor={order.totals.totalMinor} currency={order.currency} exponent={market?.currencyExponent ?? 2} />
      </View>
      <View style={styles.actions}>
        {view.actions.filter((a) => RENDERED.includes(a) && a !== 'enter_handoff_code').map((a) => (
          <Pressable key={a} accessibilityRole="button" accessibilityState={{ disabled: busy }} disabled={busy} onPress={() => onAction?.(a)} style={styles.button}>
            <Text>{t(`action.${a}`)}</Text>
          </Pressable>
        ))}
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  card: { padding: 14, borderRadius: 10, borderWidth: 2, gap: 6, marginVertical: 6 },
  waiting: { borderColor: '#6b7280' }, action: { borderColor: '#b45309' }, success: { borderColor: '#15803d' }, problem: { borderColor: '#b91c1c' },
  title: { fontSize: 18, fontWeight: '700' },
  row: { flexDirection: 'row', justifyContent: 'space-between' },
  actions: { flexDirection: 'row', flexWrap: 'wrap', gap: 8 },
  button: { paddingVertical: 12, paddingHorizontal: 16, borderRadius: 8, borderWidth: 1, borderColor: '#111', minHeight: 48 },
});
```

`apps/mobile/src/components/PaymentMethodPicker.tsx`:
```tsx
import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useApi } from '../api';
import { useLocale } from '../locale';
import { ErrorBanner } from './ErrorBanner';

/** Sandbox fake provider: choose a test card that succeeds or declines. Task 10 adds Stripe's PaymentSheet. */
export function PaymentMethodPicker({ onChoose, chosen }: { onChoose: (paymentMethodRef: string | undefined) => void; chosen: string | null | undefined }) {
  const { client } = useApi();
  const { t } = useLocale();
  const [error, setError] = useState<unknown>(null);
  const pick = async (ref: string) => {
    try {
      const setup = await client.setupPayment();
      await client.completePayment(setup.setupId);
      onChoose(ref);
    } catch (e) { setError(e); }
  };
  return (
    <View style={styles.row}>
      {[['pm_fake_visa', 'checkout.pay_test_card'], ['pm_fake_declined', 'checkout.pay_test_declined']].map(([ref, key]) => (
        <Pressable key={ref} accessibilityRole="radio" accessibilityState={{ selected: chosen === ref }} accessibilityLabel={t(key)} onPress={() => void pick(ref)}
          style={[styles.option, chosen === ref && styles.selected]}>
          <Text>{t(key)}</Text>
        </Pressable>
      ))}
      <ErrorBanner error={error} />
    </View>
  );
}

const styles = StyleSheet.create({ row: { gap: 8 }, option: { padding: 12, borderWidth: 1, borderRadius: 8, minHeight: 48 }, selected: { borderWidth: 3 } });
```

- [ ] **Step 3: Implement the customer screens**

`apps/mobile/src/screens/Discover.tsx`:
```tsx
import type { Discovery } from '@sah/contracts';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, TextInput } from 'react-native';
import { PILOT_MARKET_ID, useApi } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { Money } from '../components/Money';
import { useLocale } from '../locale';

export function Discover() {
  const { client } = useApi();
  const { t } = useLocale();
  const router = useRouter();
  const [q, setQ] = useState('');
  const [data, setData] = useState<Discovery | null>(null);
  const [error, setError] = useState<unknown>(null);
  const load = useCallback(() => client.discovery(PILOT_MARKET_ID, q || undefined).then(setData, setError), [client, q]);
  useEffect(() => { void load(); }, [load]);
  return (
    <ScrollView contentContainerStyle={styles.page}>
      <Text accessibilityRole="header" style={styles.h1}>{t('discover.title')}</Text>
      <TextInput accessibilityLabel={t('discover.search')} placeholder={t('discover.search')} value={q} onChangeText={setQ} style={styles.input} />
      <ErrorBanner error={error} />
      {data && !data.market.checkoutEnabled && <Text accessibilityRole="alert">{t('discover.paused')}</Text>}
      {data && data.listings.length === 0 && <Text>{t('discover.empty')}</Text>}
      {data?.listings.map((l) => (
        <Pressable key={l.listingId} accessibilityRole="button" onPress={() => router.push(`/listing/${l.listingId}`)} style={styles.card}>
          <Text style={styles.title}>{l.title}</Text>
          <Text>{l.maker.publicName} · {l.maker.locality}</Text>
          <Money minor={l.priceMinor} currency={l.currency} exponent={data.market.currencyExponent} />
          <Text>{l.available > 0 ? t('listing.available', { count: l.available }) : t('listing.sold_out')}</Text>
        </Pressable>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { padding: 16, gap: 10 }, h1: { fontSize: 22, fontWeight: '700' }, title: { fontSize: 17, fontWeight: '700' },
  input: { borderWidth: 1, borderColor: '#999', borderRadius: 8, padding: 10, minHeight: 48 }, card: { padding: 14, borderWidth: 1, borderColor: '#ccc', borderRadius: 10, gap: 4 },
});
```

`apps/mobile/src/screens/ListingDetail.tsx`:
```tsx
import type { PublicListing } from '@sah/contracts';
import { useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text } from 'react-native';
import { useApi } from '../api';
import { useBasket } from '../basket';
import { AllergenList } from '../components/AllergenList';
import { ErrorBanner } from '../components/ErrorBanner';
import { Money } from '../components/Money';
import { useLocale } from '../locale';

/** Items go into a basket that can hold several makers. Checkout happens in BasketScreen (p.8). */
export function ListingDetail({ listingId }: { listingId: string }) {
  const { client, market } = useApi();
  const { add } = useBasket();
  const { t } = useLocale();
  const router = useRouter();
  const [listing, setListing] = useState<PublicListing | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [added, setAdded] = useState(false);
  useEffect(() => { client.listing(listingId).then(setListing, setError); }, [client, listingId]);
  if (!listing) return <ErrorBanner error={error} />;
  const soldOut = listing.available === 0;
  return (
    <ScrollView contentContainerStyle={styles.page}>
      <Text accessibilityRole="header" style={styles.h1}>{listing.title}</Text>
      <Text>{listing.maker.publicName} · {listing.maker.locality}</Text>
      <Text>{listing.description} · {listing.portion}</Text>
      <AllergenList declared={listing.allergensDeclared} crossContact={listing.crossContact} ingredients={listing.ingredients} />
      <Money style={styles.price} minor={listing.priceMinor} currency={listing.currency} exponent={market?.currencyExponent ?? 2} />
      <Text>{soldOut ? t('listing.sold_out') : t('listing.available', { count: listing.available })} · {t('listing.pickup_only')}</Text>
      <Pressable accessibilityRole="button" accessibilityState={{ disabled: soldOut }} disabled={soldOut} onPress={() => { add(listing); setAdded(true); }} style={styles.primary}>
        <Text>{t('basket.add')}</Text>
      </Pressable>
      {added && <Text accessibilityRole="alert">{t('basket.added')}</Text>}
      {added && (
        <Pressable accessibilityRole="link" onPress={() => router.push('/basket')} style={styles.primary}><Text>{t('nav.basket')}</Text></Pressable>
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { padding: 16, gap: 8 }, h1: { fontSize: 22, fontWeight: '700' }, price: { fontSize: 18, fontWeight: '700' },
  primary: { padding: 14, borderRadius: 10, borderWidth: 2, alignItems: 'center', minHeight: 48, marginTop: 8 },
});
```

`apps/mobile/src/basket.tsx`:
```tsx
import { addToBasket, removeFromBasket, type Basket, type CheckoutResult, type PublicListing } from '@sah/contracts';
import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';

/** `result` is what the screen shows: the purchase merged with any revisions (`mergeIntents(tracked)`). `tracked` are refreshed while processing (R2). */
export interface LastResult { result: CheckoutResult; tracked?: CheckoutResult[]; resumed: boolean; alreadySent?: boolean; makerNames: Record<string, string> }
interface BasketState {
  basket: Basket; add(l: PublicListing): void; remove(listingId: string): void; clear(): void;
  lastResult: LastResult | null; setLastResult(r: LastResult): void;
}
const BasketContext = createContext<BasketState | null>(null);

export function BasketProvider({ children, initial = [], initialResult = null }: { children: ReactNode; initial?: Basket; initialResult?: LastResult | null }) {
  const [basket, setBasket] = useState<Basket>(initial);
  const [lastResult, setLastResult] = useState<LastResult | null>(initialResult);
  const value = useMemo<BasketState>(() => ({
    basket, lastResult, setLastResult,
    add: (l) => setBasket((b) => addToBasket(b, l)),
    remove: (id) => setBasket((b) => removeFromBasket(b, id)),
    clear: () => setBasket([]),
  }), [basket, lastResult]);
  return <BasketContext.Provider value={value}>{children}</BasketContext.Provider>;
}

export function useBasket(): BasketState {
  const v = useContext(BasketContext);
  if (!v) throw new Error('useBasket outside BasketProvider');
  return v;
}
```

`apps/mobile/src/pending-store.ts`:
```ts
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { CheckoutResult, PendingCheckout, PendingCheckoutStore, PurchaseDraft } from '@sah/contracts';

/**
 * Survives closing the app, so an attempt whose reply was lost is finished under the same purchase ID on the next launch.
 * Keyed by person: an attempt must never be resent under a different signed-in persona. One app process, so no lock.
 */
export function asyncStorageCheckoutStore(personId: string): PendingCheckoutStore {
  const k = (name: string) => `sah.checkout.${name}:${personId}`;
  const get = async <T>(name: string): Promise<T | null> => { const raw = await AsyncStorage.getItem(k(name)); return raw ? (JSON.parse(raw) as T) : null; };
  const put = (name: string, v: unknown) => AsyncStorage.setItem(k(name), JSON.stringify(v));
  return {
    load: () => get<PendingCheckout>('pending'),
    save: (p) => put('pending', p),
    clearIf: async (id) => { const p = await get<PendingCheckout>('pending'); if (p?.body.clientIntentId === id) await AsyncStorage.removeItem(k('pending')); },
    loadDraft: () => get<PurchaseDraft>('draft'),
    saveDraft: (d) => put('draft', d),
    loadResult: async (id) => (await get<Record<string, CheckoutResult>>('results'))?.[id] ?? null,
    saveResult: async (r) => {
      const all = (await get<Record<string, CheckoutResult>>('results')) ?? {};
      all[r.clientIntentId] = r;
      await put('results', Object.fromEntries(Object.entries(all).slice(-20))); // the last 20 purchases are enough for stale screens
    },
  };
}
```

`apps/mobile/src/screens/BasketScreen.tsx`:
```tsx
import {
  ApiError, basketToPreview, currentDraft, describeChanges, groupByMaker, newIdempotencyKey, prepareCheckout, resumePendingCheckout, startNewBasket, startRepeatPurchase,
  submitCheckoutOnce, type CheckoutResult, type Offer, type PendingCheckoutStore, type PriceDifference, type PurchaseDraft,
} from '@sah/contracts';
import { formatInstant, formatMoney, isolate } from '@sah/i18n';
import { useRouter } from 'expo-router';
import { useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useApi } from '../api';
import { useBasket } from '../basket';
import { ErrorBanner } from '../components/ErrorBanner';
import { Money } from '../components/Money';
import { PaymentMethodPicker } from '../components/PaymentMethodPicker';
import { useLocale } from '../locale';
import { asyncStorageCheckoutStore } from '../pending-store';

const UNKNOWN_OUTCOME = (e: unknown) => e instanceof ApiError && (e.status === 0 || e.status === 401 || e.status === 408 || e.status === 429 || e.status >= 500);

export function BasketScreen({ store }: { store?: PendingCheckoutStore }) {
  const { client, market, session } = useApi();
  const { basket, remove, clear, setLastResult } = useBasket();
  const { t, locale } = useLocale();
  const router = useRouter();
  const pending = useMemo(() => store ?? asyncStorageCheckoutStore(session?.personId ?? 'anonymous'), [store, session]);
  const [draft, setDraft] = useState<PurchaseDraft | null>(null);
  const [paymentRef, setPaymentRef] = useState<string | null | undefined>(null);
  const [duplicate, setDuplicate] = useState<{ earlier: CheckoutResult; offers: Offer[] } | null>(null);
  const [lookupDown, setLookupDown] = useState<Offer[] | null>(null);
  const [changed, setChanged] = useState<{ offers: Offer[]; differences: PriceDifference[] } | null>(null);
  const [checking, setChecking] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [rejectedCode, setRejectedCode] = useState<string | null>(null);
  const groups = groupByMaker(basket);
  const exponent = market?.currencyExponent ?? 2;
  const money = (minor: number) => isolate(formatMoney(locale, minor, market?.currency ?? 'USD', exponent));

  const show = (result: CheckoutResult, how: { resumed: boolean; alreadySent: boolean }) => {
    setLastResult({ result, tracked: [result], ...how, makerNames: Object.fromEntries(groups.map((g) => [g.makerId, g.makerName])) });
    router.push('/checkout-result');
  };

  // The purchase draft is captured when the screen opens (R2), and an attempt left over from a lost connection or a
  // closed app is finished under its original purchase ID before anything new is sent.
  useEffect(() => {
    void currentDraft(pending).then(setDraft);
    resumePendingCheckout(client, pending).then((r) => { if (r) show(r, { resumed: true, alreadySent: false }); }).catch(() => undefined);
  }, [client, pending]); // eslint-disable-line react-hooks/exhaustive-deps

  /**
   * `accepted`: offers the buyer has already seen and accepted. `repeat`: the buyer chose "Send a new request" after a
   * duplicate warning, the only way to buy the same basket again (R2). `skipDuplicateCheck`: "Send anyway" after the
   * duplicate check could not run, offered only for a purchase with nothing pending or sent.
   */
  const submit = async (opts: { accepted?: Offer[]; repeat?: boolean; skipDuplicateCheck?: boolean } = {}) => {
    if (!market || paymentRef === null || !draft || !session) return;
    setBusy(true); setError(null); setRejectedCode(null); setChecking(false); setLookupDown(null);
    try {
      const useDraft = opts.repeat ? await startRepeatPurchase(pending) : draft;
      if (opts.repeat) setDraft(useDraft);
      const step = await prepareCheckout(client, pending, {
        personId: session.personId, draft: useDraft, groups, previewRequest: basketToPreview(basket, market.id),
        accepted: opts.accepted, skipDuplicateCheck: opts.skipDuplicateCheck || opts.repeat,
      });
      if (step.step === 'unavailable') { setRejectedCode(step.code); return; }
      if (step.step === 'review_changes') { setChanged({ offers: step.offers, differences: step.differences }); return; } // never send terms the buyer has not seen
      if (step.step === 'duplicate') { setDuplicate({ earlier: step.earlier, offers: step.offers }); return; }
      if (step.step === 'duplicate_check_unavailable') { setLookupDown(step.offers); return; }
      setDuplicate(null); setChanged(null);
      const out = await submitCheckoutOnce(client, pending, {
        personId: session.personId, draft: useDraft, marketId: market.id, paymentMethodRef: paymentRef ?? undefined, offers: step.offers,
      }, newIdempotencyKey);
      if (!out.resumed) { clear(); setDraft(await startNewBasket(pending)); }
      show(out.result, out);
    } catch (e) {
      const rejected = e instanceof ApiError ? (e.details.rejected as { code: string }[] | undefined) : undefined;
      if (rejected?.[0]) {
        setRejectedCode(rejected[0].code);
        setDraft(await startRepeatPurchase(pending)); // that purchase ended with nothing placed; the next press is a new purchase
      } else setError(e);
      // A01: the answer is unknown, the attempt is kept, and the next tap or app start finishes that same purchase.
      if (UNKNOWN_OUTCOME(e) && (await pending.load())) setChecking(true);
    } finally { setBusy(false); }
  };

  if (basket.length === 0) return <Text style={styles.page}>{t('basket.empty')}</Text>;
  return (
    <ScrollView contentContainerStyle={styles.page}>
      <Text accessibilityRole="header" style={styles.h1}>{t('basket.title')}</Text>
      <Text>{t('basket.separate_orders')}</Text>
      {groups.map((g) => (
        <View key={g.makerId} style={styles.group}>
          {g.lines.map((l) => (
            <View key={l.listingId} style={styles.row}>
              <Text>{l.quantity} × {l.title}</Text>
              <Pressable accessibilityRole="button" accessibilityLabel={`${t('basket.remove')} ${l.title}`} onPress={() => { remove(l.listingId); setChanged(null); }}><Text>{t('basket.remove')}</Text></Pressable>
            </View>
          ))}
          <View style={styles.row}><Text>{t('checkout.service_fee')}</Text><Money minor={g.serviceFeeMinor} currency={g.lines[0].currency} exponent={exponent} /></View>
          <View style={styles.row}><Text style={styles.strong}>{t('basket.maker_total', { maker: g.makerName })}</Text><Money style={styles.strong} minor={g.totalMinor} currency={g.lines[0].currency} exponent={exponent} /></View>
        </View>
      ))}
      <Text>{t('listing.pickup_only')} · {t('checkout.terms')}</Text>
      <PaymentMethodPicker chosen={paymentRef} onChoose={setPaymentRef} />
      <ErrorBanner error={error} code={rejectedCode} />
      {checking && <Text accessibilityRole="alert">{t('checkout.checking')}</Text>}
      {changed && (
        <View accessibilityRole="alert" style={styles.group}>
          {changed.differences.map((d) => {
            const maker = groups.find((g) => g.makerId === d.makerId)?.makerName ?? '';
            return (
              <View key={d.makerId}>
                {d.wasMinor !== d.nowMinor && <Text>{t('basket.price_changed', { maker, was: money(d.wasMinor), now: money(d.nowMinor) })}</Text>}
                {d.changes.length > 0 && <Text>{t('basket.review_changes', { maker })}</Text>}
                {/* R2: the actual values, for example "Brownie tray now lists: peanut." */}
                {describeChanges(t, d.changes, money).map((line) => <Text key={line}>{line}</Text>)}
              </View>
            );
          })}
          <Pressable accessibilityRole="button" onPress={() => void submit({ accepted: changed.offers })} style={styles.primary}><Text>{t('basket.accept_new_price')}</Text></Pressable>
        </View>
      )}
      {duplicate && (
        <View accessibilityRole="alert" style={styles.group}>
          <Text>{t('duplicate.title', { time: isolate(formatInstant(locale, duplicate.earlier.createdAt, market?.timezone ?? 'UTC')) })}</Text>
          <Pressable accessibilityRole="button" onPress={() => show(duplicate.earlier, { resumed: false, alreadySent: false })} style={styles.primary}><Text>{t('duplicate.view')}</Text></Pressable>
          <Pressable accessibilityRole="button" onPress={() => void submit({ accepted: duplicate.offers, repeat: true })} style={styles.primary}><Text>{t('duplicate.send_new')}</Text></Pressable>
        </View>
      )}
      {lookupDown && (
        <View accessibilityRole="alert" style={styles.group}>
          <Text>{t('duplicate.unavailable')}</Text>
          <Pressable accessibilityRole="button" onPress={() => void submit({ accepted: lookupDown })} style={styles.primary}><Text>{t('duplicate.try_again')}</Text></Pressable>
          <Pressable accessibilityRole="button" onPress={() => void submit({ accepted: lookupDown, skipDuplicateCheck: true })} style={styles.primary}><Text>{t('duplicate.send_anyway')}</Text></Pressable>
        </View>
      )}
      <Pressable accessibilityRole="button" accessibilityState={{ disabled: busy || paymentRef === null || !draft }} disabled={busy || paymentRef === null || !draft} onPress={() => void submit()} style={styles.primary}>
        <Text>{t('checkout.submit')}</Text>
      </Pressable>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { padding: 16, gap: 8 }, h1: { fontSize: 22, fontWeight: '700' }, strong: { fontWeight: '700' },
  group: { padding: 12, borderWidth: 1, borderColor: '#ccc', borderRadius: 10, gap: 6 }, row: { flexDirection: 'row', justifyContent: 'space-between' },
  primary: { padding: 14, borderRadius: 10, borderWidth: 2, alignItems: 'center', minHeight: 48, marginTop: 8 },
});
```

`apps/mobile/src/screens/CheckoutResult.tsx`:
```tsx
import { ApiError, chargeStatus, describeChanges, mergeIntents, newIdempotencyKey, presentOrder, revisionOf, submitCheckoutOnce, totalChargedMinor, type Order, type PendingCheckoutStore } from '@sah/contracts';
import { formatMoney, isolate } from '@sah/i18n';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useApi } from '../api';
import { useBasket, type LastResult } from '../basket';
import { asyncStorageCheckoutStore } from '../pending-store';
import { ErrorBanner } from '../components/ErrorBanner';
import { Money } from '../components/Money';
import { usePolling } from '../hooks';
import { useLocale } from '../locale';

/** One row per maker: its own status, its own total and what it has actually charged (p.8). */
export function CheckoutResult({ store }: { store?: PendingCheckoutStore } = {}) {
  const { client, market, session } = useApi();
  const { lastResult, setLastResult } = useBasket();
  const { t, locale } = useLocale();
  const router = useRouter();
  const pending = useMemo(() => store ?? asyncStorageCheckoutStore(session?.personId ?? 'anonymous'), [store, session]);
  const [orders, setOrders] = useState<Record<string, Order>>({});
  const [error, setError] = useState<unknown>(null);
  /** A07, R2: a maker whose terms changed gets its own revision of the purchase once the buyer accepts, on the original card. Other makers are untouched. */
  const tracked = lastResult ? (lastResult.tracked ?? [lastResult.result]) : [];
  const acceptNewPrice = async (r: LastResult['result']['rejected'][number]) => {
    if (!lastResult || !r.offer || !session) return;
    setError(null);
    const original = tracked.find((i) => i.rejected.some((x) => x.makerId === r.makerId && x.offer?.offerId === r.offer?.offerId)) ?? lastResult.result;
    if (!original.paymentMethodRef) { setError(new ApiError(422, 'payment_method_required')); return; }
    try {
      const { result } = await submitCheckoutOnce(client, pending, {
        personId: session.personId, ...revisionOf(original, r.makerId), marketId: original.marketId, paymentMethodRef: original.paymentMethodRef, offers: [r.offer],
      }, newIdempotencyKey);
      const next = [...tracked, result]; // a 202 here is tracked like the first purchase until every maker has an outcome
      setLastResult({ ...lastResult, tracked: next, result: mergeIntents(next) });
    } catch (e) { setError(e); }
  };
  const load = useCallback(async () => {
    if (!lastResult) return;
    const list = lastResult.tracked ?? [lastResult.result];
    // A01, R2: every purchase on this screen that is still being placed refreshes from the server until each maker has an outcome.
    if (list.some((i) => i.status === 'processing')) {
      const fresh = await Promise.all(list.map((i) => (i.status === 'processing' ? client.intent(i.clientIntentId) : Promise.resolve(i))));
      if (fresh.some((f, k) => f.status !== list[k].status || f.orders.length !== list[k].orders.length)) { setLastResult({ ...lastResult, tracked: fresh, result: mergeIntents(fresh) }); return; }
    }
    const entries = await Promise.all(lastResult.result.orders.map(async (o) => [o.sellerOrderId, await client.order(o.sellerOrderId)] as const));
    setOrders(Object.fromEntries(entries));
  }, [client, lastResult, setLastResult]);
  useEffect(() => { void load(); }, [load]);
  usePolling(load, 5000);
  if (!lastResult) return null;
  const exponent = market?.currencyExponent ?? 2;
  const money = (m: number) => isolate(formatMoney(locale, m, market?.currency ?? 'USD', exponent));
  return (
    <ScrollView contentContainerStyle={styles.page}>
      <Text accessibilityRole="header" style={styles.h1}>{t('result.title')}</Text>
      {lastResult.resumed && <Text accessibilityRole="alert">{t('result.earlier_request')}</Text>}
      {lastResult.alreadySent && <Text accessibilityRole="alert">{t('result.already_sent')}</Text>}
      {lastResult.result.status === 'processing' && <Text accessibilityRole="alert">{t('result.processing')}</Text>}
      {lastResult.result.orders.map((o) => {
        const order = orders[o.sellerOrderId];
        const charge = order ? chargeStatus(order) : { key: 'charge.not_yet' as const, amountMinor: null };
        const amount = charge.amountMinor !== null ? isolate(formatMoney(locale, charge.amountMinor, order?.currency ?? 'USD', exponent)) : '';
        return (
          <Pressable key={o.sellerOrderId} accessibilityRole="link" onPress={() => router.push(`/orders/${o.sellerOrderId}`)} style={styles.card}>
            <Text style={styles.strong}>{lastResult.makerNames[o.makerId] ?? order?.maker.publicName}</Text>
            <Text>{order ? t(presentOrder(order, 'customer').titleKey) : t('order.title.submitted')}</Text>
            <Money minor={o.totalMinor} currency={order?.currency ?? 'USD'} exponent={exponent} />
            <Text testID={`charge-${o.makerId}`}>{t(charge.key, { amount })}</Text>
          </Pressable>
        );
      })}
      {lastResult.result.rejected.map((r, i) => {
        const name = (r.makerId && lastResult.makerNames[r.makerId]) || r.makerId || '';
        return (
          <View key={`${r.makerId ?? 'none'}-${i}`} style={styles.card}>
            <Text style={styles.strong}>{name}</Text>
            {r.offer ? (
              <>
                {r.previousTotalMinor !== r.offer.totalMinor && <Text>{t('basket.price_changed', { maker: name, was: money(r.previousTotalMinor ?? 0), now: money(r.offer.totalMinor) })}</Text>}
                {describeChanges(t, r.changes ?? [], money).map((line) => <Text key={line}>{line}</Text>)}
                <Pressable accessibilityRole="button" onPress={() => void acceptNewPrice(r)} style={styles.button}><Text>{t('basket.accept_new_price')}</Text></Pressable>
              </>
            ) : (
              <>
                <Text>{t('result.rejected')}</Text>
                <ErrorBanner code={r.code} />
              </>
            )}
          </View>
        );
      })}
      <ErrorBanner error={error} />
      <Text style={styles.strong} testID="total-charged">
        {t('result.total_charged', { amount: isolate(formatMoney(locale, totalChargedMinor(Object.values(orders)), Object.values(orders)[0]?.currency ?? 'USD', exponent)) })}
      </Text>
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { padding: 16, gap: 8 }, h1: { fontSize: 22, fontWeight: '700' }, strong: { fontWeight: '700' },
  card: { padding: 12, borderWidth: 1, borderColor: '#ccc', borderRadius: 10, gap: 4 },
  button: { padding: 14, borderRadius: 10, borderWidth: 2, alignItems: 'center', minHeight: 48 },
});
```

`apps/mobile/src/components/PaymentVerification.tsx` (fake provider here; Task 10 replaces it to add Stripe):
```tsx
import type { PaymentAction } from '@sah/contracts';
import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useApi } from '../api';
import { useLocale } from '../locale';
import { ErrorBanner } from './ErrorBanner';

/** Finishes bank verification on the same charge (DL-07), then asks the server to re-check it. Never starts a new charge. */
export function PaymentVerification({ orderId, onDone }: { orderId: string; onDone: () => void }) {
  const { client } = useApi();
  const { t } = useLocale();
  const [action, setAction] = useState<PaymentAction | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => { client.paymentAction(orderId).then(setAction, setError); }, [client, orderId]);
  const finish = async (outcome: 'succeeded' | 'failed') => {
    try {
      await client.dev.approvePaymentAction(orderId, outcome); // plays the bank's page in the sandbox
      await client.completePaymentAction(orderId);
      onDone();
    } catch (e) { setError(e); }
  };
  if (!action) return <ErrorBanner error={error} />;
  if (action.provider !== 'fake') return <ErrorBanner code="no_payment_action" />;
  return (
    <View style={styles.box}>
      <Pressable accessibilityRole="button" onPress={() => void finish('succeeded')} style={styles.button}><Text>{t('payment.approve_test_verification')}</Text></Pressable>
      <Pressable accessibilityRole="button" onPress={() => void finish('failed')} style={styles.button}><Text>{t('payment.reject_test_verification')}</Text></Pressable>
      <ErrorBanner error={error} />
    </View>
  );
}

const styles = StyleSheet.create({ box: { gap: 8 }, button: { padding: 14, borderRadius: 10, borderWidth: 1, minHeight: 48 } });
```

`apps/mobile/src/screens/OrderDetail.tsx`:
```tsx
import { presentOrder, type NextAction, type Order } from '@sah/contracts';
import { isolate } from '@sah/i18n';
import { useCallback, useEffect, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { useApi } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { Money } from '../components/Money';
import { OrderCard } from '../components/OrderCard';
import { PaymentMethodPicker } from '../components/PaymentMethodPicker';
import { PaymentVerification } from '../components/PaymentVerification';
import { useAnnounce, usePolling } from '../hooks';
import { useLocale } from '../locale';

const TERMINAL = ['completed', 'canceled', 'declined', 'expired'];

export function OrderDetail({ orderId, viewer, footer }: { orderId: string; viewer: 'customer' | 'maker'; footer?: (order: Order, reload: () => Promise<void>) => React.ReactNode }) {
  const { client, market } = useApi();
  const { t } = useLocale();
  const [state, setState] = useState<{ order: Order; fetchedAtMs: number } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState<string | null>(null);
  const [choosingCard, setChoosingCard] = useState(false);
  const [verifying, setVerifying] = useState(false);

  const load = useCallback(async () => {
    try { setState({ order: await client.order(orderId), fetchedAtMs: Date.now() }); } catch (e) { setError(e); }
  }, [client, orderId]);
  useEffect(() => { void load(); }, [load]);
  usePolling(load, state && !TERMINAL.includes(state.order.status) ? 3000 : null);
  useAnnounce(state ? t(presentOrder(state.order, viewer).announceKey) : null);

  const act = async (action: NextAction) => {
    if (!state) return;
    setBusy(true); setError(null);
    try {
      if (action === 'cancel') await client.cancel(orderId, state.order.version);
      if (action === 'retry_payment') setChoosingCard(true); // the customer may switch cards before retrying
      if (action === 'complete_payment_action') setVerifying(true);
      if (action === 'show_handoff_code') setCode((await client.handoffCode(orderId)).code);
      if (action === 'confirm_handoff') await client.confirmHandoff(orderId);
      if (action === 'accept') await client.accept(orderId, state.order.version);
      if (action === 'decline') await client.decline(orderId, state.order.version, 'Declined by maker');
    } catch (e) { setError(e); } finally { setBusy(false); await load(); }
  };

  const retryWith = async (paymentMethodRef: string | undefined) => {
    setError(null);
    try { await client.retryPayment(orderId, paymentMethodRef); } catch (e) { setError(e); } finally { setChoosingCard(false); await load(); }
  };

  if (!state) return <ErrorBanner error={error} />;
  const { order } = state;
  const exponent = market?.currencyExponent ?? 2;
  return (
    <ScrollView contentContainerStyle={styles.page}>
      <OrderCard order={order} viewer={viewer} fetchedAtMs={state.fetchedAtMs} onAction={(a) => void act(a)} busy={busy} />
      <ErrorBanner error={error} />
      {choosingCard && (
        <View>
          <Text accessibilityRole="header" style={styles.h2}>{t('payment.choose_card')}</Text>
          <PaymentMethodPicker chosen={null} onChoose={(ref) => void retryWith(ref)} />
        </View>
      )}
      {verifying && <PaymentVerification orderId={orderId} onDone={() => { setVerifying(false); void load(); }} />}
      {code && (
        <View style={styles.code} accessible accessibilityLabel={`${t('handoff.code_label')} ${code.split('').join(' ')}`}>
          <Text>{t('handoff.code_label')}</Text>
          <Text testID="pickup-code" style={styles.codeText}>{isolate(code)}</Text>
        </View>
      )}
      {order.pickup?.instructions && <Text>{order.pickup.instructions}</Text>}
      {footer?.(order, load)}
      <Text accessibilityRole="header" style={styles.h2}>{t('receipt.title')}</Text>
      {order.items.map((i) => (
        <View key={i.lineId} style={styles.row}><Text>{i.quantity} × {i.title}</Text><Money minor={i.netMinor} currency={order.currency} exponent={exponent} /></View>
      ))}
      <View style={styles.row}><Text>{t('checkout.service_fee')}</Text><Money minor={order.totals.serviceFeeMinor} currency={order.currency} exponent={exponent} /></View>
      <View style={styles.row}><Text>{t('checkout.total')}</Text><Money minor={order.totals.totalMinor} currency={order.currency} exponent={exponent} /></View>
      {order.payment.refunds.length > 0 && <Text accessibilityRole="header" style={styles.h2}>{t('receipt.refunds')}</Text>}
      {order.payment.refunds.map((r, i) => (
        <View key={i} style={styles.row}><Text>{t(`refund.status.${r.status}`)}</Text><Money minor={r.amountMinor} currency={order.currency} exponent={exponent} /></View>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { padding: 16, gap: 8 }, h2: { fontSize: 18, fontWeight: '700', marginTop: 12 }, row: { flexDirection: 'row', justifyContent: 'space-between' },
  code: { padding: 16, borderWidth: 2, borderRadius: 10, alignItems: 'center' }, codeText: { fontSize: 32, letterSpacing: 6, fontWeight: '700' },
});
```

`apps/mobile/src/screens/MyOrders.tsx`:
```tsx
import type { CheckoutResult, Order } from '@sah/contracts';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';
import { useApi } from '../api';
import { useBasket } from '../basket';
import { ErrorBanner } from '../components/ErrorBanner';
import { OrderCard } from '../components/OrderCard';
import { usePolling } from '../hooks';
import { useLocale } from '../locale';

/**
 * One card per seller order (p.8), plus every checkout of the account with each maker's outcome: still being placed,
 * placed, not placed, or mixed. A buyer who reinstalled the app or switched device finds any purchase here (A01, R2).
 */
export function MyOrders() {
  const { client } = useApi();
  const { setLastResult } = useBasket();
  const { t } = useLocale();
  const router = useRouter();
  const [state, setState] = useState<{ orders: Order[]; checkouts: CheckoutResult[]; nextCursor: string | null; fetchedAtMs: number } | null>(null);
  const [older, setOlder] = useState<{ checkouts: CheckoutResult[]; nextCursor: string | null }>({ checkouts: [], nextCursor: null });
  const [error, setError] = useState<unknown>(null);
  // R2: every checkout, including mixed ones where one maker was not placed; polling refreshes the newest page, "Show older" pages back.
  const load = useCallback(async () => {
    try {
      const [o, c] = await Promise.all([client.orders(), client.intents()]);
      setState({ orders: o.orders, checkouts: c.intents, nextCursor: c.nextCursor, fetchedAtMs: Date.now() });
    } catch (e) { setError(e); }
  }, [client]);
  const loadOlder = async () => {
    const from = older.nextCursor ?? state?.nextCursor;
    if (!from) return;
    try { const page = await client.intents(from); setOlder((prev) => ({ checkouts: [...prev.checkouts, ...page.intents], nextCursor: page.nextCursor })); } catch (e) { setError(e); }
  };
  useEffect(() => { void load(); }, [load]);
  usePolling(load, 5000);
  const open = (c: CheckoutResult) => { setLastResult({ result: c, tracked: [c], resumed: false, makerNames: {} }); router.push('/checkout-result'); };
  const all = [...(state?.checkouts ?? []), ...older.checkouts.filter((c) => !state?.checkouts.some((s) => s.clientIntentId === c.clientIntentId))];
  const summary = (c: CheckoutResult) => (c.status === 'processing' ? t('orders.checkout_processing')
    : c.orders.length === 0 ? t('orders.checkout_rejected') : c.rejected.length > 0 ? t('orders.checkout_mixed') : t('orders.maker_placed'));
  const more = older.nextCursor ?? (older.checkouts.length === 0 ? state?.nextCursor : null);
  return (
    <ScrollView contentContainerStyle={styles.page}>
      <Text accessibilityRole="header" style={styles.h1}>{t('nav.orders')}</Text>
      <ErrorBanner error={error} />
      {all.length > 0 && (
        <View style={styles.group}>
          <Text accessibilityRole="header" style={styles.h2}>{t('orders.checkouts')}</Text>
          {all.map((c) => (
            <View key={c.clientIntentId} testID={`checkout-${c.clientIntentId}`}>
              <Pressable accessibilityRole="button" accessibilityLabel={`${summary(c)}, ${t('orders.view_checkout')}`} onPress={() => open(c)} style={styles.row}>
                <Text>{summary(c)}</Text>
                <Text>{t('orders.view_checkout')}</Text>
              </Pressable>
              {c.orders.map((o) => <Text key={o.sellerOrderId}>{t('orders.maker_placed')}</Text>)}
              {c.rejected.map((r, i) => <Text key={`r-${i}`}>{t('orders.maker_not_placed')}: {t(`errors.${r.code}`)}</Text>)}
              {c.pendingMakers.map((m, i) => <Text key={`p-${m ?? i}`}>{t('orders.maker_pending')}</Text>)}
            </View>
          ))}
          {more && <Pressable accessibilityRole="button" onPress={() => void loadOlder()} style={styles.row}><Text>{t('orders.load_more')}</Text></Pressable>}
        </View>
      )}
      {state?.orders.map((o) => (
        <Pressable key={o.id} accessibilityRole="link" onPress={() => router.push(`/orders/${o.id}`)}>
          <OrderCard order={o} viewer="customer" fetchedAtMs={state.fetchedAtMs} />
        </Pressable>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { padding: 16, gap: 8 }, h1: { fontSize: 22, fontWeight: '700' }, h2: { fontSize: 18, fontWeight: '700' },
  group: { padding: 12, borderWidth: 1, borderColor: '#ccc', borderRadius: 10, gap: 6 }, row: { flexDirection: 'row', justifyContent: 'space-between', minHeight: 48, alignItems: 'center' },
});
```

Route files:

`apps/mobile/app/discover.tsx`:
```tsx
import { Discover } from '../src/screens/Discover';
export default Discover;
```
`apps/mobile/app/listing/[id].tsx`:
```tsx
import { useLocalSearchParams } from 'expo-router';
import { ListingDetail } from '../../src/screens/ListingDetail';
export default function ListingRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <ListingDetail listingId={id} />;
}
```
`apps/mobile/app/orders/index.tsx`:
```tsx
import { MyOrders } from '../../src/screens/MyOrders';
export default MyOrders;
```
`apps/mobile/app/orders/[id].tsx`:
```tsx
import { useLocalSearchParams } from 'expo-router';
import { OrderDetail } from '../../src/screens/OrderDetail';
export default function OrderRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return <OrderDetail orderId={id} viewer="customer" />;
}
```

`apps/mobile/app/basket.tsx`:
```tsx
import { BasketScreen } from '../src/screens/BasketScreen';
export default function BasketRoute() { return <BasketScreen />; }
```
`apps/mobile/app/checkout-result.tsx`:
```tsx
import { CheckoutResult } from '../src/screens/CheckoutResult';
export default function CheckoutResultRoute() { return <CheckoutResult />; }
```

Install the storage package that keeps an unanswered purchase attempt across app restarts, and mock it in Jest:
```bash
cd apps/mobile && npx expo install @react-native-async-storage/async-storage react-native-get-random-values && cd ../..
```
Append to `apps/mobile/jest.setup.ts`:
```ts
jest.mock('@react-native-async-storage/async-storage', () => require('@react-native-async-storage/async-storage/jest/async-storage-mock'));
```

Replace `apps/mobile/app/_layout.tsx` so every screen shares one basket:
```tsx
import { Stack } from 'expo-router';
import { ApiProvider } from '../src/api';
import { BasketProvider } from '../src/basket';
import { SandboxBanner } from '../src/components/SandboxBanner';
import { LocaleProvider } from '../src/locale';

export default function RootLayout() {
  return (
    <ApiProvider>
      <LocaleProvider>
        <BasketProvider>
          <SandboxBanner />
          <Stack screenOptions={{ headerShown: true, title: 'Online Cook Portal' }} />
        </BasketProvider>
      </LocaleProvider>
    </ApiProvider>
  );
}
```
In `apps/mobile/src/screens/Home.tsx`, add `['nav.basket', '/basket']` to the `links` array, after `['nav.discover', '/discover']`.

- [ ] **Step 4: Run tests to verify they pass**

Run (from `apps/mobile`): `npm test`
Expected: PASS (shell 3 + customer 15).

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(mobile): discovery, allergen display, checkout, order status with server countdown and recovery"
```

---

### Task 6: Mobile maker journey — request queue, accept/decline, pickup code entry, statement (T07 client, T11 client, T12 client)

**Files:**
- Create: `apps/mobile/src/components/CodeEntry.tsx`, `apps/mobile/src/components/MakerCancelConfirm.tsx`, `apps/mobile/src/screens/MakerQueue.tsx`, `apps/mobile/src/screens/MakerStatement.tsx`
- Create: `apps/mobile/app/maker/queue.tsx`, `app/maker/orders/[id].tsx`, `app/maker/statement.tsx`
- Test: `apps/mobile/__tests__/maker.test.tsx`

**Interfaces:**
- Consumes: `OrderCard`, `OrderDetail`, `Money`, `ErrorBanner` (Task 5); `Statement` (Task 1).
- Produces: `CodeEntry({orderId, onDone})`, `MakerCancelConfirm({order, onDone})`, `MakerQueue()`, `MakerStatement()`.
- Behavior: on a confirmed order before handoff, the maker taps "Cancel this order", chooses whether the item goes back into stock, and confirms. The server refunds the customer's full total once and charges the maker the actual card fee (Plan 01 Task 14). This is in the first slice because the founders' first financial demo cancels from the maker's own screen.

- [ ] **Step 1: Write the failing test**

`apps/mobile/__tests__/maker.test.tsx`:
```tsx
import { ApiError, type Order } from '@sah/contracts';
import { fireEvent, screen, waitFor } from '@testing-library/react-native';
import { CodeEntry } from '../src/components/CodeEntry';
import { MakerCancelConfirm } from '../src/components/MakerCancelConfirm';
import { MakerQueue } from '../src/screens/MakerQueue';
import { MakerStatement } from '../src/screens/MakerStatement';
import { fakeClient, renderWithProviders } from './helpers';

const pending: Order = {
  id: 'o1', sessionId: 's1', status: 'maker_pending', paymentStatus: 'none', cancellationRequested: false, cancelReason: null,
  maker: { id: 'm1', publicName: 'Maker A Sweets (sandbox)', locality: 'Perry Hall, MD' }, method: 'pickup', currency: 'USD', items: [],
  totals: { netProductMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 0, taxMinor: 0, totalMinor: 2120, commissionMinor: 320, makerPayableMinor: 1680 },
  deadlines: { bufferEndsAt: '2026-12-07T15:05:00.000Z', responseDeadlineAt: '2026-12-07T15:35:00.000Z', retryDeadlineAt: null },
  payment: { attempts: [], refunds: [] }, pickup: null, version: 2, createdAt: '2026-12-07T15:00:00.000Z', confirmedAt: null, completedAt: null,
  nextActions: ['accept', 'decline'], serverNow: '2026-12-07T15:05:00.000Z',
};

describe('maker screens', () => {
  it('accepts a released request with its current version', async () => {
    const accept = jest.fn(async () => ({ operationId: 'op1', operationUrl: '/v1/operations/op1', order: { ...pending, status: 'accepted' as const, nextActions: [] } }));
    renderWithProviders(<MakerQueue />, { client: fakeClient({ makerQueue: jest.fn(async () => ({ orders: [pending] })), accept }) });
    expect(await screen.findByText('New request')).toBeTruthy();
    fireEvent.press(screen.getByRole('button', { name: 'Accept' }));
    await waitFor(() => expect(accept).toHaveBeenCalledWith('o1', 2));
  });

  it('shows attempts left after a wrong pickup code', async () => {
    const submitCode = jest.fn(async () => { throw new ApiError(422, 'invalid_code', { remainingAttempts: 4 }); });
    renderWithProviders(<CodeEntry orderId="o1" onDone={jest.fn()} />, { client: fakeClient({ submitCode }) });
    fireEvent.changeText(screen.getByLabelText('Customer code'), '000000');
    fireEvent.press(screen.getByRole('button', { name: 'Complete pickup' }));
    expect(await screen.findByText('That code is not right.')).toBeTruthy();
    expect(screen.getByText('4 attempts left')).toBeTruthy();
  });

  it('shows the statement with commission, net and earning reason', async () => {
    const statement = jest.fn(async () => ({
      currency: 'USD',
      lines: [{ sellerOrderId: 'o1', createdAt: '2026-12-07T15:00:00.000Z', orderStatus: 'completed' as const, productNetMinor: 2000, commissionMinor: 320, deliveryMinor: 0,
        makerPayableMinor: 1680, payableStatus: 'earned' as const, payableMinor: 1680, eligibleAt: '2026-12-09T15:00:00.000Z', providerRef: 'pi_fake_1', earningReason: 'verified_handoff' }],
      adjustments: [], totals: { pendingMinor: 0, earnedMinor: 1680, adjustmentsMinor: 0, ledgerOwedToMakerMinor: 1680 },
    }));
    renderWithProviders(<MakerStatement />, { client: fakeClient({ statement }) });
    expect(await screen.findByText('Pickup verified')).toBeTruthy();
    expect(screen.getAllByText('\u2068$16.80\u2069').length).toBeGreaterThan(0);
    expect(screen.getByText('\u2068$3.20\u2069')).toBeTruthy();
  });

  it('cancels a confirmed order before pickup only after a stock choice and a confirmation', async () => {
    const confirmed: Order = { ...pending, status: 'confirmed', paymentStatus: 'succeeded', version: 4, nextActions: ['enter_handoff_code', 'confirm_handoff', 'maker_cancel'] };
    const makerCancel = jest.fn(async () => ({ ...confirmed, status: 'canceled' as const, cancelReason: 'maker_canceled', nextActions: [], version: 5 }));
    const onDone = jest.fn();
    renderWithProviders(<MakerCancelConfirm order={confirmed} onDone={onDone} />, { client: fakeClient({ makerCancel }) });
    fireEvent.press(screen.getByRole('button', { name: 'Cancel this order' }));
    expect(screen.getByText('The customer gets a full refund of \u2068$21.20\u2069. The card processing fee is charged to you.')).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Yes, cancel and refund' }).props.accessibilityState.disabled).toBe(true);
    fireEvent.press(screen.getByRole('radio', { name: 'Put the item back in stock' }));
    fireEvent.press(screen.getByRole('button', { name: 'Yes, cancel and refund' }));
    await waitFor(() => expect(makerCancel).toHaveBeenCalledWith('o1', 4, 'Canceled by maker before pickup', 'return_to_stock'));
    expect(onDone).toHaveBeenCalled();
  });

  it('offers no cancel button once the order is past handoff', () => {
    renderWithProviders(<MakerCancelConfirm order={{ ...pending, status: 'completed', nextActions: [] }} onDone={jest.fn()} />, { client: fakeClient() });
    expect(screen.queryByRole('button', { name: 'Cancel this order' })).toBeNull();
  });
});
```

Run (from `apps/mobile`): `npm test` → Expected: FAIL, maker components missing.

- [ ] **Step 2: Implement maker components and screens**

`apps/mobile/src/components/CodeEntry.tsx`:
```tsx
import { ApiError } from '@sah/contracts';
import { normalizeDigits } from '@sah/i18n';
import { useState } from 'react';
import { Pressable, StyleSheet, Text, TextInput, View } from 'react-native';
import { useApi } from '../api';
import { useLocale } from '../locale';
import { ErrorBanner } from './ErrorBanner';

export function CodeEntry({ orderId, onDone }: { orderId: string; onDone: () => void }) {
  const { client } = useApi();
  const { t } = useLocale();
  const [code, setCode] = useState('');
  const [error, setError] = useState<unknown>(null);
  const [left, setLeft] = useState<number | null>(null);
  const submit = async () => {
    setError(null);
    try {
      await client.submitCode(orderId, code);
      onDone();
    } catch (e) {
      setError(e);
      if (e instanceof ApiError && typeof e.details.remainingAttempts === 'number') setLeft(e.details.remainingAttempts);
    }
  };
  return (
    <View style={styles.box}>
      <TextInput accessibilityLabel={t('handoff.enter_code')} placeholder={t('handoff.enter_code')} keyboardType="number-pad" maxLength={6}
        value={code} onChangeText={(v) => setCode(normalizeDigits(v))} style={styles.input} /> {/* ٤٨٢٩١٣ is accepted as 482913 */}
      <Pressable accessibilityRole="button" onPress={() => void submit()} style={styles.button}><Text>{t('handoff.submit')}</Text></Pressable>
      <ErrorBanner error={error} />
      {left !== null && <Text>{t('handoff.attempts_left', { count: left })}</Text>}
    </View>
  );
}

const styles = StyleSheet.create({
  box: { gap: 8, paddingVertical: 8 }, input: { borderWidth: 1, borderRadius: 8, padding: 12, fontSize: 24, letterSpacing: 4, minHeight: 48 },
  button: { padding: 14, borderRadius: 10, borderWidth: 2, alignItems: 'center', minHeight: 48 },
});
```

`apps/mobile/src/components/MakerCancelConfirm.tsx`:
```tsx
import type { Order } from '@sah/contracts';
import { formatMoney, isolate } from '@sah/i18n';
import { useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useApi } from '../api';
import { useLocale } from '../locale';
import { ErrorBanner } from './ErrorBanner';

type Disposition = 'return_to_stock' | 'waste';

/**
 * p.14: the maker cancels a confirmed order before handoff. The customer is refunded the full total once; the actual
 * card fee is charged to the maker. Two steps (choose what happens to the item, then confirm), because it cannot be undone.
 */
export function MakerCancelConfirm({ order, onDone }: { order: Order; onDone: () => void }) {
  const { client, market } = useApi();
  const { t, locale } = useLocale();
  const [open, setOpen] = useState(false);
  const [disposition, setDisposition] = useState<Disposition | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  if (!order.nextActions.includes('maker_cancel')) return null;
  const confirm = async () => {
    if (!disposition) return;
    setBusy(true); setError(null);
    try {
      await client.makerCancel(order.id, order.version, 'Canceled by maker before pickup', disposition);
      setOpen(false);
      onDone();
    } catch (e) { setError(e); } finally { setBusy(false); }
  };
  if (!open) {
    return <Pressable accessibilityRole="button" onPress={() => setOpen(true)} style={styles.button}><Text>{t('action.maker_cancel')}</Text></Pressable>;
  }
  const amount = isolate(formatMoney(locale, order.totals.totalMinor, order.currency, market?.currencyExponent ?? 2));
  return (
    <View style={styles.box}>
      <Text accessibilityRole="header" style={styles.strong}>{t('maker_cancel.title')}</Text>
      <Text>{t('maker_cancel.explain', { amount })}</Text>
      {(['return_to_stock', 'waste'] as const).map((d) => (
        <Pressable key={d} accessibilityRole="radio" accessibilityState={{ selected: disposition === d }} accessibilityLabel={t(`maker_cancel.${d}`)}
          onPress={() => setDisposition(d)} style={[styles.option, disposition === d && styles.selected]}>
          <Text>{t(`maker_cancel.${d}`)}</Text>
        </Pressable>
      ))}
      <Pressable accessibilityRole="button" accessibilityState={{ disabled: busy || !disposition }} disabled={busy || !disposition} onPress={() => void confirm()} style={styles.button}>
        <Text>{t('maker_cancel.confirm')}</Text>
      </Pressable>
      <Pressable accessibilityRole="button" onPress={() => setOpen(false)} style={styles.button}><Text>{t('maker_cancel.keep')}</Text></Pressable>
      <ErrorBanner error={error} />
    </View>
  );
}

const styles = StyleSheet.create({
  box: { gap: 8, padding: 12, borderWidth: 2, borderColor: '#b91c1c', borderRadius: 10 }, strong: { fontWeight: '700' },
  option: { padding: 12, borderWidth: 1, borderRadius: 8, minHeight: 48 }, selected: { borderWidth: 3 },
  button: { padding: 14, borderRadius: 10, borderWidth: 2, alignItems: 'center', minHeight: 48 },
});
```

`apps/mobile/src/screens/MakerQueue.tsx`:
```tsx
import type { NextAction, Order } from '@sah/contracts';
import { useRouter } from 'expo-router';
import { useCallback, useEffect, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text } from 'react-native';
import { useApi } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { OrderCard } from '../components/OrderCard';
import { usePolling } from '../hooks';
import { useLocale } from '../locale';

export function MakerQueue() {
  const { client } = useApi();
  const { t } = useLocale();
  const router = useRouter();
  const [state, setState] = useState<{ orders: Order[]; fetchedAtMs: number } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const load = useCallback(async () => {
    try { setState({ orders: (await client.makerQueue()).orders, fetchedAtMs: Date.now() }); } catch (e) { setError(e); }
  }, [client]);
  useEffect(() => { void load(); }, [load]);
  usePolling(load, 5000);
  const act = async (o: Order, a: NextAction) => {
    setBusy(true); setError(null);
    try {
      if (a === 'accept') await client.accept(o.id, o.version);
      if (a === 'decline') await client.decline(o.id, o.version, 'Declined by maker');
    } catch (e) { setError(e); } finally { setBusy(false); await load(); }
  };
  return (
    <ScrollView contentContainerStyle={styles.page}>
      <Text accessibilityRole="header" style={styles.h1}>{t('nav.queue')}</Text>
      <ErrorBanner error={error} />
      {state?.orders.map((o) => (
        <Pressable key={o.id} accessibilityRole="link" onPress={() => router.push(`/maker/orders/${o.id}`)}>
          <OrderCard order={o} viewer="maker" fetchedAtMs={state.fetchedAtMs} busy={busy} onAction={(a) => void act(o, a)} />
        </Pressable>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({ page: { padding: 16, gap: 8 }, h1: { fontSize: 22, fontWeight: '700' } });
```

`apps/mobile/src/screens/MakerStatement.tsx`:
```tsx
import type { Statement } from '@sah/contracts';
import { formatInstant } from '@sah/i18n';
import { useEffect, useState } from 'react';
import { ScrollView, StyleSheet, Text, View } from 'react-native';
import { useApi } from '../api';
import { ErrorBanner } from '../components/ErrorBanner';
import { Money } from '../components/Money';
import { useLocale } from '../locale';

export function MakerStatement() {
  const { client, market } = useApi();
  const { t, locale } = useLocale();
  const [data, setData] = useState<Statement | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => { client.statement().then(setData, setError); }, [client]);
  if (!data) return <ErrorBanner error={error} />;
  const exp = market?.currencyExponent ?? 2;
  return (
    <ScrollView contentContainerStyle={styles.page}>
      <Text accessibilityRole="header" style={styles.h1}>{t('statement.title')}</Text>
      <View style={styles.row}><Text>{t('statement.pending')}</Text><Money minor={data.totals.pendingMinor} currency={data.currency} exponent={exp} /></View>
      <View style={styles.row}><Text>{t('statement.earned')}</Text><Money minor={data.totals.earnedMinor} currency={data.currency} exponent={exp} /></View>
      {data.lines.map((l) => (
        <View key={l.sellerOrderId} style={styles.card}>
          <Text style={styles.strong}>{t(`statement.earning_reason.${l.earningReason}`)}</Text>
          <View style={styles.row}><Text>{t('checkout.products')}</Text><Money minor={l.productNetMinor} currency={data.currency} exponent={exp} /></View>
          <View style={styles.row}><Text>{t('statement.commission')}</Text><Money minor={l.commissionMinor} currency={data.currency} exponent={exp} /></View>
          <View style={styles.row}><Text>{t('statement.you_receive')}</Text><Money minor={l.makerPayableMinor} currency={data.currency} exponent={exp} /></View>
          {l.eligibleAt && market && <Text>{t('statement.eligible_on', { time: formatInstant(locale, l.eligibleAt, market.timezone) })}</Text>}
          {l.providerRef && <Text selectable>{l.providerRef}</Text>}
        </View>
      ))}
      {data.adjustments.length > 0 && <Text accessibilityRole="header" style={styles.strong}>{t('statement.adjustments')}</Text>}
      {data.adjustments.map((a, i) => (
        <View key={i} style={styles.row}><Text>{a.reason}</Text><Money minor={a.amountMinor} currency={data.currency} exponent={exp} /></View>
      ))}
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  page: { padding: 16, gap: 8 }, h1: { fontSize: 22, fontWeight: '700' }, strong: { fontWeight: '700' },
  row: { flexDirection: 'row', justifyContent: 'space-between' }, card: { padding: 12, borderWidth: 1, borderColor: '#ccc', borderRadius: 10, gap: 4 },
});
```

Route files:

`apps/mobile/app/maker/queue.tsx`:
```tsx
import { MakerQueue } from '../../src/screens/MakerQueue';
export default MakerQueue;
```
`apps/mobile/app/maker/statement.tsx`:
```tsx
import { MakerStatement } from '../../src/screens/MakerStatement';
export default MakerStatement;
```
`apps/mobile/app/maker/orders/[id].tsx`:
```tsx
import { useLocalSearchParams } from 'expo-router';
import { CodeEntry } from '../../../src/components/CodeEntry';
import { MakerCancelConfirm } from '../../../src/components/MakerCancelConfirm';
import { OrderDetail } from '../../../src/screens/OrderDetail';

export default function MakerOrderRoute() {
  const { id } = useLocalSearchParams<{ id: string }>();
  return (
    <OrderDetail orderId={id} viewer="maker"
      footer={(order, reload) => (
        <>
          {order.nextActions.includes('enter_handoff_code') && <CodeEntry orderId={order.id} onDone={() => void reload()} />}
          <MakerCancelConfirm order={order} onDone={() => void reload()} />
        </>
      )} />
  );
}
```

- [ ] **Step 3: Run tests to verify they pass**

Run (from `apps/mobile`): `npm test`
Expected: PASS (all mobile suites).

- [ ] **Step 4: Commit**

```bash
git add -A
git commit -m "feat(mobile): maker request queue, pickup code entry, cancel-before-pickup with refund, and earnings statement"
```

---

### Task 7: Next.js web — locale routing, customer and maker pages (T04 web, T10 web)

**Files:**
- Create (generated): `apps/web/` via `create-next-app`; delete the generated `src/app/layout.tsx` and `src/app/page.tsx`
- Modify: `apps/web/package.json`, `apps/web/next.config.ts`
- Create: `apps/web/vitest.config.ts`, `apps/web/vitest.setup.ts`
- Create: `apps/web/src/lib/api.tsx`, `apps/web/src/lib/i18n.tsx`, `apps/web/src/lib/providers.tsx`
- Create: `apps/web/src/lib/basket.tsx`, `apps/web/src/lib/pending-store.ts`
- Create: `apps/web/src/components/{ErrorBanner,SandboxBanner,Countdown,OrderPanel,OrderPage,DiscoverPage,ListingPage,BasketPage,CheckoutResultPage,MyOrdersPage,WebCardPicker,WebPaymentVerification,SignInPage,MakerQueuePage,WebMakerCancel,StatementPage}.tsx`
- Create: `apps/web/src/app/[locale]/layout.tsx`, `page.tsx`, `sign-in/page.tsx`, `listings/[id]/page.tsx`, `basket/page.tsx`, `checkout-result/page.tsx`, `orders/page.tsx`, `orders/[id]/page.tsx`, `maker/page.tsx`, `maker/statement/page.tsx`
- Test: `apps/web/src/components/web.test.tsx`, `apps/web/src/components/basket.test.tsx`

**Interfaces:**
- Consumes: shared packages (Tasks 1–3).
- Produces: `ApiProvider({ client?, initialSession?, initialMarket? })`, `useApi()`, `LocaleProvider({ locale })`, `useLocale()`, `BasketProvider` / `useBasket()`, `localStorageCheckoutStore(personId)`, `OrderPanel({order, viewer, fetchedAtMs, onAction, busy, code?})`, `OrderPage({orderId, viewer})`, `BasketPage({ store? })`, `CheckoutResultPage()`, `WebCardPicker`, `WebPaymentVerification`, `Countdown(...)`, and the other page components (same behavior as their mobile counterparts). Web session is stored in `localStorage` under `sah.session` (sandbox only). The pending purchase attempt is stored per person under `sah.pendingCheckout:<personId>`.

- [ ] **Step 1: Generate the app, wire packages and allow the web origin on the API**

```bash
npx create-next-app@latest apps/web --ts --app --src-dir --eslint --no-tailwind --import-alias "@/*" --use-npm --skip-install
```
In `apps/web/package.json` set `"name": "@sah/web"`, add `"@sah/contracts": "*"`, `"@sah/i18n": "*"`, `"@sah/domain": "*"` to `dependencies`, and set `"scripts"` to:
```json
{ "dev": "next dev --port 3200", "build": "next build", "start": "next start --port 3200", "test": "vitest run", "typecheck": "tsc --noEmit", "e2e": "playwright test" }
```
Then:
```bash
npm install
npm install -D -w @sah/web vitest @vitejs/plugin-react jsdom @testing-library/react @testing-library/jest-dom @testing-library/user-event
```
Delete `apps/web/src/app/layout.tsx` and `apps/web/src/app/page.tsx`. The root layout lives in `[locale]`.

`apps/web/next.config.ts`:
```ts
import type { NextConfig } from 'next';

const config: NextConfig = {
  transpilePackages: ['@sah/contracts', '@sah/i18n', '@sah/domain'],
  async redirects() {
    return [{ source: '/', destination: '/en', permanent: false }];
  },
};
export default config;
```

The API already allows the web origin: `CORS_ORIGINS` and its registration belong to Plan 01 Task 1 (single server owner, R2). Set `CORS_ORIGINS` in `.env` if the web app runs on another port; do not edit the server files from this plan.

`apps/web/vitest.config.ts`:
```ts
import react from '@vitejs/plugin-react';
import path from 'node:path';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  plugins: [react()],
  resolve: { alias: { '@': path.resolve(__dirname, 'src') } },
  test: { environment: 'jsdom', setupFiles: ['./vitest.setup.ts'], include: ['src/**/*.test.tsx'] },
});
```
`apps/web/vitest.setup.ts`:
```ts
import '@testing-library/jest-dom/vitest';
```

- [ ] **Step 2: Write the failing web component test**

`apps/web/src/components/web.test.tsx`:
```tsx
import { ApiError, type ApiClient, type Market, type Order } from '@sah/contracts';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ApiProvider } from '@/lib/api';
import { LocaleProvider } from '@/lib/i18n';
import { OrderPage } from './OrderPage';

const MARKET: Market = { id: 'mk1', code: 'US-MD-PILOT', name: 'Maryland pilot (sandbox)', currency: 'USD', currencyExponent: 2, timezone: 'America/New_York', languages: ['en', 'ar'], checkoutEnabled: true };
const order = (patch: Partial<Order> = {}): Order => ({
  id: 'o1', sessionId: 's1', status: 'held', paymentStatus: 'none', cancellationRequested: false, cancelReason: null,
  maker: { id: 'm1', publicName: 'Maker A Sweets (sandbox)', locality: 'Perry Hall, MD' }, method: 'pickup', currency: 'USD', items: [],
  totals: { netProductMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 0, taxMinor: 0, totalMinor: 2120 },
  deadlines: { bufferEndsAt: '2026-12-07T15:05:00.000Z', responseDeadlineAt: null, retryDeadlineAt: null },
  payment: { attempts: [], refunds: [] }, pickup: null, version: 1, createdAt: '2026-12-07T15:00:00.000Z', confirmedAt: null, completedAt: null,
  nextActions: ['cancel'], serverNow: '2026-12-07T15:00:01.000Z', ...patch,
});
const wrap = (client: Partial<ApiClient>, locale: 'en' | 'ar' = 'en') => render(
  <ApiProvider client={client as ApiClient} initialSession={{ personId: 'p1', token: 't', displayName: 'Buyer One' }} initialMarket={MARKET}>
    <LocaleProvider locale={locale}><OrderPage orderId="o1" viewer="customer" /></LocaleProvider>
  </ApiProvider>,
);

describe('web order page', () => {
  it('shows the buffer countdown with an absolute time and a polite status region', async () => {
    wrap({ order: vi.fn(async () => order()) });
    expect(await screen.findByRole('heading', { name: 'Request submitted' })).toBeInTheDocument();
    expect(screen.getByText(/Maker sees request in/)).toBeInTheDocument();
    expect(screen.getByRole('status')).toHaveTextContent('Request submitted');
    expect(screen.getByTestId('countdown-absolute').textContent?.replace(/\u202f/g, ' ')).toBe('until 10:05 AM');
  });

  it('cancels with the current version and renders the server outcome', async () => {
    const cancel = vi.fn(async () => order({ status: 'canceled', cancelReason: 'customer_free_cancel', nextActions: [], version: 2 }));
    const get = vi.fn().mockResolvedValueOnce(order()).mockResolvedValue(order({ status: 'canceled', cancelReason: 'customer_free_cancel', nextActions: [], version: 2 }));
    wrap({ order: get, cancel });
    await userEvent.click(await screen.findByRole('button', { name: 'Cancel order' }));
    expect(await screen.findByText('You canceled. You were not charged.')).toBeInTheDocument();
    expect(cancel).toHaveBeenCalledWith('o1', 1);
  });

  it('lets the customer pick a card for the retry, and shows a translated error', async () => {
    const retryPayment = vi.fn(async () => { throw new ApiError(410, 'retry_window_expired'); });
    wrap({ order: vi.fn(async () => order({ status: 'accepted', paymentStatus: 'definite_failure', deadlines: { bufferEndsAt: '2026-12-07T15:05:00.000Z', responseDeadlineAt: null, retryDeadlineAt: '2026-12-07T15:10:00.000Z' }, nextActions: ['cancel', 'retry_payment'] })),
      setupPayment: vi.fn(async () => ({ provider: 'fake' as const, customerRef: 'c', setupId: 's', clientSecret: 'x' })), completePayment: vi.fn(async () => ({ paymentMethodRef: 'pm_fake_visa' })), retryPayment });
    await userEvent.click(await screen.findByRole('button', { name: 'Retry payment' }));
    await userEvent.click(await screen.findByRole('radio', { name: 'Test card that succeeds' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('The retry time has ended.');
    expect(retryPayment).toHaveBeenCalledWith('o1', 'pm_fake_visa');
  });

  it('renders Arabic with the code isolated', async () => {
    wrap({ order: vi.fn(async () => order({ status: 'confirmed', nextActions: ['show_handoff_code', 'confirm_handoff'] })), handoffCode: vi.fn(async () => ({ code: '482913' })) }, 'ar');
    await userEvent.click(await screen.findByRole('button', { name: 'إظهار رمز الاستلام' }));
    expect(await screen.findByTestId('pickup-code')).toHaveTextContent('\u2068482913\u2069');
  });
});
```

`apps/web/src/components/basket.test.tsx`:
```tsx
import { ApiError, memoryCheckoutStore, type ApiClient, type Market, type Order } from '@sah/contracts';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactElement } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ApiProvider } from '@/lib/api';
import { BasketProvider, type LastResult } from '@/lib/basket';
import { LocaleProvider } from '@/lib/i18n';
import { BasketPage } from './BasketPage';
import { CheckoutResultPage } from './CheckoutResultPage';
import { MyOrdersPage } from './MyOrdersPage';
import { WebMakerCancel } from './WebMakerCancel';

const push = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ push }) }));

const MARKET: Market = { id: 'mk1', code: 'US-MD-PILOT', name: 'Maryland pilot (sandbox)', currency: 'USD', currencyExponent: 2, timezone: 'America/New_York', languages: ['en', 'ar'], checkoutEnabled: true };
const basket = [
  { listingId: 'lA', versionId: 'vA', makerId: 'mA', makerName: 'Maker A Sweets (sandbox)', title: 'Brownie tray', unitPriceMinor: 2000, currency: 'USD', quantity: 1 },
  { listingId: 'lB', versionId: 'vB', makerId: 'mB', makerName: 'Maker B Bakery (sandbox)', title: 'Ghorayeba box', unitPriceMinor: 1500, currency: 'USD', quantity: 1 },
];
const wrap = (ui: ReactElement, client: Partial<ApiClient>, extra: { initialResult?: LastResult } = {}) => render(
  <ApiProvider client={client as ApiClient} initialSession={{ personId: 'p1', token: 't', displayName: 'Buyer One' }} initialMarket={MARKET}>
    <LocaleProvider locale="en"><BasketProvider initial={basket} initialResult={extra.initialResult ?? null}>{ui}</BasketProvider></LocaleProvider>
  </ApiProvider>,
);

const offerFor = (makerId: string, unitPriceMinor: number, versionId: string) => ({
  offerId: `offer-${makerId}`, digest: `digest-${makerId}-00000000`, expiresAt: '2026-12-07T15:15:00.000Z', makerId, currency: 'USD',
  lines: [{ listingId: `l-${versionId}`, listingVersionId: versionId, title: versionId, quantity: 1, unitPriceMinor, netMinor: unitPriceMinor, serviceFeeMinor: Math.round(unitPriceMinor * 0.06), available: 1 }],
  netProductMinor: unitPriceMinor, serviceFeeMinor: Math.round(unitPriceMinor * 0.06), deliveryMinor: 0, taxMinor: 0, totalMinor: unitPriceMinor + Math.round(unitPriceMinor * 0.06),
  changes: [] as never[], pickup: { method: 'pickup', locality: '' },
});
const preview = vi.fn(async (body: { marketId: string; sellers: { makerId: string; lines: { listingVersionId: string }[] }[] }) => {
  const prices: Record<string, number> = { vA: 2000, vB: 1500 };
  const offers = body.sellers.map((s) => offerFor(s.makerId, prices[s.lines[0].listingVersionId], s.lines[0].listingVersionId));
  return { marketId: body.marketId, offers, unavailable: [], totals: [{ currency: 'USD', totalMinor: offers.reduce((n, o) => n + o.totalMinor, 0) }] };
});
const view = (orders: { sellerOrderId: string; makerId: string; status: 'held'; totalMinor: number; bufferEndsAt: string }[], extra: Record<string, unknown> = {}) => ({
  clientIntentId: 'intent-1', sessionId: 's1', marketId: 'mk1', createdAt: '2026-12-07T15:00:00.000Z', basketFingerprint: 'x', status: 'complete' as 'complete' | 'processing',
  paymentMethodRef: 'pm_fake_visa',
  orders: orders.map((o) => ({ ...o, currentStatus: o.status })), rejected: [], pendingMakers: [] as (string | null)[], ...extra,
});
const payments = {
  setupPayment: vi.fn(async () => ({ provider: 'fake' as const, customerRef: 'c', setupId: 's', clientSecret: 'x' })), completePayment: vi.fn(async () => ({ paymentMethodRef: 'pm_fake_visa' })),
  intents: vi.fn(async () => ({ intents: [], nextCursor: null, serverNow: '2026-12-07T15:00:00.000Z' })),
  recentIntents: vi.fn(async () => ({ matches: [], since: '2026-12-07T14:30:00.000Z', serverNow: '2026-12-07T15:00:00.000Z' })),
};

describe('web basket', () => {
  it('prices on the server, submits both makers\' offers once and opens the result page (A07)', async () => {
    const checkout = vi.fn(async () => view([
      { sellerOrderId: 'oA', makerId: 'mA', status: 'held', totalMinor: 2120, bufferEndsAt: '2026-12-07T15:05:00.000Z' },
      { sellerOrderId: 'oB', makerId: 'mB', status: 'held', totalMinor: 1590, bufferEndsAt: '2026-12-07T15:05:00.000Z' },
    ]));
    wrap(<BasketPage store={memoryCheckoutStore()} />, { checkout, preview, ...payments } as unknown as Partial<ApiClient>);
    expect(screen.getByText(/Total for Maker B Bakery \(sandbox\)/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('radio', { name: 'Test card that succeeds' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Submit request' })).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: 'Submit request' }));
    await waitFor(() => expect(push).toHaveBeenCalledWith('/en/checkout-result'));
    expect(checkout).toHaveBeenCalledTimes(1);
    expect(checkout).toHaveBeenCalledWith(expect.objectContaining({ clientIntentId: expect.any(String), offers: [
      { offerId: 'offer-mA', digest: 'digest-mA-00000000' }, { offerId: 'offer-mB', digest: 'digest-mB-00000000' },
    ] }), { idempotencyKey: expect.any(String) });
  });

  it('shows each maker\'s status and what was actually charged', async () => {
    const base = { sessionId: 's1', cancellationRequested: false, cancelReason: null, method: 'pickup' as const, currency: 'USD', items: [],
      deadlines: { bufferEndsAt: '2026-12-07T15:05:00.000Z', responseDeadlineAt: null, retryDeadlineAt: null }, pickup: null, version: 3,
      createdAt: '2026-12-07T15:00:00.000Z', confirmedAt: null, completedAt: null, serverNow: '2026-12-07T15:06:00.000Z' };
    const orders: Record<string, Order> = {
      oA: { ...base, id: 'oA', maker: { id: 'mA', publicName: 'Maker A Sweets (sandbox)', locality: '' }, status: 'confirmed', paymentStatus: 'succeeded',
        totals: { netProductMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 0, taxMinor: 0, totalMinor: 2120 },
        payment: { attempts: [{ attemptNo: 1, status: 'succeeded', failureCode: null, providerRef: 'pi_1', amountMinor: 2120 }], refunds: [] }, nextActions: [] },
      oB: { ...base, id: 'oB', maker: { id: 'mB', publicName: 'Maker B Bakery (sandbox)', locality: '' }, status: 'declined', paymentStatus: 'none',
        totals: { netProductMinor: 1500, serviceFeeMinor: 90, deliveryMinor: 0, taxMinor: 0, totalMinor: 1590 }, payment: { attempts: [], refunds: [] }, nextActions: [] },
    };
    const initialResult: LastResult = { resumed: false, makerNames: { mA: 'Maker A Sweets (sandbox)', mB: 'Maker B Bakery (sandbox)' }, result: view([
      { sellerOrderId: 'oA', makerId: 'mA', status: 'held', totalMinor: 2120, bufferEndsAt: '2026-12-07T15:05:00.000Z' },
      { sellerOrderId: 'oB', makerId: 'mB', status: 'held', totalMinor: 1590, bufferEndsAt: '2026-12-07T15:05:00.000Z' },
    ]) };
    wrap(<CheckoutResultPage />, { order: vi.fn(async (id: string) => orders[id]) }, { initialResult });
    await waitFor(() => expect(screen.getByTestId('charge-mA')).toHaveTextContent('Charged \u2068$21.20\u2069'));
    expect(screen.getByTestId('charge-mB')).toHaveTextContent('Not charged');
    expect(screen.getByTestId('total-charged')).toHaveTextContent('Total charged: \u2068$21.20\u2069');
  });

  it('warns that the same basket was already sent (for example from the phone) and links to it', async () => {
    const checkout = vi.fn();
    const earlier = view([{ sellerOrderId: 'oA', makerId: 'mA', status: 'held', totalMinor: 2120, bufferEndsAt: '2026-12-07T15:05:00.000Z' }],
      { clientIntentId: 'intent-phone', basketFingerprint: 'mA:vA:1|mB:vB:1' });
    const recentIntents = vi.fn(async () => ({ matches: [earlier], since: '2026-12-07T14:40:00.000Z', serverNow: '2026-12-07T15:10:00.000Z' }));
    wrap(<BasketPage store={memoryCheckoutStore()} />, { checkout, preview, ...payments, recentIntents } as unknown as Partial<ApiClient>);
    await userEvent.click(screen.getByRole('radio', { name: 'Test card that succeeds' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Submit request' })).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: 'Submit request' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('You already sent this request at');
    expect(checkout).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'View it' }));
    expect(push).toHaveBeenCalledWith('/en/checkout-result');
  });

  it('names the added allergen before asking for consent at the same price (A07, R2)', async () => {
    const checkout = vi.fn();
    const peanut = { kind: 'allergens', listingId: 'lA', title: 'Brownie tray', added: ['peanut'], removed: [], crossContactAdded: [], crossContactRemoved: [] };
    const withPeanut = vi.fn(async (body: Parameters<typeof preview>[0]) => { const q = await preview(body); return { ...q, offers: q.offers.map((o: object, i: number) => (i === 0 ? { ...o, changes: [peanut] } : o)) }; });
    wrap(<BasketPage store={memoryCheckoutStore()} />, { checkout, preview: withPeanut, ...payments } as unknown as Partial<ApiClient>);
    await userEvent.click(screen.getByRole('radio', { name: 'Test card that succeeds' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Submit request' })).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: 'Submit request' }));
    expect(await screen.findByText('Brownie tray now lists: peanut.')).toBeInTheDocument();
    expect(checkout).not.toHaveBeenCalled();
  });

  it('says when the duplicate check could not run, instead of sending as if nothing was found (R2)', async () => {
    const checkout = vi.fn(async () => view([{ sellerOrderId: 'oA', makerId: 'mA', status: 'held', totalMinor: 2120, bufferEndsAt: '2026-12-07T15:05:00.000Z' }]));
    const recentIntents = vi.fn(async () => { throw new ApiError(503, 'unavailable'); });
    wrap(<BasketPage store={memoryCheckoutStore()} />, { checkout, preview, ...payments, recentIntents } as unknown as Partial<ApiClient>);
    await userEvent.click(screen.getByRole('radio', { name: 'Test card that succeeds' }));
    await waitFor(() => expect(screen.getByRole('button', { name: 'Submit request' })).toBeEnabled());
    await userEvent.click(screen.getByRole('button', { name: 'Submit request' }));
    expect(await screen.findByText("We couldn't check for an earlier request.")).toBeInTheDocument();
    expect(checkout).not.toHaveBeenCalled();
    await userEvent.click(screen.getByRole('button', { name: 'Send anyway' })); // nothing is pending, so this is a genuinely new purchase
    await waitFor(() => expect(checkout).toHaveBeenCalledTimes(1));
  });

  it('lists every checkout from the account, including one still being placed, and pages back (A01)', async () => {
    const processing = view([], { clientIntentId: 'intent-p', status: 'processing', pendingMakers: ['mA'] });
    const older = view([{ sellerOrderId: 'oOld', makerId: 'mB', status: 'held', totalMinor: 1590, bufferEndsAt: '2026-12-06T15:05:00.000Z' }], { clientIntentId: 'intent-old', createdAt: '2026-12-06T15:00:00.000Z' });
    const intents = vi.fn(async (cursor?: string) => (cursor ? { intents: [older], nextCursor: null, serverNow: '2026-12-07T15:00:00.000Z' } : { intents: [processing], nextCursor: 'c1', serverNow: '2026-12-07T15:00:00.000Z' }));
    wrap(<MyOrdersPage />, { intents } as unknown as Partial<ApiClient>);
    expect(await screen.findByText(/Still being placed/)).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: /Recent checkouts/ }));
    expect(await screen.findByRole('link', { name: '\u2068$15.90\u2069' })).toHaveAttribute('href', '/en/orders/oOld');
    await userEvent.click(screen.getAllByRole('button', { name: 'View' })[0]);
    expect(push).toHaveBeenCalledWith('/en/checkout-result');
  });
});

describe('web maker cancel', () => {
  it('cancels before pickup after a stock choice and a confirmation', async () => {
    const order = { sessionId: 's1', cancellationRequested: false, cancelReason: null, method: 'pickup' as const, currency: 'USD', items: [],
      deadlines: { bufferEndsAt: '2026-12-07T15:05:00.000Z', responseDeadlineAt: null, retryDeadlineAt: null }, pickup: null, version: 4,
      createdAt: '2026-12-07T15:00:00.000Z', confirmedAt: '2026-12-07T15:07:00.000Z', completedAt: null, serverNow: '2026-12-07T15:20:00.000Z',
      id: 'oW', maker: { id: 'mA', publicName: 'Maker A Sweets (sandbox)', locality: '' }, status: 'confirmed' as const, paymentStatus: 'succeeded' as const,
      totals: { netProductMinor: 2000, serviceFeeMinor: 120, deliveryMinor: 0, taxMinor: 0, totalMinor: 2120 },
      payment: { attempts: [], refunds: [] }, nextActions: ['enter_handoff_code' as const, 'confirm_handoff' as const, 'maker_cancel' as const] };
    const makerCancel = vi.fn(async () => ({ ...order, status: 'canceled' as const, nextActions: [] }));
    const onDone = vi.fn();
    wrap(<WebMakerCancel order={order} onDone={onDone} />, { makerCancel });
    await userEvent.click(screen.getByRole('button', { name: 'Cancel this order' }));
    expect(screen.getByText('The customer gets a full refund of \u2068$21.20\u2069. The card processing fee is charged to you.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Yes, cancel and refund' })).toBeDisabled();
    await userEvent.click(screen.getByRole('radio', { name: 'The item cannot be sold' }));
    await userEvent.click(screen.getByRole('button', { name: 'Yes, cancel and refund' }));
    await waitFor(() => expect(makerCancel).toHaveBeenCalledWith('oW', 4, 'Canceled by maker before pickup', 'waste'));
    expect(onDone).toHaveBeenCalled();
  });
});
```

Run: `npm test -w @sah/web` → Expected: FAIL, `@/lib/api` missing.

- [ ] **Step 3: Implement web libraries and components**

`apps/web/src/lib/api.tsx`:
```tsx
'use client';
import { createApiClient, type ApiClient, type Market } from '@sah/contracts';
import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';

export const API_URL = process.env.NEXT_PUBLIC_API_URL ?? 'http://localhost:3000';
export const PILOT_MARKET_ID = '00000000-0000-4000-8000-000000000101';
const STORAGE_KEY = 'sah.session';

export interface Session { personId: string; token: string; displayName: string }
interface ApiState { client: ApiClient; session: Session | null; setSession: (s: Session | null) => void; market: Market | null; ready: boolean }
const ApiContext = createContext<ApiState | null>(null);

/** Sandbox session in localStorage. Plan 07 replaces it with an HTTP-only server session plus CSRF checks (arch §4). */
export function ApiProvider({ children, client: injected, initialSession, initialMarket = null }: {
  children: ReactNode; client?: ApiClient; initialSession?: Session | null; initialMarket?: Market | null;
}) {
  const [session, setSessionState] = useState<Session | null>(initialSession ?? null);
  const [ready, setReady] = useState(initialSession !== undefined);
  const [market, setMarket] = useState<Market | null>(initialMarket);
  const tokenRef = useRef<string | null>(initialSession?.token ?? null);
  tokenRef.current = session?.token ?? null;
  const client = useMemo(() => injected ?? createApiClient({ baseUrl: API_URL, getToken: () => tokenRef.current }), [injected]);
  useEffect(() => {
    if (initialSession !== undefined) return;
    try { const raw = localStorage.getItem(STORAGE_KEY); if (raw) setSessionState(JSON.parse(raw)); } catch { /* storage blocked */ }
    setReady(true);
  }, [initialSession]);
  useEffect(() => { if (!initialMarket) client.market(PILOT_MARKET_ID).then(setMarket).catch(() => setMarket(null)); }, [client, initialMarket]);
  const setSession = (s: Session | null) => {
    setSessionState(s);
    try { if (s) localStorage.setItem(STORAGE_KEY, JSON.stringify(s)); else localStorage.removeItem(STORAGE_KEY); } catch { /* storage blocked */ }
  };
  return <ApiContext.Provider value={{ client, session, setSession, market, ready }}>{children}</ApiContext.Provider>;
}

export function useApi(): ApiState {
  const v = useContext(ApiContext);
  if (!v) throw new Error('useApi outside ApiProvider');
  return v;
}
```

`apps/web/src/lib/i18n.tsx`:
```tsx
'use client';
import { createTranslator, direction, type Locale } from '@sah/i18n';
import { createContext, useContext, useMemo, type ReactNode } from 'react';

interface LocaleState { locale: Locale; t: ReturnType<typeof createTranslator>; dir: 'ltr' | 'rtl' }
const LocaleContext = createContext<LocaleState | null>(null);

export function LocaleProvider({ locale, children }: { locale: Locale; children: ReactNode }) {
  const value = useMemo(() => ({ locale, dir: direction(locale), t: createTranslator(locale, { onMissing: (l, k) => console.warn(`[i18n] missing ${l}:${k}`) }) }), [locale]);
  return <LocaleContext.Provider value={value}>{children}</LocaleContext.Provider>;
}

export function useLocale(): LocaleState {
  const v = useContext(LocaleContext);
  if (!v) throw new Error('useLocale outside LocaleProvider');
  return v;
}
```

`apps/web/src/lib/providers.tsx`:
```tsx
'use client';
import type { Locale } from '@sah/i18n';
import type { ReactNode } from 'react';
import { ApiProvider } from './api';
import { BasketProvider } from './basket';
import { LocaleProvider } from './i18n';

export function Providers({ locale, children }: { locale: Locale; children: ReactNode }) {
  return <ApiProvider><LocaleProvider locale={locale}><BasketProvider>{children}</BasketProvider></LocaleProvider></ApiProvider>;
}
```

`apps/web/src/components/ErrorBanner.tsx`:
```tsx
'use client';
import { ApiError } from '@sah/contracts';
import { useLocale } from '@/lib/i18n';

export function ErrorBanner({ error, code }: { error?: unknown; code?: string | null }) {
  const { t } = useLocale();
  const key = code ?? (error ? (error instanceof ApiError ? error.code : 'internal_error') : null);
  if (!key) return null;
  const message = t(`errors.${key}`);
  return <p role="alert" className="error">{message.startsWith('errors.') ? t('errors.internal_error') : message}</p>;
}
```

`apps/web/src/components/SandboxBanner.tsx`:
```tsx
'use client';
import { useEffect, useState } from 'react';
import { useApi } from '@/lib/api';
import { useLocale } from '@/lib/i18n';

export function SandboxBanner() {
  const { client, market } = useApi();
  const { t } = useLocale();
  const [build, setBuild] = useState<string | null>(null);
  useEffect(() => { client.health().then((h) => setBuild(h.build)).catch(() => setBuild('unreachable')); }, [client]);
  return (
    <aside aria-label="sandbox" style={{ background: '#fff4d6', padding: '6px 12px' }}>
      <strong>{t('app.sandbox_banner')}</strong>{build && <span> · {t('app.build', { build, market: market?.name ?? '—' })}</span>}
    </aside>
  );
}
```

`apps/web/src/components/Countdown.tsx`:
```tsx
'use client';
import { formatRemaining, remainingMs } from '@sah/contracts';
import { formatInstant } from '@sah/i18n';
import { useEffect, useState } from 'react';
import { useLocale } from '@/lib/i18n';

export function Countdown({ untilIso, labelKey, serverNowIso, fetchedAtMs, timeZone }: { untilIso: string; labelKey: string; serverNowIso: string; fetchedAtMs: number; timeZone: string }) {
  const { t, locale } = useLocale();
  const [deviceNow, setDeviceNow] = useState(() => Date.now());
  useEffect(() => { const id = setInterval(() => setDeviceNow(Date.now()), 1000); return () => clearInterval(id); }, []);
  const absolute = t('countdown.ends_at', { time: formatInstant(locale, untilIso, timeZone) });
  return (
    <p>
      {t(labelKey)} <span aria-hidden="true" data-testid="countdown-remaining">{formatRemaining(remainingMs(untilIso, serverNowIso, fetchedAtMs, deviceNow))}</span>{' '}
      <span data-testid="countdown-absolute">{absolute}</span>
    </p>
  );
}
```

`apps/web/src/components/OrderPanel.tsx`:
```tsx
'use client';
import { presentOrder, type NextAction, type Order } from '@sah/contracts';
import { formatMoney, isolate } from '@sah/i18n';
import { useApi } from '@/lib/api';
import { useLocale } from '@/lib/i18n';
import { Countdown } from './Countdown';

/** maker_cancel is rendered by WebMakerCancel, which asks for a stock choice and a confirmation first. */
const RENDERED: NextAction[] = ['cancel', 'retry_payment', 'complete_payment_action', 'show_handoff_code', 'confirm_handoff', 'accept', 'decline'];

export function OrderPanel({ order, viewer, fetchedAtMs, onAction, busy = false, code = null }: {
  order: Order; viewer: 'customer' | 'maker'; fetchedAtMs: number; onAction?: (a: NextAction) => void; busy?: boolean; code?: string | null;
}) {
  const { t, locale } = useLocale();
  const { market } = useApi();
  const view = presentOrder(order, viewer);
  const money = (minor: number) => isolate(formatMoney(locale, minor, order.currency, market?.currencyExponent ?? 2));
  return (
    <section className={`order tone-${view.tone}`} aria-labelledby={`title-${order.id}`}>
      <h2 id={`title-${order.id}`}>{t(view.titleKey)}</h2>
      <p>{order.maker.publicName}</p>
      <p>{t(view.detailKey)}</p>
      {view.countdown && market && <Countdown untilIso={view.countdown.untilIso} labelKey={view.countdown.labelKey} serverNowIso={order.serverNow} fetchedAtMs={fetchedAtMs} timeZone={market.timezone} />}
      <p>{t('checkout.total')}: {money(order.totals.totalMinor)}</p>
      <div className="actions">
        {view.actions.filter((a) => RENDERED.includes(a)).map((a) => (
          <button key={a} type="button" disabled={busy} onClick={() => onAction?.(a)}>{t(`action.${a}`)}</button>
        ))}
      </div>
      {code && <p><span>{t('handoff.code_label')}: </span><strong data-testid="pickup-code">{isolate(code)}</strong></p>}
      {order.pickup?.instructions && <p>{order.pickup.instructions}</p>}
      <h3>{t('receipt.title')}</h3>
      <ul>{order.items.map((i) => <li key={i.lineId}>{i.quantity} × {i.title} — {money(i.netMinor)}</li>)}</ul>
      <p>{t('checkout.service_fee')}: {money(order.totals.serviceFeeMinor)}</p>
      {order.payment.refunds.length > 0 && (
        <>
          <h3>{t('receipt.refunds')}</h3>
          <ul>{order.payment.refunds.map((r, i) => <li key={i}>{t(`refund.status.${r.status}`)} — {money(r.amountMinor)}</li>)}</ul>
        </>
      )}
    </section>
  );
}
```

`apps/web/src/components/OrderPage.tsx`:
```tsx
'use client';
import { presentOrder, type NextAction, type Order } from '@sah/contracts';
import { useCallback, useEffect, useState } from 'react';
import { useApi } from '@/lib/api';
import { useLocale } from '@/lib/i18n';
import { ErrorBanner } from './ErrorBanner';
import { OrderPanel } from './OrderPanel';
import { WebCardPicker } from './WebCardPicker';
import { WebPaymentVerification } from './WebPaymentVerification';

const TERMINAL = ['completed', 'canceled', 'declined', 'expired'];

export function OrderPage({ orderId, viewer }: { orderId: string; viewer: 'customer' | 'maker' }) {
  const { client, ready } = useApi();
  const { t } = useLocale();
  const [state, setState] = useState<{ order: Order; fetchedAtMs: number } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [code, setCode] = useState<string | null>(null);
  const [choosingCard, setChoosingCard] = useState(false);
  const [verifying, setVerifying] = useState(false);
  const load = useCallback(async () => {
    try { setState({ order: await client.order(orderId), fetchedAtMs: Date.now() }); } catch (e) { setError(e); }
  }, [client, orderId]);
  useEffect(() => { if (ready) void load(); }, [load, ready]);
  const retryWith = async (paymentMethodRef: string) => {
    setError(null);
    try { await client.retryPayment(orderId, paymentMethodRef); } catch (e) { setError(e); } finally { setChoosingCard(false); await load(); }
  };
  useEffect(() => {
    if (!state || TERMINAL.includes(state.order.status)) return undefined;
    const id = setInterval(() => void load(), 3000);
    const onVisible = () => { if (document.visibilityState === 'visible') void load(); };
    document.addEventListener('visibilitychange', onVisible);
    return () => { clearInterval(id); document.removeEventListener('visibilitychange', onVisible); };
  }, [state, load]);
  const act = async (a: NextAction) => {
    if (!state) return;
    setBusy(true); setError(null);
    try {
      if (a === 'cancel') await client.cancel(orderId, state.order.version);
      if (a === 'retry_payment') setChoosingCard(true); // the customer may switch cards before retrying
      if (a === 'complete_payment_action') setVerifying(true);
      if (a === 'show_handoff_code') setCode((await client.handoffCode(orderId)).code);
      if (a === 'confirm_handoff') await client.confirmHandoff(orderId);
      if (a === 'accept') await client.accept(orderId, state.order.version);
      if (a === 'decline') await client.decline(orderId, state.order.version, 'Declined by maker');
    } catch (e) { setError(e); } finally { setBusy(false); await load(); }
  };
  return (
    <main>
      {/* Announced once per status change; the countdown itself is aria-hidden. */}
      <p role="status" aria-live="polite" className="visually-hidden">{state ? t(presentOrder(state.order, viewer).announceKey) : ''}</p>
      <ErrorBanner error={error} />
      {choosingCard && <WebCardPicker chosen={null} legend={t('payment.choose_card')} onChoose={(ref) => void retryWith(ref)} />}
      {verifying && <WebPaymentVerification orderId={orderId} onDone={() => { setVerifying(false); void load(); }} />}
      {state && <OrderPanel order={state.order} viewer={viewer} fetchedAtMs={state.fetchedAtMs} onAction={(a) => void act(a)} busy={busy} code={code} />}
    </main>
  );
}
```

`apps/web/src/components/SignInPage.tsx`:
```tsx
'use client';
import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { useApi } from '@/lib/api';
import { useLocale } from '@/lib/i18n';
import { ErrorBanner } from './ErrorBanner';

export function SignInPage() {
  const { client, setSession } = useApi();
  const { t, locale } = useLocale();
  const router = useRouter();
  const [personas, setPersonas] = useState<{ id: string; displayName: string }[]>([]);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => { client.personas().then((r) => setPersonas(r.personas), setError); }, [client]);
  const choose = async (p: { id: string; displayName: string }) => {
    try { const s = await client.signIn(p.id); setSession({ personId: s.personId, token: s.token, displayName: p.displayName }); router.push(`/${locale}`); } catch (e) { setError(e); }
  };
  return (
    <main>
      <h1>{t('persona.title')}</h1>
      <ErrorBanner error={error} />
      <ul>{personas.map((p) => <li key={p.id}><button type="button" onClick={() => void choose(p)}>{p.displayName}</button></li>)}</ul>
    </main>
  );
}
```

`apps/web/src/components/DiscoverPage.tsx`:
```tsx
'use client';
import type { Discovery } from '@sah/contracts';
import { formatMoney, isolate } from '@sah/i18n';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { PILOT_MARKET_ID, useApi } from '@/lib/api';
import { useLocale } from '@/lib/i18n';
import { ErrorBanner } from './ErrorBanner';

export function DiscoverPage() {
  const { client } = useApi();
  const { t, locale } = useLocale();
  const [q, setQ] = useState('');
  const [data, setData] = useState<Discovery | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => { client.discovery(PILOT_MARKET_ID, q || undefined).then(setData, setError); }, [client, q]);
  return (
    <main>
      <h1>{t('discover.title')}</h1>
      <label>{t('discover.search')} <input type="search" value={q} onChange={(e) => setQ(e.target.value)} /></label>
      <ErrorBanner error={error} />
      {data && !data.market.checkoutEnabled && <p role="alert">{t('discover.paused')}</p>}
      {data && data.listings.length === 0 && <p>{t('discover.empty')}</p>}
      <ul>
        {data?.listings.map((l) => (
          <li key={l.listingId}>
            <Link href={`/${locale}/listings/${l.listingId}`}>{l.title}</Link> · {l.maker.publicName} · {isolate(formatMoney(locale, l.priceMinor, l.currency, data.market.currencyExponent))} ·{' '}
            {l.available > 0 ? t('listing.available', { count: l.available }) : t('listing.sold_out')}
          </li>
        ))}
      </ul>
    </main>
  );
}
```

`apps/web/src/components/ListingPage.tsx`:
```tsx
'use client';
import type { PublicListing } from '@sah/contracts';
import { formatMoney, isolate } from '@sah/i18n';
import Link from 'next/link';
import { useEffect, useState } from 'react';
import { useApi } from '@/lib/api';
import { useBasket } from '@/lib/basket';
import { useLocale } from '@/lib/i18n';
import { ErrorBanner } from './ErrorBanner';

/** Items go into a basket that can hold several makers; checkout happens on the basket page (p.8). */
export function ListingPage({ listingId }: { listingId: string }) {
  const { client, market, ready } = useApi();
  const { add } = useBasket();
  const { t, locale } = useLocale();
  const [listing, setListing] = useState<PublicListing | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [added, setAdded] = useState(false);
  useEffect(() => { if (ready) client.listing(listingId).then(setListing, setError); }, [client, listingId, ready]);
  if (!listing) return <ErrorBanner error={error} />;
  const soldOut = listing.available === 0;
  return (
    <main>
      <h1>{listing.title}</h1>
      <p>{listing.maker.publicName} · {listing.maker.locality}</p>
      <p>{listing.description} · {listing.portion}</p>
      <h2>{t('listing.ingredients')}</h2><p>{listing.ingredients.join(', ')}</p>
      <h2>{t('listing.allergens_declared')}</h2><p>{listing.allergensDeclared.length ? listing.allergensDeclared.join(', ') : t('listing.no_allergens_declared')}</p>
      {listing.crossContact.length > 0 && (<><h2>{t('listing.cross_contact')}</h2><p>{listing.crossContact.join(', ')}</p></>)}
      <p><strong>{isolate(formatMoney(locale, listing.priceMinor, listing.currency, market?.currencyExponent ?? 2))}</strong> · {soldOut ? t('listing.sold_out') : t('listing.available', { count: listing.available })} · {t('listing.pickup_only')}</p>
      <button type="button" disabled={soldOut} onClick={() => { add(listing); setAdded(true); }}>{t('basket.add')}</button>
      {added && <p role="status">{t('basket.added')} · <Link href={`/${locale}/basket`}>{t('nav.basket')}</Link></p>}
    </main>
  );
}
```

`apps/web/src/lib/basket.tsx`:
```tsx
'use client';
import { addToBasket, removeFromBasket, type Basket, type CheckoutResult, type PublicListing } from '@sah/contracts';
import { createContext, useContext, useMemo, useState, type ReactNode } from 'react';

/** `result` is what the screen shows: the purchase merged with any revisions (`mergeIntents(tracked)`). `tracked` are refreshed while processing (R2). */
export interface LastResult { result: CheckoutResult; tracked?: CheckoutResult[]; resumed: boolean; alreadySent?: boolean; makerNames: Record<string, string> }
interface BasketState {
  basket: Basket; add(l: PublicListing): void; remove(listingId: string): void; clear(): void;
  lastResult: LastResult | null; setLastResult(r: LastResult): void;
}
const BasketContext = createContext<BasketState | null>(null);

export function BasketProvider({ children, initial = [], initialResult = null }: { children: ReactNode; initial?: Basket; initialResult?: LastResult | null }) {
  const [basket, setBasket] = useState<Basket>(initial);
  const [lastResult, setLastResult] = useState<LastResult | null>(initialResult);
  const value = useMemo<BasketState>(() => ({
    basket, lastResult, setLastResult,
    add: (l) => setBasket((b) => addToBasket(b, l)),
    remove: (id) => setBasket((b) => removeFromBasket(b, id)),
    clear: () => setBasket([]),
  }), [basket, lastResult]);
  return <BasketContext.Provider value={value}>{children}</BasketContext.Provider>;
}

export function useBasket(): BasketState {
  const v = useContext(BasketContext);
  if (!v) throw new Error('useBasket outside BasketProvider');
  return v;
}
```

`apps/web/src/lib/pending-store.ts`:
```ts
import { memoryCheckoutStore, type CheckoutResult, type PendingCheckout, type PendingCheckoutStore, type PurchaseDraft } from '@sah/contracts';

/**
 * Shared by every tab of this browser and kept across reloads, keyed by person, so a lost reply is finished under the same
 * purchase ID and never under another persona. Correctness comes from the derived purchase ID (R2); Web Locks only save
 * a request when two tabs press Submit together.
 */
export function localStorageCheckoutStore(personId: string): PendingCheckoutStore {
  if (typeof window === 'undefined') return memoryCheckoutStore();
  const k = (name: string) => `sah.checkout.${name}:${personId}`;
  const get = <T,>(name: string): T | null => { try { const raw = localStorage.getItem(k(name)); return raw ? (JSON.parse(raw) as T) : null; } catch { return null; } };
  const put = (name: string, v: unknown) => { localStorage.setItem(k(name), JSON.stringify(v)); };
  return {
    load: async () => get<PendingCheckout>('pending'),
    save: async (p) => put('pending', p),
    clearIf: async (id) => { if (get<PendingCheckout>('pending')?.body.clientIntentId === id) localStorage.removeItem(k('pending')); },
    loadDraft: async () => get<PurchaseDraft>('draft'),
    saveDraft: async (d) => put('draft', d),
    loadResult: async (id) => get<Record<string, CheckoutResult>>('results')?.[id] ?? null,
    saveResult: async (r) => {
      const all = get<Record<string, CheckoutResult>>('results') ?? {};
      all[r.clientIntentId] = r;
      put('results', Object.fromEntries(Object.entries(all).slice(-20)));
    },
    lock: <T,>(fn: () => Promise<T>) => (navigator.locks ? (navigator.locks.request(k('lock'), fn) as Promise<T>) : fn()),
  };
}
```

`apps/web/src/components/WebCardPicker.tsx` (fake provider here; Task 10 adds Stripe):
```tsx
'use client';
import { useState } from 'react';
import { useApi } from '@/lib/api';
import { useLocale } from '@/lib/i18n';
import { ErrorBanner } from './ErrorBanner';

export function WebCardPicker({ chosen, onChoose, legend }: { chosen: string | null; onChoose: (paymentMethodRef: string) => void; legend?: string }) {
  const { client } = useApi();
  const { t } = useLocale();
  const [error, setError] = useState<unknown>(null);
  const choose = async (ref: string) => {
    try { const s = await client.setupPayment(); await client.completePayment(s.setupId); onChoose(ref); } catch (e) { setError(e); }
  };
  return (
    <fieldset>
      <legend>{legend ?? `${t('checkout.pay_test_card')} / ${t('checkout.pay_test_declined')}`}</legend>
      <label><input type="radio" name="pm" checked={chosen === 'pm_fake_visa'} onChange={() => void choose('pm_fake_visa')} /> {t('checkout.pay_test_card')}</label>
      <label><input type="radio" name="pm" checked={chosen === 'pm_fake_declined'} onChange={() => void choose('pm_fake_declined')} /> {t('checkout.pay_test_declined')}</label>
      <ErrorBanner error={error} />
    </fieldset>
  );
}
```

`apps/web/src/components/BasketPage.tsx`:
```tsx
'use client';
import {
  ApiError, basketToPreview, currentDraft, describeChanges, groupByMaker, newIdempotencyKey, prepareCheckout, resumePendingCheckout, startNewBasket, startRepeatPurchase,
  submitCheckoutOnce, type CheckoutResult, type Offer, type PendingCheckoutStore, type PriceDifference, type PurchaseDraft,
} from '@sah/contracts';
import { formatInstant, formatMoney, isolate } from '@sah/i18n';
import { useRouter } from 'next/navigation';
import { useEffect, useMemo, useState } from 'react';
import { useApi } from '@/lib/api';
import { useBasket } from '@/lib/basket';
import { useLocale } from '@/lib/i18n';
import { localStorageCheckoutStore } from '@/lib/pending-store';
import { ErrorBanner } from './ErrorBanner';
import { WebCardPicker } from './WebCardPicker';

const UNKNOWN_OUTCOME = (e: unknown) => e instanceof ApiError && (e.status === 0 || e.status === 401 || e.status === 408 || e.status === 429 || e.status >= 500);

export function BasketPage({ store }: { store?: PendingCheckoutStore }) {
  const { client, market, session, ready } = useApi();
  const { basket, remove, clear, setLastResult } = useBasket();
  const { t, locale } = useLocale();
  const router = useRouter();
  const pending = useMemo(() => store ?? localStorageCheckoutStore(session?.personId ?? 'anonymous'), [store, session]);
  const [draft, setDraft] = useState<PurchaseDraft | null>(null);
  const [paymentRef, setPaymentRef] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const [rejected, setRejected] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);
  const [duplicate, setDuplicate] = useState<{ earlier: CheckoutResult; offers: Offer[] } | null>(null);
  const [lookupDown, setLookupDown] = useState<Offer[] | null>(null);
  const [changed, setChanged] = useState<{ offers: Offer[]; differences: PriceDifference[] } | null>(null);
  const groups = groupByMaker(basket);
  const money = (m: number, currency: string) => isolate(formatMoney(locale, m, currency, market?.currencyExponent ?? 2));
  const show = (result: CheckoutResult, how: { resumed: boolean; alreadySent: boolean }) => {
    setLastResult({ result, tracked: [result], ...how, makerNames: Object.fromEntries(groups.map((g) => [g.makerId, g.makerName])) });
    router.push(`/${locale}/checkout-result`);
  };
  // R2: this tab captures the shared draft when it opens, so a second tab with its own preview still submits the same purchase.
  useEffect(() => {
    if (!ready) return;
    void currentDraft(pending).then(setDraft);
    resumePendingCheckout(client, pending).then((r) => { if (r) show(r, { resumed: true, alreadySent: false }); }).catch(() => undefined);
  }, [client, pending, ready]); // eslint-disable-line react-hooks/exhaustive-deps
  const submit = async (opts: { accepted?: Offer[]; repeat?: boolean; skipDuplicateCheck?: boolean } = {}) => {
    if (!market || !paymentRef || !draft || !session) return;
    setBusy(true); setError(null); setRejected(null); setChecking(false); setLookupDown(null);
    try {
      const useDraft = opts.repeat ? await startRepeatPurchase(pending) : draft;
      if (opts.repeat) setDraft(useDraft);
      const step = await prepareCheckout(client, pending, {
        personId: session.personId, draft: useDraft, groups, previewRequest: basketToPreview(basket, market.id),
        accepted: opts.accepted, skipDuplicateCheck: opts.skipDuplicateCheck || opts.repeat,
      });
      if (step.step === 'unavailable') { setRejected(step.code); return; }
      if (step.step === 'review_changes') { setChanged({ offers: step.offers, differences: step.differences }); return; }
      if (step.step === 'duplicate') { setDuplicate({ earlier: step.earlier, offers: step.offers }); return; } // DL-31: perhaps sent from the phone
      if (step.step === 'duplicate_check_unavailable') { setLookupDown(step.offers); return; }
      setDuplicate(null); setChanged(null);
      const out = await submitCheckoutOnce(client, pending, { personId: session.personId, draft: useDraft, marketId: market.id, paymentMethodRef: paymentRef, offers: step.offers }, newIdempotencyKey);
      if (!out.resumed) { clear(); setDraft(await startNewBasket(pending)); }
      show(out.result, out);
    } catch (e) {
      const r = e instanceof ApiError ? (e.details.rejected as { code: string }[] | undefined) : undefined;
      if (r?.[0]) { setRejected(r[0].code); setDraft(await startRepeatPurchase(pending)); } else setError(e);
      if (UNKNOWN_OUTCOME(e) && (await pending.load())) setChecking(true); // A01: the same purchase finishes on the next try
    } finally { setBusy(false); }
  };
  if (basket.length === 0) return <main><p>{t('basket.empty')}</p></main>;
  const currency = market?.currency ?? 'USD';
  return (
    <main>
      <h1>{t('basket.title')}</h1>
      <p>{t('basket.separate_orders')}</p>
      {groups.map((g) => (
        <section key={g.makerId} aria-label={g.makerName}>
          <ul>{g.lines.map((l) => (
            <li key={l.listingId}>{l.quantity} × {l.title} <button type="button" aria-label={`${t('basket.remove')} ${l.title}`} onClick={() => { remove(l.listingId); setChanged(null); }}>{t('basket.remove')}</button></li>
          ))}</ul>
          <p>{t('checkout.service_fee')}: {money(g.serviceFeeMinor, g.lines[0].currency)}</p>
          <p><strong>{t('basket.maker_total', { maker: g.makerName })}: {money(g.totalMinor, g.lines[0].currency)}</strong></p>
        </section>
      ))}
      <p>{t('listing.pickup_only')} · {t('checkout.terms')}</p>
      <WebCardPicker chosen={paymentRef} onChoose={setPaymentRef} />
      <ErrorBanner error={error} code={rejected} />
      {checking && <p role="status">{t('checkout.checking')}</p>}
      {changed && (
        <div role="alert">
          {changed.differences.map((d) => {
            const maker = groups.find((g) => g.makerId === d.makerId)?.makerName ?? '';
            return (
              <div key={d.makerId}>
                {d.wasMinor !== d.nowMinor && <p>{t('basket.price_changed', { maker, was: money(d.wasMinor, currency), now: money(d.nowMinor, currency) })}</p>}
                {d.changes.length > 0 && <p>{t('basket.review_changes', { maker })}</p>}
                <ul>{describeChanges(t, d.changes, (m) => money(m, currency)).map((line) => <li key={line}>{line}</li>)}</ul>
              </div>
            );
          })}
          <button type="button" onClick={() => void submit({ accepted: changed.offers })}>{t('basket.accept_new_price')}</button>
        </div>
      )}
      {duplicate && (
        <div role="alert">
          <p>{t('duplicate.title', { time: isolate(formatInstant(locale, duplicate.earlier.createdAt, market?.timezone ?? 'UTC')) })}</p>
          <button type="button" onClick={() => show(duplicate.earlier, { resumed: false, alreadySent: false })}>{t('duplicate.view')}</button>
          <button type="button" onClick={() => void submit({ accepted: duplicate.offers, repeat: true })}>{t('duplicate.send_new')}</button>
        </div>
      )}
      {lookupDown && (
        <div role="alert">
          <p>{t('duplicate.unavailable')}</p>
          <button type="button" onClick={() => void submit({ accepted: lookupDown })}>{t('duplicate.try_again')}</button>
          <button type="button" onClick={() => void submit({ accepted: lookupDown, skipDuplicateCheck: true })}>{t('duplicate.send_anyway')}</button>
        </div>
      )}
      <button type="button" disabled={busy || !paymentRef || !draft} onClick={() => void submit()}>{t('checkout.submit')}</button>
    </main>
  );
}
```

`apps/web/src/components/CheckoutResultPage.tsx`:
```tsx
'use client';
import { ApiError, chargeStatus, describeChanges, mergeIntents, newIdempotencyKey, presentOrder, revisionOf, submitCheckoutOnce, totalChargedMinor, type Order } from '@sah/contracts';
import { formatMoney, isolate } from '@sah/i18n';
import Link from 'next/link';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useApi } from '@/lib/api';
import { useBasket, type LastResult } from '@/lib/basket';
import { useLocale } from '@/lib/i18n';
import { localStorageCheckoutStore } from '@/lib/pending-store';
import { ErrorBanner } from './ErrorBanner';

export function CheckoutResultPage() {
  const { client, market, ready, session } = useApi();
  const { lastResult, setLastResult } = useBasket();
  const { t, locale } = useLocale();
  const pending = useMemo(() => localStorageCheckoutStore(session?.personId ?? 'anonymous'), [session]);
  const [orders, setOrders] = useState<Record<string, Order>>({});
  const [error, setError] = useState<unknown>(null);
  /** A07, R2: a maker whose terms changed gets its own revision of the purchase once the buyer accepts, on the original card. Other makers are untouched. */
  const tracked = lastResult ? (lastResult.tracked ?? [lastResult.result]) : [];
  const acceptNewPrice = async (r: LastResult['result']['rejected'][number]) => {
    if (!lastResult || !r.offer || !session) return;
    setError(null);
    const original = tracked.find((i) => i.rejected.some((x) => x.makerId === r.makerId && x.offer?.offerId === r.offer?.offerId)) ?? lastResult.result;
    if (!original.paymentMethodRef) { setError(new ApiError(422, 'payment_method_required')); return; }
    try {
      const { result } = await submitCheckoutOnce(client, pending, {
        personId: session.personId, ...revisionOf(original, r.makerId), marketId: original.marketId, paymentMethodRef: original.paymentMethodRef, offers: [r.offer],
      }, newIdempotencyKey);
      const next = [...tracked, result]; // a 202 here is tracked like the first purchase until every maker has an outcome
      setLastResult({ ...lastResult, tracked: next, result: mergeIntents(next) });
    } catch (e) { setError(e); }
  };
  const load = useCallback(async () => {
    if (!lastResult) return;
    const list = lastResult.tracked ?? [lastResult.result];
    // A01, R2: every purchase on this screen that is still being placed refreshes from the server until each maker has an outcome.
    if (list.some((i) => i.status === 'processing')) {
      const fresh = await Promise.all(list.map((i) => (i.status === 'processing' ? client.intent(i.clientIntentId) : Promise.resolve(i))));
      if (fresh.some((f, k) => f.status !== list[k].status || f.orders.length !== list[k].orders.length)) { setLastResult({ ...lastResult, tracked: fresh, result: mergeIntents(fresh) }); return; }
    }
    const entries = await Promise.all(lastResult.result.orders.map(async (o) => [o.sellerOrderId, await client.order(o.sellerOrderId)] as const));
    setOrders(Object.fromEntries(entries));
  }, [client, lastResult, setLastResult]);
  useEffect(() => {
    if (!ready) return undefined;
    void load();
    const id = setInterval(() => void load(), 5000);
    return () => clearInterval(id);
  }, [load, ready]);
  if (!lastResult) return <main><p>{t('basket.empty')}</p></main>;
  const money = (m: number, currency: string) => isolate(formatMoney(locale, m, currency, market?.currencyExponent ?? 2));
  return (
    <main>
      <h1>{t('result.title')}</h1>
      {lastResult.resumed && <p role="alert">{t('result.earlier_request')}</p>}
      {lastResult.alreadySent && <p role="alert">{t('result.already_sent')}</p>}
      {lastResult.result.status === 'processing' && <p role="status">{t('result.processing')}</p>}
      <ul>
        {lastResult.result.orders.map((o) => {
          const order = orders[o.sellerOrderId];
          const charge = order ? chargeStatus(order) : { key: 'charge.not_yet' as const, amountMinor: null };
          const currency = order?.currency ?? 'USD';
          return (
            <li key={o.sellerOrderId}>
              <Link href={`/${locale}/orders/${o.sellerOrderId}`}><strong>{lastResult.makerNames[o.makerId] ?? order?.maker.publicName}</strong></Link>
              {' · '}{order ? t(presentOrder(order, 'customer').titleKey) : t('order.title.submitted')}
              {' · '}{money(o.totalMinor, currency)}
              {' · '}<span data-testid={`charge-${o.makerId}`}>{t(charge.key, { amount: charge.amountMinor !== null ? money(charge.amountMinor, currency) : '' })}</span>
            </li>
          );
        })}
        {lastResult.result.rejected.map((r, i) => {
          const name = (r.makerId && lastResult.makerNames[r.makerId]) || r.makerId || '';
          return (
            <li key={`${r.makerId ?? 'none'}-${i}`}>
              <strong>{name}</strong> ·{' '}
              {r.offer ? (
                <>
                  {r.previousTotalMinor !== r.offer.totalMinor && t('basket.price_changed', { maker: name, was: money(r.previousTotalMinor ?? 0, r.offer.currency), now: money(r.offer.totalMinor, r.offer.currency) })}{' '}
                  {describeChanges(t, r.changes ?? [], (m) => money(m, r.offer!.currency)).join(' ')}{' '}
                  <button type="button" onClick={() => void acceptNewPrice(r)}>{t('basket.accept_new_price')}</button>
                </>
              ) : (
                <>{t('result.rejected')} <ErrorBanner code={r.code} /></>
              )}
            </li>
          );
        })}
      </ul>
      <ErrorBanner error={error} />
      <p><strong data-testid="total-charged">{t('result.total_charged', { amount: money(totalChargedMinor(Object.values(orders)), Object.values(orders)[0]?.currency ?? 'USD') })}</strong></p>
    </main>
  );
}
```

`apps/web/src/components/MyOrdersPage.tsx`:
```tsx
'use client';
import type { CheckoutResult } from '@sah/contracts';
import { formatInstant, formatMoney, isolate } from '@sah/i18n';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, useEffect, useState } from 'react';
import { useApi } from '@/lib/api';
import { useBasket } from '@/lib/basket';
import { useLocale } from '@/lib/i18n';
import { ErrorBanner } from './ErrorBanner';

/** A01: every checkout of the signed-in buyer from any device, including ones still being placed or not placed, paged by the server cursor. */
export function MyOrdersPage() {
  const { client, market, ready } = useApi();
  const { setLastResult } = useBasket();
  const { t, locale } = useLocale();
  const router = useRouter();
  const [checkouts, setCheckouts] = useState<CheckoutResult[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<unknown>(null);
  const load = useCallback(async (from?: string) => {
    try {
      const page = await client.intents(from);
      setCheckouts((prev) => (from ? [...prev, ...page.intents] : page.intents));
      setCursor(page.nextCursor);
    } catch (e) { setError(e); }
  }, [client]);
  useEffect(() => { if (ready) void load(); }, [ready, load]);
  const money = (m: number) => isolate(formatMoney(locale, m, market?.currency ?? 'USD', market?.currencyExponent ?? 2));
  const open = (c: CheckoutResult) => { setLastResult({ result: c, tracked: [c], resumed: false, makerNames: {} }); router.push(`/${locale}/checkout-result`); };
  return (
    <main>
      <h1>{t('nav.orders')}</h1>
      <ErrorBanner error={error} />
      <ul>
        {checkouts.map((c) => (
          <li key={c.clientIntentId}>
            {isolate(formatInstant(locale, c.createdAt, market?.timezone ?? 'UTC'))}
            {c.status === 'processing' && <> · {t('orders.checkout_processing')}</>}
            {c.status === 'complete' && c.orders.length === 0 && <> · {t('orders.checkout_rejected')}</>}
            {c.status === 'complete' && c.orders.length > 0 && c.rejected.length > 0 && <> · {t('orders.checkout_mixed')}</>}
            <ul>
              {c.orders.map((o) => <li key={o.sellerOrderId}><Link href={`/${locale}/orders/${o.sellerOrderId}`}>{money(o.totalMinor)}</Link></li>)}
              {c.rejected.map((r, i) => <li key={`r-${i}`}>{t('orders.maker_not_placed')}: {t(`errors.${r.code}`)}</li>)}
              {c.pendingMakers.map((m, i) => <li key={`p-${m ?? i}`}>{t('orders.maker_pending')}</li>)}
            </ul>
            <button type="button" onClick={() => open(c)}>{t('orders.view_checkout')}</button>
          </li>
        ))}
      </ul>
      {cursor && <button type="button" onClick={() => void load(cursor)}>{t('orders.checkouts')} …</button>}
    </main>
  );
}
```

`apps/web/src/components/WebPaymentVerification.tsx` (fake provider here; Task 10 adds Stripe):
```tsx
'use client';
import type { PaymentAction } from '@sah/contracts';
import { useEffect, useState } from 'react';
import { useApi } from '@/lib/api';
import { useLocale } from '@/lib/i18n';
import { ErrorBanner } from './ErrorBanner';

/** Finishes bank verification on the same charge (DL-07). Never starts a new charge. */
export function WebPaymentVerification({ orderId, onDone }: { orderId: string; onDone: () => void }) {
  const { client } = useApi();
  const { t } = useLocale();
  const [action, setAction] = useState<PaymentAction | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => { client.paymentAction(orderId).then(setAction, setError); }, [client, orderId]);
  const finish = async (outcome: 'succeeded' | 'failed') => {
    try { await client.dev.approvePaymentAction(orderId, outcome); await client.completePaymentAction(orderId); onDone(); } catch (e) { setError(e); }
  };
  if (!action) return <ErrorBanner error={error} />;
  if (action.provider !== 'fake') return <ErrorBanner code="no_payment_action" />;
  return (
    <div>
      <button type="button" onClick={() => void finish('succeeded')}>{t('payment.approve_test_verification')}</button>
      <button type="button" onClick={() => void finish('failed')}>{t('payment.reject_test_verification')}</button>
      <ErrorBanner error={error} />
    </div>
  );
}
```

`apps/web/src/components/MakerQueuePage.tsx`:
```tsx
'use client';
import type { NextAction, Order } from '@sah/contracts';
import { normalizeDigits } from '@sah/i18n';
import Link from 'next/link';
import { useCallback, useEffect, useState } from 'react';
import { useApi } from '@/lib/api';
import { useLocale } from '@/lib/i18n';
import { ErrorBanner } from './ErrorBanner';
import { OrderPanel } from './OrderPanel';
import { WebMakerCancel } from './WebMakerCancel';

export function MakerQueuePage() {
  const { client, ready } = useApi();
  const { t, locale } = useLocale();
  const [state, setState] = useState<{ orders: Order[]; fetchedAtMs: number } | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [code, setCode] = useState<Record<string, string>>({});
  const load = useCallback(async () => { try { setState({ orders: (await client.makerQueue()).orders, fetchedAtMs: Date.now() }); } catch (e) { setError(e); } }, [client]);
  useEffect(() => { if (!ready) return undefined; void load(); const id = setInterval(() => void load(), 5000); return () => clearInterval(id); }, [load, ready]);
  const act = async (o: Order, a: NextAction) => {
    setError(null);
    try {
      if (a === 'accept') await client.accept(o.id, o.version);
      if (a === 'decline') await client.decline(o.id, o.version, 'Declined by maker');
      if (a === 'confirm_handoff') await client.confirmHandoff(o.id);
    } catch (e) { setError(e); } finally { await load(); }
  };
  const submitCode = async (o: Order) => { try { await client.submitCode(o.id, code[o.id] ?? ''); } catch (e) { setError(e); } finally { await load(); } };
  return (
    <main>
      <h1>{t('nav.queue')}</h1>
      <p><Link href={`/${locale}/maker/statement`}>{t('nav.statement')}</Link></p>
      <ErrorBanner error={error} />
      {state?.orders.map((o) => (
        <div key={o.id}>
          <OrderPanel order={o} viewer="maker" fetchedAtMs={state.fetchedAtMs} onAction={(a) => void act(o, a)} />
          {o.nextActions.includes('enter_handoff_code') && (
            <form onSubmit={(e) => { e.preventDefault(); void submitCode(o); }}>
              <label>{t('handoff.enter_code')} <input inputMode="numeric" maxLength={6} value={code[o.id] ?? ''} onChange={(e) => setCode({ ...code, [o.id]: normalizeDigits(e.target.value) })} /></label>
              <button type="submit">{t('handoff.submit')}</button>
            </form>
          )}
          <WebMakerCancel order={o} onDone={() => void load()} />
        </div>
      ))}
    </main>
  );
}
```

`apps/web/src/components/WebMakerCancel.tsx`:
```tsx
'use client';
import type { Order } from '@sah/contracts';
import { formatMoney, isolate } from '@sah/i18n';
import { useState } from 'react';
import { useApi } from '@/lib/api';
import { useLocale } from '@/lib/i18n';
import { ErrorBanner } from './ErrorBanner';

type Disposition = 'return_to_stock' | 'waste';

/** p.14 maker cancel before handoff: full refund once, actual card fee charged to the maker. Stock choice, then confirm. */
export function WebMakerCancel({ order, onDone }: { order: Order; onDone: () => void }) {
  const { client, market } = useApi();
  const { t, locale } = useLocale();
  const [open, setOpen] = useState(false);
  const [disposition, setDisposition] = useState<Disposition | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  if (!order.nextActions.includes('maker_cancel')) return null;
  if (!open) return <button type="button" onClick={() => setOpen(true)}>{t('action.maker_cancel')}</button>;
  const confirm = async () => {
    if (!disposition) return;
    setBusy(true); setError(null);
    try {
      await client.makerCancel(order.id, order.version, 'Canceled by maker before pickup', disposition);
      setOpen(false);
      onDone();
    } catch (e) { setError(e); } finally { setBusy(false); }
  };
  const amount = isolate(formatMoney(locale, order.totals.totalMinor, order.currency, market?.currencyExponent ?? 2));
  return (
    <fieldset>
      <legend>{t('maker_cancel.title')}</legend>
      <p>{t('maker_cancel.explain', { amount })}</p>
      {(['return_to_stock', 'waste'] as const).map((d) => (
        <label key={d}><input type="radio" name={`disposition-${order.id}`} checked={disposition === d} onChange={() => setDisposition(d)} /> {t(`maker_cancel.${d}`)}</label>
      ))}
      <button type="button" disabled={busy || !disposition} onClick={() => void confirm()}>{t('maker_cancel.confirm')}</button>
      <button type="button" onClick={() => setOpen(false)}>{t('maker_cancel.keep')}</button>
      <ErrorBanner error={error} />
    </fieldset>
  );
}
```

`apps/web/src/components/StatementPage.tsx`:
```tsx
'use client';
import type { Statement } from '@sah/contracts';
import { formatInstant, formatMoney, isolate } from '@sah/i18n';
import { useEffect, useState } from 'react';
import { useApi } from '@/lib/api';
import { useLocale } from '@/lib/i18n';
import { ErrorBanner } from './ErrorBanner';

export function StatementPage() {
  const { client, market, ready } = useApi();
  const { t, locale } = useLocale();
  const [data, setData] = useState<Statement | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => { if (ready) client.statement().then(setData, setError); }, [client, ready]);
  if (!data) return <ErrorBanner error={error} />;
  const money = (m: number) => isolate(formatMoney(locale, m, data.currency, market?.currencyExponent ?? 2));
  return (
    <main>
      <h1>{t('statement.title')}</h1>
      <p>{t('statement.pending')}: {money(data.totals.pendingMinor)} · {t('statement.earned')}: {money(data.totals.earnedMinor)}</p>
      <table>
        <thead><tr><th scope="col">{t('checkout.products')}</th><th scope="col">{t('statement.commission')}</th><th scope="col">{t('statement.you_receive')}</th><th scope="col">{t('statement.title')}</th><th scope="col">ID</th></tr></thead>
        <tbody>
          {data.lines.map((l) => (
            <tr key={l.sellerOrderId}>
              <td>{money(l.productNetMinor)}</td><td>{money(l.commissionMinor)}</td><td>{money(l.makerPayableMinor)}</td>
              <td>{t(`statement.earning_reason.${l.earningReason}`)}{l.eligibleAt && market ? ` · ${t('statement.eligible_on', { time: formatInstant(locale, l.eligibleAt, market.timezone) })}` : ''}</td>
              <td>{l.providerRef ? isolate(l.providerRef) : '—'}</td>
            </tr>
          ))}
        </tbody>
      </table>
      {data.adjustments.length > 0 && (<><h2>{t('statement.adjustments')}</h2><ul>{data.adjustments.map((a, i) => <li key={i}>{a.reason}: {money(a.amountMinor)}</li>)}</ul></>)}
    </main>
  );
}
```

- [ ] **Step 4: Add the locale layout and pages**

`apps/web/src/app/[locale]/layout.tsx`:
```tsx
import { direction, type Locale } from '@sah/i18n';
import Link from 'next/link';
import type { ReactNode } from 'react';
import { SandboxBanner } from '@/components/SandboxBanner';
import { Providers } from '@/lib/providers';

export const metadata = { title: 'Online Cook Portal (sandbox)' };

export default async function LocaleLayout({ children, params }: { children: ReactNode; params: Promise<{ locale: string }> }) {
  const { locale: raw } = await params;
  const locale: Locale = raw === 'ar' ? 'ar' : 'en';
  const other = locale === 'en' ? 'ar' : 'en';
  return (
    <html lang={locale} dir={direction(locale)}>
      <body style={{ fontFamily: 'system-ui, sans-serif', margin: 0 }}>
        <Providers locale={locale}>
          <SandboxBanner />
          <nav aria-label="main" style={{ display: 'flex', gap: 16, padding: 12 }}>
            <Link href={`/${locale}`}>Discover</Link>
            <Link href={`/${locale}/basket`}>Basket</Link>
            <Link href={`/${locale}/maker`}>Maker</Link>
            <Link href={`/${locale}/ops`}>Ops</Link>
            <Link href={`/${locale}/sign-in`}>Sign in</Link>
            <Link href={`/${other}`} hrefLang={other} lang={other}>{other === 'ar' ? 'العربية' : 'English'}</Link>
          </nav>
          <div style={{ padding: 16 }}>{children}</div>
        </Providers>
      </body>
    </html>
  );
}
```

`apps/web/src/app/[locale]/page.tsx`:
```tsx
import { DiscoverPage } from '@/components/DiscoverPage';
export default function Page() { return <DiscoverPage />; }
```
`apps/web/src/app/[locale]/sign-in/page.tsx`:
```tsx
import { SignInPage } from '@/components/SignInPage';
export default function Page() { return <SignInPage />; }
```
`apps/web/src/app/[locale]/listings/[id]/page.tsx`:
```tsx
import { ListingPage } from '@/components/ListingPage';
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <ListingPage listingId={id} />;
}
```
`apps/web/src/app/[locale]/orders/page.tsx`:
```tsx
import { MyOrdersPage } from '@/components/MyOrdersPage';
export default function Page() { return <MyOrdersPage />; }
```
`apps/web/src/app/[locale]/orders/[id]/page.tsx`:
```tsx
import { OrderPage } from '@/components/OrderPage';
export default async function Page({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  return <OrderPage orderId={id} viewer="customer" />;
}
```
`apps/web/src/app/[locale]/basket/page.tsx`:
```tsx
import { BasketPage } from '@/components/BasketPage';
export default function Page() { return <BasketPage />; }
```
`apps/web/src/app/[locale]/checkout-result/page.tsx`:
```tsx
import { CheckoutResultPage } from '@/components/CheckoutResultPage';
export default function Page() { return <CheckoutResultPage />; }
```
`apps/web/src/app/[locale]/maker/page.tsx`:
```tsx
import { MakerQueuePage } from '@/components/MakerQueuePage';
export default function Page() { return <MakerQueuePage />; }
```
`apps/web/src/app/[locale]/maker/statement/page.tsx`:
```tsx
import { StatementPage } from '@/components/StatementPage';
export default function Page() { return <StatementPage />; }
```

Add a visually-hidden helper to `apps/web/src/app/globals.css` (create or replace the generated file) and import it in the layout with `import '../globals.css';`:
```css
.visually-hidden { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }
.error { color: #8a1c1c; background: #fdecec; padding: 12px; border-radius: 6px; }
.order { border: 2px solid #6b7280; border-radius: 10px; padding: 12px; margin-block: 8px; }
.tone-action { border-color: #b45309; } .tone-success { border-color: #15803d; } .tone-problem { border-color: #b91c1c; }
button { min-height: 44px; padding-inline: 16px; }
```

- [ ] **Step 5: Run tests and type-check**

Run: `npm test -w @sah/web` → Expected: PASS, 8 tests.
Run: `npm run typecheck -w @sah/web` and `npm run build -w @sah/web` → Expected: no errors.

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "feat(web): locale-routed Next.js customer and maker pages on the shared client, with API CORS for sandbox origins"
```

---

### Task 8: Web staff console — pause/resume, payment review, reconciliation, timeline (T14 client)

> **R2 ticket R2-14g (client half).** Owner: Web; reviewer: Finance. Acceptance test (write first) in `apps/web/src/components/OpsConsole.test.tsx`: "shows journal lines, maker payable and adjustments in the money trail beside the charge, refund and balance transaction". Required change: extend the `MoneyTrail` schema with `journals[]`, `makerPayable` and `adjustments[]` (server side in Plan 01 Task 14, ticket R2-14g) and render them in the money-trail section. Status: ticketed, not yet built or run.

**Files:**
- Create: `apps/web/src/components/OpsConsole.tsx`, `apps/web/src/app/[locale]/ops/page.tsx`
- Test: `apps/web/src/components/ops.test.tsx`

**Interfaces:**
- Consumes: `client.ops.*` (Task 1), `ErrorBanner` (Task 7).
- Produces: `OpsConsole()`. It needs a reason before pause or resume, shows the payment-review inbox counts, runs reconciliation for "today" in the market timezone, and looks up a scoped order timeline.

- [ ] **Step 1: Write the failing test**

`apps/web/src/components/ops.test.tsx`:
```tsx
import { ApiError, type ApiClient, type Market } from '@sah/contracts';
import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { ApiProvider } from '@/lib/api';
import { LocaleProvider } from '@/lib/i18n';
import { OpsConsole } from './OpsConsole';

const MARKET: Market = { id: 'mk1', code: 'US-MD-PILOT', name: 'Maryland pilot (sandbox)', currency: 'USD', currencyExponent: 2, timezone: 'America/New_York', languages: ['en', 'ar'], checkoutEnabled: true };
const review = { unresolvedPayments: [{ id: 'a1', sellerOrderId: 'o1', status: 'unknown', since: '2026-12-07T15:00:00.000Z' }], refundsNeedingAttention: [], deadJobs: [], handoffReviews: [], pendingApprovals: [], reconciliationExceptions: [] };
const wrap = (ops: Partial<ApiClient['ops']>) => render(
  <ApiProvider client={{ ops } as unknown as ApiClient} initialSession={{ personId: 'f', token: 't', displayName: 'Founder B' }} initialMarket={MARKET}>
    <LocaleProvider locale="en"><OpsConsole /></LocaleProvider>
  </ApiProvider>,
);

describe('ops console', () => {
  it('requires a reason and pauses new orders', async () => {
    const pause = vi.fn(async () => ({ ...MARKET, checkoutEnabled: false }));
    wrap({ pause, paymentReview: vi.fn(async () => review) });
    const button = await screen.findByRole('button', { name: 'Pause new orders' });
    expect(button).toBeDisabled();
    await userEvent.type(screen.getByLabelText('Reason'), 'coverage ended');
    await userEvent.click(button);
    expect(pause).toHaveBeenCalledWith('mk1', 'coverage ended');
    expect(await screen.findByRole('button', { name: 'Resume new orders' })).toBeInTheDocument();
  });

  it('shows the payment-review counts', async () => {
    wrap({ paymentReview: vi.fn(async () => review) });
    expect(await screen.findByText('Unresolved payments: 1')).toBeInTheDocument();
  });

  it('explains a missing grant', async () => {
    wrap({ paymentReview: vi.fn(async () => { throw new ApiError(403, 'missing_grant'); }) });
    expect(await screen.findByRole('alert')).toHaveTextContent('Your role does not allow this action here.');
  });

  it('shows one order\'s money trail for the founders (A08)', async () => {
    const moneyTrail = vi.fn(async () => ({ orderId: 'o2', status: 'canceled', totalMinor: 2120,
      charges: [{ providerObjectId: 'pi_2', amountMinor: 2120, status: 'succeeded' }], refunds: [{ providerRefundId: 're_2', amountMinor: 2120, status: 'settled' }],
      providerTransactions: [{ transactionId: 'txn_c2', kind: 'charge', amountMinor: 2120, feeMinor: 91, netMinor: 2029 }, { transactionId: 'txn_r2', kind: 'refund', amountMinor: -2120, feeMinor: 0, netMinor: -2120 }],
      reconciliationRuns: [{ runId: 'run-1', localDate: '2026-12-07' }], openExceptions: [] }));
    wrap({ paymentReview: vi.fn(async () => review), moneyTrail });
    await userEvent.type(await screen.findByLabelText('Order ID'), 'o2');
    await userEvent.click(screen.getByRole('button', { name: 'Money trail' }));
    expect(moneyTrail).toHaveBeenCalledWith('o2');
    expect(await screen.findByText('txn_r2 · refund · -2120 · fee 0 · net -2120')).toBeInTheDocument();
    expect(screen.getByText('2026-12-07 · run-1')).toBeInTheDocument();
  });

  it('reconciles the chosen market-local day and shows the exact UTC window (A12)', async () => {
    const reconcile = vi.fn(async () => ({ runId: 'r1', marketId: 'mk1', imported: true, localDate: '2026-03-08', timeZone: 'America/New_York', rangeFrom: '2026-03-08T05:00:00.000Z', rangeTo: '2026-03-09T04:00:00.000Z', matched: 2, openExceptions: [] }));
    wrap({ paymentReview: vi.fn(async () => review), reconcile });
    const input = await screen.findByLabelText('Business day (market time)');
    await userEvent.clear(input);
    await userEvent.type(input, '2026-03-08');
    await userEvent.click(screen.getByRole('button', { name: 'Run reconciliation' }));
    expect(reconcile).toHaveBeenCalledWith('mk1', '2026-03-08');
    expect(await screen.findByText(/2026-03-08T05:00:00.000Z → 2026-03-09T04:00:00.000Z: matched 2, open 0/)).toBeInTheDocument();
  });
});
```

Run: `npm test -w @sah/web` → Expected: FAIL, `./OpsConsole` missing.

- [ ] **Step 2: Implement the console and page**

`apps/web/src/components/OpsConsole.tsx`:
```tsx
'use client';
import type { MoneyTrail, PaymentReview } from '@sah/contracts';
import { localDateOf } from '@sah/i18n';
import { useCallback, useEffect, useState } from 'react';
import { useApi } from '@/lib/api';
import { useLocale } from '@/lib/i18n';
import { ErrorBanner } from './ErrorBanner';

export function OpsConsole() {
  const { client, market, ready } = useApi();
  const { t } = useLocale();
  const [reason, setReason] = useState('');
  const [open, setOpen] = useState<boolean | null>(null);
  const [review, setReview] = useState<PaymentReview | null>(null);
  const [recon, setRecon] = useState<string | null>(null);
  const [day, setDay] = useState(''); // empty = today in the market's zone
  const [trail, setTrail] = useState<MoneyTrail | null>(null);
  const [orderId, setOrderId] = useState('');
  const [timeline, setTimeline] = useState<{ type: string; at: string; source: string }[] | null>(null);
  const [error, setError] = useState<unknown>(null);
  const load = useCallback(async () => {
    if (!market) return;
    try { setReview(await client.ops.paymentReview(market.id)); } catch (e) { setError(e); }
  }, [client, market]);
  useEffect(() => { if (ready && market) { setOpen(market.checkoutEnabled); void load(); } }, [ready, market, load]);
  if (!market) return null;
  const toggle = async () => {
    setError(null);
    try { const m = open ? await client.ops.pause(market.id, reason) : await client.ops.resume(market.id, reason); setOpen(m.checkoutEnabled); setReason(''); } catch (e) { setError(e); }
  };
  // A12: Finance picks a market-local business day; the server turns it into the exact UTC interval (23 or 25 hours on DST days).
  const reconcile = async () => {
    try {
      const r = await client.ops.reconcile(market.id, day || localDateOf(new Date(), market.timezone));
      setRecon(`${r.localDate} (${r.timeZone}, ${r.rangeFrom} → ${r.rangeTo}): matched ${r.matched}, open ${r.openExceptions.length}`);
    } catch (e) { setError(e); }
  };
  const lookup = async () => { try { setTimeline((await client.ops.timeline(orderId.trim())).entries); } catch (e) { setError(e); } };
  // A08: charge, refund, provider balance transactions and reconciliation runs for one order, without querying the database.
  const trace = async () => { try { setTrail(await client.ops.moneyTrail(orderId.trim())); } catch (e) { setError(e); } };
  return (
    <main>
      <h1>{t('nav.ops')} · {market.name}</h1>
      <ErrorBanner error={error} />
      <section aria-labelledby="pause-h">
        <h2 id="pause-h">{open ? t('ops.pause') : t('ops.resume')}</h2>
        <label>{t('ops.reason')} <input value={reason} onChange={(e) => setReason(e.target.value)} /></label>
        <button type="button" disabled={reason.trim().length === 0} onClick={() => void toggle()}>{open ? t('ops.pause') : t('ops.resume')}</button>
      </section>
      <section aria-labelledby="review-h">
        <h2 id="review-h">{t('ops.review_inbox')}</h2>
        {review && (
          <ul>
            <li>Unresolved payments: {review.unresolvedPayments.length}</li>
            <li>Refunds needing attention: {review.refundsNeedingAttention.length}</li>
            <li>Dead jobs: {review.deadJobs.length}</li>
            <li>Handoff reviews: {review.handoffReviews.length}</li>
            <li>Pending approvals: {review.pendingApprovals.length}</li>
            <li>Reconciliation exceptions: {review.reconciliationExceptions.length}</li>
          </ul>
        )}
        <button type="button" onClick={() => void load()}>↻</button>
      </section>
      <section aria-labelledby="recon-h">
        <h2 id="recon-h">{t('ops.reconcile')}</h2>
        <label>{t('ops.business_day')} <input type="date" value={day || localDateOf(new Date(), market.timezone)} onChange={(e) => setDay(e.target.value)} /></label>
        <button type="button" onClick={() => void reconcile()}>{t('ops.reconcile')}</button>
        {recon && <p role="status">{recon}</p>}
      </section>
      <section aria-labelledby="timeline-h">
        <h2 id="timeline-h">Timeline</h2>
        <label>Order ID <input value={orderId} onChange={(e) => setOrderId(e.target.value)} /></label>
        <button type="button" disabled={!orderId.trim()} onClick={() => void lookup()}>Look up</button>
        {timeline && <ol>{timeline.map((e, i) => <li key={i}>{e.at} · {e.source} · {e.type}</li>)}</ol>}
        <button type="button" disabled={!orderId.trim()} onClick={() => void trace()}>{t('ops.money_trail')}</button>
        {trail && (
          <dl aria-label={t('ops.money_trail')}>
            <dt>Charges</dt>{trail.charges.map((c, i) => <dd key={`c${i}`}>{c.providerObjectId} · {c.amountMinor} · {c.status}</dd>)}
            <dt>Refunds</dt>{trail.refunds.map((r, i) => <dd key={`r${i}`}>{r.providerRefundId} · {r.amountMinor} · {r.status}</dd>)}
            <dt>Provider transactions</dt>{trail.providerTransactions.map((p) => <dd key={p.transactionId}>{p.transactionId} · {p.kind} · {p.amountMinor} · fee {p.feeMinor} · net {p.netMinor}</dd>)}
            <dt>Reconciliation runs</dt>{trail.reconciliationRuns.map((r) => <dd key={r.runId}>{r.localDate} · {r.runId}</dd>)}
            <dt>Open exceptions</dt><dd>{trail.openExceptions.length}</dd>
          </dl>
        )}
      </section>
    </main>
  );
}
```

`apps/web/src/app/[locale]/ops/page.tsx`:
```tsx
import { OpsConsole } from '@/components/OpsConsole';
export default function Page() { return <OpsConsole />; }
```

Add `'errors.missing_grant'` to both catalogs so staff see a precise message. In `packages/i18n/src/en.ts` add `'errors.missing_grant': 'Your role does not allow this action here.',`, and in `packages/i18n/src/ar.ts` add `'errors.missing_grant': 'دورك لا يسمح بهذا الإجراء هنا.',`.

- [ ] **Step 3: Run tests to verify they pass**

Run: `npm test -w @sah/i18n && npm test -w @sah/web`
Expected: PASS. The i18n completeness test confirms both catalogs gained the key.

- [ ] **Step 4: Commit**

```bash
git add -A
git commit -m "feat(web): staff console for pause/resume, payment review, reconciliation and order timeline"
```

---

### Task 9: Cross-client acceptance — browser E2E, accessibility scan, device checklist and founder demo (T10, T16)

**Files:**
- Create: `apps/api/scripts/e2e-reset.ts`; Modify: `apps/api/package.json` (script `e2e:reset`)
- Create: `apps/web/playwright.config.ts`, `apps/web/e2e/global-setup.ts`, `apps/web/e2e/cross-client.spec.ts`
- Create: `docs/qa/p1-device-checklist.md`, `docs/runbooks/founder-demo.md`

**Interfaces:**
- Consumes: Plan 01 sandbox dev routes (`/v1/dev/clock/advance`, `/v1/dev/jobs/drain`), `resetOwnedDatabase` (the one ownership-checked reset, Plan 01 Task 1), `seedWorld`.
- Produces: `npm run e2e -w @sah/web`, a Playwright run with three tests: the same order shows the same server state on web in EN and AR with no serious axe violations; a two-maker basket charges only the maker who accepts; and a maker cancels a web order from the maker's own screen before handoff, refunded once. Plus the manual device checklist and the demo scripts.

- [ ] **Step 1: Add the E2E reset script**

`apps/api/scripts/e2e-reset.ts`:
```ts
import { createPool } from '../src/db/pool';
import { migrate } from '../src/db/migrate';
import { assertRunIdentity, resetOwnedDatabase } from '../src/ops/truncate';
import { seedWorld } from '../src/sandbox/seed';
import { adminUrl, createRunDatabase, dropRunDatabase, urlFor } from '../test/helpers/run-db';

// R2 (T01): browser tests use their own run database, named by E2E_RUN_ID, never a shared one.
const runId = process.env.E2E_RUN_ID;
const ownerToken = process.env.E2E_OWNER_TOKEN;
if (!runId || !ownerToken) throw new Error('E2E_RUN_ID and E2E_OWNER_TOKEN are not set: start the browser tests through Playwright');
const owner = { runId, ownerToken };
const name = `sah_test_${runId}`;
const admin = createPool(adminUrl(), 1);
const exists = (await admin.query(`SELECT 1 FROM pg_database WHERE datname = $1`, [name])).rowCount;
await admin.end();
if (!exists) await createRunDatabase(runId, ownerToken); // fails if another run took the name in between
const pool = createPool(urlFor(name), 2);
try {
  await assertRunIdentity(pool, owner); // R4: ownership first, before any migration or reset; a colliding run ID is refused here
  await migrate(pool);
  await resetOwnedDatabase(pool, owner); // R3: the same ownership-checked reset as the unit tests and scenarios
  await seedWorld(pool);
} catch (error) {
  await pool.end();
  if (!exists) await dropRunDatabase(name, owner).catch(() => undefined); // a failed startup removes only a database this run created
  throw error;
}
await pool.end();
console.log('e2e database reset and seeded');
```
Add to `apps/api/package.json` scripts: `"e2e:reset": "tsx scripts/e2e-reset.ts"`.

- [ ] **Step 2: Configure Playwright**

```bash
npm install -D -w @sah/web @playwright/test @axe-core/playwright
npx -w @sah/web playwright install chromium
```
(The second command downloads a browser build from Playwright's servers. Run it once per machine.)

`apps/web/playwright.config.ts`:
```ts
import { defineConfig } from '@playwright/test';

import { randomBytes } from 'node:crypto';

// R2 (T01): one database per browser-test run. The ID is fixed in the environment so Playwright's workers agree on it.
process.env.E2E_RUN_ID ??= randomBytes(6).toString('hex');
process.env.E2E_OWNER_TOKEN ??= randomBytes(16).toString('hex'); // R4: proves this run owns its database
const dbUrl = new URL(process.env.DATABASE_URL_TEST_ADMIN ?? 'postgres://sah:sah_local_only@localhost:5432/postgres');
dbUrl.pathname = `/sah_test_${process.env.E2E_RUN_ID}`;
const TEST_DB = dbUrl.toString();

export default defineConfig({
  testDir: './e2e',
  timeout: 90_000,
  workers: 1,
  globalSetup: './e2e/global-setup.ts',
  globalTeardown: './e2e/global-teardown.ts', // R3: drops this run's database after success or failure
  use: { baseURL: 'http://localhost:3200', trace: 'retain-on-failure' },
  webServer: [
    {
      command: 'npx tsx scripts/e2e-reset.ts && npx tsx src/main-api.ts', // creates and seeds this run's database first
      cwd: '../api',
      url: 'http://localhost:3100/health',
      reuseExistingServer: false,
      env: {
        PORT: '3100', APP_ENV: 'sandbox', DATABASE_URL: TEST_DB, DEV_TOKEN_SECRET: 'e2e-dev-token-secret-0123456789abcdef',
        HANDOFF_CODE_SECRET: 'e2e-handoff-secret-0123', PAYMENT_PROVIDER: 'fake', CORS_ORIGINS: 'http://localhost:3200', BUILD_ID: 'e2e',
      },
    },
    { command: 'npm run dev', url: 'http://localhost:3200/en', reuseExistingServer: false, env: { NEXT_PUBLIC_API_URL: 'http://localhost:3100' } },
  ],
});
```

`apps/web/e2e/global-teardown.ts`:
```ts
import { dropRunDatabase } from '../../api/test/helpers/run-db';

// R4: drops only the database this run created and owns (run ID and owner token must match); never by name alone.
export default async function globalTeardown() {
  const { E2E_RUN_ID: runId, E2E_OWNER_TOKEN: ownerToken } = process.env;
  if (!runId || !ownerToken || process.env.KEEP_TEST_DB === '1') return;
  await dropRunDatabase(`sah_test_${runId}`, { runId, ownerToken }).catch((e) => console.warn(`kept sah_test_${runId}: ${(e as Error).message}`));
}
```

`apps/web/e2e/global-setup.ts`:
```ts
import { execFileSync } from 'node:child_process';
import path from 'node:path';

export default function globalSetup() {
  execFileSync('npm', ['run', 'e2e:reset', '-w', '@sah/api'], { cwd: path.resolve(__dirname, '../../..'), stdio: 'inherit', shell: process.platform === 'win32' });
}
```

- [ ] **Step 3: Write the cross-client E2E test**

`apps/web/e2e/cross-client.spec.ts`:
```ts
import AxeBuilder from '@axe-core/playwright';
import { expect, request, test, type APIRequestContext, type Browser, type Page } from '@playwright/test';

const API = 'http://localhost:3100';
const IDS = {
  buyer1: '00000000-0000-4000-8000-000000000021', buyer2: '00000000-0000-4000-8000-000000000022', makerA: '00000000-0000-4000-8000-000000000011',
  makerAId: '00000000-0000-4000-8000-000000000501', browniesV1: '00000000-0000-4000-8000-000000000701', pilot: '00000000-0000-4000-8000-000000000101',
};

async function as(personId: string) {
  const ctx: APIRequestContext = await request.newContext({ baseURL: API });
  const { token } = await (await ctx.post('/v1/dev/sessions', { data: { personId } })).json();
  const headers = (write: boolean) => ({ authorization: `Bearer ${token}`, ...(write ? { 'idempotency-key': crypto.randomUUID() } : {}) });
  return {
    token,
    get: async (url: string) => (await ctx.get(url, { headers: headers(false) })).json(),
    post: async (url: string, data: unknown = {}) => (await ctx.post(url, { data, headers: headers(true) })).json(),
  };
}

test('one order shows the same server state on web in English and Arabic, accessibly', async ({ page }) => {
  const buyer = await as(IDS.buyer1);
  const maker = await as(IDS.makerA);
  const setup = await buyer.post('/v1/payment-methods/setup');
  await buyer.post('/v1/payment-methods/complete', { setupId: setup.setupId });
  const quote = await buyer.post('/v1/checkout/preview', { marketId: IDS.pilot, sellers: [{ makerId: IDS.makerAId, lines: [{ listingVersionId: IDS.browniesV1, quantity: 1 }] }] });
  expect(quote.offers[0].totalMinor).toBe(2120);
  const placed = await buyer.post('/v1/checkouts', { marketId: IDS.pilot, clientIntentId: crypto.randomUUID(), offers: quote.offers.map((o: { offerId: string; digest: string }) => ({ offerId: o.offerId, digest: o.digest })) });
  const orderId: string = placed.orders[0].sellerOrderId;

  await page.addInitScript((s) => localStorage.setItem('sah.session', s), JSON.stringify({ personId: IDS.buyer1, token: buyer.token, displayName: 'Buyer One (sandbox)' }));
  await page.goto(`/en/orders/${orderId}`);
  await expect(page.getByRole('heading', { name: 'Request submitted' })).toBeVisible();
  await expect(page.getByText(/Maker sees request in/)).toBeVisible();
  await expect(page.getByText(/API build e2e · Maryland pilot \(sandbox\)/)).toBeVisible();

  // Show 5:00 without waiting, then the maker accepts and the worker confirms payment.
  await buyer.post('/v1/dev/clock/advance', { ms: 300_000 });
  await buyer.post('/v1/dev/jobs/drain');
  const makerView = await maker.get(`/v1/orders/${orderId}`);
  await maker.post(`/v1/orders/${orderId}/accept`, { expectedVersion: makerView.version });
  await buyer.post('/v1/dev/jobs/drain');

  await page.reload();
  await expect(page.getByRole('heading', { name: 'Confirmed' })).toBeVisible();
  await page.getByRole('button', { name: 'Show pickup code' }).click();
  await expect(page.getByTestId('pickup-code')).toHaveText(/\d{6}/);

  await page.goto(`/ar/orders/${orderId}`);
  await expect(page.locator('html')).toHaveAttribute('dir', 'rtl');
  await expect(page.getByRole('heading', { name: 'تم التأكيد' })).toBeVisible();

  const scan = await new AxeBuilder({ page }).withTags(['wcag2a', 'wcag2aa']).analyze();
  expect(scan.violations.filter((v) => v.impact === 'serious' || v.impact === 'critical')).toEqual([]);
});

test('a two-maker basket from the UI becomes two orders with separate outcomes and charges', async ({ page }) => {
  const buyer = await as(IDS.buyer2);
  const makerA = await as(IDS.makerA);
  const makerB = await as('00000000-0000-4000-8000-000000000012');
  await page.addInitScript((s) => localStorage.setItem('sah.session', s), JSON.stringify({ personId: IDS.buyer2, token: buyer.token, displayName: 'Buyer Two (sandbox)' }));

  // The basket lives in the app, so move between pages with in-app links (no full reloads).
  await page.goto('/en');
  await page.getByRole('link', { name: 'Date maamoul box' }).click();
  await page.getByRole('button', { name: 'Add to basket' }).click();
  await page.getByRole('link', { name: 'Discover' }).click();
  await page.getByRole('link', { name: 'Ghorayeba box' }).click();
  await page.getByRole('button', { name: 'Add to basket' }).click();
  await page.getByRole('link', { name: 'Basket', exact: true }).first().click();
  await expect(page.getByText(/Total for Maker A Sweets \(sandbox\)/)).toBeVisible();
  await expect(page.getByText(/Total for Maker B Bakery \(sandbox\)/)).toBeVisible();
  await page.getByRole('radio', { name: 'Test card that succeeds' }).check();
  await page.getByRole('button', { name: 'Submit request' }).click();
  await expect(page.getByRole('heading', { name: 'Your requests' })).toBeVisible();

  // Release both requests, then maker A accepts and maker B declines.
  await buyer.post('/v1/dev/clock/advance', { ms: 300_000 });
  await buyer.post('/v1/dev/jobs/drain');
  const mine = (await buyer.get('/v1/orders')).orders as { id: string; maker: { id: string } }[];
  const orderA = mine.find((o) => o.maker.id === IDS.makerAId)!.id;
  const orderB = mine.find((o) => o.maker.id === '00000000-0000-4000-8000-000000000502')!.id;
  await makerA.post(`/v1/orders/${orderA}/accept`, { expectedVersion: (await makerA.get(`/v1/orders/${orderA}`)).version });
  await makerB.post(`/v1/orders/${orderB}/decline`, { expectedVersion: (await makerB.get(`/v1/orders/${orderB}`)).version, reason: 'sold out offline' });
  await buyer.post('/v1/dev/jobs/drain');

  await expect(page.getByTestId(`charge-${IDS.makerAId}`)).toHaveText(/^Charged /, { timeout: 15_000 });
  await expect(page.getByTestId('charge-00000000-0000-4000-8000-000000000502')).toHaveText('Not charged', { timeout: 15_000 });
  // Only the accepting maker's total is charged: maamoul $18.00 + $1.08 service fee.
  await expect(page.getByTestId('total-charged')).toHaveText(/^Total charged: .*\$19\.08/, { timeout: 15_000 });
});

/** Opens the web app signed in as a persona, in its own browser context (its own localStorage). */
async function pageAs(browser: Browser, personId: string, token: string, displayName: string): Promise<Page> {
  const ctx = await browser.newContext({ baseURL: 'http://localhost:3200' });
  const p = await ctx.newPage();
  await p.addInitScript((s) => localStorage.setItem('sah.session', s), JSON.stringify({ personId, token, displayName }));
  return p;
}

test('a web order is canceled by the maker from the maker screen before handoff and refunded once', async ({ page, browser }) => {
  const buyer = await as(IDS.buyer1);
  const makerB = await as('00000000-0000-4000-8000-000000000012');
  await page.addInitScript((s) => localStorage.setItem('sah.session', s), JSON.stringify({ personId: IDS.buyer1, token: buyer.token, displayName: 'Buyer One (sandbox)' }));

  // The customer places the order on web.
  await page.goto('/en');
  await page.getByRole('link', { name: 'Ghorayeba box' }).click();
  await page.getByRole('button', { name: 'Add to basket' }).click();
  await page.getByRole('link', { name: 'Basket', exact: true }).first().click();
  await page.getByRole('radio', { name: 'Test card that succeeds' }).check();
  await page.getByRole('button', { name: 'Submit request' }).click();
  await expect(page.getByRole('heading', { name: 'Your requests' })).toBeVisible();

  await buyer.post('/v1/dev/clock/advance', { ms: 300_000 });
  await buyer.post('/v1/dev/jobs/drain');
  const orderId = ((await buyer.get('/v1/orders')).orders as { id: string; maker: { id: string } }[]).find((o) => o.maker.id === '00000000-0000-4000-8000-000000000502')!.id;
  await makerB.post(`/v1/orders/${orderId}/accept`, { expectedVersion: (await makerB.get(`/v1/orders/${orderId}`)).version });
  await buyer.post('/v1/dev/jobs/drain');
  await expect(page.getByTestId('total-charged')).toHaveText(/\$15\.90/, { timeout: 15_000 });

  // The maker cancels from the maker's own web screen.
  const makerPage = await pageAs(browser, '00000000-0000-4000-8000-000000000012', makerB.token, 'Maker B (sandbox)');
  await makerPage.goto('/en/maker');
  await makerPage.getByRole('button', { name: 'Cancel this order' }).click();
  await makerPage.getByRole('radio', { name: 'Put the item back in stock' }).check();
  await makerPage.getByRole('button', { name: 'Yes, cancel and refund' }).click();
  await expect(makerPage.getByRole('button', { name: 'Cancel this order' })).toHaveCount(0, { timeout: 15_000 });
  await buyer.post('/v1/dev/jobs/drain');

  const after = await buyer.get(`/v1/orders/${orderId}`);
  expect(after).toMatchObject({ status: 'canceled', cancelReason: 'maker_canceled' });
  expect(after.payment.refunds).toEqual([expect.objectContaining({ amountMinor: 1590, status: 'settled' })]);
  // A repeated cancel is refused and never refunds twice.
  const again = await makerB.post(`/v1/orders/${orderId}/maker-cancel`, { expectedVersion: after.version, reason: 'again', disposition: 'return_to_stock' });
  expect(again.error.code).toBe('maker_cancel_not_available');
  await buyer.post('/v1/dev/jobs/drain');
  expect((await buyer.get(`/v1/orders/${orderId}`)).payment.refunds).toHaveLength(1);
  await page.goto(`/en/orders/${orderId}`);
  await expect(page.getByText('The maker canceled. You will receive a full refund.')).toBeVisible();
});
```

- [ ] **Step 4: Run the E2E test**

Prerequisites: `npm run db:up` and a `.env` file at the repo root (Plan 01 runbook).
Run: `npm run e2e -w @sah/web`
Expected: 3 passed. If axe reports a serious violation, fix the markup (labels, contrast, landmarks) and re-run. Never filter the rule out.

- [ ] **Step 5: Write the device checklist and the founder demo script**

`docs/qa/p1-device-checklist.md`:
```markdown
# P1 device and assistive-technology checklist

Run on: one small iPhone (SE size), one recent iPhone, one small Android, one recent Android, desktop Chrome, desktop Safari or Firefox. Record device, OS, app build (from the sandbox banner), tester, date and pass/fail for each row. A failure needs an owner and a retest date.

| # | Check | Spec / ticket |
|---|---|---|
| 1 | Persona sign-in; banner shows API build and "Maryland pilot (sandbox)" on mobile and web | T01 |
| 2 | Discover shows available, sold-out and paused states; guest sees no exact pickup address | T04, p.7 |
| 3 | Declared allergens, possible cross-contact and "none declared" read as separate items with VoiceOver and TalkBack | p.7 |
| 4 | Submit; countdown shows remaining time **and** an absolute time; the screen reader does not re-read every second | T06, req. client conventions |
| 5 | **From the phone**, put items from two makers in one basket and submit once. One maker accepts, the other declines. The result screen shows, per maker, what was confirmed, what was declined, and the amount charged ("Not charged yet" until that maker accepts) | T07, p.8 |
| 6 | Close the app while "Payment being verified"; open web; then reopen mobile. All three show the same state | T10, p.10 |
| 7 | Arabic on a small phone: totals, deadlines and the pickup code stay legible, focusable and correctly announced; codes are not reversed | T10, D13 |
| 8 | Text size at maximum (iOS Larger Text / Android font scale 2.0): no clipped buttons; all actions reachable | R02.02 |
| 9 | Keyboard only on web: every action reachable in a logical order with a visible focus indicator | R02.02 |
| 10 | Status is never shown by color alone (each tone has a text title) | req. journeys |
| 11 | Wrong pickup code shows attempts left; after five, the lock message appears | T11 |
| 12 | On a listing with 2 in stock, switch on airplane mode right after tapping Submit, then reconnect and tap Submit again; also force-close the app mid-submit and reopen the basket. Each time exactly one order exists | p.10, idempotency |
| 13 | A second tester completes the full purchase and pickup with a screen reader alone | T10 acceptance |
| 14 | After a declined payment, Retry lets the customer choose a different card | p.10 |
| 15 | With the Stripe test card that always asks for authentication (`4000 0027 6000 3184`), "Confirm with bank" completes on the same charge with no second charge. Failing the check offers a retry with another card | p.10, DL-07 |
| 16 | Submit a basket on the phone, then the same basket on web within 30 minutes: web warns "You already sent this request at …" and offers "View it" or "Send a new request". Sign-in expiry during Submit keeps the same attempt after signing in again | p.8, DL-31 |
| 17 | On the maker's phone and on web, a confirmed order shows "Cancel this order"; it asks for a stock choice and a confirmation, then the customer sees one refund of the full total and the maker's statement shows the card fee | p.14, T13 |
| 18 | A maker changes a price after the buyer opened the basket: Submit shows the old and new price side by side and sends nothing until "Accept new price"; the other maker's order is unaffected | p.8, A07 |
| 19 | In Arabic, the maker types the pickup code with Arabic digits (٠–٩), including a code that starts with ٠; it is accepted. Reinstall the app (or clear the browser), sign in again and find the earlier checkout under My orders | p.13, A01, A10 |
| 20 | Open the basket in two browser tabs and tap Submit in both at once: one checkout and one order per maker appear. Turn off the network right after Submit, clear the browser's data, sign in on the phone and find the checkout under My orders, even while it says "Still being placed" | A01 |
| 21 | A maker adds peanut (same price) after the buyer opened the basket: both apps show "Brownie tray now lists: peanut." and nothing is sent until the buyer accepts | A07, R2 |
| 22 | Two web tabs, each with its own preview, stock for two: press Submit in both, once with Web Locks and once in a browser without them. One seller order per maker. Tab B, opened earlier, shows "already sent" when used again. Only "Send a new request" makes a second order | A01, R2 |
| 23 | The installed mobile build (not Expo Go) on a device or emulator image where `crypto.randomUUID` is missing: a checkout completes and the purchase ID in the request is a valid UUID | A01, R2 |
| 24 | Turn the network off only for the duplicate lookup (proxy rule): the app says "We couldn't check for an earlier request" and sends nothing until Try again or Send anyway | DL-31, R2 |
| 25 | R3: open the shop in two fresh tabs of a new browser profile with Web Locks disabled (a browser flag or an older browser), add the same tray in both and place it: one cart, one order. Remove a maker while a duplicate or outage prompt is shown: the prompt disappears and only the remaining maker is sent after a new review | A01, A07, R3 |
| 26 | R3: before the first review, the maker moves pickup to another town at the same price: the review shows the new town before the buyer taps Place request | A07, R3 |
```

`docs/runbooks/founder-demo.md`:
```markdown
# Founder demos (first-30-days)

Setup: `npm run db:up`, `npm run seed -w @sah/api`, `npm run dev -w @sah/api`, `npm run dev -w @sah/web`, and `npx expo start` in `apps/mobile`. Use two phones (or a phone and a simulator) for buyers and the web app for the maker and staff.

## Day 12 — two buyers and the last tray
1. Phone A signs in as Buyer One, Phone B as Buyer Two. Both open "Brownie tray" (stock 1).
2. Both tap a test card that succeeds, then Submit at the same moment. One sees "Request submitted" with the countdown. The other sees "Someone else just took the last one."
3. On web, sign in as Maker A and open Maker: the queue is empty (the buffer is still running).
4. Advance the demo clock to 4:59: `POST /v1/dev/clock/advance {"ms": 299000}`. The queue is still empty. The winning buyer taps **Cancel**: the order shows "Canceled, nothing charged", and both phones show the brownie tray as available again (the hold was released). Drain the jobs (`POST /v1/dev/jobs/drain`): the canceled request never reaches the maker.
5. A buyer submits a **fresh** request for the tray. Advance the clock 5:00 from that submission (`POST /v1/dev/clock/advance {"ms": 300000}`) and drain. The fresh request appears in the maker queue with a 30-minute reply deadline. These are two separate orders: the first proves free cancellation and stock release, the second proves the release to the maker at 5:00.

## Day 30 — the first financial demo (Stripe test mode, required)
Sign-off condition: a $20 order placed on the phone is visible on web with $21.20 charged and $16.80 owed to the maker; a second order placed on web is canceled by the maker from the maker's own screen before handoff; that $21.20 is refunded once; and both money movements reconcile with Stripe test mode.

Before you start: Stripe test mode is set up as in the Plan 01 runbook (`PAYMENT_PROVIDER=stripe`, an `sk_test_` key from the founders' own Stripe test account, `stripe listen` running) and both apps use a `pk_test_` key (Plan 02 Task 10). Use Stripe's test card 4242 4242 4242 4242. Maker A adds a second brownie tray so two $20 orders are possible: `POST /v1/listings/{brownie listing}/stock {"quantity": 1, "reason": "second tray"}`.

**A. A $20 order from the phone, seen on web**
1. Phone, Buyer One: open "Brownie tray" ($20.00), add to basket. The basket shows a $1.20 service fee and $21.20 total. Add the test card in the Stripe sheet and tap Submit.
2. Advance 5 minutes and drain. Web, Maker A: the request appears. Accept. Drain.
3. Phone result screen: "Charged $21.20" and "Total charged: $21.20". Web, signed in as Buyer One: the same order shows "Confirmed" and $21.20.
4. Pickup: the buyer shows the code and the maker enters it on web. Status becomes "Picked up".
5. Web, Maker A → Money: $20.00 products, $3.20 commission, **$16.80 you receive**, "Pickup verified", and the Stripe reference `pi_...`.

**B. A second order from web, canceled by the maker before handoff**
6. Web, Buyer One: add "Brownie tray" to the basket. If the page warns that the same basket was sent in the last 30 minutes, choose "Send a new request". Add the test card with the Payment Element and Submit.
7. Advance 5 minutes, drain, Maker A accepts, drain. The buyer sees "Confirmed" and "Charged $21.20".
8. Maker A, on the maker's own screen (web Maker queue, or the maker order screen on the phone): "Cancel this order" → "Put the item back in stock" → "Yes, cancel and refund". The tray is back in stock.
9. Drain. The buyer sees "The maker canceled. You will receive a full refund." and one refund of $21.20. The cancel button is gone, and a repeated cancel request is refused.
10. Maker A → Money: an adjustment for the card fee on the canceled charge (about −$0.91 on $21.20; the exact amount comes from Stripe's balance transaction, and a later correction is passed on in either direction, DL-28).

**C. Reconcile both with Stripe**
11. Staff (Founder A): Ops → Run reconciliation. Expected: both charges and the refund matched, 0 open exceptions.
12. Stripe test dashboard: payment 1 is $21.20 succeeded; payment 2 is $21.20 succeeded and refunded $21.20 once. The `pi_...` references and amounts match the Ops screen and the maker statement.
13. Attach `evidence/runs/*-scenarios.json`, `*-restore-drill.json` and `*-stripe-contract.txt` (Plan 01) to the decision meeting. Record trace and ledger IDs, not personal details.

Rehearsal: the same script runs with `PAYMENT_PROVIDER=fake` (test cards "succeeds" / "declines"), but the day-30 sign-off is only valid in Stripe test mode (DL-32). Optional extra: use Stripe's declining card (4000 0000 0000 0002) to show "Payment failed" with its own 5-minute retry window, then retry with 4242.
```

- [ ] **Step 6: Commit**

```bash
git add -A
git commit -m "test(e2e): cross-client EN/AR order, basket charges, maker cancel with single refund; device checklist and founder demo scripts"
```

---

### Task 10: Stripe test-mode payment collection on mobile and web (required before the day-30 founder demo)

**Why it is required now:** the founders' first financial demo must reconcile with Stripe test mode (DL-32). A founder creates the Stripe test account and provides the `pk_test_` publishable key; the server side is Plan 01 Task 16.

**Files:**
- Modify: `apps/mobile/app.json` (Stripe config plugin), `apps/mobile/jest.setup.ts` (global Stripe mock)
- Modify (replace whole file): `apps/mobile/app/_layout.tsx` (StripeProvider)
- Modify (replace whole file): `apps/mobile/src/components/PaymentMethodPicker.tsx`, `apps/mobile/src/components/PaymentVerification.tsx`
- Create: `apps/web/src/components/WebStripeSetup.tsx`
- Modify (replace whole file): `apps/web/src/components/WebCardPicker.tsx`, `apps/web/src/components/WebPaymentVerification.tsx`
- Test: `apps/mobile/__tests__/stripe.test.tsx`

**Interfaces:**
- Consumes: `client.setupPayment()` returning `{ provider: 'stripe', setupId, clientSecret }`, `client.completePayment(setupId)` returning `{ paymentMethodRef }`, and `client.paymentAction(id)` returning `{ provider, clientSecret }` (Plan 01 Tasks 12 and 16).
- Produces: when `provider === 'stripe'`, mobile presents PaymentSheet in SetupIntent mode and web confirms a SetupIntent with the Payment Element. Both then pass the **new** `paymentMethodRef` from `completePayment`, so checkout and retries use exactly the card just added. Bank verification confirms the same PaymentIntent on-session with the same saved card (`confirmPayment` on mobile, `confirmCardPayment` on web), which opens the bank's check, then calls `completePaymentAction`. Publishable keys must start with `pk_test_`.

- [ ] **Step 1: Install SDKs**

```bash
cd apps/mobile && npx expo install @stripe/stripe-react-native && cd ../..
npm install -w @sah/web @stripe/stripe-js @stripe/react-stripe-js
```
Add to `apps/mobile/app.json` under `expo.plugins`:
```json
["@stripe/stripe-react-native", { "enableGooglePay": false }]
```
PaymentSheet needs a development build (`npx expo run:ios` or `npx expo run:android`). It does not run in Expo Go.

- [ ] **Step 2: Write the failing mobile test**

`apps/mobile/__tests__/stripe.test.tsx`:
```tsx
import { fireEvent, screen, waitFor } from '@testing-library/react-native';
import { PaymentMethodPicker } from '../src/components/PaymentMethodPicker';
import { PaymentVerification } from '../src/components/PaymentVerification';
import { fakeClient, renderWithProviders } from './helpers';

jest.mock('@stripe/stripe-react-native', () => ({
  useStripe: () => ({ initPaymentSheet: mockInit, presentPaymentSheet: mockPresent, confirmPayment: mockConfirm }),
  StripeProvider: ({ children }: { children: unknown }) => children,
}));
const mockInit = jest.fn(async () => ({}));
const mockPresent = jest.fn(async () => ({}));
const mockConfirm = jest.fn(async () => ({ paymentIntent: { status: 'Succeeded' } }));

it('uses PaymentSheet in setup mode when the provider is Stripe, then passes on the new card', async () => {
  process.env.EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY = 'pk_test_unit';
  const onChoose = jest.fn();
  const client = fakeClient({
    setupPayment: jest.fn(async () => ({ provider: 'stripe', customerRef: 'cus_1', setupId: 'seti_1', clientSecret: 'seti_1_secret_x' })),
    completePayment: jest.fn(async () => ({ paymentMethodRef: 'pm_123' })),
  });
  renderWithProviders(<PaymentMethodPicker chosen={null} onChoose={onChoose} />, { client });
  fireEvent.press(await screen.findByRole('button', { name: 'Add card (Stripe test mode)' }));
  await waitFor(() => expect(onChoose).toHaveBeenCalledWith('pm_123'));
  expect(mockInit).toHaveBeenCalledWith(expect.objectContaining({ setupIntentClientSecret: 'seti_1_secret_x' }));
  expect(client.completePayment).toHaveBeenCalledWith('seti_1');
});

it('finishes Stripe bank verification on the same PaymentIntent', async () => {
  const onDone = jest.fn();
  const client = fakeClient({
    paymentAction: jest.fn(async () => ({ provider: 'stripe', clientSecret: 'pi_9_secret_y', paymentMethodRef: 'pm_saved', until: '2026-12-07T15:10:00.000Z' })),
    completePaymentAction: jest.fn(async () => ({ operationId: 'op1' })),
  });
  renderWithProviders(<PaymentVerification orderId="o1" onDone={onDone} />, { client });
  await waitFor(() => expect(onDone).toHaveBeenCalled());
  expect(mockConfirm).toHaveBeenCalledWith('pi_9_secret_y', { paymentMethodType: 'Card', paymentMethodData: { paymentMethodId: 'pm_saved' } });
  expect(client.completePaymentAction).toHaveBeenCalledWith('o1');
});
```

Run (from `apps/mobile`): `npm test -- stripe` → Expected: FAIL (no Stripe button).

- [ ] **Step 3: Implement provider-aware collection**

Replace `apps/mobile/src/components/PaymentMethodPicker.tsx`:
```tsx
import { useStripe } from '@stripe/stripe-react-native';
import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useApi } from '../api';
import { useLocale } from '../locale';
import { ErrorBanner } from './ErrorBanner';

const PK = process.env.EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY ?? '';

/** fake provider → choose a test card; stripe provider → PaymentSheet in SetupIntent mode (test keys only). */
export function PaymentMethodPicker({ onChoose, chosen }: { onChoose: (paymentMethodRef: string | undefined) => void; chosen: string | null | undefined }) {
  const { client } = useApi();
  const { t } = useLocale();
  const stripe = useStripe();
  const [provider, setProvider] = useState<'fake' | 'stripe' | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => { client.setupPayment().then((s) => setProvider(s.provider), setError); }, [client]);

  const pickFake = async (ref: string) => {
    try { const s = await client.setupPayment(); await client.completePayment(s.setupId); onChoose(ref); } catch (e) { setError(e); }
  };
  const addStripeCard = async () => {
    try {
      if (!PK.startsWith('pk_test_')) throw new Error('Stripe publishable key must be a test key');
      const s = await client.setupPayment();
      const init = await stripe.initPaymentSheet({ merchantDisplayName: 'Online Cook Portal (sandbox)', setupIntentClientSecret: s.clientSecret });
      if ('error' in init && init.error) throw init.error;
      const shown = await stripe.presentPaymentSheet();
      if ('error' in shown && shown.error) throw shown.error;
      const { paymentMethodRef } = await client.completePayment(s.setupId);
      onChoose(paymentMethodRef); // checkout and retries use exactly the card just added
    } catch (e) { setError(e); }
  };

  return (
    <View style={styles.row}>
      {provider === 'fake' && [['pm_fake_visa', 'checkout.pay_test_card'], ['pm_fake_declined', 'checkout.pay_test_declined']].map(([ref, key]) => (
        <Pressable key={ref} accessibilityRole="radio" accessibilityState={{ selected: chosen === ref }} accessibilityLabel={t(key)} onPress={() => void pickFake(ref)}
          style={[styles.option, chosen === ref && styles.selected]}>
          <Text>{t(key)}</Text>
        </Pressable>
      ))}
      {provider === 'stripe' && (
        <Pressable accessibilityRole="button" accessibilityLabel="Add card (Stripe test mode)" onPress={() => void addStripeCard()} style={styles.option}>
          <Text>Add card (Stripe test mode)</Text>
        </Pressable>
      )}
      <ErrorBanner error={error} />
    </View>
  );
}

const styles = StyleSheet.create({ row: { gap: 8 }, option: { padding: 12, borderWidth: 1, borderRadius: 8, minHeight: 48 }, selected: { borderWidth: 3 } });
```

The Task 5 customer tests still pass. Their `setupPayment` mocks return `provider: 'fake'`, so the radio options appear after the first resolve, and `findByRole` waits for them.

The picker now imports the native Stripe SDK, which Jest cannot load. Append a global mock to `apps/mobile/jest.setup.ts` so every earlier suite keeps running. `stripe.test.tsx` overrides it with its own `jest.mock`.
```ts
jest.mock('@stripe/stripe-react-native', () => ({
  useStripe: () => ({ initPaymentSheet: jest.fn(async () => ({})), presentPaymentSheet: jest.fn(async () => ({})), confirmPayment: jest.fn(async () => ({})) }),
  StripeProvider: ({ children }: { children: unknown }) => children,
}));
```

Replace `apps/mobile/src/components/PaymentVerification.tsx`:
```tsx
import type { PaymentAction } from '@sah/contracts';
import { useStripe } from '@stripe/stripe-react-native';
import { useEffect, useState } from 'react';
import { Pressable, StyleSheet, Text, View } from 'react-native';
import { useApi } from '../api';
import { useLocale } from '../locale';
import { ErrorBanner } from './ErrorBanner';

/** Finishes bank verification on the same charge (DL-07), then asks the server to re-check it. Never starts a new charge. */
export function PaymentVerification({ orderId, onDone }: { orderId: string; onDone: () => void }) {
  const { client } = useApi();
  const { t } = useLocale();
  const stripe = useStripe();
  const [action, setAction] = useState<PaymentAction | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => { client.paymentAction(orderId).then(setAction, setError); }, [client, orderId]);

  // Stripe: confirm this same PaymentIntent on-session with the same saved card; the bank's check opens here.
  useEffect(() => {
    if (action?.provider !== 'stripe') return;
    void (async () => {
      try {
        const res = await stripe.confirmPayment(action.clientSecret, { paymentMethodType: 'Card', paymentMethodData: { paymentMethodId: action.paymentMethodRef } });
        if ('error' in res && res.error) setError(res.error); // a failed check still goes to the server, which offers a retry
        await client.completePaymentAction(orderId);
        onDone();
      } catch (e) { setError(e); }
    })();
  }, [action]); // eslint-disable-line react-hooks/exhaustive-deps

  const finishFake = async (outcome: 'succeeded' | 'failed') => {
    try {
      await client.dev.approvePaymentAction(orderId, outcome); // plays the bank's page in the sandbox
      await client.completePaymentAction(orderId);
      onDone();
    } catch (e) { setError(e); }
  };
  if (!action) return <ErrorBanner error={error} />;
  if (action.provider === 'stripe') return <ErrorBanner error={error} />;
  return (
    <View style={styles.box}>
      <Pressable accessibilityRole="button" onPress={() => void finishFake('succeeded')} style={styles.button}><Text>{t('payment.approve_test_verification')}</Text></Pressable>
      <Pressable accessibilityRole="button" onPress={() => void finishFake('failed')} style={styles.button}><Text>{t('payment.reject_test_verification')}</Text></Pressable>
      <ErrorBanner error={error} />
    </View>
  );
}

const styles = StyleSheet.create({ box: { gap: 8 }, button: { padding: 14, borderRadius: 10, borderWidth: 1, minHeight: 48 } });
```

Replace `apps/mobile/app/_layout.tsx`:
```tsx
import 'react-native-get-random-values'; // keep first (R2)
import { StripeProvider } from '@stripe/stripe-react-native';
import { Stack } from 'expo-router';
import { ApiProvider } from '../src/api';
import { BasketProvider } from '../src/basket';
import { SandboxBanner } from '../src/components/SandboxBanner';
import { LocaleProvider } from '../src/locale';

export default function RootLayout() {
  return (
    <StripeProvider publishableKey={process.env.EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY ?? 'pk_test_placeholder'}>
      <ApiProvider>
        <LocaleProvider>
          <BasketProvider>
            <SandboxBanner />
            <Stack screenOptions={{ headerShown: true, title: 'Online Cook Portal' }} />
          </BasketProvider>
        </LocaleProvider>
      </ApiProvider>
    </StripeProvider>
  );
}
```

`apps/web/src/components/WebStripeSetup.tsx`:
```tsx
'use client';
import { Elements, PaymentElement, useElements, useStripe } from '@stripe/react-stripe-js';
import { loadStripe } from '@stripe/stripe-js';
import { useState } from 'react';
import { useApi } from '@/lib/api';
import { ErrorBanner } from './ErrorBanner';

const PK = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY ?? '';
const stripePromise = PK.startsWith('pk_test_') ? loadStripe(PK) : null;

function Inner({ setupId, onDone }: { setupId: string; onDone: (paymentMethodRef: string) => void }) {
  const stripe = useStripe();
  const elements = useElements();
  const { client } = useApi();
  const [error, setError] = useState<unknown>(null);
  const save = async () => {
    if (!stripe || !elements) return;
    const res = await stripe.confirmSetup({ elements, redirect: 'if_required' });
    if (res.error) { setError(res.error); return; }
    try { onDone((await client.completePayment(setupId)).paymentMethodRef); } catch (e) { setError(e); }
  };
  return (<div><PaymentElement /><button type="button" onClick={() => void save()}>Save test card</button><ErrorBanner error={error} /></div>);
}

/** Only rendered when the API's provider is Stripe and a pk_test_ key is configured. */
export function WebStripeSetup({ clientSecret, setupId, onDone }: { clientSecret: string; setupId: string; onDone: (paymentMethodRef: string) => void }) {
  if (!stripePromise) return <p role="alert">Stripe test key missing (NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY=pk_test_...)</p>;
  return <Elements stripe={stripePromise} options={{ clientSecret }}><Inner setupId={setupId} onDone={onDone} /></Elements>;
}

/** Bank verification: confirms the same PaymentIntent on-session with the same saved card (DL-07). */
export async function confirmStripeOnSession(clientSecret: string, paymentMethodRef: string): Promise<void> {
  const stripe = stripePromise ? await stripePromise : null;
  if (!stripe) throw new Error('Stripe test key missing');
  await stripe.confirmCardPayment(clientSecret, { payment_method: paymentMethodRef }); // a failed check still goes to the server, which then offers a retry
}
```

Replace `apps/web/src/components/WebCardPicker.tsx`:
```tsx
'use client';
import { useEffect, useState } from 'react';
import { useApi } from '@/lib/api';
import { useLocale } from '@/lib/i18n';
import { ErrorBanner } from './ErrorBanner';
import { WebStripeSetup } from './WebStripeSetup';

/** fake provider → test cards; stripe provider → Payment Element. Both hand back the exact card to use. */
export function WebCardPicker({ chosen, onChoose, legend }: { chosen: string | null; onChoose: (paymentMethodRef: string) => void; legend?: string }) {
  const { client, ready } = useApi();
  const { t } = useLocale();
  const [setup, setSetup] = useState<{ provider: 'fake' | 'stripe'; setupId: string; clientSecret: string } | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => { if (ready) client.setupPayment().then(setSetup, setError); }, [client, ready]);
  const chooseFake = async (ref: string) => {
    try { const s = await client.setupPayment(); await client.completePayment(s.setupId); onChoose(ref); } catch (e) { setError(e); }
  };
  if (setup?.provider === 'stripe') return <fieldset><legend>{legend ?? t('payment.choose_card')}</legend><WebStripeSetup clientSecret={setup.clientSecret} setupId={setup.setupId} onDone={onChoose} /></fieldset>;
  return (
    <fieldset>
      <legend>{legend ?? `${t('checkout.pay_test_card')} / ${t('checkout.pay_test_declined')}`}</legend>
      <label><input type="radio" name="pm" checked={chosen === 'pm_fake_visa'} onChange={() => void chooseFake('pm_fake_visa')} /> {t('checkout.pay_test_card')}</label>
      <label><input type="radio" name="pm" checked={chosen === 'pm_fake_declined'} onChange={() => void chooseFake('pm_fake_declined')} /> {t('checkout.pay_test_declined')}</label>
      <ErrorBanner error={error} />
    </fieldset>
  );
}
```
The Task 7 web tests still pass. Their `setupPayment` mocks return `provider: 'fake'`, and the radios render before and after that answer.

Replace `apps/web/src/components/WebPaymentVerification.tsx`:
```tsx
'use client';
import type { PaymentAction } from '@sah/contracts';
import { useEffect, useState } from 'react';
import { useApi } from '@/lib/api';
import { useLocale } from '@/lib/i18n';
import { ErrorBanner } from './ErrorBanner';
import { confirmStripeOnSession } from './WebStripeSetup';

/** Finishes bank verification on the same charge (DL-07). Never starts a new charge. */
export function WebPaymentVerification({ orderId, onDone }: { orderId: string; onDone: () => void }) {
  const { client } = useApi();
  const { t } = useLocale();
  const [action, setAction] = useState<PaymentAction | null>(null);
  const [error, setError] = useState<unknown>(null);
  useEffect(() => { client.paymentAction(orderId).then(setAction, setError); }, [client, orderId]);
  useEffect(() => {
    if (action?.provider !== 'stripe') return;
    void (async () => {
      try { await confirmStripeOnSession(action.clientSecret, action.paymentMethodRef); await client.completePaymentAction(orderId); onDone(); } catch (e) { setError(e); }
    })();
  }, [action]); // eslint-disable-line react-hooks/exhaustive-deps
  const finishFake = async (outcome: 'succeeded' | 'failed') => {
    try { await client.dev.approvePaymentAction(orderId, outcome); await client.completePaymentAction(orderId); onDone(); } catch (e) { setError(e); }
  };
  if (!action || action.provider === 'stripe') return <ErrorBanner error={error} />;
  return (
    <div>
      <button type="button" onClick={() => void finishFake('succeeded')}>{t('payment.approve_test_verification')}</button>
      <button type="button" onClick={() => void finishFake('failed')}>{t('payment.reject_test_verification')}</button>
      <ErrorBanner error={error} />
    </div>
  );
}
```

- [ ] **Step 4: Run tests**

Run: `npm test -w @sah/mobile` and `npm test -w @sah/web`
Expected: all pass, including `stripe.test.tsx`.
Manual (only with founder-provided **test** keys): API `PAYMENT_PROVIDER=stripe` (Plan 01 runbook), `EXPO_PUBLIC_STRIPE_PUBLISHABLE_KEY=pk_test_...`, then a dev build.
- Add card `4242 4242 4242 4242` in PaymentSheet, submit, accept as maker, and see "Confirmed".
- Card `4000 0000 0000 0341` (attaches, then declines) shows "Payment failed" with the retry countdown. Retry offers the card chooser, and a new 4242 card confirms.
- Card `4000 0027 6000 3184` (always asks for authentication) shows "Confirm with your bank". Completing the bank check confirms with one charge, and failing it offers a retry.

- [ ] **Step 5: Commit**

```bash
git add -A
git commit -m "feat(payments-ui): Stripe test-mode PaymentSheet on mobile and Payment Element on web"
```

---

## Exit checklist for Plan 02 (closes the first engineering milestone with Plan 01)

- [ ] `npm test` (root) passes: contracts, i18n, api, mobile and web.
- [ ] `npm run e2e -w @sah/web` passes (3 tests): same order, same state, EN and AR, no serious axe violations; a two-maker basket charges only the maker who accepts; and a maker cancels a web order from the maker screen before handoff with exactly one refund.
- [ ] The lost-reply test passes: with 2 in stock, a resent purchase creates exactly one order (contracts and API tests, plus device checklist row 12).
- [ ] `docs/qa/p1-device-checklist.md` has a completed row set for at least one iPhone and one Android, including the screen-reader purchase (row 13).
- [ ] Stripe test mode is working end to end on mobile and web (Task 10) with the founders' own Stripe test account. Required for day 30, not optional.
- [ ] Both founders ran `docs/runbooks/founder-demo.md` from a clean seed. Day 30 passed in Stripe test mode: the $20 phone order shows $21.20 charged and $16.80 owed on web; the web order canceled by the maker before handoff was refunded $21.20 once; reconciliation and the Stripe dashboard agree on both. The result is recorded in the decision meeting notes.
- [ ] A cross-device duplicate is caught: the same basket sent from phone then web within 30 minutes shows the warning (device checklist row 16).
- [ ] The client parts of the roadmap's A01–A12 register have evidence on the integrated build: A01 (lost reply, 401 and recovery on another device), A02–A04 (pending and verification screens), A07 (two makers, price change), A08 (Stripe test mode on both clients). Each is marked pass by a person who checked it.
- [ ] Arabic strings remain `draft_pending_bilingual_review` until a named bilingual reviewer signs them (D13). This blocks live use only, not P1.
- [ ] Next step: write Plan 03 (dated preorders, custom quotes, amendments, delivery, messaging) and Plan 04 (finance and governance) against the code as it now exists. See the roadmap.

