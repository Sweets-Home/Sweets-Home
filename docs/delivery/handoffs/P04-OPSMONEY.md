# P04-OPSMONEY · Finance controls in the web console

## Done

Rami (CX-4), P1, branch `codex/P04-OPSMONEY`, reservation `opsmoney15-01a25dc5` epoch 1, binding `bb99c7f0af225e85a1dde3c3cb13ddb0834a7485`. Requested gpt-6.3-astra with xhigh reasoning. Runtime confirmation unavailable.

- Added English and Arabic Finance controls for a current FIN grant covering the selected USD market. Private panels clear on scope changes and grant expiry. Fixture mode does not offer these actions.
- A Finance operator reviews one missing-item maker debit awaiting execution, confirms independence and supplies a reason. The receipt records a refund obligation still awaiting verification. The form excludes visible participants and party views.
- A separate Finance lookup reviews an existing buyer election, its order, reservation, credit amount, card portion and any restoration. The only credit write applies that exact reservation. A changed reservation needs new review.
- Both commands reread before sending, suppress double submission and check receipts. Ambiguous results trigger a read. A retry needs an unchanged actionable record and explicit operator action with the original key and payload. The tab retains a scoped key and SHA-256 digest for unresolved operations, excluding plain-text reasons and evidence.
- Payout review is read-only by market and maker. It covers eligibility, available amount, schedule, holds, adjustments, batch and attempt history, provider and balance-return references. Bank arrival remains unconfirmed. No payout scheduling, start, cycle or hold commands were added.

## Tests run (commands and results)

PowerShell, Node v24.22.1. Used a disposable archive based on `0265bc156fce75079fe67326ef0e330361ff35a1` with only the contracts from #196 `b59476272f01e2b32d4939d20d9887f854afdcdc`. The checkout and shared dependencies retained their original packages. Reproduction from this ticket's checkout uses a fresh temporary directory and the existing installed dependencies.

```powershell
$ErrorActionPreference = 'Stop'
$root = Join-Path $env:TEMP ('ocp-opsmoney-' + [guid]::NewGuid())
$base = '0265bc156fce75079fe67326ef0e330361ff35a1'
$client = 'b59476272f01e2b32d4939d20d9887f854afdcdc'
$env:PATH = "$env:USERPROFILE/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin;$env:PATH"
$env:NODE_OPTIONS = '--max-old-space-size=1024'
$env:NEXT_TELEMETRY_DISABLED = '1'
if(Test-Path $root){throw 'archive exists'}
New-Item -ItemType Directory -Path $root|Out-Null
git archive -o "$root/source.tar" $base -- apps/web packages/domain packages/i18n package.json tsconfig.base.json
if($LASTEXITCODE){throw 'archive'}
tar -xf "$root/source.tar" -C $root
if($LASTEXITCODE){throw 'unpack'}
git archive -o "$root/contract.tar" $client -- packages/contracts
if($LASTEXITCODE){throw 'contract'}
tar -xf "$root/contract.tar" -C $root
if($LASTEXITCODE){throw 'unpack contract'}
New-Item -ItemType Junction -Path "$root/node_modules" -Target (Get-Item -LiteralPath node_modules).Target | Out-Null
$mods=Join-Path $root 'apps/web/node_modules/@sah'
New-Item -ItemType Directory -Path $mods | Out-Null
foreach ($p in 'domain','i18n','contracts'){New-Item -ItemType Junction -Path "$mods/$p" -Target "$root/packages/$p" | Out-Null}
New-Item -ItemType Junction -Path "$root/packages/node_modules" -Target "$root/apps/web/node_modules" | Out-Null
$folder='apps/web/src/components'
Copy-Item -LiteralPath "$folder/finance-money" -Destination "$root/$folder" -Recurse -Force
foreach($f in 'OpsConsole.tsx','resolution/CaseForms.tsx','resolution/Cases.tsx','resolution/copy.ts'){Copy-Item -LiteralPath "$folder/$f" -Destination "$root/$folder/$f" -Force}
Set-Location "$root/apps/web"
node ../../node_modules/vitest/vitest.mjs run --no-cache --maxWorkers=1 src/components/finance-money
node ../../node_modules/vitest/vitest.mjs run --no-cache --maxWorkers=1
node ../../node_modules/typescript/bin/tsc --noEmit --incremental false -p tsconfig.json
```

- First focused run failed as expected before implementation, 10 failed and 2 passed. Initial implementation passed 12/12.
- Added four checks. The focused run had 2 failed and 14 passed. Reopening could bind a new case reason to an old key and a restored credit could appear applied. Added the digest check and required review on restoration.
- Final focused run passed 16/16 in 5.65 s. Full web run passed 297/297 across 22 files in 67.99 s. Final typecheck exited 0 without diagnostics.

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

Atlas should keep this dependent on #196. Revalidate against the integrated contracts and current base, obtain independent QA on that pair and route for rule 6 sign-off before merge. Exercise actor separation, lost replies and both languages with synthetic data during integrated testing.

## Known gaps

The API remains authoritative for current grants, party identity, participation and execution availability. Finance-only readers can lose case access after execution. A denied reread hides the case and calls for verification without inferring success. Same-tab retry protection relies on session storage and Web Crypto. If unavailable, the form stops before dispatch. Server idempotency and state checks still apply across tabs and devices.

Tests used synthetic clients in the web test environment. No browser, hosted CI, integrated server, database, provider, bank, deployment or acceptance evidence is claimed. No execution mode, role or configuration changed.

## Next ticket can start

Yes for independent review of this candidate with #196. Integration and activation remain gated separately. This branch alone requires the pending contract exports.
