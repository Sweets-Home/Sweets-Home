## Done

P04-BANK covers Plan 04 step 5 and the synthetic F8 portion of R20.04 on base `691e3b80f85cade8851ce04056e3ca020cd51c64`. Migration 022 adds four append-only tables for processor groups, their member transactions, bank receipts and review history. There are no schema changes to existing balances, attempt or journal records.

The internal adapter validates current market Finance authority under the same transaction lock as provider imports and corrections, locks orders in a fixed order and rechecks authority before commit. One scoped provider reference, charge or refund cannot participate twice. One receipt cannot close two groups. A missing receipt may arrive later. Exact repeats preserve the current review and audit count, including concurrent submissions and reordered manifests. Conflicting inputs fail without replacing evidence.

Each review compares the underlying order, capture split and maker payable or settled refund, immutable journal postings, processing fee and reviewed corrections with the current linked processor observation. It checks timestamps and signed amounts, the processor group total and the bank receipt. Missing, ambiguous, stale and unexplained entries keep affected groups quarantined with a Finance owner. Two opposite line differences cannot cancel. An unaffected group stays independent.

F8 uses a full synthetic delivery checkout. The gross is 5040 cents and the internal net is 4890. The verified provider fee of 180 leaves 4860. The existing Finance correction command rejects 31 and appends the verified 30 once. Rechecking matches the batch with a maker payable of 4160 and platform contribution of 700 before other costs. The new matcher never posts a balancing entry.

## Tests run (commands and results)

PowerShell from the ticket worktree root. Each database run used the repository harness with a unique loopback PostGIS 16 container, `--pull=never`, synthetic data, `APP_ENV=test`, `PAYMENT_PROVIDER=fake`, and `KEEP_TEST_DB=1`. The harness stopped its own container after each run. No sweeper ran.

```powershell
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-bank-').Replace('test/approvals.test.ts test/remedies.test.ts', 'test/payments/bank')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

```text
Error: Cannot find module '../../../src/modules/reconciliation/bank'
Test Files  1 failed (1)
Tests  no tests
```

The initial implementation passed F8. The other seven fixtures needed fake payment setup before the checkout helper. The initial typecheck exposed an inferred union for journal account maps. Explicitly setting up both synthetic buyers and typing the expected postings fixed those issues. Rerunning the same command gave the following result.

```text
Test Files  1 passed (1)
Tests  8 passed (8)
```

Two added tests covered an unrelated clearing entry and duplicate provider identity. The former exposed a gap before checking all processor postings for the order.

```powershell
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-bank-').Replace('test/approvals.test.ts test/remedies.test.ts', 'test/payments/bank -t "unlinked clearing|borrow the balance"')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

```text
Expected "quarantined", received "matched"
Test Files  1 failed (1)
Tests  1 failed | 1 passed | 8 skipped (10)
```

The final unfiltered bank suite and regressions used these commands.

```powershell
node node_modules/typescript/bin/tsc -p apps/api/tsconfig.json; exit $LASTEXITCODE
```

```text
exit 0 (no output)
```

```powershell
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-bank-').Replace('test/approvals.test.ts test/remedies.test.ts', 'test/payments/bank test/reconciliation.test.ts test/maker-cancel-recon.test.ts test/ledger.test.ts')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

```text
Test Files  4 passed (4)
Tests  46 passed (46)
Duration  86.43s (transform 1.73s, setup 435ms, import 5.00s, tests 76.07s, environment 1ms)
exit 0
```

## Contract

No new HTTP endpoint. Only the trusted synthetic test adapter can call `reconcileBankBatch(deps, personId, input)`. The caller supplies the authenticated person ID separately. The server derives provider scope from its fake test adapter. Example input uses synthetic identifiers that must correspond to real test records.

```json
{
  "marketId": "00000000-0000-4000-8000-000000000101",
  "currency": "USD",
  "batchRef": "synthetic-group-1",
  "processorBatchMinor": 4860,
  "lines": [{
    "orderId": "00000000-0000-4000-8000-000000000901",
    "kind": "charge",
    "objectId": "pi_synthetic",
    "transactionId": "txn_fake_pi_synthetic",
    "createdAt": "2026-12-07T15:05:00.000Z"
  }],
  "bank": {
    "reference": "synthetic-bank-1",
    "currency": "USD",
    "amountMinor": 4860,
    "postedAt": "2026-12-07T15:06:00.000Z"
  }
}
```

Use `bank: null` for absent proof. Repeat the same manifest with the receipt to attach it. Call `reviewBankBatch(deps, personId, {marketId, batchId})` after a new processor report or a verified correction. The abbreviated F8 follow-up result is shown below. Full results include the evidence references, observation revision, posted timestamps, exception IDs, journal IDs and per-line discrepancies.

```json
{
  "batchId": "00000000-0000-4000-8000-000000000902",
  "revision": 2,
  "status": "matched",
  "ownerId": null,
  "ownerRole": null,
  "internalNetMinor": 4860,
  "processorNetMinor": 4860,
  "bankMinor": 4860,
  "issues": [],
  "lines": [{"internalFeeMinor": 180, "makerPayableMinor": 4160, "platformContributionMinor": 700, "issues": []}]
}
```

## Requests to other lanes

Independent QA should repeat F8 and the mixed refund group against the integrated head. Finance should investigate any `quarantined` review, retain its evidence and resolve the underlying discrepancy. Recheck after provider imports and corrections. The coordinator must keep settlement execution behind its separate controls. A historical match never authorizes a send. Keep synthetic evidence intake off client routes.

## Known gaps

Internal, fake-provider tests only. The adapter trusts supplied synthetic group and bank evidence, with a maximum of 100 lines in one currency and one market. It has no external statement authenticator, scheduled ingestion, public UI, bank transfer, automatic recovery or payout release. A conflicting immutable bank statement requires investigation outside this importer. No live provider capability, approved recourse, signed tax policy, treasury funding or integrated F04 acceptance is claimed.

## Next ticket can start

Yes for independent review and subsequent integration after acceptance. Live operation still needs the separate founder and specialist decisions in R20.04 and applicable human sign-off.
