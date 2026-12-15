# P04-TENDER · Mixed sandbox payment and card-first refunds

## Done

CX-3 Maya, P1, `codex/P04-TENDER`, base `3f877ef28033008fb67755f908a078c27e63bf27`. Epoch 1 ended without source edits for additional cancellation and reconciliation ownership. Atlas bound epoch 2 `splitb15-01a25dc5` to `/root/tender15`. Requested gpt-6.3-astra/xhigh for payments and concurrent settlement. Actual settings inherited and unconfirmed.

- A new buyer election uses existing approved, platform-funded USD goodwill for a platform order. There is no expiry, cash withdrawal, beneficiary override, new award policy or automatic approval. Existing reservations retain their card block. A separate market FIN applies the credit after acceptance. The payment worker waits for this decision. An explicit buyer release before application allows the original full card amount.
- The resolution and first payment job commit together. The payment identity includes the resolution UUID and the worker checks it under the order lock. If the original job runs early or after resolution, it cannot dispatch twice. Each retry retains the original election and account. A verified capture posts the net card charge and consumed credit against the full seller payable, commission, service fee and tax.
- Pre-fulfillment cancellation, decline and expiry release a mixed hold or unwind applied credit. A late charge on a closed order has its own card-only return, without another credit restoration or payable. A maker cancellation after confirmation reverses the full sale through the normal refund allocator.
- Refund reservations retain the gross obligation for missing items, aggregate authority and existing case references. The locked allocator assigns the remaining card first, then the remaining goodwill. Failed and uncertain sends keep their reservation. A credit-only remainder has a local receipt and no provider job. Credit restoration waits for verified settlement of all reserved card portions. It reduces the spent balance only for the original buyer, with separate audit and journal evidence. Migration 025 enforces contribution, allocation and return constraints. Reconciliation and bank matching use actual card movements.

## Tests run (commands and results)

Run each entry separately from the repository root in a fresh PowerShell process. The worktree used local ignored `apps/api/node_modules/@sah` junctions to its own domain, contracts and i18n packages. The cached dependency tree was unchanged. Each integration run used loopback PostGIS 16, fake payments, synthetic data, `KEEP_TEST_DB=1` and no sweep.

```powershell
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-tender15-').Replace('test/approvals.test.ts test/remedies.test.ts','test/payments/tender/ test/payments/credit/ test/maker-cancel-recon.test.ts test/payments/bank/')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

Exact earlier Vitest arguments in the second replacement and outcomes, in order

- `test/payments/tender/ -t "resumes after"` exited 1. `ZodError: Unrecognized key: "tender"` on the initial purchase.
- `test/payments/tender/ -t "resumes after|unwinds before|rejects changed"` reported 3 passed, 4 skipped by the name filter.
- `test/payments/tender/` reported 7 passed in 44.26s. The two-session race observed PostgreSQL blocking and rejected an extra cent after the first transaction committed.
- The four suites above reported 33 passed in 126.35s after adding multi-refund and bank checks.
- `test/payments/tender/ -t "resumes after|lost charge|explicitly releases"` exited 1. `AssertionError: promise resolved "[]" instead of rejecting` on a direct invalid release against a confirmed purchase. The other two selected cases passed. Added the return guard and reran the four suites without a name filter.

Final unfiltered run exited 0, including all 10 mixed-payment tests.

```text
Test Files  4 passed (4)
Tests  35 passed (35)
Start at  02:28:48
Duration  121.61s (transform 1.70s, setup 480ms, import 4.87s, tests 112.06s, environment 1ms)
kept sah_test_fe8a76152f7b for inspection
```

```powershell
node node_modules/typescript/bin/tsc --noEmit -p apps/api/tsconfig.json
git diff --cached --check
```

Both exited 0 without diagnostics. The retained suites include card-only maker cancellation and bank settlement. The new bank case matched a net movement of −77 cents after a 1,620-cent charge and return. The multi-remedy case reserved 1,500, 200 and 420 cents with card legs of 1,500, 120 and zero. Both credit portions waited for the first pending card refund. The full repository CI run remains a coordinator gate.

## Contract

Internal transaction-scoped `moveCredit(tx, deps, personId, input)` only. No new HTTP entrypoint. A buyer may add `"tender":"mixed"` to the existing `reserve` command. Example input for a 2,120-cent order

```json
{"kind":"reserve","id":"00000000-0000-4000-8000-000000000221","marketId":"00000000-0000-4000-8000-000000000222","currency":"USD","orderId":"00000000-0000-4000-8000-000000000223","amountMinor":500,"tender":"mixed"}
```

The reservation returns `amountMinor: 500` and `cashDueMinor: 1620`. Use the same command ID for retries. FIN applies the exact reservation ID using a new event ID. For a full refund the existing order payment summary shows the gross remedy plus the split

```json
{"amountMinor":2120,"cardMinor":1620,"creditMinor":500,"reason":"maker_canceled","status":"settled","settledAt":"2026-12-07T15:10:00.000Z"}
```

The Finance money trail shows processor `amountMinor`, `creditMinor` and gross `obligationMinor` when applicable. An internal credit-only refund has zero card amount and no processor object.

## Requests to other lanes

- Atlas to publish, label `needs-human-signoff` and coordinate independent Finance and CX-2 review of the exact current head and base. Include the order closure hook, maker cancellation and delivery refund path. Require CI, named human rule 6 approval and repository protections before merge.
- CX-4 should carry split fields in client schemas and presentation before enabling customer selection. Coordinate any public reservation/application methods and Finance UI separately.
- Apply migration 025 before using this code. Deploy consistent API and worker versions together before any explicit mixed election. Old workers assume gross card amounts and must never process these reservations.

## Known gaps

Synthetic fake/test USD only. A mixed order must have a positive card balance. Credit-only purchases, live provider integrations and customer-facing activation are outside this work. P04-BRIDGE payout eligibility, post-payout recovery and dispute replay retain their full-card requirement and fail closed for mixed purchases. Mixed sale refunds currently cover existing manual, missing-item, maker cancellation and pre-dispatch delivery cancellation reasons. A new case execution reason must be independently integrated before it can allocate mixed funds. A dead mixed continuation uses a suffixed operation key and falls into the platform-wide Finance/Owner dead-job queue. Real-world provider policy and formal acceptance remain open.

## Next ticket can start

Yes for independent review and integrated sandbox verification. No live use or formal acceptance follows from these checks.
