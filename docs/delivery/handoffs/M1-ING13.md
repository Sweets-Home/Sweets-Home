## Done

Omit the ingredient heading and value for an empty list. Preserve populated ingredients, declared allergens, cross-contact and the no-declaration notice. [Native evidence](../qa/m1-ing13/RESULTS.md).

## Tests run

From apps/mobile on Windows Node 24.21.

```powershell
node ../../node_modules/jest/bin/jest.js --runInBand --silent --testTimeout=20000 ingredient-heading
# Before fix 2 failed, 2 passed. After fix 4 passed.
node ../../node_modules/typescript/bin/tsc --noEmit
# Initially TS2345 on the test fixture. Added required fakeClient() and reran, exit 0.
node ../../node_modules/jest/bin/jest.js --runInBand --silent --testTimeout=20000
# Test Suites: 24 passed, 24 total
# Tests:       235 passed, 235 total
# Snapshots:   0 total
# Time:        100.041 s
```

From root, `node --import tsx docs/delivery/qa/m1-ing13/server.mts` printed ingredient-edc6a022 ready and Seller orders 0. Samsung EN and AR passed product and review checks.

## Contract

None. Checkout continues to supply an empty ingredient list. ListingDetail and OrderDetail supply the actual arrays.

## Requests to other lanes

Independent review against the current base. No money, data migration or permissions change.

## Known gaps

No new receipt or TalkBack run. Shared component coverage for populated arrays. All other matrix gaps remain.

## Next ticket can start

Yes for further QA. Phase 1 remains PARTIAL.
