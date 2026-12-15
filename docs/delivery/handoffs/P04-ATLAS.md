## Done

Atlas coordinated the Plan 04 sandbox branches under a four-session runtime ceiling. [Decisions](../qa/plan04/decisions.md) separate sandbox policy from implementation approvals. [Results](../qa/plan04/RESULTS.md) preserve the initial failures and corrected candidate. [F04](../qa/plan04/F04.md) assigns the unresolved financial steps to Finance. This PR changes only documentation and isolated QA fixtures.

## Tests run

PowerShell 7, Node 26.15.0, Vitest 4.1.12, cached PostGIS 16 with the fake payment provider. Run from the repository root with the referenced commits available.

```powershell
node --import tsx docs/delivery/qa/plan04/replay.mts .
# checked 720, valid SFRVNP and SRFVNP, replays 42, conflicts 42

$manifest = Get-Content ./docs/delivery/qa/plan04/candidate-209.json -Raw | ConvertFrom-Json
& ./docs/delivery/qa/plan04/combined.ps1 -Base $manifest.base -Heads $manifest.heads
# API tsc --noEmit exit 0
# Test Files  21 passed (21)
# Tests  209 passed (209)
# kept sah_test_68256f5aff96 for inspection

git diff --cached --check
# exit 0
```

The initial three-branch regression passed 126/126. Adding more branches exposed a broken whole-refund call and eight case approval failures. The manifest includes the fixes. Independent review held #183 for two further scenarios. No general financial acceptance follows from this run.

## Contract

None. Synthetic fixture input, order IDs and fake execution references only. The runner stages tracked source in a temporary location. No app registration, payment configuration, live adapter or marketplace data changes.

## Requests to other lanes

Use separately reviewed revisions to wire case routes, deadline jobs, payout dispatch fencing and the scheduler adapter. Reconcile offsets against actual collection proof and match provider and bank evidence. Keep the public payment path closed to mixed tender pending explicit allocation and refund integration. Confirm client contracts against the registered server before activating either UI.

## Known gaps

These are candidate tests. Shared route registration, integrated sandbox workflows, user-facing language and accessibility checks, provider capabilities and signed market policy are separate. No A01–A12 case, complete F04 acceptance, live payment or production release is authorized.

## Next ticket can start

Yes for independent review, contract work and corrections. Dependent wiring needs its source prerequisites. No activation or Plan 04 closure.
