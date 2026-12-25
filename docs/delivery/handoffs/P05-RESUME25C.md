# P05-RESUME25C · Integrated exit review

## Done

Recorded the [merged sandbox results](../qa/p05-resume25c/REPORT.md) for 938a45c99efd883b5034e052250f6d737eb5c7ef, including four independent histories, browser interruption, worker restart, trust and tier checks. Evidence only. Atlas coordinated with exit25c for financial QA and client25c for trust and clients. Overall PARTIAL.

## Tests run

PowerShell 7 with Node 24, dependencies provided to the archive, isolated fake PostGIS and retained test databases.

```powershell
pwsh -NoProfile -File docs/delivery/qa/plan05/rehearse.ps1 -Base 938a45c99efd883b5034e052250f6d737eb5c7ef -Mode isolated -Scenario all
# 7 controls, baseline and candidate each 1 payout, 1 recovery and 20 F1/F2/F8
# tests-A-basic 1/1
# tests-A-premium 1/1
# tests-B-basic 1/1
# tests-B-premium 1/1
# exit 0
# Temporary comparator using this tree, as detailed in REPORT.md
node "$folder/integrated.mjs" $out $build
# Four independent histories match the original positive path. Each has two identical replays.
# 12 digests independently matched

# From apps/api inside separate isolated archives
node --import tsx ../web/e2e/review-recovery.mts
# P05-20W PASS · lost 201, one POST, no duplicate write, EN/AR receipt, unrelated buyer 404, one public rating
node ../../node_modules/vitest/vitest.mjs run --no-cache --maxWorkers=1 test/payments/tier-post-restart.test.ts test/platform/plan05-integrated.test.ts test/plan05/rates.test.ts
# 20 passed, 78.62s
git diff --cached --check
# no errors
```

Independent supplementary probes used temporary test files and the same isolated harness. They are observations, not permanent suites. See cases.json for references. E1/E2 passed 14 selected checks after correcting the temporary assertion to distinguish the original receipt from current status and charged amount (initially two failures). E1.4 passed four allocation probes, E3.4 four return probes and E3.2/3/5 six selected probes. E4 passed 46 review, badge, score, discovery and drill tests plus five independent probes. Targeted web 31, mobile 34 and contracts 30 passed. Client and strict E2E typechecks passed. No physical device result follows from these tests.

## Contract

None. No endpoint, permission, financial rule or runtime change.

## Requests to other lanes

Founders to supply the outstanding review and device records. Plan 03 to verify revised-order accounting and upstream decision delivery. QA to reconcile the final evidence with the current build.

## Known gaps

See the report for F01–F12, retrospective reviews, external dependencies and inactive producers. This run does not repair historical data or authorize launch.

## Next ticket can start

Yes for controlled founder checks and dependency work. No for final acceptance or activation.
