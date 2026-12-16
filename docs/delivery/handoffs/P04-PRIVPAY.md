# P04-PRIVPAY · Maker payment receipt privacy

## Done

Zain, CX-3, P0. Atlas assigned `codex/P04-PRIVPAY` at `0265bc156fce75079fe67326ef0e330361ff35a1` after P04-TENDER and the credit API. Epoch 1, reservation `privpay15-01a25dc5`, session `/root/privpay`. Requested gpt-6.3-astra with xhigh reasoning for payment privacy. Runtime settings were inherited and unconfirmed.

- Maker order detail, queue and newly issued command receipts now show the seller order total for each mixed payment attempt, including failed attempts and retries. Provider references stay null. Card-only sale amounts stay unchanged.
- Maker refunds show the actual obligation for each remedy, including partial and credit-only refunds. Only the customer receives the card and credit breakdown. Customer payment amounts and references remain unchanged.
- A late capture with a matching `return-capture:<attempt ID>` reservation never funded the sale. Its reversal can disclose the card amount after credit has already unwound. Both records stay on the buyer receipt and are omitted from the maker receipt for either tender type. This preserves cancellation state without inventing a gross refund.
- All changes are confined to the read projection and synthetic API tests. No payment, credit, ledger, grant or migration writes changed.

## Tests run (commands and results)

Ran from the repository root in PowerShell 7 with Node 24.22.1, staged sources and the checked-in isolated harness. The temporary copy selected the staged tree, targeted suites and the installed Node 24 executable. PostGIS 16 ran on loopback with the fake provider and `KEEP_TEST_DB=1`. The harness stopped each isolated container and retained its test database. No sweep ran.

```powershell
$base = git rev-parse HEAD
$tree = git write-tree
$target = 'test/payments/maker-privacy/ test/payments/tender/ test/payments/credit-api/ test/maker-cancel-recon.test.ts test/payments-recovery.test.ts'
$dir = New-Item -ItemType Directory -Path (Join-Path $env:TEMP ('privpay15-' + [guid]::NewGuid().ToString('N')))
$qa = 'docs/delivery/qa/plan04-integrated'
Copy-Item "$qa/journey.mts" $dir.FullName
$check = (Get-Content -Raw "$qa/check.ps1").Replace('git read-tree $Base',"git read-tree $tree").Replace('run test/approvals.test.ts',"run $target")
$node24 = Join-Path $HOME '.cache/codex-runtimes/codex-primary-runtime/dependencies/node/bin/node.exe'
$check = $check.Replace('node node_modules/typescript',"& `"$node24`" node_modules/typescript").Replace('node ../../node_modules/vitest',"& `"$node24`" ../../node_modules/vitest")
Set-Content (Join-Path $dir.FullName 'check.ps1') $check -Encoding utf8NoBOM
& (Join-Path $dir.FullName 'check.ps1') -Base $base -Heads $base -Mode approvals
git diff --cached --check
```

Before implementation, the same script with `$target = 'test/payments/maker-privacy/'` ran against tree `18477ede5394c9abda540b37f06756cb8196abc6`. It exited 1 with 4 failed and 1 passed. The mixed receipt exposed 1,620 cents on the sale and retry instead of the 2,120-cent total. Both types of late capture exposed a buyer-only pair.

```text
Test Files  1 failed (1)
Tests  4 failed | 1 passed (5)
Duration  31.53s
kept sah_test_67941a246faa for inspection
```

After implementation, staged tree `5e6c610ec63054e784c948ea5492d52ad96e8b0b` produced the following results. The API typecheck `node node_modules/typescript/bin/tsc --noEmit -p apps/api` and the Git whitespace check both exited 0 without diagnostics.

```text
Test Files  5 passed (5)
     Tests  54 passed (54)
  Start at  08:00:32
  Duration  192.49s (transform 2.01s, setup 670ms, import 7.91s, tests 179.45s, environment 1ms)

kept sah_test_d4b8b08b022d for inspection
```

## Contract

Existing `GET /v1/orders/{orderId}`, `GET /v1/maker/orders` and maker actions returning an order view. For a 2,120-cent canceled order paid with 500 cents of goodwill, the maker receives this payment object after settlement.

```json
{
  "attempts": [{"attemptNo":1,"status":"succeeded","failureCode":null,"providerRef":null,"amountMinor":2120}],
  "refunds": [{"amountMinor":2120,"status":"settled","reason":"maker_canceled","settledAt":"2026-12-07T15:10:00.000Z"}]
}
```

The buyer sees `amountMinor: 1620` on the charge attempt with a provider reference. The buyer's refund includes `amountMinor: 2120`, `cardMinor: 1620` and `creditMinor: 500`.

## Requests to other lanes

Atlas to coordinate independent QA of the exact head and base plus required CI. CX-2 to assess whether any retained sandbox maker command receipts from before this fix require a separate replay safeguard.

## Known gaps

Previously stored idempotent responses can replay without rebuilding the order view. No historical data was read or changed. Verification used synthetic actors and fake payments only. Full CI and independent acceptance remain pending.

## Next ticket can start

Yes for independent QA and integrated sandbox checks. No live payment activation or formal acceptance follows.
