# M1-FEECOPY

## Done

Maker A → Earnings showed the internal fee code in English and Arabic after a full maker cancellation ([original evidence](https://github.com/Sweets-Home/Sweets-Home/pull/167)). Localized fee, fee correction, missing item, retained proceeds and unknown adjustment descriptions in mobile. Monetary values and calculation paths unchanged.

## Tests run

Windows, apps/mobile for Jest and TypeScript.

```
node ../../node_modules/jest/bin/jest.js --runInBand statement-copy --silent --testTimeout=20000
Tests: 2 failed, 2 total
```

Before change, both tests failed looking for the localized fee label.

```
node ../../node_modules/typescript/bin/tsc --noEmit
typecheck=0
node ../../node_modules/jest/bin/jest.js --runInBand --silent --testTimeout=15000
Test Suites: 23 passed, 23 total
Tests:       231 passed, 231 total
Snapshots:   0 total
Time:        93.897 s
```

From root with Docker and cached PostGIS image:

```
node --import tsx docs/delivery/qa/m1-feecopy/fee.mts native
Ready for Maker A earnings
```

Exited 0 after stop file. Replay with a fresh output label on a clean checkout. Requires the existing owned fixture harness, local loopback 33821, offline sandbox Metro and a dedicated test profile. Check the banner against checkout HEAD, then as Maker A inspect Earnings in English and Arabic. Restore language, leave the chooser, create stop.txt in the new output folder and remove only temporary routes.

**PASS** on Samsung SM-S928U1 Android 17 installed development shell, December 13 2026 ET. Branch build 2df4ae116f9756c99e0f74710524b88ebf823fff based on 6d15ab14. The fixture created a fresh $21.20 checkout, accepted, canceled with restock and settled one fake refund. ADB captured [English](../qa/m1-feecopy/native/fee-en.png) and [Arabic](../qa/m1-feecopy/native/fee-ar.png) showing localized card fee and negative 91 cents matching [readback](../qa/m1-feecopy/native/fee.json). Original #167 example used a $23.32 sale and negative 98 cents. Restored English chooser and removed both temporary USB routes. Retained isolated database.

## Contract

None. Display only. No changes to ledger, API, permissions or private configuration.

## Requests to other lanes

Independent review. Confirm bilingual wording with founders.

## Known gaps

Device evidence is from the fix branch. Native shell revision unknown. Remaining reason variants covered by component tests. No live or provider SDK run.

## Next ticket can start

Yes for independent review. Full milestone remains open.
