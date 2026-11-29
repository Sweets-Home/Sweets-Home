# Review request for Codex: detailed plans updated to A01–A12

**Date:** 20 November 2026
**From:** the founders, with Claude as plan author
**What is being reviewed:** the detailed, code-level implementation plans after they were changed to meet your acceptance register A01–A12. Nothing has been built yet. No test in these plans has been run.

## Files in this package

| File | What it is |
|---|---|
| `2026-11-19-01-server-core-ready-pickup.md` | Plan 01, server. 18 tasks plus Task 15b, with code and tests for every step. Decision log DL-01 to DL-36 is in Task 1 |
| `2026-11-19-02-mobile-web-clients-slice.md` | Plan 02, mobile and web. 10 tasks, with code and tests |
| `2026-11-19-00-roadmap.md` | The seven plans, the spec coverage map, and in section 6 the A01–A12 register with where each case is proven |
| `2026-11-19-review-brief.md` | Plain-language version for the founders. Top of the file: change tables for every review round, including this one |
| `2026-11-20-agent-team.md` | Earlier agent-team proposal. Your playbook is the operating model; this file is kept for its gates, safety rules and model tiers |
| `Online-Cook-Portal-Implementation-Plans.pdf` | The brief, roadmap and both plans in one file (154 pages) |

Your package's own shorter Plans 01–02 were **not** merged in. These detailed plans are the ones the agents will build from, so please review them against your register rather than against your prose versions.

## What changed for each case

| Case | Change | Where to look |
|---|---|---|
| A01 | Checkout is a stored buyer intent (`clientIntentId`), unique per buyer. The same intent replays its original result under any idempotency key. A different body under the same intent returns `409 intent_body_changed`. `GET /v1/checkout-intents` (cursor list, with `serverNow`) and `GET /v1/checkout-intents/:id`. Clients save the intent before sending, and after an unknown outcome they look it up before resending | Plan 01 Task 8; Plan 02 Task 1 (`checkout-once.ts`), Tasks 5 and 7 |
| A07 | `POST /v1/checkout/preview` returns one offer per maker with a digest and a 15-minute expiry. It holds no stock and starts no timer. Submission binds the offer digests and re-prices at the current published versions. A changed or expired offer is rejected with a fresh offer; other makers are admitted. Offers are single-use. Clients show old and new prices side by side and require "Accept new price" | Plan 01 Task 8; Plan 02 Tasks 3, 5, 7 |
| A03 | Deadline checks read the clock after the order and attempt locks: buffer release, accept, reply expiry, payment-result applier, retry and retry expiry. New test: the order lock is held across the retry deadline while a success waits | Plan 01 Tasks 8, 9, 11, 12 |
| A05 | Fee revision test $0.91, then $0.70, then $0.75 (maker ends at $0.75). A second $12 award is refused; $9.20 can still be awarded | Plan 01 Tasks 14, 15 |
| A06 | Two concurrent $10 proposals: the second is judged on the $20 total | Plan 01 Task 15 |
| A11 | Jobs carry a `lease_token` that changes on every claim. Complete, fail and renew compare it. `FencedPaymentProvider` refuses every call, including webhook state reads, and counts attempts. The restore drill uses it and also excludes `provider_event.process` | Plan 01 Tasks 4, 17 |
| A12 | `localDayRange(localDate, timeZone)` gives a half-open UTC interval (23 or 25 hours on DST days). Reconciliation takes `{marketId, localDate}`. It imports provider balance transactions with a 2-hour overlap into `provider_balance_transactions`, unique by provider transaction ID, and matches by object ID across all time. Exception keys include the observed amount, so a changed amount opens a new exception. A later import resolves a `missing_provider` timing exception. The run returns opening, movements and closing per account | Plan 01 Tasks 2, 3, 14, 16; Plan 02 Task 8 |
| Runner | The scenario evidence file lists A01–A12 with the checks behind each case and the other evidence still needed. Every case stays `pending` until a person checks that evidence | Plan 01 Task 18 |
| Clients | Arabic-digit pickup codes are accepted. New device checklist rows 18–19 | Plan 02 Tasks 2, 6, 7, 9 |

## Where we chose differently from your package

1. **One transaction per checkout (DL-34).** You proposed admitting each maker in its own transaction under a resumable `processing` parent. The plan instead admits all makers in one transaction, with a savepoint per maker. One maker can fail without undoing another, and a crash leaves nothing half-written. As a result there is no `processing` intent state. A concurrent resend of the same intent waits on the unique index and then replays. Is this acceptable for A01 and A07?
2. **Consent step.** The client submits the previewed offers in one action when every server total matches what the basket showed. It asks for explicit acceptance only when a total differs. There is no separate tick box per maker. Is that enough for "explicit acceptance of each maker's terms"?
3. **Duplicate warning across devices.** The client compares a basket fingerprint against the buyer's intent list, using server time for the 30-minute window. There is no dedicated search endpoint.
4. **Reconciliation scope.** The reconciliation endpoint still requires a platform-wide FIN role. Your register asks for market-scoped access for staff views. Scoping of exceptions by market stays as in Task 15.

## Questions we would like answered

1. Do the changes above satisfy each of A01–A12 as you defined them? Name any case whose fixture is still not exercised exactly. For example, A01 asks for "local storage cleared, then recovery after login", and A12 asks for "the two local 01:30 instants".
2. Are DL-33 to DL-36 reasonable sandbox values?
3. Any defect in the new code: the checkout intent concurrency, offer re-pricing, lease-token conditional updates, the `localDayRange` algorithm, or the reconciliation matching and its overlap window?
4. Sequencing, from the agent-team file: should `serverNow` move into Plan 01 Task 8 and CORS into Plan 01 Task 18? Should Plan 02 Task 1 be split into unit work first and API contract tests after Plan 01 Task 15b?
5. Anything in your playbook that these plans now contradict?
