# P04-CASE • Support reports and review

## Done

- Implemented R21.01–02 and the casework portion of R21.03–05 and R22.01–03. Migration 016 adds immutable case headers and a versioned, append-only timeline. The actor, relevant grant, decision, private evidence references, policy, server timestamps and scope travel with each case. Every accepted command appends a redacted order audit entry. The order lock serializes case decisions. Every retry requires current authority.
- Normal intake uses the recorded handoff and the domain's strict `now < deadline` convention. Missing item, opening and safety windows are 2, 12 and 72 hours. The 24-hour visible-defect window, 1/12-hour maker targets and 24-hour first staff review are proposed sandbox targets. Late reports remain reviewable. A safety report can precede handoff and always alerts COMP immediately. No COMP coverage leaves it escalated and alerts OWN. No timeout, silence, attachment or complaint creates a finding or financial effect.
- Scope assessment records the COMP reason, communication and affected open and historical orders. Existing stock rows combine batches. A batch report therefore carries an explicit batch reference and the investigator's list of orders, validated against the market, maker and affected listings. It makes no claim of a verified batch allocation. Alerts contain a case pointer. Only authorized staff and the author can read a private statement or its evidence.
- Maker-debit proposals use the sandbox USD manual approval matrix, existing capture checks and related order total, plus pending case decisions. A corroborating record reference and staff reasoning are required. Taste-only and safety reports do not establish a maker debit. Distinct Finance review applies when required by the aggregate. LEAD/OWN may withdraw an incomplete proposal and request new approval, preserving its history.
- The maker's 24-hour objection window starts with the issued decision and in-app notice. Acceptance or an independent Finance release after expiry only records readiness. A timely objection keeps the disputed amount pending until a review. No unattended approval or financial execution is enabled. The existing objective path may still settle. Closing a linked owed remedy checks its own reservation and latest refund attempt. Material evidence or payment failure reopens that same decision.
- Independent review requires a named founder holding a current platform OWN grant. Both previously participating founders must agree when the record says joint reconsideration. Disagreement, missing authority or an exhausted pool leaves review open. There is no customer appeal cutoff. The proposed first-review target counts two local weekdays at the same wall time, excluding weekends without guessing market holidays. Urgent safety review targets 24 hours. Leased reminders re-read current state and never mutate decisions.

## Tests run (commands and results)

From the isolated `codex/P04-CASE` checkout at base `47b989efe12af13976df9df9c4b2917621d45ca4`. The command below runs the existing local PostGIS 16-3.4 loopback harness with `KEEP_TEST_DB=1` and the fake provider. Each run has its own container and database. There was no sweep.

```powershell
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-case-').Replace('test/approvals.test.ts test/remedies.test.ts', 'test/payments/cases')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

Initial red failed to import `../../../src/modules/operations/cases/deadlines`. First green reported `Test Files 1 passed (1)`, `Tests 14 passed (14)`. Additional tests first failed for the missing release and withdrawal actions and for retaining the independent label after both founders had participated.

```powershell
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-case-').Replace('test/approvals.test.ts test/remedies.test.ts', 'test/payments/cases -t "requires a fresh|remembers prior|stops stale"')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

Red reported `Tests 3 failed | 14 skipped (17)` from the focused name filter. Full rerun follows.

```powershell
npm run typecheck -w @sah/api
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-case-').Replace('test/approvals.test.ts test/remedies.test.ts', 'test/payments/cases test/approvals.test.ts test/remedies.test.ts test/operations.test.ts')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

Both commands exited 0. The typecheck and Vitest output included

```text
> typecheck
> tsc -p tsconfig.json

 Test Files  4 passed (4)
      Tests  42 passed (42)
   Start at  20:05:05
   Duration  104.03s (transform 1.76s, setup 523ms, import 6.19s, tests 92.98s, environment 1ms)

kept sah_test_40e02c055910 for inspection
```

The 42 include 17 new case tests plus the retained approvals, remedies and operations suites. No A-case acceptance is claimed.

### Correction after [review 6342602381](https://github.com/Sweets-Home/Sweets-Home/pull/178#pullrequestreview-6342602381)

- On epoch 2, merged `origin/main` at `691e3b80f85cade8851ce04056e3ca020cd51c64` with `git merge --no-edit origin/main` in `bd5a7d8afdb52dfe4813c974d7fa1918019ad773`. The original head was `32b97147b601bc363c9923f8781b1b3645c93d61`.
- Preserve the Finance release person, founder participation, signing grant, role and time separately from the initial approval matrix. Independent review and notifications exclude all decision participants. Both founders must participate in reconsideration after a decision by one founder and release by the other. Restoration checks the original authority and current aggregate again. It does not require a second release or permit dispatch.
- A party may appeal a reversal. Staff may reopen the same case on fresh evidence or a verified failed refund, including after closure. Every review addresses the original ruling. The previous reversal remains effective while review is pending. An agreed `uphold` restores the original ruling only after the applicable checks. The one original reservation, reversal entry and later reviews are retained.

The same isolated PostGIS harness ran the new tests before implementation.

```powershell
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-casefix-').Replace('test/approvals.test.ts test/remedies.test.ts', 'test/payments/cases -t "review continuity"')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

```text
 Test Files  1 failed (1)
      Tests  7 failed | 1 passed | 17 skipped (25)
   Start at  20:16:38
   Duration  22.27s (transform 1.30s, setup 135ms, import 2.02s, tests 17.80s, environment 0ms)

kept sah_test_306de341fda4 for inspection
```

The filter selected only the eight new scenarios. Release self-review returned 200. Joint participation was missing, a revoked release still returned 200, and the four reversal paths failed to reach review. The existing aggregate-change guard passed.

The complete rerun used the following commands.

```powershell
node node_modules/typescript/bin/tsc -p apps/api/tsconfig.json
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-casefix-').Replace('test/approvals.test.ts test/remedies.test.ts', 'test/payments/cases test/approvals.test.ts test/remedies.test.ts test/operations.test.ts')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

TypeScript exited 0 with no diagnostics. Vitest exited 0 with all 25 case tests and 25 existing regression tests passing.

```text
 Test Files  4 passed (4)
      Tests  50 passed (50)
   Start at  20:18:00
   Duration  129.93s (transform 1.93s, setup 695ms, import 5.86s, tests 119.57s, environment 1ms)

kept sah_test_4fcb5bd3eec6 for inspection
```

The correction still requires independent review of the new head and base. No approval or activation is inferred.

### Correction after [review 6342857629](https://github.com/Sweets-Home/Sweets-Home/pull/178#pullrequestreview-6342857629)

Lina, P04-CASE epoch 3, began on `8125d05873219b829eb7aed3f2941d046949f0c0` against base `691e3b80f85cade8851ce04056e3ca020cd51c64`.

- Case reviews and receipt replay require one of the two named sandbox founders with a current platform OWN grant. Founding status for a decision or Finance release is recorded at signing. Additional Owners keep their ordinary staff access. Neither their signatures nor their historical votes count towards joint reconsideration.
- Independent notices and deadline reminders go only to eligible founders outside the decision history. Joint reconsideration requires both founders. If coverage is insufficient, the available founders receive only `case.coverage_required` and no substitute can decide. With both founder grants absent the case remains pending with no founder recipient. No timeout grants authority.
- Three Fastify regressions exercise an additional platform Owner, the original and independent founders, review replay after revocation, exhausted coverage, the deadline job, Finance release, reconsideration and a revoked pending vote.

Focused red and green used this same command with a separate loopback PostGIS 16-3.4 container for each run, `KEEP_TEST_DB=1`, fake payments and no sweep.

```powershell
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-cf3-').Replace('test/approvals.test.ts test/remedies.test.ts', '--no-cache test/payments/cases -t "named founder review"')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

The initial run exited 1. The additional Owner received HTTP 200 instead of 403 and received a review invitation when independent coverage was exhausted. A decision by that Owner followed by a founder's Finance release incorrectly triggered joint reconsideration.

```text
 Test Files  1 failed (1)
      Tests  3 failed | 25 skipped (28)
   Start at  20:53:26
   Duration  11.42s (transform 2.07s, setup 153ms, import 3.79s, tests 4.91s, environment 0ms)

kept sah_test_82786a5082b7 for inspection
```

After the change the same filter exited 0.

```text
 Test Files  1 passed (1)
      Tests  3 passed | 25 skipped (28)
   Start at  20:54:51
   Duration  11.59s (transform 1.36s, setup 153ms, import 2.13s, tests 6.68s, environment 0ms)

kept sah_test_ea3acc9fc128 for inspection
```

The full rerun used the following commands.

```powershell
node node_modules/typescript/bin/tsc --noEmit -p apps/api
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-cf3-').Replace('test/approvals.test.ts test/remedies.test.ts', '--no-cache test/payments/cases test/approvals.test.ts test/remedies.test.ts test/operations.test.ts')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

TypeScript exited 0 with no diagnostics. Vitest exited 0 with all 28 case tests and 25 approvals, remedies and operations tests passing.

```text
 Test Files  4 passed (4)
      Tests  53 passed (53)
   Start at  20:55:18
   Duration  125.69s (transform 1.68s, setup 480ms, import 5.12s, tests 115.39s, environment 1ms)

kept sah_test_1ec9158428ca for inspection
```

This correction leaves the seeded sandbox identity list as the source of founder identities. It preserves immutable earlier events and requires fresh independent review and named signoff before merge. Route and job registration and financial execution remain separate.

## Contract

All five routes use authenticated individual identities. Every POST requires an `Idempotency-Key` of 8–200 characters. All timestamps are UTC instants. All line references are immutable item snapshot IDs of the selected order. A late marker reports intake timing only. Re-read the current version before a new action. Exact replay returns the original receipt. A stale version returns 409.

- `POST /v1/orders/:orderId/cases` takes a statement, one or more line IDs, the issue, optional timeSensitive and up to 12 evidence references. Issue is `missing_item`, `opening`, `safety`, `visible_defect` or `taste`. Evidence kinds are `record`, `specification`, `message` and `photo`. References are opaque letters, numbers, underscores and hyphens. No upload or URL retrieval occurs.

```json
{"issue":"missing_item","lineIds":["00000000-0000-4000-8000-000000000111"],"statement":"One tray missing","evidence":[{"kind":"photo","reference":"demo_box"}]}
```

Example 201 response

```json
{"caseId":"00000000-0000-4000-8000-000000000211","version":1,"status":"open","late":false}
```

- `GET /v1/orders/:orderId/cases` lists party summaries. `GET /v1/ops/cases?marketId=<uuid>` lists authorized nonclosed work with safety first. Both return `{"cases":[...]}`. `GET /v1/cases/:caseId` adds the decision, currency, events and role-filtered details. The summary includes orderId, issue, lineIds, policyVersion, openedAt, handoffAt, deadlines (intake, maker, support, objection and appeal), overdue, pendingMinor, reviewMode and automationAllowed. A decision can expose an existing owedRemedyId and verified settlement. The original amount survives a reversal.
- `POST /v1/cases/:caseId/actions` takes the current expectedVersion, type and fields below. Example maker response `{"expectedVersion":2,"type":"object","reason":"Packing record differs"}` returns 200 with `{"caseId":"00000000-0000-4000-8000-000000000211","version":3,"status":"under_review","late":false}`.

| Type | Additional request fields |
| --- | --- |
| statement | statement, optional evidence |
| assess_safety | reason, scope (batch, item, store), communication. Batch requires batchRef and affectedOrderIds |
| decide | reason, outcome (no_remedy, owed, maker_debit). Owed requires owedRemedyId. Maker debit requires amountMinor and corroboration of kind record with a reference |
| finance_review, withdraw, release, object, appeal, close | reason |
| accept | None |
| review | reason, outcome (uphold, reverse). Only a named founder with current platform OWN may review. An additional Owner receives 403 `case_founder_required` |
| reopen | reason and fresh evidence unless the linked refund has failed |

## Requests to other lanes

- CX-1 append `caseRoutes` from `./modules/operations/cases/routes` to `src/routes.ts` and map `'case.deadline': handleCaseDeadline` from `../modules/operations/cases/deadlines` in `src/jobs/registry.ts`. The tests register both locally only when absent. Run independent QA on the integrated head and base, including admission of the additive 016 migration. Retain Rule 6 review of decision permissions before activation.
- CX-4 own schemas, bilingual client views and actions. Preserve overdue versus decided versus verified settlement as separate facts. A financial or safety safeguard can reference `case:<uuid>` and must preserve unrelated orders and money.
- CX-3 execution integration must include case decisions in the reverse direction of existing F7 aggregate and remaining-cash checks, require fresh terms and signers under transaction locks, handle failure and verify a distinct executor before dispatch. Owed, platform goodwill and maker-debit paths stay separate.

## Known gaps

This task grants no roles, executes no maker debit, posts no ledger entries, imposes no sale or payment holds, and sends no external messages. A case in `awaiting_execution` is still unresolved. Existing F7 platform approvals cannot see new pending case amounts until the separate integration above. Actual batch tracking, evidence storage, independent safety restrictions, grant changes, clients, market activation and end-to-end QA are separate. Staff attest to the record references and communication notes. The service cannot verify attachments or delivery receipts.

## Next ticket can start

Yes for route and job integration, client contracts, separate targeted safeguard work and independent review. Financial execution remains gated on aggregate integration, executor checks, independent QA and named approval.
