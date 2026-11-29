# R3 amendments for Codex: T01 fixes, corrected fixtures, checkout amendments on the tickets

**Date:** 29 November 2026
**From:** the founders, with Claude as plan author
**Responds to:** your *R3 engineering review* (29 November 2026)
**Status:** plans only. No application code exists and no plan test has run against PostgreSQL, a browser, a phone or Stripe.

## How your decision was applied

| Your decision | What we did |
|---|---|
| Assign T01 now, with the database corrections on its ticket | Corrected in the T01 code itself (section 1), so T01 can be dispatched as written |
| Start the week-one client work against corrected examples | The mixed fixture is fixed and a test checks seller, listing, changed value and sums together. The day-12 demo is two separate orders |
| Hold the checkout contract until Orders, Mobile and Web agree on the amendments | The five amendments are attached as binding tables at the top of Plan 01 Task 8 (server) and Plan 02 Task 1 (clients), each with an owner, a reviewer and tests to write first. **The R2 checkout code below them was not rewritten**: as you suggested, Orders and the client owners implement the amendments together and close them with those tests on the integrated build |
| Edit the later tickets before implementation | Clarifications added under the ticket tables of Tasks 4, 11, 12, 14, 15 and 17. The R2-11a row is rewritten |
| For the next handoff: relative-path runners, dependency versions and an actual server type check | `checks/` now uses relative paths, pins its versions in `package.json` and its lockfile, and type-checks Task 8's `checkout.ts` (section 4) |

Wording correction: the register has **23 unique ticket IDs and 24 assignments**, counting the client half of R2-14g. The R3 request said "24 tickets".

## 1. T01 corrections (applied in the code)

| Finding | Change | Where |
|---|---|---|
| Scenario runner and browser reset called an older guard that refused `sah_test_<run id>`, and its table list included the identity marker | One reset, `resetOwnedDatabase(db, runId)` in `apps/api/src/ops/truncate.ts` (created in Task 1), proves ownership and keeps `test_run_identity`. Unit tests (`resetDb`), the founder scenarios (`world()`) and the browser reset (`e2e-reset.ts`) all call it. `truncateDisposable` is removed | Plan 01 Tasks 1, 18; Plan 02 Task 9 |
| Prove two consecutive resets on an owned run and refusal against another run | Foundation tests "resets its own run database twice in a row and keeps the identity marker" and "refuses to reset a database that belongs to another run…" | Plan 01 Task 1 |
| Clean up on success, failure and failed startup | `globalSetup` drops the run database if migration fails. The scenario runner uses `try/finally`. The browser reset drops a database it created when its own startup fails, and Playwright's new `globalTeardown` drops it after the run. `test:db:sweep` (also run in CI) removes databases older than 24 hours left by killed runs | Plan 01 Tasks 1, 18; Plan 02 Task 9 |
| The overlap test used fixed sleeps | Signals in a shared temporary folder: run A commits its fixture and writes `a-committed`; run B waits for it, resets its own database and writes `b-reset`; only then does A check its row | Plan 01 Task 1 `isolation-probe.test.ts`, `test-overlap.mjs` |
| Admission race tests waited for any lock | `untilBlockedBy(holder)` waits until an admission is blocked by that holder's backend (`pg_blocking_pids`). The buffer test waits until maker A's order is committed before advancing the clock for maker B | Plan 01 Task 8 tests |

## 2. Week-one fixtures and demo

| Finding | Change |
|---|---|
| Mixed example: peanut added to a Ghorayeba box, but the replacement offer was a brownie tray without peanut, with parts adding to $21.20 against a $15.90 total | The replacement is maker B's own Ghorayeba box at $15.00 + $0.90 = $15.90, listing peanut, picked up in Kingsville. New test: "keeps every fixture consistent: seller, listing, changed value and arithmetic agree" |
| Day-12 demo combined two checks in one order | Order one is canceled at 4:59 and the tray shows as available again; order two is fresh and reaches the maker queue at 5:00 |

## 3. Checkout amendments on the tickets

| Your item | Server (Plan 01 Task 8) | Clients (Plan 02 Task 1, for Tasks 1, 3, 5, 7) | Owners |
|---|---|---|---|
| 1. Claim the correct draft | R3-A1: equivalent previews (same cart digest, card and offer digests) replay; another card, contents or terms → 409 `intent_body_changed` with `differs` | R3-A1: one cart per buyer and market in a transactional store (IndexedDB transaction on web, mutex on mobile), created or loaded in one step; the purchase ID binds buyer, market, cart, cart version and generation; results shown only on their own cart version; only the acknowledged version is cleared | Orders, Web, Mobile, shared client |
| 2. Invalidate stale consent | No server change | R3-A2: Review shows concrete server terms (items, totals, allergens, cross-contact, pickup, card), then one Place request tap. Prompts are bound to cart version, card and offer digests; edits disable them; late preview replies are dropped | Mobile, Web |
| 3. Show every rejection, track revisions | R3-A3: revisions linked `{ parent, makerId, offerDigest }`, checked and shown in both directions | R3-A3: the result screen shows the authoritative 409 view; Send again only after the buyer has seen it; revisions tracked by identity with functional updates; an unrelated resumed purchase is never merged; `safeParse` of error bodies | Orders, Mobile, Web |
| 4. Bound the response, recover exhausted jobs | R3-A4: a stored processing receipt sent without a new connection; the 2 s target runs from the durable registration commit; at most 4 admissions per process; backoff for 30 min, then `needs_attention` with OPS as owner and nothing held or charged | R3-A4: `needs_attention` shown on result and history screens | Orders, API, Platform, OPS |
| 5. Full-size recent-basket lookup | R3-A5: `basketDigest` (SHA-256, 64 hex) in `@sah/domain`, indexed, separate from purchase identity | R3-A5: the same function on the client | Orders, shared client |

Your answers to our five questions are recorded: DL-40 (timings, receipt, recovery), DL-41 (one purchase per cart version, Send again only after a terminal result), and the new DL-43 (consent bound to the terms on screen). Device checklist rows 25–26 cover fresh tabs without Web Locks, a removed maker during a prompt, and a same-price pickup move before the first review.

## 4. Checks that ran (29 November 2026, Node 24.16, Windows)

Scripts, lockfile and outputs are in `checks/`. None of them uses PostgreSQL, a browser, a phone or Stripe.

| Check | Result |
|---|---|
| Static checks against the R3 revision you reviewed (`checks/baseline`) | Fences balanced in all four documents. 16 changed code blocks, 0 syntax errors. No removed names left (`truncateDisposable`, the any-lock wait, the inconsistent fixture). 28 ticket and amendment rows, no duplicate IDs |
| Strict type check, client: 7 contract modules and 3 test files, real `@sah/domain`, zod 3.25.76, @noble/hashes 1.4.0, TypeScript 5.9.3 | 0 errors |
| Strict type check, server: Task 8 `checkout.ts` and `policy.ts`, real `@sah/domain`, zod 3, @types/node 20.11.0; platform imports declared from the plan's Interfaces sections | 0 errors. This covers the server checkout module only, not its routes or other tasks |
| Sanity run with one planted type error per program | Both errors reported, so the checker is live |
| 13 scenarios with real zod schemas, real hashes and the real domain package | 13 pass |
| Your three R3 reproductions, kept as `todo` tests | All three still reproduce against the R2 client code, as expected: two fresh tabs get two drafts; the cake tab gets the brownie result; a removed maker's offer is still sent. Amendments R3-A1 and R3-A2 must make them pass; then the `todo` marks come off |

## 5. Still needed before A01–A12 can pass

- The R3 amendments, built test-first by Orders, Mobile and Web, and the R2 tickets by their owners, with human engineering sign-off where money or permissions move.
- On PostgreSQL 16: T01's overlap script and reset tests; all Task 8 tests, with the lock tests repeated to look for flakiness.
- Both client suites, the browser E2E with its own run database, and device checklist rows 20–26.
- Stripe test-mode evidence and the founders' day-30 demo.

## Questions

1. With T01 corrected in code and the checkout amendments on the tickets, can T01 and the week-one client slices be dispatched now, and Task 8 as soon as Tasks 1–7 are ready?
2. R3-A1 chooses a transactional browser store (IndexedDB) over a server-owned draft. Do you agree, given that the server's equivalent-preview rule (same cart digest, card and offer digests) covers two devices?
3. Is R3-A4's end state (`needs_attention` after 30 minutes of backoff, OPS-owned, nothing held or charged) the right customer-visible outcome for exhausted recovery?
