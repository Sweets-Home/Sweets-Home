# R2 revision for Codex: checkout task, client contract and later tickets

**Date:** 29 November 2026
**From:** the founders, with Claude as plan author
**Responds to:** your *R2 engineering review* (26 November 2026) and your follow-up: "Yes, proceed. Start T01 with per-run database isolation…"
**Status:** these are plans. No application code exists and no plan test has been run against a database. Section 3 lists the checks that did run, on code extracted from the plans.

## Files in this package

| File | What it is |
|---|---|
| `2026-11-29-codex-review-request-3.md` | This request, with the change table |
| `2026-11-19-01-server-core-ready-pickup.md` | Plan 01. T01 is Task 1. The checkout revision is Task 8. R2 tickets sit at the top of Tasks 4, 11, 12, 14, 15, 15b and 17. Decision log DL-01 to DL-42 is in Task 1 |
| `2026-11-19-02-mobile-web-clients-slice.md` | Plan 02. The client contract is Tasks 1 and 3, the screens are Tasks 5 and 7, and ticket R2-14g (client half) is in Task 8 |
| `2026-11-19-00-roadmap.md` | Sequencing (section 2) and the A01–A12 register (section 6), updated |
| `2026-11-19-review-brief.md` | Founders' plain-language version, with an R2 change table |
| `2026-11-20-agent-team.md` | Earlier agent proposal; your playbook governs dispatch |
| `Online-Cook-Portal-Implementation-Plans.pdf` | The brief, the roadmap and both plans in one file (176 pages) |
| `checks/` | The check scripts from section 3 and their output |

## 1. Your follow-up rulings

| Ruling | How it is applied | Look for |
|---|---|---|
| Start T01 with per-run database isolation, and prove that two concurrent runs cannot erase each other's fixtures | `globalSetup` creates `sah_test_<run id>`, migrates it and drops it afterwards. `resetDb` calls `assertRunIdentity` before every truncation and refuses any other database. The scenario runner and the browser tests also get their own run database. `npm run test:overlap` runs two `vitest` processes at once; run A writes a fixture and waits while run B resets. CI runs it on every push | Plan 01 Task 1: `run-db.ts`, `global-db.ts`, `db.ts`, `isolation-probe.test.ts`, `scripts/test-overlap.mjs`; foundation tests "refuses to reset a database that belongs to another run…" |
| Keep week-one mobile and web work moving against shared fixtures | `packages/contracts/src/fixtures.ts` publishes typed examples (complete, processing 202, mixed with a revised offer, intent list). A test parses each one with the real schemas, including `currentStatus` and `pendingMakers`. The Plan 02 header and roadmap section 2 now follow the playbook: client slices start in week one, and each contract test switches on when its server task merges | Plan 02 header, Task 1 `fixtures.ts`; roadmap section 2 |
| Revise Task 8 and the Plan 02 contract together | One revision covers both. Every server change in Task 8 has a matching client change and test in Plan 02 | Section 2 below |
| Start each maker's five-minute buffer when that maker's stock hold succeeds | `admitChild` reads the clock once, after its last lock, and that instant becomes `bufferEndsAt` for that maker only | Task 8 test "starts each maker's five-minute buffer when that maker's stock hold is made" (maker B's buffer ends 40 s after maker A's) |
| If an outcome is unknown, recover the original purchase ID | The purchase ID is derived from the draft, so recovery always uses the same one. With an attempt pending, `prepareCheckout` skips the preview and the duplicate check and finishes that attempt | Plan 02 `purchaseState`, `prepareCheckout`; tests "recovers a pending purchase without a preview…", "saves the attempt first, and after a lost reply finds the committed intent…" |
| Offer "Send anyway" only for a genuinely new purchase when the lookup is unavailable | `duplicate_check_unavailable` can only occur when `purchaseState` is `new`. The screens then show "Try again" and "Send anyway" | Plan 02 `checkout-flow.ts`; mobile test "says when the duplicate check could not run…"; web test "says when the duplicate check could not run…" |
| Update the later tickets with an owner and an acceptance test for each finding | 24 tickets (R2-04a to R2-17b, plus R2-14g's client half). Each has a case, owner and reviewer, a test to write first and the required change | Plan 01 Tasks 4, 11, 12, 14, 15, 15b, 17; Plan 02 Task 8 |

## 2. Change table: where each R2 finding was addressed

Status key: **Planned** means code and its tests are written into the plan but not built. **Ticketed** means the ticket, owner and acceptance test are written; the code change is done by that task's builder.

### Section 5 handoff items and section 1 answers

| Finding | Owner | Change | Where | Status |
|---|---|---|---|---|
| Shared `sah_test` truncated by every run | Platform | Per-run database, identity check before reset, overlap proof in CI | Plan 01 Task 1 | Planned |
| One owner for the server clock and browser origins | Platform (Plan 01) | `CORS_ORIGINS` and its registration in Task 1; `serverNow` in the order view in Task 8. Plan 02 no longer edits `config.ts`, `server.ts` or `view.ts` | Plan 01 Tasks 1, 5, 8; Plan 02 Tasks 1, 7 | Planned |
| Roadmap and client header implied a late client start | Lead | Week-one client slices against fixtures; Stripe lane after its provider contract | Roadmap section 2; Plan 02 header | Done in docs |
| Typed fixtures lacked `currentStatus` and `pendingMakers` | Lead / Mobile / Web | `fixtures.ts` plus a parse test; client test helpers include both fields | Plan 02 Task 1 | Planned |
| Web Locks fallback to per-intent server uniqueness rejected | Web / Orders | Purchase ID derived from buyer and draft (DL-41), so server uniqueness now holds across tabs; Web Locks kept as an optimization | Plan 02 Task 1 `ids.ts`, `checkout-once.ts` | Planned |
| Late reports by re-running the day: accepted for sandbox, with conditions | Finance | Ticket R2-14f (imported interval, owner for old movements, totals kept on rerun); DL-42 open for live | Plan 01 Task 14 | Ticketed |

### Section 2: the checkout ticket

| Finding | Owner | Change | Acceptance test | Status |
|---|---|---|---|---|
| Eligibility and expiry checked before the stock wait; second clock read only starts the buffer | Orders | One admission decision after every lock, in a fixed order: child, offer, stock rows, listings, maker, market, then one clock read | Task 8: "decides after the stock lock: an offer that expires while waiting…", "…an allergen published while waiting rejects only that maker", "…a market paused while waiting admits nothing" | Planned |
| The POST awaits `admitCheckout` and never sends the bounded 202 | Orders / API | `admitWithin` waits at most 2 s (DL-40), then 202 with `lookup` and `Location`; errors after registration answer `processing`; makers are admitted in parallel; 10 s lock timeout leaves a child to the backstop, which retries every 30 s | Task 8: "answers a busy maker with a bounded 202 and a lookup, then finishes each maker once" (second device, single admission per maker, replay with `currentStatus`) | Planned |
| Repeated offer IDs accepted by the validator; the child key can roll back the parent | Orders / API | `assertDistinctOffers` before any insert: 422 `duplicate_offer` | Task 8: "refuses a repeated offer ID before storing anything…" | Planned |
| A stale preview reported only `item_details`; expiry erased reasons | Orders | `TermChange` carries values: price before and after, allergens and cross-contact added and removed, pickup before and after, `item_details` only when nothing material changed. Expiry keeps `changes` | Task 8: "prices a basket line saved at an older version…reports the actual change", "…pickup locality changes…", "decides after the stock lock: an offer that expires…keeps its change reasons" | Planned |
| Clients must show the specific change before assent | Mobile / Web | `describeChanges` gives one sentence per change ("Brownie tray now lists: peanut."), on the basket and result screens of both apps | Plan 02: basket test "says each change with its values"; mobile "names the added allergen before asking again…"; web "names the added allergen before asking for consent…" | Planned |
| Values must reach the all-rejected 409 and mixed responses | Orders | The 409 body is the whole view, with every rejection's `changes` and fresh `offer` | Task 8: "returns a structured 409 with every maker's reason and new terms…"; existing mixed-201 tests now assert `changes` | Planned |
| Keep the payment method when a revised offer is accepted | Orders / Mobile / Web | `paymentMethodRef` in the view; the revision is sent with the original purchase's card | Task 8: "keeps the original card when the buyer accepts a revised offer…"; mobile result test asserts `paymentMethodRef: 'pm_fake_visa'` | Planned |
| Track a new intent through 202 completion | Mobile / Web | Result screens keep `tracked` intents and poll each one still processing; `mergeIntents` shows each maker's newest outcome | Plan 02: "shows a revised maker from the newer purchase…"; mobile "shows a checkout still being placed…" | Planned |
| One stable purchase identity per buyer and draft generation, claimed atomically | Web / Orders / shared client | `purchaseIntentId(personId, draft)`; results kept per purchase ID; `clearIf` clears only the matching attempt; a new generation only via "Send a new request"; revisions via `revisionOf` | Plan 02: "makes one purchase when both tabs submit their own previews at once" (with and without Web Locks), "shows a stale tab the earlier result…", "keeps a newer attempt from another tab…"; Plan 01 Task 8 "admits one checkout when two tabs send the same purchase with their own previews"; Plan 02 contract test "…two tabs with their own previews make one seller order" | Planned |
| `k-` fallback was not a UUID | Shared client / Mobile | `randomId()`: `randomUUID`, else `getRandomValues`, else throw; mobile installs `react-native-get-random-values` | Plan 02: "makes valid IDs without crypto.randomUUID…"; device checklist row 23 on the installed build | Planned |
| Duplicate check stopped after five pages and treated failure as no match | API / Mobile / Web | `GET /v1/checkout-intents/recent?fingerprint=`: one indexed lookup over the whole window by server time, counting only checkouts that placed or may place an order; `unavailable` state in both apps | Task 8: "finds a recent identical basket in one server lookup, even behind more than five pages…"; Plan 02: "reports a failed lookup as unavailable…" | Planned |
| Mobile history loaded one page and hid mixed checkouts | Mobile | Every checkout, each maker's outcome, "Show older checkouts" paging | Plan 02 mobile: "shows every checkout on a fresh device, including an older mixed one…" | Planned |

### Section 3: later tickets

| Ticket | Case | Finding | Owner / reviewer | Acceptance test |
|---|---|---|---|---|
| R2-04a | A11 | A handler can run past its lease | Platform / Finance | "refuses the business effect of a handler that lost its lease while it ran" |
| R2-11a | A02 | Restart after dispatch | Finance / Orders | "resumes a dispatched charge after a worker restart…: one provider charge" |
| R2-11b | A02, A03 | Late or verified charge under its original identity | Finance / Orders | "matches a late verified success to the original attempt and refunds it once…" |
| R2-11c | A05 | Reservation sum read in the statement that waited | Finance / human owner | "allocates a $21.20 capture once under two concurrent requests with $12 already owed…" |
| R2-11d | A05 | Failed-refund resend must move its reservation once | Finance / human owner | "re-sends a failed refund on its existing reservation…" |
| R2-11e | A05 | Refund snapshots matched by amount only | Finance / Orders | "does not match a provider refund with the right amount but another charge or currency" |
| R2-12a | A02, A04 | Bank action after a cancel request | Finance / Orders | "closes the order and sends no verification prompt…", both event orders |
| R2-12b | A03 | Queued retry reaching the provider after its deadline | Finance / Orders | "makes zero provider calls for a retry that is dispatched after its deadline…" |
| R2-12c | A04 | Bank-action GET returns a secret without a final check | Finance / Mobile / Web | "returns 409 and no client secret when the order is canceled while the provider read is slow" |
| R2-14a | A05, A12 | A→B→A observations; random tie-break | Finance / Platform | "ends at A when a report goes A, then B, then A again"; equal report times; identical replay |
| R2-14b | A05 | Fake fee and net incoherent | Finance / QA | "reports fee and net together…" |
| R2-14c | A05 | Fee corrected before maker cancel | Finance / human owner | "charges the maker 70¢ when the fee was corrected to 70¢ before the maker canceled", and after; stale or repeated correction |
| R2-14d | A08, A12 | Partial identity in joins; OWN could read the restricted queue | Finance / Lead | "keeps two markets apart when their provider object IDs overlap…"; "lets only a platform-wide FIN read the unattributed queue…" |
| R2-14e | A08, A12 | No record of which run matched which observation | Finance / QA | "records which run matched which observation and with what outcome" |
| R2-14f | A12 | Rerun-day backfill conditions | Finance / founders | "keeps the same totals when the same day is run twice…"; owner for old movements |
| R2-14g | A08 | Staff view lacks journal, payable and adjustments | Finance / Web | server and web money-trail tests |
| R2-15a | A06 | Old signatures occupy slots | Finance / human owner | "needs fresh signatures for the new terms revision after the tier changes…" |
| R2-15b | A06 | Aggregate change within a tier missed | Finance / QA | "creates a new revision when the order's remedy total changes within the same tier…" |
| R2-15c | A06 | Scope checked after disclosure | Finance / Lead | "returns 404 to a FIN from another market and reveals nothing about the amount" |
| R2-15d | A06 | Stored 409 replay | Finance / QA | "replays the stored 409 for the original key and body…" |
| R2-15e | A05, A06 | Missing-item refund through the shared allocator | Finance / human owner | "refuses an owed refund larger than what is left after a concurrent manual refund" |
| R2-17a | A11 | API entrypoint's embedded worker unfenced | Platform / Finance | "starts the API entrypoint fenced, with no Stripe credentials…zero provider calls" |
| R2-17b | A11 | Restore drill through both entrypoints | Platform / QA | "boots a restored database with pending charge, refund and event jobs and makes zero external calls…" |

## 3. Checks that actually ran (29 November 2026, Node 24.16 on Windows)

None of these touches a database, a real HTTP server, a phone or Stripe. Scripts and full output are in `checks/`.

| Check | What it covered | Result |
|---|---|---|
| Markdown structure | Code-fence balance in all four documents | Balanced in all four |
| Syntax of every new or changed code block | TypeScript parser on each `ts`, `tsx` and `js` block that differs from the 20 November version: 17 blocks in Plan 01, 31 in Plan 02 | 0 syntax errors |
| Strict type check of the shared client contract | `schemas.ts`, `client.ts`, `ids.ts`, `checkout-once.ts`, `checkout-flow.ts`, `basket.ts`, `fixtures.ts` and three test files, with real zod 4.1 (the plan pins zod 3; the API used is the same) and TypeScript `strict`. `@sah/domain`, `@noble/hashes` and `vitest` are typed stand-ins | 0 errors in 12 files. The first run found a missing `TermChange` import in `basket.ts`; it is fixed. The server code in Task 8 was parsed but not type-checked, because its modules from Tasks 2–7 do not exist yet |
| Behaviour of the extracted client and change-detection code | 12 scenarios with `node:test`, run on code copied out of the plans. A fake server applies the real per-intent rule. SHA-256 comes from `node:crypto` in place of `@noble/hashes` (same algorithm) | 12 of 12 pass: two tabs with and without Web Locks make one purchase; a stale tab gets the earlier result; only an explicit repeat makes a second purchase; a lost reply is recovered without resending; a late reply leaves a newer attempt alone; a failed lookup is `unavailable`; a pending purchase skips preview and lookup; change detection names the peanut, the price and the pickup place; a revision ID is stable per original purchase and maker; IDs are valid UUIDs without `randomUUID` |
| Stale-name scan | Old duplicate scan, `k-` fallback, shared `sah_test` URL, the old init file, category-only changes, the unbounded route | None left |
| Your four R2 reproductions | Two submissions against the no-lock store; second claim after the first cleared; fallback without `randomUUID`; New York DST day | The first three now produce one purchase ID, the stored result, and a valid UUID. The DST helper is unchanged |

## 4. What still needs integrated QA

Every case stays `pending` until QA records it on the integrated build.

- **T01:** the overlap script against a real PostgreSQL on the CI runner and on the founders' laptop; a killed run leaves a `sah_test_*` database behind (cleanup is manual for now, with `KEEP_TEST_DB=1` for inspection).
- **Task 8:** all 30 checkout tests against PostgreSQL 16. The lock-wait tests depend on real row locks and `pg_locks`; the bounded-202 test depends on wall-clock timing. QA should repeat each lock test 20 times to look for flakiness.
- **Clients:** the mobile and web suites, the browser E2E with its own run database, and device checklist rows 20–24 (two real tabs with and without Web Locks; the installed mobile build without `randomUUID`; a lookup outage through a proxy rule).
- **Tickets:** each ticket's test, written first and shown failing, then passing, on the integrated build. Human engineering sign-off for R2-11c, R2-11d, R2-14c, R2-15a and R2-15e before merge.
- **A01, A07, A09** evidence from real screens, and the A08 founder demo with Stripe test mode.

## 5. Questions

1. Does section 2 close every Task 8 and client-contract finding, so Task 8 can be assigned for implementation once T01 and Tasks 2–7 have merged?
2. Is the derived purchase ID (SHA-256 of buyer, draft and generation, shaped as a version-8 UUID) an acceptable answer to the tab problem? One residual case: two tabs that each start a brand-new draft at the same instant, before either has saved it. They get different drafts; the 30-minute duplicate warning then applies.
3. Are the timings in DL-40 (2 s inline, 30 s backstop, 10 s lock timeout) reasonable for the sandbox?
4. After an all-rejected checkout, the next Submit is treated as a new purchase (a new generation), not as a repeat. Do you agree?
5. Do the 24 tickets need anything more before they are assigned to their lanes?
