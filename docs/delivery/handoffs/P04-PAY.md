## Done

P04-PAY implements the scheduling portion of R20.01–03 on base `47b989efe12af13976df9df9c4b2917621d45ca4`. Zain, CX-3, reservation `pay14-01a25dc5`, session `/root/pay`, branch `codex/P04-PAY`. P1 financial integrity depends on integrated T12/T14. Requested gpt-6.3-astra / xhigh. Runtime confirmation unavailable. Independent review pending.

- A versioned market-local cycle requires a plan, cadence, effective time, first run, minimum, cutoff and send time. Weekly and fortnightly recurrences use local dates. Missing or repeated clock times require review. A Tuesday end-of-day cutoff means Wednesday 00:00 exclusive. This example sets no default.
- Claims lock one maker's payout work, then the candidate orders and payables. A fresh read checks completed handoff, capture journal, earned status, 48-hour eligibility, provider evidence, destination status, open reconciliation exceptions and independent holds. A hold's review date never releases it automatically.
- Migration 017 adds immutable cycles, scoped observations, scheduled batches and ordered items. Each claimed payable, availability reference, adjustment and offset reference is unique. Item positions and a deferred balance check seal the batch at commit. Repeating the same run returns its original reservation.
- Original missing-item debits follow their sale into the batch. Journal-backed maker-cancellation costs and corrections carry forward. A negative balance or an amount below the configured minimum remains unclaimed. Unsupported orderless debits require review. Prior allocations are excluded from subsequent adjustment selection. A separate recovery service can reserve an authorized offset within the same transaction.

### First correction after review 6342597416

Epoch 2, reservation `payfix-01a25dc5`, same session and paths. Merged integrated F7 base `691e3b80f85cade8851ce04056e3ca020cd51c64` locally at `35b061cea7f61283ad0d568650a2d948fea63a36`. The prior source remains on hold pending independent review of this revision.

- The scheduler checks both open payment-event mismatches and open balance-import exceptions by seller order. A second order remains eligible while Finance resolves the first.
- The last pre-cutoff balance reference stays attached to the item. Any loss of coverage at or after cutoff defers that payable until a later run. A refresh that maintains coverage preserves eligibility.
- The scheduler rereads the clock after the optional offset reservation. Crossing the run time aborts both writes. A committed reservation still replays with its original timestamp.
- A fresh statement after the order lock excludes each payable whose `payout-paid:<payable UUID>` journal was imported, together with the sale's original adjustments. A two-session synthetic test uses the existing journal writer for its fixture. The scheduler remains read-only on the ledger and has no dependency on REC tables.

## Tests run

Used the PowerShell harness in `docs/delivery/qa/m1-gw13/test.ps1` in memory with container prefix `ocp-pay14-` and the test arguments below. Every invocation started a fresh loopback-only local PostGIS 16 container with `--pull=never`, `APP_ENV=test`, `PAYMENT_PROVIDER=fake`, `KEEP_TEST_DB=1` and stopped its own container in `finally`. No database sweep.

```text
# From apps/api in the harness
node ../../node_modules/vitest/vitest.mjs run test/payments/payouts
Test Files  2 failed (2)
Tests  no tests
# Both imports missing before implementation. First implementation then passed 12/12.

node ../../node_modules/vitest/vitest.mjs run test/payments/payouts/batches.test.ts -t 'handoff evidence|predating|uncommitted hold|assigned plan|post-allocation'
Test Files  1 failed (1)
Tests  2 failed | 3 passed | 9 skipped (14)
# The filter selected five newly added cases. Added the missing handoff and observation-time checks.

node ../../node_modules/vitest/vitest.mjs run test/payments/payouts
Test Files  2 passed (2)
Tests  17 passed (17)

node ../../node_modules/vitest/vitest.mjs run test/payments/payouts test/foundation.test.ts test/ledger.test.ts test/remedies.test.ts test/maker-cancel-recon.test.ts test/handoff.test.ts
Test Files  7 passed (7)
Tests  62 passed (62)

# From repository root
node node_modules/typescript/bin/tsc --noEmit -p apps/api
exit 0
git diff --cached --check
exit 0
```

The two-client race produced one batch and one offset reservation. A second race observed a real PostgreSQL lock wait, then withheld the claimed sale when the independent hold committed. Synthetic loss-of-eligibility, DST, cutoff equality, provider revocation, partial funds, plan changes, rollback, unapplied debt and replay all have focused coverage.

### First correction on integrated F7

Used the same harness with prefix `ocp-payfix-`. The name filter selected the five new cases. The combined run had no filter.

```text
# From apps/api in the harness
node ../../node_modules/vitest/vitest.mjs run test/payments/payouts/batches.test.ts -t 'payment mismatch|availability refresh|post-cutoff revocation|delayed offset|paid imports'
Test Files  1 failed (1)
Tests  4 failed | 1 passed | 14 skipped (19)

# After correction
node ../../node_modules/vitest/vitest.mjs run test/payments/payouts/batches.test.ts -t 'payment mismatch|availability refresh|post-cutoff revocation|delayed offset|paid imports'
Test Files  1 passed (1)
Tests  5 passed | 14 skipped (19)

node ../../node_modules/vitest/vitest.mjs run test/payments/payouts test/payments/payout-retry.test.ts test/ledger.test.ts test/payments-confirm.test.ts
Test Files  5 passed (5)
Tests  66 passed (66)

# From repository root
node node_modules/typescript/bin/tsc --noEmit -p apps/api
exit 0
git diff --cached --check
exit 0
```

## Contract

No HTTP, contract package or permission changes. Internal functions in `apps/api/src/modules/ledger/payouts` require trusted source data. Use `withTx` at READ COMMITTED. Resolve approved terms per maker, market and currency with `recordPayoutCycle`. Record synthetic evidence with `recordPayoutSignal`. A hold identifies a payable or the maker's destination (null payable). Release names exactly one hold. `inspectPayout` projects sources and reasons. `schedulePayout(tx, scope, runDate, clock, reserveOffset?)` returns a scheduled reservation or null. Only schedule from cutoff through run time. The local callback receives the same transaction and `{batchId, makerId, marketId, currency, availableMinor}`, returning `{reference, amountMinor}` or null. An invalid offset, including one leaving less than the configured minimum, aborts the transaction.

## Requests to other lanes

Atlas should obtain independent QA on the exact head and current base, CI and any required named human signoff. Integrate REC's authorization and proof in a separate ticket. CX-1/CX-3 must serialize dispatch against fresh holds, maker adjustments, payment status, provider balance and verified destination. Bind each provider attempt to the immutable batch ID and recheck ambiguous outcomes with #176 before any retry. CX-4 can expose actual bank evidence only after that integration.

## Known gaps

Scheduling only. No payouts, ledger mutations, bank changes, automatic jobs, live provider access or activation. Inputs are trusted synthetic observations. No admin UI, provider verification adapter, settlement journals or retry execution. A historical reservation never proves dispatch readiness. The current source recognizes verified handoff only. No automatic no-show, late-cancel, orderless credit, subscription or debt eligibility. REC controls authorized post-allocation recovery. Market terms, first-run and transition policy, minimum, funding and provider capability still need separate decisions. No F04 or A-case acceptance claimed.

## Next ticket can start

Yes for independent review and isolated integration after fresh admission. Financial activation remains blocked.
