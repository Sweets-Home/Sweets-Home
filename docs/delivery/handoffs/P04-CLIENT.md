# P04-CLIENT · Cases, governance and missing items

## Done

CX-4 on `codex/P04-CLIENT`, based on `6ece6cc78d409244bb94a9bc4efd32e824b8979f` after a fast-forward to main. The typed client, Zod schemas, fixtures and changelog follow the server implementations at the following revisions.

| Route owner | Revision | Scope |
| --- | --- | --- |
| P04-CASE | `c5fcf018ae2b04a07a49d27ef1d612bbcfdae468` | Case intake, list, detail, inbox and actions |
| P04-GOV | `9cf3e4854a93e4a9e7c4177b29e32aa3fcb3fd3e` | Founder proposals, current terms, decisions and maker suspension notices |
| P04-TAX | `67c79833cb6b60cf6886888f6775fc44a7d60c6e` | Maker whole-line and partial quantity claims |

The new methods use individual authenticated sessions. Writes require an explicit key. Strict request schemas reject arbitrary monetary fields, upload URLs and bank account data. Separate response schemas preserve staff audit data only in the full staff view. The client checks echoed identifiers, expected revisions, terms hashes, action paths and allocated amounts wherever the protocol provides them. Existing methods and automatic key behavior remain unchanged.

## Tests run (commands and results)

PowerShell from the worktree root. The first run preceded the new module exports. The same command then passed ten tests. Two more tests exposed inconsistent case status and a mismatched governance execution digest before validation was tightened.

```powershell
node node_modules/vitest/vitest.mjs run packages/contracts/test/plan04.test.ts
```

```text
TypeError: fixtureMissingItem is not a function
Test Files  1 failed (1)
Tests  10 failed (10)

Test Files  1 passed (1)
Tests  10 passed (10)

AssertionError: expected true to be false
Test Files  1 failed (1)
Tests  2 failed | 10 passed (12)
```

Final full contract run includes all 12 additions.

```powershell
node node_modules/vitest/vitest.mjs run packages/contracts/test
```

```text
Test Files  14 passed (14)
Tests  232 passed (232)
Start at  21:11:53
Duration  2.30s (transform 2.82s, setup 0ms, import 10.16s, tests 1.48s, environment 3ms)
```

Each of the following typechecks exited 0 without diagnostics.

```powershell
node node_modules/typescript/bin/tsc -p packages/contracts/tsconfig.json
node node_modules/typescript/bin/tsc --noEmit --incremental false -p apps/web/tsconfig.json
node node_modules/typescript/bin/tsc --noEmit --incremental false -p apps/mobile/tsconfig.json
node node_modules/typescript/bin/tsc --noEmit --incremental false -p apps/api/tsconfig.json
```

### Epoch 2 · Review 6343225747 on PR 186

The follow-up on `66ec58ddd019ab6d4730a017af371d14dceacf28` reproduces the three inconsistent successes in the [independent review](https://github.com/Sweets-Home/Sweets-Home/pull/186#pullrequestreview-6343225747).

- Case details compare the current decision with the last decision or withdrawal. A withdrawal removes that decision. A replacement supplies new terms. The client verifies visible outcomes in all views and verifies the debit, reason and owed remedy reference where the signed event exposes them. Staff can still read events from multiple roles. Finance receives its own event details without support audit identities.
- Founder history checks execution results against the proposal and phase, including the initial suspension during a joint review. The current setting follows its own terms. An approved grant can legitimately be followed by a separate revocation.
- Case action receipts must report a possible status for the submitted action. An objection requires `under_review`. A joint vote may leave the case under review. A completed ruling can uphold or reverse the original decision.

Initial regression command and output

```powershell
node node_modules/vitest/vitest.mjs run packages/contracts/test/plan04.test.ts
```

```text
Test Files  1 failed (1)
Tests  4 failed | 11 passed (15)
Start at  21:24:19
Duration  1.48s (transform 545ms, setup 0ms, import 918ms, tests 171ms, environment 0ms)
```

The same command after the fix exited 0 with 15/15 passed. Additional valid projection, receipt and lifted suspension checks were included in the final run.

```powershell
node node_modules/vitest/vitest.mjs run packages/contracts/test
```

```text
Test Files  14 passed (14)
Tests  236 passed (236)
Start at  21:25:33
Duration  2.59s (transform 2.77s, setup 0ms, import 9.84s, tests 1.97s, environment 2ms)
```

All five checks below exited 0 with no diagnostics. These are local contract tests with synthetic responses. The independent staged Fastify exercise for the prior revision needs a fresh run against the submitted revision.

```powershell
node node_modules/typescript/bin/tsc -p packages/contracts/tsconfig.json
node node_modules/typescript/bin/tsc --noEmit --incremental false -p packages/contracts/tsconfig.json
node node_modules/typescript/bin/tsc --noEmit --incremental false -p apps/web/tsconfig.json
node node_modules/typescript/bin/tsc --noEmit --incremental false -p apps/mobile/tsconfig.json
node node_modules/typescript/bin/tsc --noEmit --incremental false -p apps/api/tsconfig.json
```

## Contract

All exports are available at `@sah/contracts`. The table uses `call` for `CommandOptions` with a mandatory `idempotencyKey`. Supply 8–200 printable ASCII characters without commas or surrounding whitespace. Keep the same key and request body on retry. Use a separate key for each new command and each signer's decision.

| Method | Route | Response |
| --- | --- | --- |
| `openCase(orderId, CaseIntake, call)` | POST /v1/orders/:orderId/cases | CaseReceipt |
| `orderCases(orderId)` | GET /v1/orders/:orderId/cases | CaseList of CaseSummary |
| `caseDetails(caseId, audience)` | GET /v1/cases/:caseId | CaseDetail for the expected CaseAudience |
| `caseAction(caseId, CaseAction, call)` | POST /v1/cases/:caseId/actions | CaseReceipt |
| `ops.cases(marketId)` | GET /v1/ops/cases?marketId=… | CaseList |
| `ops.proposeGovernance(GovernanceProposal, call)` | POST /v1/ops/governance | GovernanceReceipt |
| `ops.governance(id)` | GET /v1/ops/governance/:id | GovernanceReview |
| `ops.decideGovernance(id, GovernanceDecision, call)` | POST /v1/ops/governance/:id/decisions | GovernanceReceipt |
| `suspension(id)` | GET /v1/makers/me/suspensions/:id | SuspensionNotice |
| `respondToSuspension(id, SuspensionStatement, call)` | POST /v1/makers/me/suspensions/:id/responses | SuspensionReceipt |
| `appealSuspension(id, SuspensionStatement, call)` | POST /v1/makers/me/suspensions/:id/appeals | SuspensionReceipt |
| `confirmMissingItem(orderId, MissingItemClaim, call)` | POST /v1/orders/:orderId/missing-items | MissingItemReceipt with MissingItemAllocation for a quantity |

`fixtureCase()` provides an intake and receipt, summary, details by viewer, maker objection and receipt. Use `CaseDetails.customer`, `CaseDetails.maker`, `CaseDetails.finance` or `CaseDetails.staff` to parse stored examples. Only the server authorizes the audience. A late or overdue marker never authorizes an automated decision.

`fixtureGovernance()` demonstrates a suspension proposal, a maker response that changes the terms hash, a founder vote, a second vote and the separate maker notice. Refresh the review after a response or appeal. `fixtureMissingItem()` supplies alternative whole-line and single-unit F2 commands. They must use independent sales in a real exercise.

Example partial request and response in cents

```json
{"lineId":"00000000-0000-4000-8000-000000000412","eventId":"00000000-0000-4000-8000-000000000413","quantity":1}
```

```json
{"owedRemedyId":"00000000-0000-4000-8000-000000000414","refundId":"00000000-0000-4000-8000-000000000415","amountMinor":1120,"alreadyConfirmed":false,"allocation":{"quantity":1,"productMinor":1000,"discountMinor":0,"serviceFeeMinor":60,"commissionMinor":160,"taxMinor":60}}
```

The client preserves `ApiError` status, code and server details such as `stale_case.version` and `exceeds_remaining_quantity.remainingQuantity`. A malformed success returns `invalid_response`. A contradictory identifier or receipt returns `response_identity_mismatch`. Recover the current server state before making another decision. Retain both the business event ID and key if a refund reply is lost.

## Requests to other lanes

Register the case and governance route modules on the integrated server before testing these clients against it. Run independent API and PostgreSQL contract checks for each authorized persona, including founder disagreement, an appeal and replay after revoked access. Web and mobile should avoid carrying one persona's case projection into another session. Keep the F2 obligation separate from the provider's eventual settlement.

## Known gaps

This change uses synthetic responses and a controlled fetch implementation. It adds no server authorization, automatic execution, UI, translated copy or device proof. The operations list omits market IDs and some receipts omit the order or line ID. Their scope still depends on server authorization and the saved command identity. The Finance view fails closed if event details from a different signing role arrive. Full integrated QA and human approval for the associated server actions remain separate.

## Next ticket can start

Yes for independent review and client screen integration under separate reservations. No release or live financial activation is implied.
