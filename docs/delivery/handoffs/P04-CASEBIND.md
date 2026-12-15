# P04-CASEBIND · Guarded case refunds in the API and worker

## Done

Zain, CX-1, `/root/guardcorr`, epoch 1 on `codex/P04-CASEBIND`. Base `0265bc156fce75079fe67326ef0e330361ff35a1`. Atlas bound `casebind15-01a25dc5-owner` at `414bbc623f2831da408eff389794eaa8a00e2384` and requested `gpt-6.3-astra` with `xhigh` reasoning. Runtime confirmation was unavailable.

- The shared dependency factory used by the API, embedded worker and standalone worker can now bind #199's exact `assertCaseRefundDispatch` function. Only `SANDBOX_CASE_REFUNDS=guard-v1` on an unfenced local fake sandbox or test installation enables it. Absent or `off` stays disabled. Both restore fences override the opt-in. An unsupported version, nonlocal database or host, Stripe opt-in or unsupported environment fails startup.
- Worker admission checks the runtime binding and provider on each batch. Before ordering, limiting or leasing, SQL excludes case refund sends from an incompatible worker's ready jobs and expired leases. The reservation determines whether a send belongs to a case. The existing handler still makes the final decision after locks. Ordinary maker refund sends remain available when case execution is off.
- The [worker runbook](../../runbooks/plan04-worker.md) covers isolation, stopping older binaries before opt-in, one provider owner, verification and rollback. No existing environment settings changed.

### Correction after review 6351095005

Zain, CX-1, `/root/desk15`, epoch 2 on the surrendered head `2ccbc66dd4658757031741b6ca26eb7a02b86c23`. Atlas bound `casepath15-01a25dc5-owner` at `5d1ecfadae2a6f236f8973f9102a03ea4d68dc42`. Requested `gpt-6.3-astra` with `xhigh` reasoning. Runtime confirmation unavailable.

[Review 6351095005](https://github.com/Sweets-Home/Sweets-Home/pull/209#pullrequestreview-6351095005) showed that a loopback host alone could leave the PostgreSQL client free to select its default database. The shared guard now requires a nonblank decoded name after the initial slash. This check runs both during configuration loading and when constructing worker dependencies directly. Disabled and restore modes still return before the guarded checks. Existing explicit database names need no prefix. The runbook describes the requirement.

## Tests run (commands and results)

Windows PowerShell. Each Vitest run used one worker and its own new loopback PostGIS 16-3.4 container with synthetic data, fake payments and `KEEP_TEST_DB=1`. The harness stopped only the container it created. The worktree uses ignored local junctions for the current workspace packages.

```powershell
New-Item -ItemType Directory -Path apps/api/node_modules/@sah | Out-Null
foreach ($p in 'contracts','domain','i18n') {
  New-Item -ItemType Junction -Path "apps/api/node_modules/@sah/$p" -Target (Resolve-Path "packages/$p") | Out-Null
}
```

Run the following in a fresh PowerShell process for each selection below.

```powershell
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-casebind15-').Replace('test/approvals.test.ts test/remedies.test.ts', "--no-cache --maxWorkers=1 $selection")
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

Before and after the first implementation, `$selection='test/platform/case-wire'`. The initial run lacked a guard binding and the HTTP execution request returned 503.

```text
Test Files  1 failed (1)
     Tests  4 failed (4)
kept sah_test_6479dc54b19e for inspection

Test Files  1 passed (1)
     Tests  4 passed (4)
kept sah_test_793b9667a529 for inspection
```

A follow-up with `$selection='test/platform/case-wire -t "protects ready|keeps ordinary"'` showed a manually assembled legacy dependency set could drain an expired lease even when the deployment required the new version. I restricted that fallback to direct drains in the unconfigured in-memory test driver. Both composition roots always supply an explicit policy. A runtime poll or raw claim without the capability stays closed.

```text
Test Files  1 failed (1)
     Tests  1 failed | 1 passed | 3 skipped (5)
kept sah_test_27f8db923f49 for inspection
```

Final selection

```powershell
$selection='test/platform/case-wire test/payments/guard test/platform/payout-claim test/platform/plan04 test/platform/kernel.test.ts test/platform/jobs.test.ts'
```

```text
Test Files  6 passed (6)
     Tests  42 passed (42)
kept sah_test_674c09a71dfa for inspection
```

The process tests fork one real entrypoint at a time. Each owns the original synthetic charge and the registered refund worker. A real loopback HTTP request reached the embedded API. The standalone worker consumed the command from a separately composed API. Each settled one $10.60 obligation with one job attempt and a single refund journal. The lock and eligibility checks also cover expiry of the support grant, a changed or missing guard, the legacy fence, Stripe selection without an adapter, job ordering, expired leases and ordinary maker refunds.

```powershell
node node_modules/typescript/bin/tsc --noEmit --incremental false -p apps/api
node --import tsx --test --test-concurrency=1 apps/api/test/platform/resilience.node.ts apps/api/test/platform/sandbox-controls.node.ts apps/api/test/platform/kernel.node.ts
git diff --check
```

The first typecheck exposed a contextual `PromiseLike` type for the method receiver. An explicit `AppDeps` annotation fixed it. Final typecheck and diff check exited 0. The startup and kernel probes passed all 16 tests.

### Epoch 2 validation

I first ran the reviewer's synthetic configuration probe with `node --import tsx apps/api/qa-config.mts` in an isolated archive of the original head. The 14 prior assertions passed but both `postgres://127.0.0.1:1` and `postgres://localhost/` enabled the guard. The focused regression also caught a literal blank path, an encoded space with tab and an encoded nonbreaking space.

Node 24.22.1, PowerShell, local package links, one fresh loopback-only PostGIS 16-3.4 container per run, `KEEP_TEST_DB=1`, synthetic fixtures, fake payments and no sweep. Both containers stopped. The archive setup below runs from this checkout and initially overlays only the tests.

```powershell
$ErrorActionPreference='Stop'
$root=Join-Path $env:TEMP ('ocp-casepath15-'+[guid]::NewGuid().ToString('N'))
$old='2ccbc66dd4658757031741b6ca26eb7a02b86c23'
$env:PATH="$env:USERPROFILE/.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin;$env:PATH"
$env:NODE_OPTIONS='--max-old-space-size=1024'
if(Test-Path $root){throw 'archive exists'}
New-Item -ItemType Directory -Path $root|Out-Null
git archive -o "$root/source.tar" $old -- apps/api apps/web/src/lib/sandbox-backend.ts apps/web/src/lib/sandbox-config.ts packages package.json tsconfig.base.json docs/delivery/qa/m1-gw13/test.ps1
if($LASTEXITCODE){throw 'archive'}
tar -xf "$root/source.tar" -C $root
if($LASTEXITCODE){throw 'unpack'}
New-Item -ItemType Junction -Path "$root/node_modules" -Target (Get-Item -LiteralPath node_modules).Target | Out-Null
$mods=Join-Path $root 'apps/api/node_modules/@sah'
New-Item -ItemType Directory -Path $mods | Out-Null
foreach ($p in 'domain','i18n','contracts'){New-Item -ItemType Junction -Path "$mods/$p" -Target "$root/packages/$p" | Out-Null}
New-Item -ItemType Junction -Path "$root/apps/web/node_modules" -Target "$root/apps/api/node_modules" | Out-Null
$test='apps/api/test/platform/case-wire/binding.test.ts'
Copy-Item -LiteralPath $test -Destination "$root/$test" -Force
```

Run each block in a separate PowerShell session with the same archive and runtime settings. The first run uses the original configuration.

```powershell
$selection='--no-cache --maxWorkers=1 test/platform/case-wire -t "explicit database|explicitly named local"'
Set-Location $root
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-casepath15-').Replace('test/approvals.test.ts test/remedies.test.ts', $selection)
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

Start the second run from the checkout and copy only the configuration change.

```powershell
Copy-Item -LiteralPath apps/api/src/config.ts -Destination "$root/apps/api/src/config.ts" -Force
$selection='--no-cache --maxWorkers=1 --reporter=verbose test/platform/case-wire'
Set-Location $root
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-casepath15-').Replace('test/approvals.test.ts test/remedies.test.ts', $selection)
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

```text
Before correction
Tests  5 failed | 1 passed | 5 skipped (11)
kept sah_test_10c1837c299f for inspection

After correction
Test Files  1 passed (1)
Tests  11 passed (11)
Duration  34.34s
kept sah_test_7f92f3b9a4f2 for inspection
```

The initial name filter excluded five existing tests. The unfiltered run passed all eleven, including both registered processes, disabled and restore modes, direct construction with missing database names and valid `a` and `QA%20run-7` names. I also reran the original 14 configuration assertions and changed the two diagnostic prints in a temporary copy into assertions. Both URLs gave `null` for the database in `pg-connection-string` and both were rejected. The named control retained `synthetic_case_test`.

```powershell
node --import tsx --test --test-concurrency=1 apps/api/test/platform/resilience.node.ts apps/api/test/platform/sandbox-controls.node.ts apps/api/test/platform/kernel.node.ts
if($LASTEXITCODE){throw 'startup checks'}
node node_modules/typescript/bin/tsc --noEmit --incremental false -p apps/api
exit $LASTEXITCODE
```

All 16 startup and kernel tests passed. API typechecking exited 0. These correction checks used the PR head plus this patch. Any subsequent combined release needs its own verification.

## Contract

The existing authorized `POST /v1/cases/:caseId/actions` accepts `{"type":"execute","expectedVersion":3,"reason":"Synthetic packing review"}`. A valid command returns 200 with `status` set to `verifying`. The ordinary disabled configuration returns 503 `case_execution_unavailable`. No new endpoint or role grant.

## Requests to other lanes

Atlas owns publication, independent review, required checks and named approval before integration. Include the pending payout startup import fix when verifying the combined release. Verify the current client contracts together with the server.

## Known gaps

An already running older binary cannot be fenced by new source alone. Stop all previous workers and isolate the database before opting in. The fake provider is process-local, so the worker that made the capture must handle the refund. The direct in-memory test driver exercises handler rejection even when its binding is deliberately removed. It is separate from the runtime composition roots.

An independent cold import trace before and after this change showed no provider imports on worker startup. The existing API import from `ledger/desk/batches.ts` to `ledger/execution/fake.ts` remained on this base, with zero network calls. The separate #202 startup probe still depends on the desk correction. No live, installed-device, hosted CI or integrated acceptance evidence is claimed.

## Next ticket can start

Yes for independent QA. Rehearsal requires a reviewed, compatible installation and the documented isolation steps. No application was activated.
