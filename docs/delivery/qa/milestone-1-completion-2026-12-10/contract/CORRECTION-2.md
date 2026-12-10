# Second and final bounded contract correction

Independent review [6275745339](https://github.com/Sweets-Home/Sweets-Home/pull/139#pullrequestreview-6275745339) rejected head `6951463f17b9c9bec362fb04867a308cf0d0a6ae` / base `97e4d785b772bcf7045cb630f6ade3976522e9d9`. It verified the other first-correction fixes and green CI, but reproduced another2120 fixture POST from the original network-start command after journal loss and25hours. It also found case folding inappropriate on POSIX. No real provider effect was asserted or observed.

The final design separates allocation from payment execution:

1. `--allocate` has no provider capability. It generates a fresh UUID in process, atomically persists its journal and reports ALLOCATED with both cases PENDING. No caller-supplied identity is accepted here.
2. `--resume --execute-test-only --run <generated-runId>` is the sole network-capable form. It must load that original journal before private configuration or network. Repeating the original network command after losing a journal therefore makes zero calls, including after retention. Legacy `--start` is rejected.
3. Allocation alone never charges, including if accidentally repeated from shell history. A human must not allocate another run to bypass an unknown prior outcome; preserve/reconcile its original journal and references. Concurrency locks, original economic keys, authenticated Stripe time, source/account binding, permanent replay-conflict latch, owned full refund and all previous safety assertions remain.

Path equality now follows the host OS: Windows folds case, POSIX compares exact paths. The source fixture on POSIX constructs two distinct directories differing only by case, with different entry files, and requires rejection of the other entry. Windows cannot make that filesystem observation and does not claim it; required Linux CI must run it on the exact new head.

[Test-first red output](correction-2-red.txt):2 failed/103 passed, exit1. The repeated network invocation increased fixture POSTs from4 to8; allocation lacked its offline-only behavior. [Latest Windows green output](correction-2-green.txt):35 runner +70 unchanged adapter tests =105 PASS, exit0. API typecheck exit0. No assertion was deleted/weakened or skipped to obtain green. The scenario's first financial invocation now uses the documented preallocated journal; repeating that same invocation remains tested after loss and25hours.

This is source correction2 for the original missing-journal defect. A further unsuccessful correction of that same defect is not authorized by the repository's two-strike rule: checkpoint reproduction/attempts and stop the ticket. Separate current-head/base review, required CI, named human sign-off and actual founder network execution remain pending. H08/P01.07 and the first engineering milestone are not accepted by this source change.
