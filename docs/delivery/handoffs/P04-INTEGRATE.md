## Done

Replayed F04 on merged main `fb76183a5c4cb873c742fe45f6dd49371c7ea565` in two isolated test environments. [Actor steps, references and operational ownership](../qa/plan04-final/F04.md) accompany the additional recovery scenario. All evidence is synthetic.

## Tests run

From the repository root in PowerShell with the test image cached.

```powershell
$base = 'fb76183a5c4cb873c742fe45f6dd49371c7ea565'
pwsh -NoProfile -File docs/delivery/qa/plan04-integrated/check.ps1 -Base $base -Heads $base -Mode finance
# API tsc exited 0. Test Files 1 passed (1). Tests 1 passed (1).
pwsh -NoProfile -File docs/delivery/qa/plan04-final/replay.ps1 -Base $base
# API tsc exited 0. Test Files 1 passed (1). Tests 1 passed (1).
```

The first drill records a single replacement settlement. The second records a single recovery after a contested refund and a corrected dispute. Both record the tested tree and synthetic references.

## Contract

None. Documentation and reproducible QA only.

## Requests to other lanes

Independent QA should verify the recorded tree, references and remaining limitations. Repeat the affected flows after integrating the worker and clients.

## Known gaps

Explicit test composition and synthetic provider evidence only. The new test is outside the application suites and runs via the supplied PowerShell runner. No global worker registration, bank arrival, mobile result or live readiness follows from these drills.

## Next ticket can start

Yes for integration and review. Keep milestone acceptance open pending complete client and worker verification.
