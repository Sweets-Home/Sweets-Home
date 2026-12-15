# P04-TAX • Partial missing items and synthetic tax

## Done

P1, CX-3, `tax14-01a25dc5`, `/root/cases`, branch `codex/P04-TAX`, base `691e3b80f85cade8851ce04056e3ca020cd51c64`. This covers the fulfilled-order missing-item portion of R14.02 and the synthetic component accounting in R15.02. Market validation remains open.

- A maker can confirm a quantity on an immutable line. The existing completed-order and maker/market checks apply on new requests and receipt replay. A stable UUID identifies the economic event even under a fresh HTTP key. Changing the order, line, quantity or actor cannot reuse it. The original whole-line request and response remain supported.
- The order lock serializes all claims against the same sale. A whole-line claim consumes all units. A partial claim requires the remaining quantity. Neither mode silently absorbs a different claim on a previously compensated unit. A database trigger also checks order/line scope, cumulative quantities and component bounds. The existing locked capture allocator protects previously reserved cash and authorized manual refunds.
- An internal test-only binder accepts explicit product, customer fee and delivery tax allocations for a single synthetic order before payment. The complete set of line IDs and the total must match the order. There is no HTTP binding method or tax-rate default. Partial commands require a fake test capture. A nonzero tax reversal additionally requires the test environment with an immutable binding.
- Equal units receive residual discount cents in unit order. Cumulative integer shares of the original line fee and applicable product/fee tax determine each incremental reversal. The service recalculates commission from the captured rate and the remaining discounted product subtotal. Delivery, its tax and actual processing expense remain on the earned sale. Ledger corrections and maker adjustments link to the same obligation. The existing refund worker and verified Finance retry settle against that reservation.
- F2 exercised 5,280 captured, 1,120 settled once, 4,160 buyer net, 3,320 maker, 660 platform and 180 tax payable in USD cents. The original receipt and payable survived. F10 covered original discount and service fee shares on 3,667 net product cents.

### Migration compatibility

Migration 018 adds nullable columns to append-only `owed_remedies`. No prior row is rewritten. Original whole-line rows have null component fields and count as the full snapshot quantity. The unconditional order/line uniqueness constraint is replaced in the same transaction by whole-line uniqueness, unique event IDs and a cumulative quantity guard. Existing reservation/refund uniqueness remains. An upgrade test loads a whole-line record under the actual 012 schema, applies 018, replays the same IDs and rejects additional units.

A source search for `owed_remedies` and `confirmMissingItem` found no existing ON CONFLICT consumer or foreign key depending on the replaced constraint. The old whole-line lookup was the only one-row assumption on this base. It now selects only whole-line events. The existing F7 sum of `amount_minor` includes all components from each separate claim as one amount and refreshes incomplete approvals. Coordinate the table lock and index creation before enabling the new request form. Older workers can mistake a partial row for a whole-line confirmation. Do not mix old readers with active partial writes, or restore the unconditional unique constraint after multiple rows per line exist.

## Tests run (commands and results)

All database runs used a fresh owned PostGIS 16-3.4 instance bound to loopback, with fake payments, `APP_ENV=test` and `KEEP_TEST_DB=1`. The harness stops its own container in `finally`. No sweep, live keys or provider calls.

```powershell
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-tax-').Replace('test/approvals.test.ts test/remedies.test.ts', 'test/payments/partial-refunds')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

Initial red failed to import `../../../src/modules/operations/partial-refunds/tax`. First green on the same command reported `Test Files 1 passed (1)`, `Tests 8 passed (8)` in 17.54s.

```powershell
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-tax-').Replace('test/approvals.test.ts test/remedies.test.ts', 'test/payments/partial-refunds -t "migrates an existing|retains the right|keeps exempt"')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

Three additional tests passed. The name filter selected only these cases. The complete run follows.

```powershell
node node_modules/typescript/bin/tsc -p apps/api/tsconfig.json
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-tax-').Replace('test/approvals.test.ts test/remedies.test.ts', 'test/payments/partial-refunds test/approvals.test.ts test/remedies.test.ts test/ledger.test.ts test/payments-confirm.test.ts test/operations.test.ts')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

The API typecheck exited 0 without diagnostics. Vitest exited 0 including all eleven new tests.

```text
 Test Files  6 passed (6)
      Tests  75 passed (75)
   Start at  20:34:02
   Duration  153.73s (transform 2.27s, setup 960ms, import 9.07s, tests 138.55s, environment 1ms)

kept sah_test_04665f039ca6 for inspection
```

## Contract

Existing maker-only `POST /v1/orders/:orderId/missing-items`. Supply an Idempotency-Key with 8–200 characters. A whole line still takes `{"lineId":"00000000-0000-4000-8000-000000000111"}` and returns owedRemedyId, refundId, amountMinor and alreadyConfirmed. For a partial quantity, generate one eventId per business event and retain it across retries.

```json
{"lineId":"00000000-0000-4000-8000-000000000111","eventId":"00000000-0000-4000-8000-000000000112","quantity":1}
```

Example 200 response for F2

```json
{
  "owedRemedyId":"00000000-0000-4000-8000-000000000113",
  "refundId":"00000000-0000-4000-8000-000000000114",
  "amountMinor":1120,
  "alreadyConfirmed":false,
  "allocation":{"quantity":1,"productMinor":1000,"discountMinor":0,"serviceFeeMinor":60,"commissionMinor":160,"taxMinor":60}
}
```

The refund ID identifies the original attempt. Read the order payment summary for verified settlement. An exact HTTP replay returns its original receipt. Replaying the same event under a fresh key returns the same IDs with alreadyConfirmed true. Excess quantity returns 409 `exceeds_remaining_quantity` with remainingQuantity. A changed event returns 409 `missing_event_changed`. Client-supplied amounts, missing quantity/event pairs and unallocated tax are rejected.

## Requests to other lanes

- CX-4 should add the optional partial request and response variant, persist the economic event ID through retries and show verified refund status separately.
- Case and recovery integration should link by owedRemedyId and its reservation. A single order line can now have multiple obligations. The scoped case decision check must account for remaining units before allowing a contested remedy on that line. The current case branch conservatively excludes lines already linked to any owed remedy.
- Obtain fresh independent QA and named human sign-off under Rule 6 for this refund allocator, journal and constraint change before merging. Activation also requires approved market fixtures, tax classifications, discount funding, remittance linkage and rate authority.

## Known gaps

The public checkout still prices tax at zero. F2 creates a synthetic admission snapshot with explicit tax, then runs normal maker acceptance, fake provider capture, delivery, handoff and refund settlement. The binder does not introduce a market rule. This work does not authorize paid activity or add a new cancellation, dispute or maker-debit path. Volume scoring, remittances and actual market tax policy remain outside this ticket.

## Next ticket can start

Yes for independent review and isolated integration with the case, payment and client lanes. No release or live tax activation follows from these tests.
