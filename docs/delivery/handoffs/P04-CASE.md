# P04-CASE • Support reports and review

## Done

- Implemented R21.01–02 and the casework portion of R21.03–05 and R22.01–03. Migration 016 adds immutable case headers and a versioned, append-only timeline. The actor, relevant grant, decision, private evidence references, policy, server timestamps and scope travel with each case. Every accepted command appends a redacted order audit entry. The order lock serializes case decisions. Every retry requires current authority.
- Normal intake uses the recorded handoff and the domain's strict `now < deadline` convention. Missing item, opening and safety windows are 2, 12 and 72 hours. The 24-hour visible-defect window, 1/12-hour maker targets and 24-hour first staff review are proposed sandbox targets. Late reports remain reviewable. A safety report can precede handoff and always alerts COMP immediately. No COMP coverage leaves it escalated and alerts OWN. No timeout, silence, attachment or complaint creates a finding or financial effect.
- Scope assessment records the COMP reason, communication and affected open and historical orders. Existing stock rows combine batches. A batch report therefore carries an explicit batch reference and the investigator's list of orders, validated against the market, maker and affected listings. It makes no claim of a verified batch allocation. Alerts contain a case pointer. Only authorized staff and the author can read a private statement or its evidence.
- Maker-debit proposals use the sandbox USD manual approval matrix, existing capture checks and related order total, plus pending case decisions. A corroborating record reference and staff reasoning are required. Taste-only and safety reports do not establish a maker debit. Distinct Finance review applies when required by the aggregate. LEAD/OWN may withdraw an incomplete proposal and request new approval, preserving its history.
- The maker's 24-hour objection window starts with the issued decision and in-app notice. Acceptance or an independent Finance release after expiry only records readiness. A timely objection keeps the disputed amount pending until a review. No unattended approval or financial execution is enabled. The existing objective path may still settle. Closing a linked owed remedy checks its own reservation and latest refund attempt. Material evidence or payment failure reopens that same decision.
- An independent OWN reviewer is required. Both previously participating founders must agree when the record says joint reconsideration. Disagreement, missing authority or an exhausted pool leaves review open. There is no customer appeal cutoff. The proposed first-review target counts two local weekdays at the same wall time, excluding weekends without guessing market holidays. Urgent safety review targets 24 hours. Leased reminders re-read current state and never mutate decisions.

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
| review | reason, outcome (uphold, reverse) |
| reopen | reason and fresh evidence unless the linked refund has failed |

## Requests to other lanes

- CX-1 append `caseRoutes` from `./modules/operations/cases/routes` to `src/routes.ts` and map `'case.deadline': handleCaseDeadline` from `../modules/operations/cases/deadlines` in `src/jobs/registry.ts`. The tests register both locally only when absent. Run independent QA on the integrated head and base, including admission of the additive 016 migration. Retain Rule 6 review of decision permissions before activation.
- CX-4 own schemas, bilingual client views and actions. Preserve overdue versus decided versus verified settlement as separate facts. A financial or safety safeguard can reference `case:<uuid>` and must preserve unrelated orders and money.
- CX-3 execution integration must include case decisions in the reverse direction of existing F7 aggregate and remaining-cash checks, require fresh terms and signers under transaction locks, handle failure and verify a distinct executor before dispatch. Owed, platform goodwill and maker-debit paths stay separate.

## Known gaps

This task grants no roles, executes no maker debit, posts no ledger entries, imposes no sale or payment holds, and sends no external messages. A case in `awaiting_execution` is still unresolved. Existing F7 platform approvals cannot see new pending case amounts until the separate integration above. Actual batch tracking, evidence storage, independent safety restrictions, grant changes, clients, market activation and end-to-end QA are separate. Staff attest to the record references and communication notes. The service cannot verify attachments or delivery receipts.

## Next ticket can start

Yes for route and job integration, client contracts, separate targeted safeguard work and independent review. Financial execution remains gated on aggregate integration, executor checks, independent QA and named approval.
