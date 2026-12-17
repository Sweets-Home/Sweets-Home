# P04-OPSMONEY · Finance controls in the web console

## Done

Rami (CX-4), P1, branch `codex/P04-OPSMONEY`, reservation `opsmoney15-01a25dc5` epoch 1, binding `bb99c7f0af225e85a1dde3c3cb13ddb0834a7485`. Requested gpt-6.3-astra with xhigh reasoning. Runtime confirmation unavailable.

Epoch 2 correction under `opsexp15-01a25dc5`, binding `136e5b53c453c5b2282d2fe974b2c717a7f29470`. Independent QA found that expiry of a Support grant could leave a private staff statement on screen while a Finance grant remained active. The console now uses the active market and global grants to determine when to close the prior view, even when the visible panels stay the same. Reopening fetches the current audience's record. Pending Finance checks also compare the clock to the original grant deadline before dispatching or displaying a result.

Epoch 3 correction under `opsread15-01a25dc5`, binding `95d6ae485e40a0844c6cb1cc71700480a8f52b4d`. Independent QA also identified responses that arrived after expiry while the browser delayed the timer. Each staff queue, case detail, credit and payout read now checks the session, market and original grant deadline as the response renders. An expired view clears without showing the returned evidence. Buyer and maker order views retain their separate access flow.

Epoch 4 integration under `trioops-01a25dc5`, binding `ae7071d42e04c426d7951b6e09927cfece9ffb1b`. After #196 merged, `git merge --no-edit origin/main` brought `bb5bb67d8d80a999a541e225cb8e302acc882242` into the reviewed local revision `db0599eda7d43ecaf46701ef31149017fcdd31af`. The merge completed without conflicts at `914de8980f061ad2dc35e0716686092d7919ef11`. The web app is unchanged from the reviewed stage and now uses the integrated contracts directly.

- Added English and Arabic Finance controls for a current FIN grant covering the selected USD market. Private panels clear on scope changes and grant expiry. Fixture mode does not offer these actions.
- A Finance operator reviews one missing-item maker debit awaiting execution, confirms independence and supplies a reason. The receipt records a refund obligation still awaiting verification. The form excludes visible participants and party views.
- A separate Finance lookup reviews an existing buyer election, its order, reservation, credit amount, card portion and any restoration. The only credit write applies that exact reservation. A changed reservation needs new review.
- Both commands reread before sending, suppress double submission and check receipts. Ambiguous results trigger a read. A retry needs an unchanged actionable record and explicit operator action with the original key and payload. The tab retains a scoped key and SHA-256 digest for unresolved operations, excluding plain-text reasons and evidence.
- Payout review is read-only by market and maker. It covers eligibility, available amount, schedule, holds, adjustments, batch and attempt history, provider and balance-return references. Bank arrival remains unconfirmed. No payout scheduling, start, cycle or hold commands were added.

## Tests run (commands and results)

Epoch 4 uses one isolated archive from the merge commit. All web code, contracts and local libraries come from the same revision. Reproduce in PowerShell with Node v24.22.1 and the installed dependencies.

```powershell
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:TEMP ('ocp-opsmoney-' + [guid]::NewGuid())
$merge = '914de8980f061ad2dc35e0716686092d7919ef11'
$base = 'db0599eda7d43ecaf46701ef31149017fcdd31af'
$client = 'b59476272f01e2b32d4939d20d9887f854afdcdc'
git diff --exit-code $base $merge -- apps/web packages/domain packages/i18n package.json package-lock.json tsconfig.base.json
git diff --exit-code $client $merge -- packages/contracts
git rev-parse "${merge}:apps/web" "${merge}:packages/contracts"
$env:PATH = "$env:USERPROFILE/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin;$env:PATH"
$env:NODE_OPTIONS = '--max-old-space-size=1024'
$env:NEXT_TELEMETRY_DISABLED = '1'
if(Test-Path $root){throw 'archive exists'}
New-Item -ItemType Directory -Path $root|Out-Null
git archive -o "$root/source.tar" $merge -- apps/web packages/contracts packages/domain packages/i18n package.json tsconfig.base.json
if($LASTEXITCODE){throw 'archive'}
tar -xf "$root/source.tar" -C $root
if($LASTEXITCODE){throw 'unpack'}
New-Item -ItemType Junction -Path "$root/node_modules" -Target (Get-Item -LiteralPath node_modules).Target | Out-Null
$mods=Join-Path $root 'apps/web/node_modules/@sah'
New-Item -ItemType Directory -Path $mods | Out-Null
foreach ($p in 'domain','i18n','contracts'){New-Item -ItemType Junction -Path "$mods/$p" -Target "$root/packages/$p" | Out-Null}
New-Item -ItemType Junction -Path "$root/packages/node_modules" -Target "$root/apps/web/node_modules" | Out-Null
Set-Location "$root/apps/web"
node ../../node_modules/vitest/vitest.mjs run --no-cache --maxWorkers=1 src/components/finance-money src/components/OpsConsole.test.tsx src/components/resolution/resolution.test.tsx
```

Both Git comparisons exited 0. The matching tree IDs are `87e3524a9c5ecba9075a70e9137273fa3667dab3` for the web app and `9d4865af15c0842d0199b2a05d308d0c0e7a160b` for contracts.

The merged Finance, OpsConsole and resolution tests passed 89/89 across 3 files in 44.01 s. Node resolved all three local libraries inside the single archive. With only 952 MiB free before the run, the coordinator authorized reuse of Epoch 3's successful TypeScript check on the identical web, contract, domain, i18n, package, lockfile and TypeScript inputs. Epoch 4 did not rerun TypeScript or the full web suite.

Earlier test-first work used disposable archives of the web source and the pending #196 contracts. Epoch 1 began from `0265bc156fce75079fe67326ef0e330361ff35a1`. The earlier focused command was `node ../../node_modules/vitest/vitest.mjs run --no-cache --maxWorkers=1 src/components/finance-money`. The full web command was `node ../../node_modules/vitest/vitest.mjs run --no-cache --maxWorkers=1`.
The typecheck command was `node ../../node_modules/typescript/bin/tsc --noEmit --incremental false -p tsconfig.json`.

- First focused run failed as expected before implementation, 10 failed and 2 passed. Initial implementation passed 12/12.
- Added four checks. The focused run had 2 failed and 14 passed. Reopening could bind a new case reason to an old key and a restored credit could appear applied. Added the digest check and required review on restoration.
- Epoch 1 focused run passed 16/16 in 5.65 s. Full web run passed 297/297 across 22 files in 67.99 s. Typecheck exited 0 without diagnostics.

For the expiry correction, repeated the archive procedure from local commit `038402a60d6e6183d3446643d34beeb261978bb4` with the same #196 overlay. Copied QA's unmodified `opsqa15.test.tsx` into the disposable Finance test directory only (SHA-256 `59cd7fc2692dad1874203ae067568739baf6dc23a93bdb68584c3bd66437cd9c`).

- `node ../../node_modules/vitest/vitest.mjs run --no-cache --maxWorkers=1 src/components/finance-money/opsqa15.test.tsx -t "opsqa15 must"` reproduced the retained statement twice, returning `[true,true]` where QA expected `[false,false]`.
- Added five repository regressions before the correction. `node ../../node_modules/vitest/vitest.mjs run --no-cache --maxWorkers=1 src/components/finance-money/finance.test.tsx` reported 5 failed and 16 passed. Coverage includes market Support, global Lead, market Owner, a late global Support response and a preflight check spanning expiry with a delayed timer.
- After the correction, the focused command above passed 27/27 in 10.37 s, including all six QA probes. Moved the temporary probe outside the archive's web source before typecheck and the full suite.
- The typecheck above exited 0 without diagnostics. The full web suite passed 302/302 across 22 files in 65.86 s.

For delayed responses, repeated the archive procedure from `1f38f8ad98af1438552818c6b5efc4ee399fdb39` with the same #196 overlay and two independent probes in the disposable Finance test directory. The additional unmodified `fincheck15.test.tsx` had SHA-256 `696b5b0a1a8aeec39d15464acf2d498969ada468d6464489c1e346029d7f2dec`.

- `node ../../node_modules/vitest/vitest.mjs run --no-cache --maxWorkers=1 src/components/finance-money/fincheck15.test.tsx` initially reproduced 3 failures and 3 passes. The staff statement, credit reservation and payout evidence were visible after the deadline.
- The repository Finance test command above reproduced five failures and 21 passes before the fix. The added tests cover the queue, staff and Finance case projections, credit and payout with the clock advanced independently of the timer.
- After the fix the focused directory command passed 38/38 in 12.53 s, including all twelve independent probes. Moved both temporary probes outside the web source before typecheck and the full suite.
- The typecheck above exited 0 without diagnostics. The full web suite passed 307/307 across 22 files in 61.28 s.

## Contract

Consumes #196 through `@sah/contracts`. Both POSTs use caller-generated idempotency keys. Synthetic examples below use placeholder UUIDs and selected response fields from `fixtureCaseExecution`, `fixtureMixedCredit` and `fixturePayoutDesk`.

| Request | Example response |
| --- | --- |
| `GET /v1/cases/:caseId` | `{"caseId":"<case>","version":3,"status":"awaiting_execution","pendingMinor":1060}` |
| `POST /v1/cases/:caseId/actions` with `{"type":"execute","expectedVersion":3,"reason":"Verified the packing record"}` | `{"caseId":"<case>","version":4,"status":"verifying","late":false}` |
| `GET /v1/orders/:orderId/credit?marketId=<market>&currency=USD` | `{"orderId":"<order>","marketId":"<market>","currency":"USD","reservation":{"reservationId":"<reservation>","amountMinor":500,"cashDueMinor":1620,"status":"reserved","restoredMinor":0}}` |
| `POST /v1/ops/orders/:orderId/credit/apply` with `{"marketId":"<market>","currency":"USD","reservationId":"<reservation>"}` | `{"id":"<application>","reservationId":"<reservation>","kind":"apply","amountMinor":500,"cashDueMinor":1620}` |
| `GET /v1/ops/markets/:marketId/makers/:makerId/payouts` | `{"marketId":"<market>","makerId":"<maker>","currency":"USD","availableMinor":0,"scheduleReason":"below_minimum"}` |

## Requests to other lanes

Atlas should obtain independent QA on the final head and current base and route for rule 6 sign-off before merge. Exercise actor separation, lost replies and both languages with synthetic data during integrated testing.

## Known gaps

The API remains authoritative for current grants, party identity, participation and execution availability. Finance-only readers can lose case access after execution. A denied reread hides the case and calls for verification without inferring success. Same-tab retry protection relies on session storage and Web Crypto. If unavailable, the form stops before dispatch. Server idempotency and state checks still apply across tabs and devices.

Tests used synthetic clients in the web test environment. No browser, hosted CI, integrated server, database, provider, bank, deployment or acceptance evidence is claimed. No execution mode, role or configuration changed.

## Next ticket can start

Yes for independent review of the merged candidate. The #196 contract dependency is satisfied. This work authorizes no activation or payout runs.
