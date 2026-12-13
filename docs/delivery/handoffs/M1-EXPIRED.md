# M1-EXPIRED

## Done

On main 40423db6, a maker opening a new $21.20 request and leaving it through expiry still saw “You receive $16.80” and “You were not charged.” Earnings showed zero. See [Samsung capture](https://github.com/Sweets-Home/Sweets-Home/blob/a351525bd90d6f305b59c4f8da8176f3b079b1d6/docs/delivery/qa/m1-native13/native/expired.png) and #165 window history. English and Arabic mobile maker order details now omit the proceeds row on expiry or decline and identify the buyer as uncharged. Buyer detail and historical canceled amounts stay unchanged.

## Tests run

From apps/mobile on Windows with existing workspace dependencies.

```
node ../../node_modules/jest/bin/jest.js --runInBand receipt-freshness -t "unpaid order" --silent --testTimeout=15000
Tests:       4 failed, 9 skipped, 2 passed, 15 total
```

Before fix, all four maker assertions found proceeds in English or Arabic. Both buyer controls passed. First cold run without timeout option had a 5s setup timeout so the diagnostic rerun above confirmed all four failures.

```
node ../../node_modules/typescript/bin/tsc --noEmit
typecheck=0
node ../../node_modules/jest/bin/jest.js --runInBand --silent --testTimeout=15000
Test Suites: 22 passed, 22 total
Tests:       229 passed, 229 total
Snapshots:   0 total
Time:        84.064 s
```

## Contract

None. Display only. No provider, balance, permissions, schema or environment changes.

## Requests to other lanes

Independent review and integrated device retest. Repeat the window fixture from #165. Verify no maker proceeds after expiry and after declining a separate order in both locales. Confirm zero earnings.

## Known gaps

The physical Samsung showed the original failure. Updated render covered by component tests. Integrated device and Arabic human review pending.

## Next ticket can start

Yes for independent review. No Phase 1 closure.
