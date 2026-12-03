# Q3-A01-CI · Owned A01 recovery rehearsal in CI

## Done

- Zain (CX-1) prepared Q3-A01-CI epoch 1 on `cx1/Q3-A01-CI-owned-proof`. Dispatch state `41be5c38a308d04cf51584feaeb442c1f5318a10` binds reservation and token `zain-q3a01-ci-a6c7eb48` to `/root/zain_cto19_owned_ci` under Atlas’s CTO19 coordinator reservation. The requested settings were `gpt-6.2-sol/xhigh`. Runtime confirmation was unavailable.
- The publication base is `main` at `9f6c5e5b9dd4a6880b9024d30660224a549ebde8`, tree `bc6d45a2d74208478b865f1435dd7cbeb4905ff0`. That revision includes the private-loopback helper source from [PR #101](https://github.com/Sweets-Home/Sweets-Home/pull/101#pullrequestreview-6168702685). The isolated local base `df932dd69acb6b760888b3260778d0eff98f354d` adds the exact upstream CI file to the frozen partial snapshot `b4777118edfc74c0edeb506a95622091e1712e88`. Twenty-two source and manifest blobs matched the publication base.
- Changed `.github/workflows/ci.yml` and `docs/delivery/handoffs/Q3-A01-CI.md`. The existing `test` job ends with three five-minute steps for the helper regressions, strict TypeScript across the six helper and test files, and the actual A01 CLI. The regression step rejects a missing or empty file before starting the test runner.
- The rehearsal uses the existing disposable PostGIS 16 service and its synthetic credentials at `127.0.0.1:5432/postgres`. The step supplies explicit test and fake-provider configuration, synthetic signing values, and empty Stripe credential fields. The accepted driver uses the maintenance connection to create a unique run database, then checks the ownership marker, private IPv4 listener, build identity and fake clock across both API boots. Its fourteen named checks determine the exit status.
- `KEEP_TEST_DB=1` applies only to the rehearsal. The seed lifecycle retains the owned database on success or seed failure, using the ownership marker. The existing creation helper leaves a run alone if ownership stamping fails. The service teardown disposes of the container, with no rehearsal database drop or sweep.

## Tests run (commands and results)

- The workflow wraps `node --import tsx --test docs/delivery/qa/a01-driver.test.mts docs/delivery/qa/a07-helper.test.mts docs/delivery/qa/loopback-http.test.mts` with the file checks. The exact workflow step passed **57/57** with zero skipped on Node `v24.22.3`. A missing-path probe showed Node could return zero with a mix of present and missing test paths. With the workflow guard, the same omission exited 1 before invoking Node.
- `node node_modules/typescript/bin/tsc --noEmit --module ESNext --moduleResolution bundler --target ES2023 --strict --esModuleInterop --skipLibCheck --allowImportingTsExtensions docs/qa/a01-live-recovery.mts docs/qa/a07-live-checkout.mts docs/qa/loopback-http.mts docs/delivery/qa/a01-driver.test.mts docs/delivery/qa/a07-helper.test.mts docs/delivery/qa/loopback-http.test.mts` exited 0. The missing-file probe failed with `TS6053`.
- Parsed both workflow revisions and verified the base file is a byte-identical prefix. The existing job, permissions, triggers, service, environment and step ordering matched. All three appended steps are bounded and required. `git diff --check` exited 0.
- `node --import tsx docs/qa/a01-live-recovery.mts` is the hosted rehearsal command. A missing-entry probe failed with `ERR_MODULE_NOT_FOUND`. The actual command awaits hosted PostgreSQL 16 CI for this revision.

## Contract

The workflow calls the existing public client and sandbox entry points through the accepted driver. The contract and API source are outside this two-file diff.

## Requests to other lanes

- Atlas to publish the two exact postimages on the full upstream tree and retain `needs-human-signoff` with the standing named synthetic-scope approval `6168627244`. Independent QA to review the exact PR head and current base, verify every retained check passed, and check the hosted job output for all fourteen named A01 results and the `PASS: 14/14` summary. Preserve the sanitized failure result and return an out-of-scope driver failure to the helper owner.

## Known gaps

- The hosted PostgreSQL 16 run and real API results are pending. The local regressions cover helper behavior with controlled fixtures.
- A01 remains pending integrated acceptance. Controlled in-flight force-close timing remains Partial, and physical-device evidence and actual provider-test evidence remain open. The integrated A07 helper still needs a separate owned live fixture.

## Next ticket can start (yes or no, and why)

**Yes.** Other eligible work can proceed through shared admission. This ticket awaits exact-head independent review and observed hosted results.
