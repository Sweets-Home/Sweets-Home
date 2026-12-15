# P04-RCLIENT · Guarded refunds, payout statements and mixed credit

## Done

Rami, CX-4. Contracts-only implementation on `a22affde26dded98e7accd0b74a57489d31f1700`. Updated the changelog, typed authenticated client, strict projections, fixtures and regression tests. No UI changes, grants, worker registration, provider changes or activation.

- Guarded execution uses the current case version and reason. It keeps the maker debit linked to a single obligation, checks the execution role, antecedent acceptance, release or upheld review and disclosed actor independence, and verifies the pending amount against settlement. Finance can read guarded `awaiting_execution` responses. Parties never receive staff actor identities. A 503 from a server without the dispatch guard remains a typed error.
- Maker and Finance payout reads bind the returned market and maker to an explicit target. Batch items, totals, offsets, attempt replacement, returned balance evidence, review status and available proceeds are checked together. Return references and the safeguard list are restricted to Finance statements. Bank arrival fields remain null on these synthetic routes.
- Mixed refunds preserve both customer and Finance splits. Credit requests validate the USD market scope, buyer election, reservation identity, restoration and conserved balance. All new commands require the existing caller-supplied idempotency key. Authentication, authority and whether an action may execute remain server decisions.

## Tests run (commands and results)

PowerShell commands from repository root. No package installs, shared dependency writes, real personal data or external provider traffic.

```powershell
Push-Location packages/contracts; try { node ../../node_modules/vitest/vitest.mjs run test/remedy-client.test.ts test/payout-client.test.ts; $code=$LASTEXITCODE } finally { Pop-Location }; exit $code
```

Initial red reproduced the missing execution and payout contracts and the discarded refund split. The first green was followed by a new red for contradictory response histories, party self-execution and a positive missing-item adjustment.

```text
Test Files  2 failed (2)
Tests  9 failed (9)
Start at  03:23:03

Test Files  2 passed (2)
Tests  9 passed (9)
Start at  03:26:17

Test Files  2 failed (2)
Tests  3 failed | 7 passed (10)
Start at  03:34:43

Test Files  2 passed (2)
Tests  10 passed (10)
Start at  03:34:59
Duration  1.55s (transform 1.15s, setup 0ms, import 1.91s, tests 351ms, environment 0ms)
```

```powershell
Push-Location packages/contracts; try { node ../../node_modules/vitest/vitest.mjs run test/mixed-credit-client.test.ts; $code=$LASTEXITCODE } finally { Pop-Location }; exit $code
```

```text
TypeError: fixtureMixedCredit is not a function
Test Files  1 failed (1)
Tests  4 failed (4)

Test Files  1 passed (1)
Tests  4 passed (4)
Start at  03:29:34
Duration  2.54s (transform 1.11s, setup 0ms, import 1.94s, tests 99ms, environment 0ms)
```

```powershell
node node_modules/typescript/bin/tsc -p packages/contracts/tsconfig.json
```

Exit 0, no diagnostics.

```powershell
Push-Location packages/contracts; try { node ../../node_modules/vitest/vitest.mjs run; $code=$LASTEXITCODE } finally { Pop-Location }; exit $code
```

```text
Test Files  17 passed (17)
Tests  250 passed (250)
Start at  03:35:10
Duration  3.56s (transform 4.85s, setup 0ms, import 15.27s, tests 5.14s, environment 0ms)
```

### Consumer compatibility

Disposable `git archive` checkouts used the local contracts and existing dependencies. Ran `node node_modules/typescript/bin/tsc --noEmit --incremental false -p apps/web/tsconfig.json` and the equivalent `apps/mobile/tsconfig.json` command there.

| Candidate | Result before a prospective label | Result with only a prospective label |
| --- | --- | --- |
| Web #189 `7a523d1a640214930057fe5961f612dc6e57c627` | Exit 0. The fallback would show “Unavailable” on execution. | Exit 0 |
| Mobile #190 `d17321c79c8684aaf134f0fdd253e0a315fdff38` | Exit 2, `apps/mobile/src/support/CaseRecord.tsx(28,45): error TS7053`. The event dictionary lacks `execute`. | Exit 0 |

These tests changed only disposable archives. Both label changes remain separate integration dependencies.

### Candidate API responses

Each candidate ran in a fresh, isolated loopback PostGIS container with the existing fake test harness, `KEEP_TEST_DB=1` and the stock tests retained. Injected response checks only in temporary test copies. A first #193 archive lacked the relative `packages/contracts` link used in its disabled-guard test, resulting in 22 passed and 1 failed. Adding that link in a fresh archive resolved the harness issue.

```text
#193 P04-REMEDY 4feb2916828738ddd038c349f7eca6964f517538
Test Files  1 passed (1)
Tests  23 passed (23)
Start at  03:35:25
Duration  83.89s (transform 2.61s, setup 187ms, import 3.44s, tests 75.39s, environment 0ms)

#194 P04-DESK 4a314cb8e01d405c426a26cb3cef0eb113b8e902
Test Files  1 passed (1)
Tests  8 passed (8)
Start at  03:35:25
Duration  35.30s (transform 2.79s, setup 173ms, import 3.62s, tests 26.62s, environment 0ms)

P04-CREDITAPI e569df1795543865b31e78d0316261ebd1f7ac7c
Test Files  1 passed (1)
Tests  7 passed (7)
Start at  03:32:50
Duration  59.84s (transform 2.04s, setup 148ms, import 2.74s, tests 51.77s, environment 0ms)

P04-CREDITAPI 3e866c6a719665a8c50945faeaf417ff34890b00
Test Files  1 passed (1)
Tests  8 passed (8)
Start at  03:37:41
Duration  54.23s (transform 2.32s, setup 132ms, import 3.04s, tests 45.06s, environment 0ms)

#193 P04-REMEDY split and credit-only settlement ecdc88d40c167591cfdb24a4833d3f19e6b1e69e
Test Files  1 passed (1)
Tests  8 passed (8)
Start at  03:38:19
Duration  69.44s (transform 3.51s, setup 232ms, import 4.81s, tests 58.89s, environment 0ms)
```

Reproduction uses the commands below. In separate PowerShell processes set one candidate line, then run the common block. The per-candidate archive commands are combined here to avoid duplicating the same setup. Set `$preview` to `$false` or `$true` for the respective consumer checks.

```powershell
$ref='4feb291'; $app='api'; $suite='case-execution/execution.test.ts'
$ref='4a314cb'; $app='api'; $suite='desk/desk.test.ts'
$ref='e569df1'; $app='api'; $suite='credit-api/routes.test.ts'
$ref='3e866c6'; $app='api'; $suite='credit-api/routes.test.ts'
$ref='ecdc88d'; $app='api'; $suite='case-execution/mixed.test.ts'
$ref='7a523d1'; $app='web'; $preview=$false
$ref='d17321c'; $app='mobile'; $preview=$false
```

<details>
<summary>Archive, test injection and run commands</summary>

```powershell
$ErrorActionPreference='Stop'
$base=(Get-Location).Path
$archive=Join-Path $env:TEMP ('ocp-rclient15-'+[guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $archive | Out-Null
$gitTar=Join-Path $archive source.tar
git archive --format=tar --output=$gitTar $ref "apps/$app" packages/domain packages/i18n tsconfig.base.json package.json
if ($LASTEXITCODE) { throw 'archive failed' }
tar -xf $gitTar -C $archive
if ($LASTEXITCODE) { throw 'extract failed' }
New-Item -ItemType Junction -Path (Join-Path $archive node_modules) -Target (Resolve-Path node_modules).Path | Out-Null
$modules=Join-Path $archive "apps/$app/node_modules/@sah"
New-Item -ItemType Directory -Path $modules -Force | Out-Null
foreach ($p in 'domain','i18n','contracts') {
  $source=if ($p -eq 'contracts') {$base} else {$archive}
  New-Item -ItemType Junction -Path (Join-Path $modules $p) -Target (Join-Path $source "packages/$p") | Out-Null
}
New-Item -ItemType Junction -Path (Join-Path $archive packages/contracts) -Target (Join-Path $base packages/contracts) | Out-Null
if ($app -ne 'api') {
  if ($preview) {
    if ($app -eq 'mobile') {
      $file=Join-Path $archive 'apps/mobile/src/support/labels.ts'
      $label="execute: text('Refund obligation recorded', 'تم تسجيل التزام الاسترداد'), finance_review:"
    } else {
      $file=Join-Path $archive 'apps/web/src/components/resolution/copy.ts'
      $label="execute: ['Refund obligation recorded', 'تم تسجيل التزام الاسترداد'], finance_review:"
    }
    $before=Get-Content -LiteralPath $file -Raw
    $after=$before.Replace('finance_review:', $label)
    if ($before -eq $after) { throw 'label missing' }
    Set-Content -LiteralPath $file -Value $after
  }
  Push-Location $archive
  try { node node_modules/typescript/bin/tsc --noEmit --incremental false -p "apps/$app/tsconfig.json"; $code=$LASTEXITCODE } finally { Pop-Location }
  exit $code
}
$probe=Join-Path $archive "apps/api/test/payments/$suite"
$extra=@'
import * as currentContracts from '@sah/contracts';
import { afterAll as reportCoverage } from 'vitest';
const checks = new Map<string, number>();
const failures: string[] = [];
reportCoverage(() => {
  console.log('Wire coverage', Object.fromEntries(checks));
  expect(failures).toEqual([]);
  expect(checks.size).toBeGreaterThan(0);
});
async function api(...args: Parameters<typeof wire>) {
  const result = await wire(...args);
  const [, actor, method, path] = args;
  if (result.status >= 300) return result;
  const data = result.body;
  const check = (name: string, schema: { safeParse: (o: any) => any }) => {
    checks.set(name, 1 + (checks.get(name) ?? 0));
    const parsed = schema.safeParse(data);
    if (!parsed.success) failures.push(name + ': ' + JSON.stringify(parsed.error.issues).slice(0, 320) + ' => ' + JSON.stringify(data).slice(0, 1800));
  };
  const c = currentContracts;
  if (path.startsWith('/v1/credit/balance?')) check('balance', c.CreditBalance);
  else if (path.includes('/credit?')) check('order', c.OrderCredit);
  else if (path.includes('/credit/')) check('credit write', c.CreditReceipt);
  else if (path.endsWith('/money-trail')) check('Finance refund', c.MoneyTrail);
  else if (path.endsWith('/payouts')) {
    if (path.startsWith('/v1/maker/')) check('MakerPayouts', c.MakerPayouts);
    else check('FinancePayouts', c.FinancePayouts);
  } else if (path.endsWith('/cycles')) check('cycle', c.PayoutCycleReceipt);
  else if (path.includes('/safeguards')) {
    if (method === 'GET') check('review', c.PayoutHold);
    else if (path.endsWith('/release')) check('release', c.PayoutReleaseReceipt);
    else check('hold', c.PayoutHoldReceipt);
  } else if (path.includes('/cases')) {
    if (method === 'POST') check('action', c.CaseReceipt);
    else if ('cases' in data) check('list', c.CaseList);
    else if ('actorId' in data.events[0]) check('staff', c.CaseDetails.staff);
    else if (actor === P.buyer1) check('customer', c.CaseDetails.customer);
    else if (actor === P.makerA) check('maker', c.CaseDetails.maker);
    else check('finance', c.CaseDetails.finance);
  }
  if (method === 'POST' && path.includes('/cases/') && path.endsWith('/actions') &&
    ['awaiting_execution','verifying'].includes(data.status)) {
    for (const person of [P.support,P.buyer2,P.makerA,P.buyer1]) {
      const view = await wire(args[0], person, 'GET', path.replace('/actions',''));
      if (view.status !== 200) continue;
      const audience = 'actorId' in view.body.events[0] ? 'staff' : person === P.buyer1 ? 'customer' : person === P.makerA ? 'maker' : 'finance';
      const parsed = c.CaseDetails[audience].safeParse(view.body);
      checks.set(audience, 1 + (checks.get(audience) ?? 0));
      if (!parsed.success) failures.push(audience + ': ' + JSON.stringify(parsed.error.issues).slice(0, 240) + ' => ' + JSON.stringify(view.body).slice(0, 1800));
    }
  }
  if (import.meta.url.includes('/case-execution/mixed.test.ts') && method === 'GET' && path.startsWith('/v1/cases/') && data.orderId) {
    for (const [person, url, schema] of [[P.buyer1, '/v1/orders/' + data.orderId, c.Order],
      [P.founderA, '/v1/ops/orders/' + data.orderId + '/money-trail', c.MoneyTrail]] as const) {
      const view = await wire(args[0], person, 'GET', url);
      expect(view.status).toBe(200);
      expect(schema.safeParse(view.body).success).toBe(true);
    }
  }
  return result;
}
'@
$testCode=(Get-Content -Raw -LiteralPath $probe).Replace('import { api,','import { api as wire,').Replace('import { accept, api,','import { accept, api as wire,')
if (!$testCode.Contains('api as wire')) { throw 'missing sandbox driver' }
Set-Content -LiteralPath $probe -Value ($testCode + [Environment]::NewLine + $extra)
$test=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-','ocp-rclient15-').Replace('test/approvals.test.ts test/remedies.test.ts',"--no-cache test/payments/$suite")
Write-Output $archive
Push-Location $archive
try { & ([scriptblock]::Create($test)); $code=$LASTEXITCODE } finally { Pop-Location }
exit $code
```

</details>

### PR #196 review 6347363144 · epoch 2

Corrections on `d05e547fad49665ac269c4cf00945c38bb1c541d` retain QA's four contract scenarios in `packages/contracts/test/contractqa15.test.ts` and extend them with maker deadlines, additional evidence, vote replacement, reversal, linked safeguards, current previews and sealed history. The old positive release fixture reused the maker acceptance timestamp before the deadline. The positive test now sets release exactly at the deadline and the regression rejects the original early release. No existing assertion was removed.

- Maker acceptance or objection must precede the deadline. Finance release must meet or follow it. The latest relevant challenge needs a completed uphold before execution. An earlier uphold cannot dispose of a newer appeal. Staff projections require distinct disclosed joint votes, with replacements counted once. Later challenges to an existing obligation retain its original execution history.
- `ops.moneyTrail` uses the authenticated read helper and rejects a different order with `response_identity_mismatch`, including legacy opaque IDs.
- A linked active Finance safeguard can remain on a zero reversed line pending independent release. The preview requires zero available and `finance_review` for an unsupported debit on a separate reversed sale. The available sale also directs the viewer to Finance review. Closed batches retain exact item, adjustment, reference and net checks.

Run each command separately from the checkout root.

```powershell
Push-Location packages/contracts; try { node ../../node_modules/vitest/vitest.mjs run test/contractqa15.test.ts test/remedy-client.test.ts test/payout-client.test.ts; $code=$LASTEXITCODE } finally { Pop-Location }; exit $code
Push-Location packages/contracts; try { node ../../node_modules/vitest/vitest.mjs run; $code=$LASTEXITCODE } finally { Pop-Location }; exit $code
node node_modules/typescript/bin/tsc -p packages/contracts/tsconfig.json
```

```text
Focused red before implementation
Test Files  1 failed | 2 passed (3)
Tests  8 failed | 10 passed (18)
Focused additional red for changing a completed joint reversal without a new challenge
Test Files  1 failed | 2 passed (3)
Tests  1 failed | 17 passed (18)
Focused green
Test Files  3 passed (3)
Tests  18 passed (18)
Duration  1.23s (transform 1.31s, setup 0ms, import 2.31s, tests 363ms, environment 0ms)
Full contracts
Test Files  18 passed (18)
Tests  258 passed (258)
Duration  3.79s (transform 6.14s, setup 0ms, import 17.92s, tests 4.05s, environment 5ms)
tsc exit 0, no diagnostics
```

For the red desk reproduction I ran the original two QA probes on #194 `4a314cb`. For the green desk run I used #194 `1f6b45cf6a8982b6df227d169b9ba9ab50f550fd`, the API files from #188 `40f81d5` and the two staged candidate desk files from the desk owner. Both use the common API archive block above through the line that assigns `$probe`, omitting the non-API branch. Use these exact inputs and tails in separate sessions.

```powershell
$app='api'
$ref='4a314cb'
$suite='desk/desk.test.ts'
# Run the common archive setup through $probe, then
$extra=Get-Content -LiteralPath "$env:TEMP/ocp-contractqa15-01a25dc5/desk/probe.txt" -Raw
Add-Content -LiteralPath $probe -Value ([Environment]::NewLine + $extra)
$test=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-','ocp-rclient15-').Replace('test/approvals.test.ts test/remedies.test.ts',"--no-cache test/payments/$suite -t contractqa15")
Write-Output $archive
Push-Location $archive
try { & ([scriptblock]::Create($test)); $code=$LASTEXITCODE } finally { Pop-Location }
exit $code
```

```text
10 tests | 2 failed | 8 skipped
QA15 {"status":200,"line":"reversed","reviewAt":"2026-12-16T10:00:00.000Z","active":true,"finance":false,"noHolds":true,"maker":true}
QA15 {"available":1589,"adjustments":[-91],"financePreview":false,"makerPreview":false,"history":true,"historyFin":true}
```

```powershell
$app='api'
$ref='1f6b45c'
$suite='desk/desk.test.ts'
# Run the common archive setup through $probe, then
$bridgeTar=Join-Path $archive bridge.tar
$overlay=git diff --name-only a22affd...40f81d5 -- apps/api
git archive --format=tar --output=$bridgeTar 40f81d5 -- $overlay
if ($LASTEXITCODE) { throw 'bridge archive failed' }
tar -xf $bridgeTar -C $archive
if ($LASTEXITCODE) { throw 'bridge extract failed' }
$desk='apps/api/src/modules/ledger/desk'
foreach($file in 'actions.ts','statement.ts'){
  $source=Join-Path "$env:TEMP/ocp-deskfix15-01a25dc5" "$desk/$file"
  Get-FileHash -LiteralPath $source | ForEach-Object { $_.Hash }
  Copy-Item -LiteralPath $source -Destination (Join-Path $archive "$desk/$file")
}
$extra=Get-Content -LiteralPath 'packages/contracts/test/contractqa15-desk.probe.txt' -Raw
Add-Content -LiteralPath $probe -Value ([Environment]::NewLine + $extra)
$test=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-','ocp-rclient15-').Replace('test/approvals.test.ts test/remedies.test.ts',"--no-cache test/payments/$suite")
Write-Output $archive
Push-Location $archive
try { & ([scriptblock]::Create($test)); $code=$LASTEXITCODE } finally { Pop-Location }
exit $code
```

```text
FF8A74F838C5ADACFE19FD6A6F2D9FF4C0408312E63C6711A8C7FC2F749609C7
A2CA9935910866C9C9CFBEB835ABACCFDCD0C802E8FDC6C34865C03E065CDB45
Test Files  1 passed (1)
Tests  10 passed (10)
Duration  40.82s (transform 3.29s, setup 174ms, import 4.24s, tests 31.04s, environment 0ms)
```

All eight stock tests and both additional probes ran in the green suite. The retained desk probe checks the authorized independent release after cancellation. It checks zero available for the corrected account-aware preview with a 1680 sale and a separate −91 adjustment. It also uses the separate standalone allocation fixture to reconstruct an older sealed batch at 1589 and validates that historical net for both audiences. The 1589 preview from the old desk remains invalid.

The #193 candidate used the full common API archive block above, once per input. Only temporary test files in the isolated archives received the HTTP response checks.

```powershell
$ref='ecdc88d'; $app='api'; $suite='case-execution/execution.test.ts'
$ref='ecdc88d'; $app='api'; $suite='case-execution/mixed.test.ts'
```

```text
execution.test.ts
Test Files  1 passed (1)
Tests  23 passed (23)
Duration  78.89s (transform 2.46s, setup 145ms, import 3.17s, tests 69.40s, environment 0ms)
mixed.test.ts
Test Files  1 passed (1)
Tests  8 passed (8)
Duration  47.47s (transform 2.51s, setup 140ms, import 3.27s, tests 37.96s, environment 0ms)
```

### PR #196 review 6347660197 · epoch 3

On `5f01d945b8fcdcbbc14cc908a8ff6ecd473af8d3` the customer, maker and Finance schemas treated two anonymous uphold events as final even if one founder was revising a vote. They now check that the final vote is an uphold with at least one earlier uphold in the same review after the latest evidence reset. An independent review still permits only a single uphold. Staff keep the distinct founder checks against the current vote per disclosed actor. The server still owns signer identity and eligibility. No additional fields are disclosed.

The retained QA HTTP regression in `packages/contracts/test/rcheck15-case.probe.txt` exercises a first appeal followed by joint reconsideration. Founder A votes uphold, reverse, uphold. Founder B then upholds. The isolated API returns HTTP 200 and version 10 for all four readers. The contract suite also covers a split vote resolved by replacement, fresh evidence before completion, statements after completion, a final reversal, insufficient votes and the existing negative cases.

```powershell
Push-Location packages/contracts; try { node ../../node_modules/vitest/vitest.mjs run test/contractqa15.test.ts test/remedy-client.test.ts test/payout-client.test.ts; $code=$LASTEXITCODE } finally { Pop-Location }; exit $code
Push-Location packages/contracts; try { node ../../node_modules/vitest/vitest.mjs run; $code=$LASTEXITCODE } finally { Pop-Location }; exit $code
node node_modules/typescript/bin/tsc -p packages/contracts/tsconfig.json
```

```text
Focused red on customer, maker and Finance projections
Test Files  1 failed | 2 passed (3)
Tests  3 failed | 18 passed (21)
Duration  1.01s (transform 1.05s, setup 0ms, import 1.85s, tests 343ms, environment 0ms)
Focused green
Test Files  3 passed (3)
Tests  21 passed (21)
Duration  1.04s (transform 1.13s, setup 0ms, import 1.93s, tests 373ms, environment 1ms)
Full contracts
Test Files  18 passed (18)
Tests  261 passed (261)
Duration  2.72s (transform 5.12s, setup 0ms, import 12.79s, tests 2.70s, environment 4ms)
tsc exit 0, no diagnostics
```

For #193 `ecdc88d40c167591cfdb24a4833d3f19e6b1e69e` both runs used the common archive setup above through assignment of `$probe` with the following arguments. In each temporary archive I inserted the QA test before the first execution test. The copied repository probe matched the original SHA-256 `3FF93188108E4E0837AD269FC2B0DC3A49D5374CBCD9738F9DEB8B869C025067` before any checkout line-ending conversion. To replay outside the original QA workspace, read the retained probe instead.

```powershell
$app='api'
$ref='ecdc88d'
$suite='case-execution/execution.test.ts'
# Run the common archive setup through $probe, then
$extra=Get-Content -LiteralPath "$env:TEMP/ocp-rcheck15-01a25dc5/cases/rcheck15.txt" -Raw
$code=Get-Content -LiteralPath $probe -Raw
$first=$code.IndexOf("  it(")
if ($first -lt 0) { throw 'first test missing' }
Set-Content -LiteralPath $probe -Value $code.Insert($first, $extra + [Environment]::NewLine)
```

The focused red run used this tail. The green run resumed the full common archive script from the `$extra` here-string through its end, including HTTP response instrumentation and all original tests. Both runs used the fake provider and isolated loopback PostGIS with `KEEP_TEST_DB=1`.

```powershell
$test=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-','ocp-rclient15-').Replace('test/approvals.test.ts test/remedies.test.ts',"--no-cache test/payments/$suite -t rcheck15 --reporter=verbose")
Write-Output $archive
Push-Location $archive
try { & ([scriptblock]::Create($test)); $code=$LASTEXITCODE } finally { Pop-Location }
exit $code
```

```text
rcheck15 customer 200 awaiting_execution [ 'uphold', 'reverse', 'uphold', 'uphold' ] false
rcheck15 maker 200 awaiting_execution [ 'uphold', 'reverse', 'uphold', 'uphold' ] false
rcheck15 staff 200 awaiting_execution [ 'uphold', 'reverse', 'uphold', 'uphold' ] true
rcheck15 finance 200 awaiting_execution [ 'uphold', 'reverse', 'uphold', 'uphold' ] false
Test Files  1 failed (1)
Tests  1 failed | 23 skipped (24)
Duration  9.46s (transform 2.20s, setup 136ms, import 2.45s, tests 4.26s, environment 0ms)

Full instrumented suite with the original QA probe and its four required true results
Test Files  1 passed (1)
Tests  24 passed (24)
Duration  60.14s (transform 2.50s, setup 99ms, import 3.27s, tests 54.44s, environment 0ms)
```

## Contract

See `fixtureCaseExecution()`, `fixturePayoutDesk()`, and `fixtureMixedCredit()` in `packages/contracts/src/plan04-fixtures.ts` for complete synthetic requests, receipts and role-specific examples. Each write receives `{ idempotencyKey }` separately. No automatic key replacement occurs.

| Client | API | Request and result |
| --- | --- | --- |
| `caseAction` | POST `/v1/cases/:caseId/actions` | `{"type":"execute","expectedVersion":3,"reason":"Verified the packing record"}` returns a matching case receipt at version 4 with status `verifying`. |
| `caseDetails` | GET `/v1/cases/:caseId` | Use the expected local audience. An executed maker debit carries `owedRemedyId` and `settlement`. Settled pending is zero. |
| `makerPayouts(target)` | GET `/v1/maker/payouts` | The local target is `{ makerId, marketId }`. Neither identifier is sent to this self route. |
| `ops.payouts(target)` | GET `/v1/ops/markets/:marketId/makers/:makerId/payouts` | Finance statement. Paths below use this base. |
| `ops.setPayoutCycle` | POST `/cycles` | Explicit versioned plan and schedule returns `{ actionId, version }`. |
| `ops.holdPayout` | POST `/safeguards` | Payable ID, imminent risk, evidence ID, reason and review time return identical action and hold IDs. |
| `ops.payoutSafeguard` | GET `/safeguards/:holdId` | An eligible independent founder sees the matching private hold record. |
| `ops.releasePayout` | POST `/safeguards/:holdId/release` | `{ reason }` returns the original hold ID and a distinct action ID. |
| `creditBalance` | GET `/v1/credit/balance?marketId=…&currency=USD` | Buyer balance. Issued equals available plus spent plus held. |
| `orderCredit` | GET `/v1/orders/:orderId/credit?marketId=…&currency=USD` | Order identity, market, currency and reservation or null. |
| `reserveCredit` | POST `/v1/orders/:orderId/credit/reserve` | `{ marketId, currency: 'USD', tender: 'mixed', amountMinor: 500 }` returns `kind: 'reserve'`, identical movement and reservation IDs and the 1620 card remainder for a 2120 order. |
| `releaseCredit`, `ops.applyCredit` | POST `/v1/orders/:orderId/credit/release`, POST `/v1/ops/orders/:orderId/credit/apply` | `{ marketId, currency: 'USD', reservationId }` returns the expected kind, the same reservation, a distinct movement ID, amount and cash due. |

In buyer order refunds the gross amount equals `cardMinor + creditMinor`. In a Finance money trail the gross obligation equals processor `amountMinor + creditMinor`. A credit-only refund has zero processor amount and no processor reference. Card-only responses retain their prior shape.

## Requests to other lanes

- **Hold integration** until #189 and #190 and both follow-up UI labels land. The mobile `event` map in `apps/mobile/src/support/labels.ts` and web `apps/web/src/components/resolution/copy.ts` need `execute`. Both disposable consumer checks used “Refund obligation recorded” and “تم تسجيل التزام الاسترداد”. CL-1 and CX-4 should verify those labels in the actual apps and confirm the updated clients compile.
- **Hold integration** on #188 and #194 until the account-aware preview is integrated and rechecked on the reviewed heads. The staged overlay demonstrates compatibility only for the two recorded desk file hashes.
- Atlas to arrange independent exact-head/current-base QA, required CI and named rule 6 review for exposed financial commands. Coordinate server availability and worker guard integration before any UI activation.

## Known gaps

These checks cover the listed synthetic API revisions and contract fixtures. The #194 account-aware correction and subsequent #193 integration require validation on their final heads. No real payment, live bank arrival, grant, installed-device run or F04 acceptance was performed. The local client validates echoed values. A receipt that omits a market, person, grant or order cannot independently establish it. The server owns that binding and authorization.

Party and Finance projections omit founder identities. The client checks the disclosed vote count and outcome there. The server remains responsible for distinct eligible signers and determining when an undisclosed actor replaces a vote.

## Next ticket can start

Yes for both UI labels and independent review. No for integration until both application dependencies, account-aware payout preview and required review gates are satisfied.
