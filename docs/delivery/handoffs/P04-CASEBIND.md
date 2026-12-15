# P04-CASEBIND · Guarded case refunds in the API and worker

## Done

Zain, CX-1, `/root/guardcorr`, epoch 1 on `codex/P04-CASEBIND`. Base `0265bc156fce75079fe67326ef0e330361ff35a1`. Atlas bound `casebind15-01a25dc5-owner` at `414bbc623f2831da408eff389794eaa8a00e2384` and requested `gpt-6.3-astra` with `xhigh` reasoning. Runtime confirmation was unavailable.

- The shared dependency factory used by the API, embedded worker and standalone worker can now bind #199's exact `assertCaseRefundDispatch` function. Only `SANDBOX_CASE_REFUNDS=guard-v1` on an unfenced local fake sandbox or test installation enables it. Absent or `off` stays disabled. Both restore fences override the opt-in. An unsupported version, nonlocal database or host, Stripe opt-in or unsupported environment fails startup.
- Worker admission checks the runtime binding and provider on each batch. Before ordering, limiting or leasing, SQL excludes case refund sends from an incompatible worker's ready jobs and expired leases. The reservation determines whether a send belongs to a case. The existing handler still makes the final decision after locks. Ordinary maker refund sends remain available when case execution is off.
- The [worker runbook](../../runbooks/plan04-worker.md) covers isolation, stopping older binaries before opt-in, one provider owner, verification and rollback. No existing environment settings changed.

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

## Contract

The existing authorized `POST /v1/cases/:caseId/actions` accepts `{"type":"execute","expectedVersion":3,"reason":"Synthetic packing review"}`. A valid command returns 200 with `status` set to `verifying`. The ordinary disabled configuration returns 503 `case_execution_unavailable`. No new endpoint or role grant.

## Requests to other lanes

Atlas owns publication, independent review, required checks and named approval before integration. Include the pending payout startup import fix when verifying the combined release. Verify the current client contracts together with the server.

## Known gaps

An already running older binary cannot be fenced by new source alone. Stop all previous workers and isolate the database before opting in. The fake provider is process-local, so the worker that made the capture must handle the refund. The direct in-memory test driver exercises handler rejection even when its binding is deliberately removed. It is separate from the runtime composition roots.

An independent cold import trace before and after this change showed no provider imports on worker startup. The existing API import from `ledger/desk/batches.ts` to `ledger/execution/fake.ts` remained on this base, with zero network calls. The separate #202 startup probe still depends on the desk correction. No live, installed-device, hosted CI or integrated acceptance evidence is claimed.

## Next ticket can start

Yes for independent QA. Rehearsal requires a reviewed, compatible installation and the documented isolation steps. No application was activated.
