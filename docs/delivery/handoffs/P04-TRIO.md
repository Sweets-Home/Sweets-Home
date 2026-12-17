# P04-TRIO · Delivery cancellations paid with a card and credit

## Done

Reproduced the payment states behind the [web](https://github.com/Sweets-Home/Sweets-Home/pull/212#pullrequestreview-6359473124) and [mobile](https://github.com/Sweets-Home/Sweets-Home/pull/214#pullrequestreview-6359478015) review holds. The [fixture](../qa/plan04-trio/credit-delivery.ts.txt) uses a fresh synthetic world for each case. Support proposes credit, Founder B approves, the buyer reserves it, Maker A accepts and Founder A applies the election as Finance. After confirmation the buyer cancels before dispatch. The customer gets the delivery fee back. The maker sees gross amounts only.

| Original total | Card paid | Store credit used | Card returned | Credit restored | Retained |
|---|---|---|---|---|---|
| $26.20 | $3 | $23.20 | $3 | $2 | $21.20 |
| $26.20 | $5 | $21.20 | $5 | $0 | $21.20 |
| $26.20 | $8 | $18.20 | $5 | $0 | $21.20 |

The second case has no explicit credit split in the refund record. The order total and the cancellation policy determine the retained amount.

## Tests run (commands and results)

PowerShell 7, isolated PostGIS 16, fake payments and retained test database. Use the repository root with the existing dependencies, cached image and listed Git objects. These heads correspond to #202, #205, #206, #210, #211, #212, #213 and #214 in that order. Omit Heads when testing a single integrated revision that includes the maker privacy change.

```powershell
$heads = @(
  '2f7fad24627b2ebe259f91e3ee3c89e811b8ec7f'
  '6354e84608217173fecf5f72c612ecd1e8814aba'
  '352c193a21054004a9f52500f959f75b8c0d5409'
  'ccaa34848a9810867c99e29932adc29ebb50b9d4'
  'ea4f4c9549a2c69206feef9726d7169aeac5f40a'
  '935ea12e3cbbbe7370c565e2fb3d62c92aeabe6b'
  '015497ba65e8d9a5752086d9d05923c43fce1d85'
  'bc2782876bf71133a99965b3d96f23906bb94bf8'
)
& ./docs/delivery/qa/plan04-trio/mixed-delivery.ps1 -Base 'bb5bb67d8d80a999a541e225cb8e302acc882242' -Heads $heads
```

```text
tree cab0fa425d7e8c381d6b97418a08c58249d6b831
Test Files  1 passed (1)
Tests  3 passed (3)
Duration  12.33s (transform 1.56s, setup 112ms, import 2.23s, tests 7.57s, environment 0ms)
kept sah_test_2dd4b3c0d4b0 for inspection
```

The API typecheck passed. [Synthetic receipt references](../qa/plan04-trio/receipts.json) identify the three orders. A separate run on the same candidate passed 51 tests in eight files across the existing delivery and fee fixtures, partial refunds, bank matching, recovery, payout retry and F04 recovery rehearsal. These are candidate results only.

## Contract

No endpoint changes. The fixture uses existing sandbox APIs. A settled refund of 500 minor units with 300 on the card and 200 restored as credit leaves 2120 retained.

## Requests to other lanes

CX-4 and CL-1 should verify English and Arabic wording for both audiences, including pending and fully settled delivery returns. Independent QA should check each corrected head against current main.

## Known gaps

The recorded tree predates corrections to the two receipt screens. These API checks cannot establish the screen wording, native accessibility, actual bank arrival or live provider readiness. Existing sandbox orders are outside the isolated test environment.

## Next ticket can start

Yes for client corrections and review. Keep Plan 04 open until integrated evidence is accepted.
