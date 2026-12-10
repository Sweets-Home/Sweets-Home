# QA-M1-STRIPE-CONTRACT

## Done

Added a founder-run, explicit TEST-only integrated adapter network-contract command, replacing the missing runnable prerequisite identified by P01.07/H08. It uses the normal factory, pins the exact clean source/account/run, journals safe economic identities before dispatch, fences concurrent invocations and expired replay, fully refunds its own known capture even after later assertion failure, and emits only allowlisted evidence. No network execution, key access, existing-order/stock mutation, device-setting change or milestone acceptance was performed by this task.

First independent review [6275546695](https://github.com/Sweets-Home/Sweets-Home/pull/139#pullrequestreview-6275546695) rejected five material gaps despite original green CI. First correction separates start/resume with a stable per-user journal; uses authenticated provider time; permanently retains conflicting replay identities; rejects malformed fences/TLS settings; and binds the full clean repository plus actual workspace-domain resolution. [Correction evidence](../qa/milestone-1-completion-2026-12-10/contract/CORRECTION-1.md) includes failing regressions before implementation. Refreshed exact-head/base independent QA is mandatory.

Second review [6275745339](https://github.com/Sweets-Home/Sweets-Home/pull/139#pullrequestreview-6275745339) found repeated network-start after missing journal still unsafe, and unconditional path case folding on POSIX. Final bounded correction removes network start entirely: offline allocation generates/persists the run, and every network invocation requires that existing journal. Path comparison folds case only on Windows. [Second-correction evidence](../qa/milestone-1-completion-2026-12-10/contract/CORRECTION-2.md) retains the observed failures. A further failure of the same original restart defect ends this task under the two-strike rule.

## Tests run (commands and results)

- Test-first: `node ../../node_modules/vitest/vitest.mjs run --config C:/Users/abdul/AppData/Local/Temp/ocp-stripe-contract-vitest.mjs` from apps/api: initially failed on missing `stripe-contract` module; implementation fixture diagnosis and correction are recorded in the contract README. No assertion was weakened or skipped to get green.
- Same command, isolated offline config with no global database setup:22/22 new safety cases PASS. Final combined adapter/runner execution and raw output are in the contract evidence directory. This is injected offline transport, not Stripe account evidence.
- First correction:7 newly demonstrated failures (missing resume semantics, provider clock, forgotten conflict,3 malformed gates, full source binding) before implementation. Separate cross-checkout workspace-resolution regression also failed before its fix. Final33 runner +70 unchanged adapter cases =103/103 PASS; no assertions deleted, weakened or skipped for green. Raw red and green correction outputs are retained in the contract directory.
- Second correction: repeated original invocation after journal loss and offline-only allocation failed before implementation (2 failed/103 passed); afterward35 runner +70 unchanged adapter fixtures =105/105 PASS on Windows. POSIX-specific distinct-case assertion awaits actual required Linux CI; it is not reported as a Windows observation. API typecheck exit0. Exact outputs retained.
- `node ../../node_modules/typescript/bin/tsc -p tsconfig.json` from apps/api: exit0.
- Required full hosted CI, separate current-head/base review and named human sign-off are pending at submission. Existing main merge CI48492157472 passed; it predates this new code and is not this PR's validation.

## Contract (endpoints, sample requests and responses, or none)

No application API/client contract change. New standalone CLI is documented in [the human runbook](../qa/milestone-1-completion-2026-12-10/contract/README.md). Exit0 only for both actually executed cases; FAIL/BLOCKED exit1, with fixture versus network provenance explicit. Direct network invocation is reserved to the founder-owned private TEST configuration after review.

## Requests to other lanes

Independent Finance/security reviewer: inspect exact current PR head/base, real-factory default-network path, redaction, owned refund guard, idempotency retention and interruption behavior. Named human engineering owner Abdulrahman Ibrahim supplies rule6 sign-off and privately executes the reviewed command; no credential is requested in chat. QA then reviews actual output before changing P01.07 or any milestone row. Matrix updates belong to a later scoped QA task.

## Known gaps

Real Stripe contract execution remains pending. This does not replace Task16a or the full day-30 portal demo. Only this PC and Samsung are available; iPhone/VoiceOver and an attributed independent second-machine setup remain blocked. All existing mandatory acceptance gaps remain open until executed and independently accepted.

## Next ticket can start (yes or no, and why)

Yes: independent review of this exact submitted harness, serially after this owner's positive surrender, with all seven prior reservations preserved. Network execution waits for its review/required CI/human gate. Other missing milestone checks need their own scoped admission; this implementation cannot close the phase.
