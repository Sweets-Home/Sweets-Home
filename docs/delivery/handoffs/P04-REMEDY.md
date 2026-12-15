# P04-REMEDY · Missing-item complaint execution

## Done

CX-3, Lina, `/root/remedy15`, owner `remedy15-01a25dc5-owner`, epoch 1. The assignment was bound at `513f4935152fa1554c5664957a8e6478b45ca170` on `codex/P04-REMEDY` from `16913afa81a4941d7e2077ca2363ba8e4f22e331`. Atlas requested `gpt-6.3-astra` with `xhigh` reasoning for this financial integrity task. Runtime confirmation was unavailable. This is the server-side R21.03–04 and R22.01–03 execution slice for the approved R14.02 allocation. No automated decision or role grant was added.

- A distinct market-authorized FIN executor may act after maker acceptance, an independent Finance release after the 24-hour objection period, or an upheld objection. Decision, release, review and execution participation survive later appeals. The executor cannot be either party or a previous decision participant. The service locks the order and capture, rechecks grant IDs, original scope, deadlines, current approval slots, linked terms and corroborated case state. Old decisions without a signed calculation are ineligible.
- The only executable allocation is the exact missing line including its allocated buyer fee, with zero tax, a full fake USD card capture and a matching earned, unpaid, unbatched payable. The existing allocator computes the incremental commission on the remaining products. The posting reduces the maker payable by product less returned commission, reverses commission and service revenue, leaves earned delivery unchanged and creates the one refund obligation. The payment reservation uses `manual_refund` to retain dispute checks. The payout scheduler sees the ordinary missing-item accounting adjustment.
- The immutable execution receipt links the FIN event, journal and adjudicated missing-line obligation. That obligation consumes the same quantity as a maker confirmation. A later whole-line confirmation records independent maker evidence once and returns the existing receipt. Other owed claims remain independently available. A current maker-debit finding and its linked cash obligation count once for authority. A reversal never removes reserved cash from the aggregate. Unscoped platform refunds cannot overlap this case on the same sale. Goodwill remains separate and existing approvals refresh when the aggregate changes.
- Closure requires the latest matched attempt, settled reservation and exact balanced journals for each part of the return. The owed missing-item path now also verifies mixed sales under #191. The original applied credit, captured sale, return receipt, customer and credit postings must all agree. A payment entirely returned in purchase credit has its own local operation and no processor object. A failed attempt can be reopened and reviewed. The dispatch guard binds discretionary retry permission to that exact failed attempt. An appeal after execution can supersede the finding without replacing the obligation. Provider retrieval and verified settlement of already-sent funds must continue during review.

## Tests run (commands and results)

Ran the existing isolated PostGIS 16-3.4 Docker harness with a fresh loopback-only container per run, `KEEP_TEST_DB=1`, fake payments and no sweep. The checkout has a pre-existing shared dependency junction. To keep workspace package resolution local, the ignored API dependency directory was prepared once with these commands.

```powershell
New-Item -ItemType Directory -Path apps/api/node_modules/@sah -Force | Out-Null
foreach($pkg in 'domain','contracts','i18n'){ New-Item -ItemType Junction -Path apps/api/node_modules/@sah/$pkg -Target (Resolve-Path packages/$pkg) | Select-Object Name,Target }
```

Initial red and focused green used

```powershell
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-remedy15-').Replace('test/approvals.test.ts test/remedies.test.ts', '--no-cache test/payments/case-execution')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

```text
Test Files  1 failed (1)
     Tests  7 failed (7)
kept sah_test_34fb4ec437dc for inspection
Test Files  1 passed (1)
     Tests  7 passed (7)
kept sah_test_23fae7c8ab97 for inspection
```

The initial run rejected execute as invalid with HTTP 422 and failed to revise a related $5 proposal to a $15.60 aggregate. The green run exercised the synthetic binding and the unbound HTTP 503 refusal.

Additional red for failure-specific retry review used

```powershell
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-remedy15-').Replace('test/approvals.test.ts test/remedies.test.ts', '--no-cache test/payments/case-execution -t "denies an unreviewed|checks authority|refuses unsupported|already compensated|unscoped platform"')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

```text
Test Files  1 failed (1)
     Tests  1 failed | 10 passed | 7 skipped (18)
kept sah_test_102df6f670bd for inspection
```

That filter selected the eleven new tests. A retry before review was incorrectly allowed by the guard. The correction records the exact failed attempt on reopening and authorizes only its direct successor on uphold.

Full validation commands

```powershell
node node_modules/typescript/bin/tsc --noEmit -p apps/api
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-remedy15-').Replace('test/approvals.test.ts test/remedies.test.ts', '--no-cache test/payments/case-execution test/payments/cases test/approvals.test.ts test/remedies.test.ts test/payments/partial-refunds test/payments/recovery test/payments/credit')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

TypeScript exited 0 with no diagnostics.

```text
Test Files  8 passed (8)
     Tests  111 passed (111)
  Start at  02:52:00
  Duration  392.52s (transform 2.60s, setup 846ms, import 8.98s, tests 378.28s, environment 1ms)

kept sah_test_956a4102d528 for inspection
```

All 18 execution tests passed with 93 existing case, approval, remedy, partial-refund, recovery and credit tests. The synthetic $50.40 sale settled a single $10.60 refund. The payable balance changed from $41.60 to $33.20. The retained platform amounts were $4.80 commission and $1.80 service fee. A separate refund of the other line left the earned $8.00 delivery. The provider mismatch test changed only the in-memory test provider setting to verify rejection before dispatch.

### Epoch 2 correction for [QA hold 6346787749](https://github.com/Sweets-Home/Sweets-Home/pull/193#pullrequestreview-6346787749)

Lina, `/root/remedy15`, owner `remfix15-01a25dc5-owner`, epoch 2 bound at `011053b7bfae60bc6d7c1fb014276597706b12cb`. The correction starts at reviewed head `f93dfb7567313ad7da09322a1eeb9a1096dae8a0` against base `16913afa81a4941d7e2077ca2363ba8e4f22e331`. The requested model and effort match epoch 1. Runtime confirmation was unavailable.

- While execution is disabled, FIN-only accounts retain the original detail and inbox statuses. The ordinary case queue continues receiving notices when an accepted case awaits execution. The guarded test fixture alone exercises expanded Finance visibility.
- A case signs each related approval ID, current revision and terms hash after the proposal's own aggregate refresh. Dispatch, replay and failed-send retry reconstruct those same terms while excluding only that case's verified obligation from the signed links and remaining-line calculation. An equal replacement proposal or revision change needs fresh review.
- A maker's authorized whole-line command can independently confirm an already reserved case item. Migration 024 records one append-only receipt against the original obligation. A database trigger checks the maker, actor, completed order, amount and full quantity. The command records a single audit event. Provider, disputed-capture, actor and settlement checks still apply. The discretionary appeal stays open while the same objectively owed refund settles once. A failed partial request or a different party cannot confirm it.

The three independent reproductions ran first in the same isolated PostGIS 16 harness.

```powershell
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-remfix15-').Replace('test/approvals.test.ts test/remedies.test.ts', '--no-cache test/payments/case-execution -t "QA "')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

```text
Test Files  1 failed (1)
     Tests  3 failed | 18 skipped (21)
kept sah_test_011806c091ec for inspection
```

The FIN-only response failed its schema, the appealed maker-confirmed item had zero settlements, and a swapped approval still led to one refund call. Two further tests covered a revision change on a failed-send retry and invalid maker confirmations.

```powershell
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-remfix15-').Replace('test/approvals.test.ts test/remedies.test.ts', '--no-cache test/payments/case-execution -t "QA checks|QA does not"')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

```text
Test Files  1 failed (1)
     Tests  2 failed | 21 skipped (23)
kept sah_test_f0e6c50e008b for inspection
```

The retry was allowed after the original approval changed revision and there was no independent maker-confirmation record. The first filter above then ran all five QA scenarios after the correction.

```text
Test Files  1 passed (1)
     Tests  5 passed | 18 skipped (23)
kept sah_test_edfa0d3af3d9 for inspection
```

Final epoch 2 validation used these commands with the full execution, original case and remedy suites.

```powershell
node node_modules/typescript/bin/tsc --noEmit -p apps/api
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-remfix15-').Replace('test/approvals.test.ts test/remedies.test.ts', '--no-cache test/payments/case-execution test/payments/cases test/remedies.test.ts')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

TypeScript exited 0 with no diagnostics. All 23 execution tests and 32 existing case and remedy tests passed.

```text
Test Files  3 passed (3)
     Tests  55 passed (55)
  Start at  03:11:46
  Duration  156.86s (transform 3.71s, setup 365ms, import 6.18s, tests 146.62s, environment 0ms)

kept sah_test_ecb2c01c53fd for inspection
```

The correction requires fresh independent QA, CI and named sign-off on the new head. Execution remains disabled by default.

### Epoch 3 correction for [QA hold 6347001602](https://github.com/Sweets-Home/Sweets-Home/pull/193#pullrequestreview-6347001602)

Lina, `/root/remedy15`, owner `remmixed15-01a25dc5-owner`, epoch 3 bound at `7b3717638b4138d4872f2f4973762eb38f1a918f`. Atlas requested `gpt-6.3-astra` with `xhigh` reasoning. Runtime confirmation was unavailable. Following the review of `4feb2916828738ddd038c349f7eca6964f517538`, I merged the new base containing #191 into the existing branch.

```powershell
git merge --no-edit a22affde26dded98e7accd0b74a57489d31f1700
```

The merge produced `0ba106108e98a45360317b2bb7ad621b428645d6`. I adapted both independent QA probes and ran the same command before and after changing the verifier.

```powershell
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-remmixed15-').Replace('test/approvals.test.ts test/remedies.test.ts', '--no-cache test/payments/case-execution/mixed.test.ts')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

```text
Test Files  1 failed (1)
     Tests  7 failed | 1 passed (8)
kept sah_test_5dafaf507c8f for inspection

Test Files  1 passed (1)
     Tests  8 passed (8)
kept sah_test_7d5955e71245 for inspection
```

The original read and link paths returned 409 `case_remedy_unverified` for valid split and credit-only settlements. The mixed discretionary execution guard passed throughout. The corrected tests verify a gross 2,120-cent claim, 1,620-cent card return and 500-cent credit restoration. A second missing unit can also be returned entirely in credit without another card call. Cases stay open while an earlier card refund delays the credit return. Tests advance the clock between those settlements and verify the case again after closure. Transaction-local table copies simulate absent, unrelated or incomplete proof while leaving the real append-only records intact.

```powershell
node node_modules/typescript/bin/tsc --noEmit -p apps/api
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-remmixed15-').Replace('test/approvals.test.ts test/remedies.test.ts', '--no-cache test/payments/case-execution test/payments/cases test/payments/tender')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

TypeScript exited 0 with no diagnostics.

```text
Test Files  4 passed (4)
      Tests  69 passed (69)
   Start at  03:31:15
   Duration  309.64s (transform 2.33s, setup 453ms, import 5.40s, tests 296.79s, environment 1ms)

kept sah_test_0014ae87b812 for inspection
```

The four passing files cover the new mixed cases, the execution guard, the existing case workflow and tender integration. I submit the epoch 3 source to Atlas for publication and surrender further write authority. The new head and base need fresh independent review, CI and named sign-off.

## Contract

`POST /v1/cases/:caseId/actions` requires the existing actor and Idempotency-Key headers. A FIN action on the current version uses

```json
{"type":"execute","expectedVersion":3,"reason":"Verified the synthetic packing record"}
```

A guarded execution returns HTTP 200 with the existing receipt shape.

```json
{"caseId":"00000000-0000-4000-8000-000000000211","version":4,"status":"verifying","late":false}
```

`GET /v1/cases/:caseId` retains the original `maker_debit` outcome. The decision gains an `owedRemedyId` and a `settlement` of `due`, `processing`, `failed` or `settled`. The event action is `execute` and role is `FIN`. Summary and detail show zero pending after verified settlement. Only the test fixture with the explicit guard expands Finance visibility to `awaiting_execution`. The default FIN-only projection covers `awaiting_finance` and `awaiting_maker`. No provider object ID, grant ID or unrelated statement is exposed to a party.

`GET /v1/cases/:caseId` for an `owed` outcome keeps the gross `amountMinor` for split or credit-only missing-item returns. The settlement remains `processing` if the card part settled while a prior card refund still delays credit. A local credit-only return starts as `due`. Both permit closure only after complete verification. An unproved settlement still returns HTTP 409 `case_remedy_unverified`. These reads and the existing `owed` decision and close actions require no execution dependency.

## Requests to other lanes

- **Blocking worker integration for CX-3 on the merged #191 base.** Default execution returns 503 `case_execution_unavailable`. Wire the actual `assertCaseRefundDispatch` from `operations/cases/execution` into the existing worker and Finance retry path, then provide that same function as `deps.caseRefundGuard` in the API and worker composition roots. Keep old workers fenced until they all support the check. The test binding deliberately uses only the in-memory fake. It cannot serve as evidence of a fully integrated worker.
  - In `payments/refunds.ts`, inside `assertRefundDispatch`'s final `lease.withLease` callback, before locking the capture, call `await assertCaseRefundDispatch(tx, deps, prepared.refund)`. This is after provider preflight and applies on the first create and every original-key replay. Preserve the existing lease, retention, identity and dispute checks. Known-object retrieval and inbox settlement must continue without a new-send check.
  - In `retryFailedRefund`, pass the trusted dependencies through from the authorized route. Immediately after reading the failed refund, before `resendRefund` or any capture lock, call `await assertCaseRefundDispatch(tx, deps, existing, actor.personId)`. Prevent alternate retry paths from replacing a case attempt without this check. Preserve Finance authority on receipt replay. Exercise the actual lease and retry route under concurrent revocation, appeal, ambiguous send, retry and settlement before enabling the dependency.
- CX-4 owns the strict action, event, detail and client schemas, including the new FIN visibility, `verifying` for an executed maker debit, nonduplicated pending values and visible settlement. Keep customer and maker statements private. CL-1 consumes those changes.
- Atlas owns publication, `needs-human-signoff`, independent review of the exact head and current base, CI and named approval. This implementation is not an approval or a live activation.

## Known gaps

The worker dependency is deliberately absent from the application until the separate integration above. The tests install it locally and invoke the guard at the fake provider boundary, with a direct transaction check for retry eligibility. They do not establish cross-process wiring or live provider readiness. Discretionary execution still excludes arbitrary amounts, partial contested units, tax, mixed tender and paid recovery. No automated award, production permission or external funds movement is authorized. Those cases need separate policy or an appropriate existing workflow. A disputed, reversed or stale obligation remains available for Finance investigation. Even independently confirmed items keep the original manual reservation's processor dispute checks. Migration 024 is still a draft. Use a fresh isolated test database when moving from epoch 1 to the corrected migration. There is no automatic clawback, replacement grant, or release of reserved money.

## Next ticket can start

Yes for worker and client integration and independent QA. Execution activation remains blocked on those gates and named rule 6 sign-off. No F04 or integrated acceptance is claimed.
