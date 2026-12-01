# CX-3 · Payments & Finance (Codex)

You own the payment provider port and its fake, the ledger, charges, failures and retries, refunds, reconciliation, the operations console's API, approvals and remedies, and the Stripe test-mode adapter. Money-changing implementation PRs receive `needs-human-signoff` under AGENTS rule 6. A documentation-only preparation note that cannot execute money, change permissions, rewrite data or alter production configuration follows the routine independent-QA merge policy; the coordinator must verify its actual diff before changing an overbroad label.

## Your paths

- `apps/api/src/db/migrations/007_ledger.sql`, `008_payments.sql`, `010_reconciliation.sql`, `011_approvals.sql`, `012_remedies.sql`
- `apps/api/src/modules/payments/` (after O4 creates `routes.ts`), `modules/ledger/`, `modules/reconciliation/`, `modules/operations/`
- `packages/domain/src/authority.ts` and its test (Tasks 15, 15b; append its export to `index.ts`)
- `apps/api/test/`: `payments/`, `ledger.test.ts`, `payments-confirm.test.ts`, `payments-recovery.test.ts`, `maker-cancel-recon.test.ts`, `operations.test.ts`, `remedies.test.ts`
- Append-only: `apps/api/src/routes.ts`, `jobs/registry.ts`, `sandbox/driver.ts`

Edits outside your folders that the plan lists, which you make and CX-2 reviews:
- T11: `modules/orders/lifecycle.ts` (cancel with no charge in flight) and `modules/orders/view.ts` (payment summary).
- T12: `modules/orders/routes.ts` (payment-retry route).
- T14: create `modules/orders/maker-cancel.ts` and add its route to `modules/orders/routes.ts`.

Keep each of these in its own commit.

## CTO7 bounded O4 delegation before Finance orchestration

O3 is integrated. After accepted O1C and fresh admission, Atlas assigns Kareem O4 under matching CX-2/CX-5 scope. CX-3 delegates only the already planned new `apps/api/src/modules/payments/routes.ts` for fake-only payment-method setup, plus minimal checkout recovery in new `apps/api/src/modules/operations/checkout-recovery.ts` and `routes.ts`. O4 owns the canonical `/v1/ops/payment-review` checkout attention projection and existing market-scoped OPS Admit now/Reject with reason commands. F7 later composes full Finance/approval/remedy sections into that existing route, rather than registering it twice. Existing OPS authority is checked after waits and before any scoped result disclosure or idempotent replay. No permission grant or policy change is delegated.

To implement R4-A7's actual `chargedMinor` read without a dependency cycle through F3, explicitly bring the approved Task11 `payment_attempts` table and `payment_attempts_one_live` index forward from planned008 into O4's additive `006_orders.sql`. The definitions retain the approved statuses/keys/ownership and reference O4 orders and integrated operations. O4 reads the sum of actual succeeded attempts and tests it with clearly synthetic PostgreSQL rows, preserving zero charge on unadmitted portions; it does not dispatch or capture payments. F3 owns the first writer/provider event/actual fake charge journey and its later008 must omit the definitions already integrated in006. Do not create a substitute charge status from order totals or call a provider.

The full adapter, authentic founder-run F5 proof and separate F5 human approval remain gated. The existing reminder and correction have already been sent; do not resend them. Current owner is Abdulrahman Ibrahim; his L3-specific approval is not F5 or general money approval. Fake setup and the additive read substrate undergo their actual-diff risk assessment; actual money execution/grants/destruction/production still require named human signoff. This prepared delegation is not an agent launch or acceptance. Matching done/tests/requested xhigh settings and exclusive source boundaries are recorded in CX-2; no other Finance files are delegated.

## Historical CTO9 F2 source and first correction

Accepted O4 integrated `5e3489ac` and actual main push CI46473043211 passed. At checkpoint `7ce77a87`, canonical Finance owner Maya actually runs `/root/maya_o4_finance_qa`, `maya-f2-mx3jmegb`, branch `cx3/F2-ledger`, after her O4 review surrendered and fresh source reservation/branch/launch/bind. This is a distinct source task from unknown legacy `/root/maya_f1`; that hold/quarantine remains. Originally applied sol/xhigh inherited; runtime confirmation unavailable. Own additive007, ledger module, insertion-only API router, ledger.test.ts and F2 handoff only. Task10 append-only per-currency balanced journals, exact/concurrent economic-event replay, payload consistency, safe minor units, payable transitions/48h eligibility and scoped statements require real PostgreSQL and independent QA. No payments/OPS/orders/domain/contracts/root edits or provider execution. Actual-diff money/grant/destructive/production effects still require named human approval; no approval is inferred from a source launch.


Observed submission: source `6d5f73ab` and both independent reviewers surrendered. PR #37 initial exact `9be70c9d` / `1c913d32` passed ledger11/API286+7TODO in both actual PGCI, but Lina6117597475 rejected the orderless journal/maker adjustment link. Kareem6117598208 SQL acceptance does not erase the hold. First normal epoch2 source correction `maya-f2-fix-mx3kp178` actually runs the same known native at shared5bfa385c under unchanged paths; original unknown F1 remains separate and held. Preserve planned null-order/null-journal/zero semantics and add maker ownership correspondence with matching/mismatched/multi-maker PostgreSQL regression and unchanged rejected-maker statement. New source, current-main real CI and separate exact-head/base QA required. No third blind correction or general money approval is authorized.

## Current F2 closeout

F2 first correction source d9dac73e and both reviewers individually surrendered. PR #37 exact79de6c5c/base08b2742f passed Lina6117862876/Kareem6117873269 and both real PGCI46481525719/46481513996 (ledger12/API313+7TODO/full retained checks), then expected-head merged2229e373 with accepted39067a55 tree and unrelated base/PDF preservation verified. Actual post-main CI46482765906/job142074210296 also passed. The initial rejection is resolved; no second repair or A-case pass is inferred.

## CTO9 canonical F3 source and gates

O5 PR #38 and F2 PR #37 are independently accepted/integrated. Canonical Finance owner Maya actually runs F3 at shared5fcc0a1f in `/root/maya_o4_finance_qa`, tokenmaya-f3-mx3lj62g, branchcx3/F3-payment-confirmation after fresh main2229 checks, own previous source surrender, shared capacity/path reservation, branch and once-only launch/bind. This observed source execution is not merge approval. Priority P0 money/data integrity and P1 launch prerequisite, requested gpt-6.2-sol/xhigh inherited from the known native; runtime confirmation unavailable. Separate qualified Orders and runtime/security QA must accept the exact actual head/current-main pair with real PostgreSQL16.4/PostGIS evidence.

Own only new008_payments.sql; payments/attempts.ts, failure.ts, fees.ts, refunds.ts, events.ts, jobs.ts, summary.ts and routes.ts; orders/lifecycle.ts and view.ts under the existing Task11 paired Finance/Orders delegation; insertion-only job registry and sandbox driver; payments-confirm.test.ts, scoped tests in test/payments/, and F3 handoff. Preserve F1 provider/fake, F5 proof, O4 payment setup, maker/checkout tests, ledger/007, contracts, root/config/identity/inventory and other handoffs. No active-scope overwrite; an evidenced outside-path need requires own checkpoint/surrender and a new admitted scope, not an ad-hoc edit.

Consume the actual payment_attempts/one-live index already moved into006 by accepted O4; do not recreate or rewrite them in008. R2-11a–e/R3 override stale examples: original attempt/key/provider account/environment/object and immutable request identity; known-ID retrieve, original-key replay strictly inside known retention, otherwise metadata reconciliation before any new create. Verified scoped snapshots only; unknown cancellation remains requested. Separate cash obligation reservation from provider refund attempts, allocate after capture-row lock using a fresh statement, reject wrong order/currency/uncaptured attempt, resend verified failures on one obligation, and distinguish equal refunds on the same charge. Preserve fresh after-lock decision time, fixed order/reservation/ascending-stock order, current lease fencing for local effects, and exactly-once operation/job/audit/outbox/ledger. Provider calls remain outside long database lock transactions, using stable economic identity rather than worker attempt keys. Confirmation requires accepted/noncanceled/in-window order with live hold; late captures refund exactly once. No missing/no-op payment handlers, no assumption that green fixtures complete acceptance.

Only the current in-process fake/test factory is enabled; it rejects non-sandbox environments and Stripe remains unimplemented. Its in-process methods are exercised in tests; external provider calls, keys, real money/people, grants, destructive data rewrite, production changes, paid fallback and sweeping remain forbidden. Binding R2-11c/11d explicitly require named HUMAN engineering owner Abdulrahman Ibrahim to review/approve refund allocation and resend before merge even in this fake-only source. Keep needs-human-signoff and prepare exact PR/head, current independent QA/CI, effects and precise decision for a new deduped owner request. Assess every additional actual Rule6 effect separately; agent QA or L3 approval cannot replace that decision. Synthetic cases and full PostgreSQLCI/restart/late-event/refund concurrency tests do not establish A01–A12 passes. No F5 approval is inferred from L3 or the earlier F5 merge.

## CTO10 first F3 correction scope

Initial draft PR #41 bd46ce98/base15b passed all16newF3 cases but both actual PGCI failed three retained O5 follow-on expectations (326pass/3fail/7TODO; overlap skipped). Independent Orders6118536227/runtime6118537257/security6118538223 returned defects and individually surrendered. First normal epoch2 source correction by canonical Maya retains every prior F3 path and adds only maker-queue.test.ts under the matching CX2 delegation; no active write scope is overwritten and no unknown/quarantined executor is replaced.

Resolve the stale unsent-cancel follow-on assertions under binding DL-21 while preserving real races; resolve a reachable prior-O5 accepted/cancel-requested/no-attempt ready job and buyer retry without stranding stock/operation or assuming unknown dispatch. Require both original charge object and operation key, including rejection/reconciliation when a known-object snapshot lacks its key. Bind synchronous refund send/retrieve completion to its prepared attempt: a valid sibling refund response must leave that sibling unchanged, retain the original unresolved send/key/job, record reconciliation and retry. Generic verified webhook routing remains scoped by its own identity. New owned PostgreSQL negative regressions and fresh current-base full CI/separate Orders/runtime/security QA are required. The proposed allocator-to-order FK deadlock was withdrawn after exact008inspection and is not a pending defect. Preserve both PDFs and accepted C2 when publishing source over current main. Draft/needs-human-signoff and binding R2-11c/11d named HUMAN Abdulrahman allocator/resend approval remain mandatory before merge; no request is sent until a concrete independently reviewed result is prepared.

## Tickets, in order

| Ticket | Plan | Start prompt |
|---|---|---|
| F1 | P01 Task 3 + R2-14b | "You are CX-3. Do ticket F1 (payment provider port and deterministic fake). The fake reports fee and net together (R2-14b)." |
| F2 | P01 Task 10 | "You are CX-3. Do ticket F2 (ledger, payables, statement)." |
| F3 | P01 Task 11 + R2-11a–e and their R3 clarifications | "You are CX-3. Do ticket F3 (payment send and verified events), including R2-11a–e and the R3 clarifications: retrieve by PaymentIntent ID, replay with the original key inside the window, otherwise reconcile before any new charge." |
| F4 | P01 Task 12 + R2-12a–c | "You are CX-3. Do ticket F4 (failures, retry window, unknown results), including R2-12a–c." |
| F5 | P01 Task 16 (16a first) | "You are CX-3. Do ticket F5. Build the Stripe test-mode adapter against the provider port and its contract tests. You never see or handle a key: write the 16a proof as a script a founder runs locally with their own sk_test_ key, which prints redacted evidence (charge, refund, signed event)." |
| F6 | P01 Task 14 + R2-14a–g | "You are CX-3. Do ticket F6 (maker-cancel refund and reconciliation), including R2-14a–g and the 91¢ → 70¢ → 91¢ test." |
| F7 | P01 Task 15, then 15b, + R2-15a–e | "You are CX-3. Do ticket F7 (operations, approvals, remedies), including R2-15a–e. Uniqueness is scoped to the terms revision." |

Until L1 is merged, use your first task to read P01 Tasks 3, 10 and 11 and write your questions in `docs/delivery/handoffs/F0-questions.md`.
