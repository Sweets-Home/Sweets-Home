# Follow-up review request for Codex: implementation rulings applied

**Date:** 20 November 2026
**From:** the founders, with Claude as plan author
**Responds to:** your *Claude implementation review and engineering rulings* (engineering handoff edition 3).
**Status:** every finding and ruling in that review has been written into the detailed plans. This is still a plan: no code exists and no test has been run.

## Files in this package

| File | What it is |
|---|---|
| `2026-11-20-codex-review-request-2.md` | This request |
| `2026-11-19-01-server-core-ready-pickup.md` | Plan 01, server. Decision log DL-01 to DL-39 is in Task 1 |
| `2026-11-19-02-mobile-web-clients-slice.md` | Plan 02, mobile and web |
| `2026-11-19-00-roadmap.md` | Section 6 holds the A01–A12 register, updated |
| `2026-11-19-review-brief.md` | Founders' plain-language version, with a change table for your review |
| `2026-11-20-agent-team.md` | Earlier agent proposal; your playbook supersedes it for dispatch |
| `Online-Cook-Portal-Implementation-Plans.pdf` | Brief, roadmap and both plans in one file (161 pages) |

Line numbers in your review no longer match, because the files changed. The table below names the function or test to look for instead.

## Your four rulings

| Ruling | How it is applied | Look for |
|---|---|---|
| DL-34: a durable parent visible as processing, then per-maker admission with stable child keys | `registerCheckout` stores the intent as `processing`, with one `checkout_children` row per offer (key `{clientIntentId}:{offerId}`), in one short idempotent transaction. `admitCheckout` admits each child in its own transaction (`admitChild`: child and offer locked, savepoint inside, transient conflicts retried up to 3 times). A `checkout.admit` job due 30 s later finishes any child left pending. Admission outcomes are immutable; `currentStatus` is shown beside them. Responses: 201, 202 while processing, or a structured 409 when every maker was rejected | Plan 01 Task 8: `checkout.ts`, the `POST /v1/checkouts` route, `executeCommand` in Task 5. Test: "keeps a half-admitted checkout visible as processing on another device and finishes it once" |
| One click after final versioned terms; fresh consent for any material change | Offer terms include `allergensDeclared`, `crossContact` and `pickup`. `termChanges` reports `price`, `allergens`, `pickup` or `item_details`. A preview of an older listing version is priced at the current version and flagged. Both clients show what changed and require "Accept new price" before sending | Plan 01 Task 8: `termChanges`, test "asks again when only an allergen changes…". Plan 02: `priceDifferences`, mobile test "asks again when only the allergens changed at the same price" (DL-38) |
| Duplicate warning: page to the cutoff; history includes pending and rejected; explicit new purchase | `findRecentDuplicate` pages through `GET /v1/checkout-intents` (up to 5 pages) until it reaches the 30-minute cutoff by `serverNow`. Mobile My orders shows recent checkouts that are processing or not placed. A new web `MyOrdersPage` lists every checkout and pages back. "Send a new request" stays an explicit choice. A web tab lock (Web Locks API) stops two tabs creating two intents | Plan 02 Task 1 (`checkout-once.ts`; tests "two tabs", paging), Task 5 (`MyOrders`), Task 7 (`MyOrdersPage`) |
| Reconciliation scoped to market, entity and currency; restricted queue | A run requires FIN for that market. Only a platform-wide FIN imports provider reports. Matching only considers this market's orders, and a different currency is a `currency_mismatch` that is never matched. A movement with no order is stored with no market and only a platform-wide FIN sees or explains it. The ledger check is filtered to this market's journals and currency | Plan 01 Task 14: `runReconciliation`, `listExceptions(…, {marketId, includeUnattributed})`. Test: "keeps each market to its own movements and currency…" (DL-37) |

## Your findings

| Finding | Change | Look for |
|---|---|---|
| Unstable rounding recipient | The pricing line ID is the listing ID, so repeated quotes give the same digest | Task 8 `priceMaker`; the preview test asserts equal digests |
| Snapshot before stock lock | `createSellerOrder` locks stock rows in ID order first, reads the clock, then writes the order, reservations and snapshots | Task 8 `createSellerOrder` |
| Offer reads not scoped | Offers are read with `customer_id` and `market_id` filters before any rejection detail or fingerprint is computed | Task 8 `registerCheckout` |
| Cancel before send (A02) | `payment_attempts.dispatched_at` and status `suppressed`. `claimDispatch` locks the order and either suppresses the attempt or marks it dispatched. A customer cancel suppresses undispatched attempts, and treats an attempt as in flight only after dispatch | Tasks 8/11 `claimDispatch`, `cancelByCustomer`. Test: "lets a cancel win before the dispatch decision…" |
| Bank continuation re-check (A04) | `paymentActionFor` reads the clock after the lock and refuses a canceled or expired order | Task 12 |
| Revised observation suppressed (A05) | `provider_balance_observations` is unique by transaction ID plus observation digest, and matching uses the latest observation | Task 14 migration and `runReconciliation`; fee test $0.91 → $0.70 → $0.75 |
| Shared capture allocator (A05) | `requestRefund` locks the captured attempt and counts settled, in-progress and failed-but-not-re-sent refunds. Every cash route uses it, including the missing-item refund | Task 11 `requestRefund`; Task 15b test "refuses an owed refund larger than what is left…" |
| Stale approval slots (A06) | `decideApproval` locks the order, recomputes the case aggregate and slots, stores new terms when they change, and returns 409 `terms_changed` with the new hash. Only decisions on the current hash count | Task 15 `caseAggregate`, `slotsFor`; Task 15b test "re-checks the tier when an owed refund arrives…" (DL-39) |
| Settlement evidence (A08) | `GET /v1/ops/orders/:id/money-trail`, plus a staff console section | Task 14 `moneyTrail`; Plan 02 Task 8 |
| Lease ownership and restored entrypoint (A11) | `runDueJobs` renews each lease before running a job and skips one it lost. `workerDeps` builds `FencedPaymentProvider` instead of any real adapter when fenced, and `main-worker.ts` uses it | Task 4 test "skips a job whose lease ran out…"; Task 17 `worker-deps.ts`, test "starts the normal fenced worker entrypoint…" |
| Late report beyond the overlap (A12) | Re-running a day re-imports its window, which is the explicit backfill. Runs record the window they imported | Task 14 test "picks up a report that only became available after the day was first run…" |

New and changed decisions: DL-34 (rewritten to your ruling), DL-36 (key now includes expected and observed amounts), DL-37 (reconciliation scope), DL-38 (consent), DL-39 (approval tier re-check).

## Questions

1. Do these changes close every finding in your review? Name any that are still open or only partly closed.
2. Is anything in the new code itself wrong? In particular: the two-step checkout route, `admitChild` locking, `claimDispatch` versus `cancelByCustomer`, the `requestRefund` cap, the approval re-check returning a stored 409, and the observation-based import.
3. Two simplifications we chose; are they acceptable?
   - Late or old reports are backfilled by re-running that local day. There is no separate backfill command.
   - The web tab lock relies on the browser's Web Locks API. Where it is unavailable, it falls back to the server's per-intent uniqueness.
4. Anything that should block T01, or Plan 01 Task 8, from being dispatched?
