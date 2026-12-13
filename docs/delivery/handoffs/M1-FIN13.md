## Done

P1 financial evidence on main 6d15ab14. [Results](../qa/m1-fin13/RESULTS.md) and [founder steps](../qa/m1-fin13/FOUNDERS.md). No changes to application code or permissions.

## Tests run

PowerShell from a clean dependency-installed checkout with Docker and local postgis/postgis:16-3.4. Use new output names per rerun. Set PLAYWRIGHT_MODULE to installed Playwright index.mjs and CHROMIUM_BIN to Edge. Use an unused 33821. No project .env.

```powershell
$q='docs/delivery/qa/m1-fin13'
node --import tsx "$q/suite.mts" focused
# 13 304 1
node --import tsx "$q/suite.mts" recovery restore
# 1 4 1
python "$q/restore.py" linux
# 5 passed, exit 0
node --import tsx "$q/matrix.mts" final roles reserved race same dual parallel cash1500 cash1501 cash7500 cash7501 cash25000 cash25001
# 12 PASS
node --import tsx "$q/matrix.mts" allocation alloc
# alloc PASS
node --import tsx "$q/matrix.mts" deferred delayed
# delayed PASS
$env:QA_PHONE='1'
node --import tsx "$q/screens.mts" web refund spring fall december
# refund PASS staff, spring PASS web 2026-03-09, fall PASS web 2026-11-02, december PASS web 2026-12-08
node "$q/verify.mjs"
# PASS 18 fixtures and 305 cases across Windows and Linux. Inspect screenshots separately.
```

The Linux command packages the inline drill used here with a fresh output label. Requires cached node:24-slim, PostGIS image and npm package access for installation. Test runtime uses network none. Trust-mode Windows fixture diagnostic failures retained. For web alone omit QA_PHONE. For device mode use the same sandbox dev build pointing to localhost:33821 via USB, open Buyer One → My orders → Maker A. At failed.png and settled.png capture the same receipt separately by ADB, masking status and pickup location. Create an empty failed.go then settled.go in the new output folder after each respective capture, reopening the receipt after the retry. Restore routes and persona. Offline verifier uses the original filenames.

## Contract

None changed. Existing sandbox driver and public API.

## Requests to other lanes

Independent QA to assess the exact head and base. Founders to use the linked checklist.

## Known gaps

Phase 1 partial. No real provider, human or second machine claim. See results for Windows fixture limitation and native refresh scope.

## Next ticket can start

Yes for serial review. No milestone closure until integrated evidence is accepted.
