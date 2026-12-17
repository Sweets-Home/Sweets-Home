# P04-RUNWEB · Explicit sandbox payout runs

## Done

### Epoch 2 correction

Atlas assigned Rami `runfix16-01a25dc5` at `b1d01ceddd12f24e784cd0e5915117fd61f02557` for the P1 schedule refusal. Requested xhigh, inherited model and effort unconfirmed. Merged main `e96c106e8429081604690c79ef442d6abf783ec8`, including #206, into the staged branch. #213 and its mount remain pending. Earlier epoch 1 evidence below is historical.

A first schedule refusal with HTTP 409 and `outside_payout_window` now restores the previous storage snapshot and explains the scheduling window in English and Arabic. Finance must review again and consent, even for a new date or changed proceeds. A refusal on a retry preserves the original uncertain request. No API change.

Rami, CX-4, P1. Atlas assigned `runweb15-01a25dc5`, epoch 1, bound at `36297b8ec9c84494411f306cd13a33982152c7e5`. Requested gpt-6.3-astra xhigh for financial authority, uncertain outcomes and duplicate prevention. Runtime settings were inherited and unconfirmed. Local branch `codex/P04-RUNWEB` starts at `bb5bb67d8d80a999a541e225cb8e302acc882242`.

**Staged only.** The branch contains new files under `apps/web/src/components/finance-money/run/` plus this handoff. The tests exercised the reviewed candidate tree `cab0fa425d7e8c381d6b97418a08c58249d6b831` with the two-line mount below. The branch does not include the still-pending parent view, client dependencies or mount. Nothing was activated.

- In the staged Finance payout review, an authorized operator can schedule an eligible preview. Starting requires a separately reviewed scheduled batch and another explicit confirmation. The UI never combines the actions. No read, timer or receipt triggers a write.
- Both actions require a fresh Finance statement. The review compares the maker, market, USD, market timezone, cycle, window, net amount and sorted source IDs and amounts. A start also pins batch ID and schedule time. Held, failed, paid, sent and offset batches cannot start. Schedule eligibility follows the server's available proceeds, cycle minimum and schedule reason.
- The server checks its own cutoff and due times. The browser displays market instants. A first explicit not-due refusal requires a new review and consent. An uncertain command keeps its original key. No alternative command for the same operator and maker replaces an unresolved selection.
- Review and receipt checks use the #213 session and grant deadline checks before and after asynchronous work. Scope includes the backend, operator, market, maker and currency. Tab storage retains the pending action, date, secure key and SHA-256 digest, then only date, receipt state and digest after verification. It holds no payment amounts, source orders, evidence text or credentials. Storage or crypto failure prevents a new dispatch.
- A lost scheduling response can be retried with the original key even after the same allocation appears as a scheduled batch. A subsequent start must match the original receipt and reviewed allocation. A queued receipt suppresses another start on the same date in this tab. Transfer and bank arrival remain unconfirmed.
- English and draft Arabic use native controls, an explicit checkbox, market times, scoped status and error messages, and isolated references.

## Tests run (commands and results)

From the ticket checkout, PowerShell, synthetic fixtures only. Existing dependencies linked into the disposable tree without package changes. The first run copied only the then-existing test file and had no mount. The later runs copied all three files and used the same archive with the integration patch below applied only to that archive.

```powershell
$work=Join-Path $env:TEMP 'ocp-runweb15-01a25dc5'
$finance='apps/web/src/components/finance-money'
$run=Join-Path $work "$finance/run"
$env:NODE_OPTIONS='--no-experimental-webstorage'
$env:DEBUG_PRINT_LIMIT='420'
$ErrorActionPreference='Stop'
if (Test-Path $work) { throw 'temp path occupied' }
New-Item -ItemType Directory -Path $work | Out-Null
git archive --format=tar --output=$work/web.tar cab0fa425d7e8c381d6b97418a08c58249d6b831 apps/web packages/domain packages/i18n packages/contracts tsconfig.base.json package.json
if ($LASTEXITCODE) { throw 'web archive' }
tar -xf $work/web.tar -C $work
if ($LASTEXITCODE) { throw 'web unpack' }
New-Item -ItemType Junction -Path "$work/node_modules" -Target (Resolve-Path node_modules).Path | Out-Null
foreach($directory in 'apps/web','packages'){
  $mods=Join-Path $work "$directory/node_modules/@sah"
  New-Item -ItemType Directory -Path $mods -Force | Out-Null
  foreach($p in 'domain','i18n','contracts'){New-Item -ItemType Junction -Path "$mods/$p" -Target "$work/packages/$p" | Out-Null}
}
New-Item -ItemType Directory -Path $run | Out-Null
Copy-Item -Path "$finance/run/*" -Destination $run
Push-Location "$work/apps/web"
try{
  node ../../node_modules/vitest/vitest.mjs run --no-cache --maxWorkers=1 src/components/finance-money/run
  $code=$LASTEXITCODE
} finally { Pop-Location }
exit $code
```

Initial test-first output excerpt

```text
Test Files  1 failed (1)
Tests  19 failed | 2 passed (21)
Start at  15:24:04
Duration  4.57s (transform 941ms, setup 295ms, import 1.41s, tests 1.56s, environment 1.08s)
```

The unavailable actions failed as expected. After writing the implementation, the first mounted run used this temporary edit between the copy and test commands above.

```powershell
$file=Join-Path $work "$finance/PayoutReview.tsx"
$source=[System.IO.File]::ReadAllText($file)
$source=$source.Replace("import { Instant, Ref } from '../resolution/shared';", "import { Instant, Ref } from '../resolution/shared';`nimport { PayoutRunControls } from './run/PayoutRunControls';")
$source=$source.Replace("    <h3>{say('Order proceeds',", "    <PayoutRunControls statement={s}/>`n    <h3>{say('Order proceeds',")
[System.IO.File]::WriteAllText($file, $source, [System.Text.UTF8Encoding]::new($false))
```

That run had 20 passed and 1 failed. The scheduled receipt and a later statement serialized batch fields in different property orders. Canonical comparison now uses the exact batch ID and schedule time as a tuple. All 21 then passed. Added six tests covering typed HTTP status and body checks, batch replacement, a later refusal after an ambiguous result, storage denial, grant expiry during a write and a changed allocation after a lost response.

Final focused rerun reused the same archive. Each command below followed the `$work`, `$finance`, `$run`, environment and copy lines above in its own PowerShell invocation.

```powershell
Push-Location "$work/apps/web"
try{
  node ../../node_modules/vitest/vitest.mjs run --no-cache --maxWorkers=1 src/components/finance-money/run
  $code=$LASTEXITCODE
} finally { Pop-Location }
exit $code
```

```text
Test Files  1 passed (1)
Tests  27 passed (27)
Start at  15:27:28
Duration  5.36s (transform 782ms, setup 254ms, import 1.11s, tests 2.73s, environment 1.05s)
```

```powershell
Push-Location "$work/apps/web"
try{
  node ../../node_modules/typescript/bin/tsc --noEmit --incremental false -p tsconfig.json
  $code=$LASTEXITCODE
} finally { Pop-Location }
exit $code
```

TypeScript exited 0 with no diagnostics.

```powershell
Push-Location "$work/apps/web"
try{
  node ../../node_modules/vitest/vitest.mjs run --no-cache --maxWorkers=2
  $code=$LASTEXITCODE
} finally { Pop-Location }
exit $code
```

```text
Test Files  24 passed (24)
Tests  360 passed (360)
Start at  15:28:04
Duration  31.49s (transform 2.34s, setup 4.84s, import 10.93s, tests 18.13s, environment 22.10s)
```

I also tested the patch below against a second pristine copy of the candidate's parent file. From that disposable directory, `git apply --check "$work/mount.diff"`, `git apply "$work/mount.diff"` and `git diff --no-index --exit-code -- "$finance/PayoutReview.tsx" "$work/$finance/PayoutReview.tsx"` exited 0. `git hash-object "$finance/PayoutReview.tsx"` returned `450835c657ba61ad698a4f89d902c5ee9333487f`.

## Contract

The #213 review reads `GET /v1/ops/markets/{marketId}/makers/{makerId}/payouts`. Each #206 typed method supplies an explicit `Idempotency-Key` to `POST /v1/ops/payout-runs`. Example schedule request

```json
{"makerId":"00000000-0000-4000-8000-000000000501","runDate":"2026-12-16","action":"schedule"}
```

Example HTTP 200 response

```json
{"marketId":"00000000-0000-4000-8000-000000000101","makerId":"00000000-0000-4000-8000-000000000501","currency":"USD","batchId":"00000000-0000-4000-8000-000000000907","runDate":"2026-12-16","cutoffAt":"2026-12-16T05:00:00.000Z","runAt":"2026-12-16T14:00:00.000Z","scheduledAt":"2026-12-16T09:15:00.000Z","netMinor":1680,"state":"scheduled"}
```

Start sends only the same maker and date with `"action":"start"` and a separate key. HTTP 202 must preserve the reviewed fields including batch ID and schedule time, replace state with `queued` and add an attempt ID equal to the batch ID and a queue time at or after the run. The synthetic queued example uses `queuedAt="2026-12-16T14:00:00.000Z"`. A 200 response to start is unconfirmed.

The server derives market, amount and batch. The client compares those fields during review and again after the server responds. A mismatch may follow a committed action. An unconfirmed status never asserts failure or successful dispatch.

## Requests to other lanes

Atlas should wait for the #206 typed methods, #213 Finance view and their guarded API and worker dependencies. Apply this exact patch only after their integration. Recheck all tests on the eventual head and base and obtain independent QA, required CI and applicable rule 6 approval.

```diff
diff --git a/apps/web/src/components/finance-money/PayoutReview.tsx b/apps/web/src/components/finance-money/PayoutReview.tsx
index 7a62336..450835c 100644
--- a/apps/web/src/components/finance-money/PayoutReview.tsx
+++ b/apps/web/src/components/finance-money/PayoutReview.tsx
@@ -4,6 +4,7 @@ import type { FinancePayouts } from '@sah/contracts';
 import { useLocale } from '../../lib/locale';
 import { useWords } from '../resolution/copy';
 import { Instant, Ref } from '../resolution/shared';
+import { PayoutRunControls } from './run/PayoutRunControls';

 const terms = {
   scheduled: ['Scheduled', 'مجدولة'], sent: ['Sent to provider', 'أُرسلت للمزوّد'],
@@ -47,6 +48,7 @@ export function PayoutReview({ statement: s }: { statement: FinancePayouts }) {
       </>}
       <p className="muted">{say('Bank arrival unconfirmed', 'لم يتأكد وصول المبلغ إلى البنك')}</p>
     </div>
+    <PayoutRunControls statement={s}/>
     <h3>{say('Order proceeds', 'عائدات الطلبات')} · {s.lines.length}</h3>
     {s.lines.map(line => <details key={line.payableId} className="resolution-history">
       <summary>{term(line.state)} · {amount(line.amountMinor)} · <bdi>{line.orderId.slice(-8)}</bdi></summary>
```

## Known gaps

The staged branch alone cannot typecheck or activate this view until its dependencies and the mount are present. The UI intentionally omits the API's single-instant combined operation. The payout statement provides no authenticated server clock. Timing is enforced by the sandbox API, which also owns fake-provider eligibility and final authorization. Durable recovery in the browser is limited to the same tab's session storage. If the source can no longer be matched, Finance must reconcile the prior command. Tests used synthetic clients and jsdom. No browser, database, provider, worker or integrated acceptance run is claimed.

## Next ticket can start

Yes for independent staged review using the candidate above. No publication, activation or integration until the dependencies and scoped mount are in place.
