# P04-TAX • Partial missing items and synthetic tax

## Done

P1, CX-3, `tax14-01a25dc5`, `/root/cases`, branch `codex/P04-TAX`, base `691e3b80f85cade8851ce04056e3ca020cd51c64`. This covers the fulfilled-order missing-item portion of R14.02 and the synthetic component accounting in R15.02. Market validation remains open.

- A maker can confirm a quantity on an immutable line. The existing completed-order and maker/market checks apply on new requests and receipt replay. A stable UUID identifies the economic event even under a fresh HTTP key. Changing the order, line, quantity or actor cannot reuse it. The original whole-line request and response remain supported.
- The order lock serializes all claims against the same sale. A whole-line claim consumes all units. A partial claim requires the remaining quantity. Neither mode silently absorbs a different claim on a previously compensated unit. A database trigger also checks order/line scope, cumulative quantities and component bounds. The existing locked capture allocator protects previously reserved cash and authorized manual refunds.
- An internal test-only binder accepts explicit product, customer fee and delivery tax allocations for a single synthetic order before payment. The complete set of line IDs and the total must match the order. There is no HTTP binding method or tax-rate default. Partial commands require a fake test capture. A nonzero tax reversal additionally requires the test environment with an immutable binding.
- Equal units receive residual discount cents in unit order. Cumulative integer shares of the original line fee and applicable product/fee tax determine each incremental reversal. The service recalculates commission from the captured rate and the remaining discounted product subtotal. Delivery, its tax and actual processing expense remain on the earned sale. Ledger corrections and maker adjustments link to the same obligation. The existing refund worker and verified Finance retry settle against that reservation.
- F2 exercised 5,280 captured, 1,120 settled once, 4,160 buyer net, 3,320 maker, 660 platform and 180 tax payable in USD cents. The original receipt and payable survived. F10 covered original discount and service fee shares on 3,667 net product cents.

Epoch 2 (`txfix-01a25dc5`) restores the internal four-argument `confirmMissingItem(tx, personId, clock, {orderId, lineId})` call on completed zero-tax orders for whole lines. The order lock and maker authorization still apply. A nonzero order tax or either partial claim field requires explicit configuration before allocation or receipt replay. Missing configuration returns 403 `missing_refund_configuration`. Neither the payment provider nor environment gains a default. The configured HTTP route is unchanged.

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

### Epoch 2 compatibility check

The integration build `8adac4b01d14d3f45ce0b44cbd5656af3932378a` included the four-argument recovery call in `apps/api/test/payments/recovery/fixture.ts`. The regression tests added that exact call and two unconfigured attempts before the implementation changed. The targeted run used the same isolated fake harness described above.

```powershell
node node_modules/typescript/bin/tsc -p apps/api/tsconfig.json; exit $LASTEXITCODE
```

```text
apps/api/test/payments/partial-refunds/refunds.test.ts(31,7): error TS2554: Expected 5 arguments, but got 4.
apps/api/test/payments/partial-refunds/refunds.test.ts(44,59): error TS2554: Expected 5 arguments, but got 4.
apps/api/test/payments/partial-refunds/refunds.test.ts(56,7): error TS2554: Expected 5 arguments, but got 4.
```

```powershell
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-txfix-').Replace('test/approvals.test.ts test/remedies.test.ts', 'test/payments/partial-refunds -t "four-argument|requires explicit configuration"')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

```text
Cannot read properties of undefined (reading 'PAYMENT_PROVIDER')
Cannot read properties of undefined (reading 'APP_ENV')
Test Files  1 failed (1)
Tests  2 failed | 1 passed | 11 skipped (14)
```

After the fix the same typecheck exited 0 without diagnostics. The unfiltered partial refund, remedy and approval suites exercised a 1060-cent legacy refund, one 840-cent maker adjustment, settlement and repeat calls. Both unconfigured claim types returned 403 before any write and again after a configured claim had created a receipt.

```powershell
$script=(Get-Content -Raw docs/delivery/qa/m1-gw13/test.ps1).Replace('ocp-gw-', 'ocp-txfix-').Replace('test/approvals.test.ts test/remedies.test.ts', 'test/payments/partial-refunds test/remedies.test.ts test/approvals.test.ts')
& ([scriptblock]::Create($script))
exit $LASTEXITCODE
```

```text
Test Files  3 passed (3)
Tests  35 passed (35)
Start at  20:55:20
Duration  75.33s (transform 1.57s, setup 476ms, import 4.28s, tests 66.50s, environment 1ms)
kept sah_test_0e5ca3181bed for inspection
```

Compiled the original recovery fixture in memory against this branch as an additional TypeScript root. Rebuild the entire combined head during integration.

```powershell
@'
const ts = require('typescript')
const path = require('node:path')
const file = 'apps/api/test/payments/recovery/fixture.ts'
const source = require('node:child_process').execFileSync('git',
  ['show', '8adac4b01d14d3f45ce0b44cbd5656af3932378a:' + file], {encoding: 'utf8'})
const parsed = ts.getParsedCommandLineOfConfigFile('apps/api/tsconfig.json', {}, {
  ...ts.sys, onUnRecoverableConfigFileDiagnostic(error) { throw new Error(error.messageText) }
})
const host = ts.createCompilerHost(parsed.options)
const read = host.readFile
host.readFile = name => path.resolve(name) === path.resolve(file) ? source : read(name)
const program = ts.createProgram([...parsed.fileNames, path.resolve(file)], parsed.options, host)
if (program.getSourceFile(path.resolve(file))?.text !== source) throw new Error('fixture missing')
const errors = [...parsed.errors, ...ts.getPreEmitDiagnostics(program)]
if (errors.length) throw new Error(ts.formatDiagnostics(errors, host))
console.log('API plus recovery fixture: 0 diagnostics')
'@ | node
exit $LASTEXITCODE
```

```text
API plus recovery fixture: 0 diagnostics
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
