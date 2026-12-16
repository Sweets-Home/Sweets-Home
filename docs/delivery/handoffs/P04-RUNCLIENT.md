# P04-RUNCLIENT · Finance payout run client

## Done

CX-4 on `fb76183a5c4cb873c742fe45f6dd49371c7ea565` against #205 `6354e84608217173fecf5f72c612ecd1e8814aba`. Added explicit authenticated `ops.schedulePayoutRun` and `ops.startPayoutRun` methods, independent receipt schemas, local preview checks and synthetic tests. Existing methods retain their status handling and key behavior. No UI, worker, permission or provider activation.

## Tests run (commands and results)

PowerShell from the checkout root, each command in its own session. The first command ran before and after the implementation.

```powershell
Push-Location packages/contracts; try { node ../../node_modules/vitest/vitest.mjs run --no-cache test/payout-run.test.ts; $code=$LASTEXITCODE } finally { Pop-Location }; exit $code
Push-Location packages/contracts; try { node ../../node_modules/vitest/vitest.mjs run --no-cache; $code=$LASTEXITCODE } finally { Pop-Location }; exit $code
node node_modules/typescript/bin/tsc --noEmit --incremental false -p packages/contracts/tsconfig.json
git diff --check
```

```text
Red
TypeError: ops.schedulePayoutRun is not a function
TypeError: ops.startPayoutRun is not a function
TypeError: Cannot read properties of undefined (reading 'safeParse')
Test Files  1 failed (1)
Tests  7 failed (7)
Duration  1.22s (transform 483ms, setup 0ms, import 842ms, tests 51ms, environment 0ms)

Green
Test Files  1 passed (1)
Tests  7 passed (7)
Duration  1.99s (transform 816ms, setup 0ms, import 1.23s, tests 198ms, environment 0ms)
Test Files  15 passed (15)
Tests  243 passed (243)
Duration  4.55s (transform 6.15s, setup 0ms, import 16.70s, tests 4.33s, environment 2ms)
tsc exit 0, git diff --check exit 0
```

I verified that #196 `c01969317e114546d4851dda8be56a7980bd3f20` combines cleanly with these edits. The commands below perform file merges in a temporary archive. They leave both worktrees and refs untouched.

```powershell
git merge-base HEAD c019693
git diff --name-only a22affd HEAD -- packages/contracts
$ErrorActionPreference='Stop'
$root=Join-Path $env:TEMP ('ocp-runclient15-'+[guid]::NewGuid().ToString('N'))
$base=Join-Path $root base
$combined=Join-Path $root combined
New-Item -ItemType Directory -Path $base,$combined | Out-Null
$tar=Join-Path $root source.tar
git archive --format=tar --output=$tar a22affd packages/contracts
if ($LASTEXITCODE) { throw 'base' }
tar -xf $tar -C $base
if ($LASTEXITCODE) { throw 'base extraction' }
git archive --format=tar --output=$tar c019693 packages/contracts packages/domain packages/i18n package.json tsconfig.base.json
if ($LASTEXITCODE) { throw 'candidate' }
tar -xf $tar -C $combined
if ($LASTEXITCODE) { throw 'candidate extraction' }
foreach ($path in 'packages/contracts/src/client.ts','packages/contracts/src/index.ts','packages/contracts/CHANGELOG.md') {
  $target=Join-Path $combined $path
  git merge-file --diff-algorithm=histogram "$target" (Join-Path $base $path) (Resolve-Path -LiteralPath $path).Path
  if ($LASTEXITCODE) { throw "conflict in $path" }
}
foreach ($file in 'packages/contracts/src/payout-run.ts','packages/contracts/test/payout-run.test.ts') {
  Copy-Item -LiteralPath $file -Destination (Join-Path $combined $file)
}
New-Item -ItemType Junction -Path (Join-Path $combined node_modules) -Target (Resolve-Path node_modules).Path | Out-Null
$mods=Join-Path $combined 'packages/contracts/node_modules/@sah'
New-Item -ItemType Directory -Path $mods -Force | Out-Null
New-Item -ItemType Junction -Path (Join-Path $mods domain) -Target (Join-Path $combined 'packages/domain') | Out-Null
Write-Output $combined
Push-Location $combined
try {
  node node_modules/typescript/bin/tsc --noEmit --incremental false -p packages/contracts/tsconfig.json
  if ($LASTEXITCODE) { throw 'typecheck' }
  Push-Location packages/contracts; try { node ../../node_modules/vitest/vitest.mjs run --no-cache; $code=$LASTEXITCODE } finally { Pop-Location }; exit $code
} finally { Pop-Location }
```

```text
a22affde26dded98e7accd0b74a57489d31f1700
No pre-existing contracts differences between that base and fb76183
All three merge-file commands and tsc exited 0
Test Files  19 passed (19)
Tests  268 passed (268)
Duration  5.00s (transform 8.45s, setup 0ms, import 22.19s, tests 4.07s, environment 5ms)
```

Offline replay of the two request and receipt pairs copied directly from #205. On reproduction use the temporary combined directory printed above.

```powershell
$combined=Join-Path $env:TEMP 'ocp-runclient15-851e38ddaf0444999f22a51fa844132e/combined'
$records=git show 6354e84:docs/delivery/handoffs/P04-PAYRUN.md | Where-Object { $_.StartsWith('{"makerId"') }
if ($records.Count -ne 4) { throw 'expected two request and receipt pairs' }
Push-Location $combined
try {
  $records | node --import tsx --input-type=module -e "
    import assert from 'node:assert/strict';
    import { readFileSync } from 'node:fs';
    import { createApiClient } from './packages/contracts/src/index.ts';
    const [schedule, sealed, start, queued] = readFileSync(0, 'utf8').trim().split(/\r?\n/).map(x => JSON.parse(x));
    const { ops } = createApiClient({ baseUrl: 'https://example.test', getToken: () => 'synthetic',
      fetchImpl: async (url, init) => {
        const body = JSON.parse(init.body);
        const opening = body.action === 'schedule';
        assert.deepEqual(body, opening ? schedule : start);
        return Response.json(opening ? sealed : queued, { status: opening ? 200 : 202 });
      } });
    const timezone = 'America/New_York';
    const { batchId, scheduledAt, state, ...target } = sealed;
    const receipt = await ops.schedulePayoutRun({ ...target, timezone }, { idempotencyKey: 'synthetic-seal' });
    assert.deepEqual(receipt, sealed);
    assert.deepEqual(await ops.startPayoutRun({ ...receipt, timezone }, { idempotencyKey: 'synthetic-start' }), queued);
    console.log('Matched both #205 requests and both receipts');
  "
  $code=$LASTEXITCODE
} finally { Pop-Location }
exit $code
```

```text
Matched both #205 requests and both receipts
```

## Contract

Only `makerId`, `runDate` and the selected `action` cross the wire in the strict JSON body to `POST /v1/ops/payout-runs`. No query parameters. The route expects a valid session, separate idempotency key per operation and active Finance authority, plus the permitted fake runtime. The server derives market, USD currency and amount. The client does not supply grant ID, account, attempt, destination, batch, amount or timestamps.

The local `PayoutRunTarget` carries a reviewed market and maker, USD amount in positive safe integer minor units, and a window from the Finance statement. The #205 pilot market is `America/New_York` in `apps/api/src/sandbox/seed.ts`. The API serializes the four instants with `Date.toISOString()` in `apps/api/src/modules/ledger/run/routes.ts`. The client accepts UTC timestamps with three fractional digits and checks the date in market time. There is no local clock gate on historical replay.

```ts
const target = {
  marketId: '00000000-0000-4000-8000-000000000101',
  makerId: '00000000-0000-4000-8000-000000000501',
  currency: 'USD', timezone: 'America/New_York', netMinor: 4160,
  runDate: '2026-12-16', cutoffAt: '2026-12-16T05:00:00.000Z', runAt: '2026-12-16T14:00:00.000Z',
} as const;
const sealed = await client.ops.schedulePayoutRun(target, { idempotencyKey: scheduleKey });
// Separate operator action, when due
const queued = await client.ops.startPayoutRun({ ...sealed, timezone: target.timezone }, { idempotencyKey: startKey });
```

- Schedule sends `{"makerId":"00000000-0000-4000-8000-000000000501","runDate":"2026-12-16","action":"schedule"}`. HTTP 200 returns `ScheduledPayoutRun` with the matching market, maker, USD, date, amount, cutoff and run instant. The response includes `batchId`, `state: "scheduled"` and `scheduledAt` between cutoff and run inclusive. It cannot contain queue fields.
- Start sends the same maker and date with `action: "start"`. HTTP 202 returns `QueuedPayoutRun` with `state: "queued"`, `attemptId` equal to the batch UUID and `queuedAt` at or after the run. Supplying the scheduled receipt and timezone pins the batch and seal time too. A start with the reviewed target alone supports a single seal and queue at the run instant. See `packages/contracts/test/payout-run.test.ts` for complete examples.

**A mismatch can follow a committed command.** The server has no client-supplied expected amount or market precondition. The client compares these fields only after receiving the result. A seal can also survive a queue refusal. Keep the original target, actor, action and key after uncertainty. Reconcile the original command before taking another action. No automatic retry, new key, dispatch or settlement is inferred. The server supplies the authorization decision.

## Requests to other lanes

Atlas to keep any use gated on API and worker integration, independent QA, CI and named rule 6 approval. Recheck the final #196 and #205 revisions before integrating.

## Known gaps

Synthetic transport and schema checks only. No database, live provider, UI or integrated acceptance was exercised. A preview alone cannot identify an already sealed batch. Pass the reviewed scheduled receipt when available. No receipt proves a provider send or bank arrival.

## Next ticket can start

Yes for independent review. No UI activation or financial rollout is authorized by this client.
