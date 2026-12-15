# P04-VERIFY · Registered workflows and payout rehearsal

## Done

Verified the merged #178–186 tree and #187 registration change, captured the approval record, updated the board and staged reviewed candidates in disposable source archives. [Results, scripts, build references and redacted evidence](../qa/plan04-integrated/RESULTS.md) distinguish browser, API and installed Samsung observations. This is a partial checkpoint.

## Tests run

From the repository root in PowerShell 7, with dependency and browser paths as in RESULTS.md. Each run retained its own database in a stopped test container.

```powershell
$runner = './docs/delivery/qa/plan04-integrated/check.ps1'
$base = '3f877ef28033008fb67755f908a078c27e63bf27'
$wire = '4f4f5b92c1264903033b7aae1ae1bbde7fc4e46c'
$bridge = 'd9a61d2a504cce276131f0cb1c611f14a8cc3f84'
$corrected = 'a01ed5439312871ba40042ca3d00d93d274e84f1'
$tender = '43884f74c98a9c13ec5ecdc9fc391d45cd003be8'
& $runner -Base $base -Heads $base -Mode baseline
# Expected failure reproduced. Case list 404.
& $runner -Base $base -Heads $wire -Mode registered
# Case list 200, two timers completed, no refund.
& $runner -Base $base -Heads $wire,$bridge -Mode regression
# 227/228 passed. A revoked-authority test failed during checkout setup.
& $runner -Base $base -Heads $wire,$bridge -Mode approvals
# Unchanged 22/22 passed.
& $runner -Base $base -Heads $wire,$bridge -Mode finance
& $runner -Base $base -Heads $wire,$corrected -Mode finance
# 1/1 each. One paid replacement, 4160 cents and zero residual liability.
& $runner -Base $base -Heads $wire,$corrected,$tender -Mode mixed
# 50/50 in 4 suites.
& $runner -Base $base -Heads $wire -Mode native
# One synthetic report, one case returned after phone run.
& $runner -Base $base -Heads $wire,'8c72be557f8476a0db289ccebbf303164142ac21' -Mode browser
& $runner -Base '16913afa81a4941d7e2077ca2363ba8e4f22e331' -Heads $wire,'7a523d1a640214930057fe5961f612dc6e57c627' -Mode browser
# All 4 groups of assertions passed on both versions, Chromium 159.
```

## Contract

No new product API. The QA-only server runs a fake payment provider on loopback. No credentials or external services are required for payment simulation.

## Requests to other lanes

Review candidate evidence independently. Keep unapplied mixed balances and unresolved payout or case obligations visible to Finance. Recheck affected flows after corrections and on the integrated build.

## Known gaps

The first checkout setup failure remains unexplained. This checkpoint records reviewer holds on #188 and #190 as of the tested revisions. The Samsung observations do not include refund replay or a staff appeal. No claims about live transfers, actual bank arrival, iPhone or screen readers.

## Next ticket can start

Yes for corrections and separately admitted integration. Plan 04 remains partial pending accepted evidence and reconciliation.
