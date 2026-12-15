# P04-WIRE · Case routes, deadline worker and payout fencing

## Done

Zain, CX-1, integrated the reviewed services on `codex/P04-WIRE` from `3f877ef28033008fb67755f908a078c27e63bf27`.

- Appended the existing `caseRoutes` plugin and `case.deadline` handler to the normal API and worker registries. No existing entries moved or changed.
- Added `payout.send` to the provider-job exclusion list. The optional worker fence leaves the job ready with zero attempts and no lease. The configured restore fence still permits only its existing local jobs, even if the caller asks for an unfenced run. There is no payout handler in the central registry.
- Added real Fastify integration tests using the shared client, isolated synthetic orders, the fake provider and the normal registries. The tests exercise all five routes, maker statement replay, private evidence, Finance access before and after a market-scoped grant and its revocation by both founders, a maker objection and independent reversal. A separate test checks one replayed partial missing-item claim for 1,120 cents. Closing the case fails before fake settlement and succeeds after it.
- A pair of due reminders demonstrates the two different fences. A restored worker leaves both untouched. A worker with only provider jobs fenced completes both local jobs in one attempt each, sends one in-app reminder for the unanswered case and suppresses the obsolete reminder. No decision is inferred.

## Tests run (commands and results)

Run from the repository root. For each Vitest invocation, the existing harness started a separate loopback-only PostGIS 16-3.4 container with `--pull=never`, `KEEP_TEST_DB=1`, test mode and fake payments. The harness stopped each container and retained the test data without sweeping. Only the container prefix and test selection changed in memory.

Focused red and green used the same command.

```powershell
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-wire15-').Replace('test/approvals.test.ts test/remedies.test.ts', '--no-cache test/platform/plan04')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

Before integration, both client paths failed on case intake, the deadline handler was absent and the optional fence claimed the payout. Exit 1.

```text
ApiError: not_found
ApiError: not_found
AssertionError: expected undefined to be [AsyncFunction handleCaseDeadline] // Object.is equality
AssertionError: expected 1 to be +0 // Object.is equality

 Test Files  1 failed (1)
      Tests  4 failed (4)
   Start at  01:46:17
   Duration  14.46s (transform 2.09s, setup 146ms, import 3.46s, tests 7.55s, environment 0ms)

kept sah_test_ce80f2d350ab for inspection
```

After integration, exit 0.

```text
 Test Files  1 passed (1)
      Tests  4 passed (4)
   Start at  01:47:16
   Duration  18.14s (transform 1.67s, setup 163ms, import 2.61s, tests 9.65s, environment 0ms)

kept sah_test_dabac7ee98b6 for inspection
```

The checkout shares dependencies with an older worktree whose workspace link predates the Plan 04 client. The integration test imports the current checkout's public `packages/contracts/src/index` entry directly. Node confirmed that the current contract package exports this exact file. No dependency links changed. Both commands exited 0 with no TypeScript diagnostics.

```powershell
node node_modules/typescript/bin/tsc --noEmit -p apps/api
Push-Location packages/contracts
try {
  node --input-type=module -e "import assert from 'node:assert/strict'; assert.equal(import.meta.resolve('@sah/contracts'), new URL('./src/index.ts', import.meta.url).href); console.log('Contract entry matches @sah/contracts');"
} finally { Pop-Location }
```

```text
Contract entry matches @sah/contracts
```

Combined regression run

```powershell
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-wire15-').Replace('test/approvals.test.ts test/remedies.test.ts', '--no-cache test/platform/plan04 test/payments/cases test/platform/jobs.test.ts test/resilience.test.ts test/payments/execution')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

On Windows, 58 tests passed. The restore drill requires a password-authenticated database URL and rejected the loopback trust fixture before starting its restore. Exit 1.

```text
Error: restore drill requires a password-authenticated local sandbox PostgreSQL URL
 Test Files  1 failed | 4 passed (5)
      Tests  1 failed | 58 passed (59)
   Start at  01:47:54
   Duration  119.30s (transform 2.60s, setup 500ms, import 6.22s, tests 108.43s, environment 1ms)

kept sah_test_619e01d7c5e2 for inspection
```

The Linux rerun used the same five suites on the staged Git tree `c35a8e5b687875b05f22e752e2301ea92fee5720` before this handoff. The local cached runner `ocp-m1-restore:7ff4c9bb-r2` had image ID `sha256:470300ef0afb3bb33168566d3e6c150dbce45e751b878d4a993f6a6109091447`. Its dependency manifests and lockfile match this base. It received only a read-only source archive, test settings and a disposable database password generated for this run. The network namespace permits loopback only. The stock drill verifies a temporary copy and cleans up that copy. The original owned test database is retained.

```powershell
$ErrorActionPreference='Stop'
$tree=git write-tree
$archive=Join-Path $env:TEMP ('ocp-wire15-'+[guid]::NewGuid().ToString('N')+'.tar')
git archive --format=tar -o $archive $tree -- package.json package-lock.json tsconfig.base.json apps/api/src apps/api/test apps/api/scripts apps/api/package.json apps/api/tsconfig.json apps/api/vitest.config.ts packages/domain packages/contracts
if($LASTEXITCODE){throw 'archive failed'}
$env:POSTGRES_PASSWORD=[guid]::NewGuid().ToString('N')
$name='ocp-wire15-'+[guid]::NewGuid().ToString('N')
$id=docker run --pull=never -d --name $name --network none -e POSTGRES_PASSWORD postgis/postgis:16-3.4
if($LASTEXITCODE -or $id -notmatch '^[0-9a-f]{64}$'){throw 'start failed'}
try {
  for($i=0;$i -lt 60;$i++){
    docker exec $id pg_isready -q -h 127.0.0.1 -U postgres
    if(!$LASTEXITCODE){break}
    Start-Sleep -Seconds 1
  }
  if($i -eq 60){throw 'unavailable'}
  docker run --pull=never --rm --network "container:$id" --mount "type=bind,source=$archive,target=/wire.tar,readonly" -e POSTGRES_PASSWORD -e KEEP_TEST_DB=1 -e APP_ENV=test -e PAYMENT_PROVIDER=fake --entrypoint /bin/sh ocp-m1-restore:7ff4c9bb-r2 -ec '
    tar -xf /wire.tar -C /workspace
    cd /workspace/apps/api
    export DATABASE_URL_TEST_ADMIN="postgres://postgres:${POSTGRES_PASSWORD}@127.0.0.1:5432/postgres"
    unset POSTGRES_PASSWORD
    node --version
    pg_dump --version
    node ../../node_modules/vitest/vitest.mjs run --no-cache test/platform/plan04 test/payments/cases test/platform/jobs.test.ts test/resilience.test.ts test/payments/execution'
  $code=$LASTEXITCODE
} finally {docker stop $id | Out-Null}
exit $code
```

Linux passed all five suites including the unchanged API and worker restore drill. Exit 0.

```text
v24.20.0
pg_dump (PostgreSQL) 16.4 (Debian 16.4-1.pgdg110+2)

 Test Files  5 passed (5)
      Tests  59 passed (59)
   Start at  06:51:25
   Duration  138.91s (transform 2.07s, setup 476ms, import 4.89s, tests 127.87s, environment 1ms)

kept sah_test_4a7313ef3600 for inspection
```

`git diff --cached --check` exited 0 with no diagnostics.

## Contract

The shared [case API](P04-CASE.md#contract) and [client contract](P04-CLIENT.md#contract) are unchanged. The server now registers all five case routes. Case POST requests use authenticated identities and an `Idempotency-Key` per command. Reads use the authenticated role and market scope.

| Method | Path | Shared response |
| --- | --- | --- |
| POST | `/v1/orders/:orderId/cases` | CaseReceipt |
| GET | `/v1/orders/:orderId/cases` | CaseList |
| GET | `/v1/cases/:caseId` | CaseDetail for the current viewer |
| POST | `/v1/cases/:caseId/actions` | CaseReceipt |
| GET | `/v1/ops/cases?marketId=<uuid>` | CaseList |

Example intake for a completed synthetic order

```json
{"issue":"missing_item","lineIds":["00000000-0000-4000-8000-000000000412"],"timeSensitive":true,"statement":"Synthetic buyer report"}
```

Example HTTP 201 response

```json
{"caseId":"00000000-0000-4000-8000-000000000211","version":1,"status":"open","late":false}
```

## Requests to other lanes

Atlas should obtain independent review, required CI and named approval for the newly exposed case permissions. CX-3 should complete the allocation and execution bridge before a separately reviewed worker registration or enabling any payout queue producer. CX-4 and CL-1 can use the registered routes for the scoped client journeys.

## Known gaps

The provider-job fence applies when requested. The normal worker still treats an unknown job as a retryable failure. Keep payout producers disabled until their handler is ready. The payout fence test uses a synthetic queue row and never requests a payout. The API checks use in-process Fastify requests and synthetic settlement. No live payment, external notification, client UI verification or formal acceptance is claimed.

## Next ticket can start

Yes for independent review, integrated case journeys and separate payout bridge verification. Payout activation remains gated.
