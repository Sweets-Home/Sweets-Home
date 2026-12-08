# CI-AUDIT-GLOB-B · On-device Expo check after the lockfile regeneration

Lane CL-1, contributed by Ahmed Salah. Shared admission: reservation `ahmed-cifixb-mxeq3db9`, branch `cl1/CI-AUDIT-GLOB-B-device-check`, exclusive paths this handoff and `docs/delivery/handoffs/CI-AUDIT-GLOB.md`. Documentation only. It closes the known gap left by [CI-AUDIT-GLOB](CI-AUDIT-GLOB.md) (PR #108), whose regenerated lockfile moved Metro 0.87 → 0.88.

## Done

On 8 December 2026, the founder ran the app from integrated main `c60f572` (which includes PR #108) on a physical Android 17 phone in Expo Go, against the local sandbox API.

- **Build:** Expo 58.1.1 and Metro 0.88.1, started with `expo start --localhost --clear`. The Android bundle built from an empty cache with no errors (`node_modules\expo-router\entry.js`, 1,493 modules, 18.9 s).
- **On the phone (founder observation):** all four checks passed.
  1. The app opens and shows the market banner.
  2. A buyer persona signs in and the catalog lists makers and items.
  3. An item can be added and the basket opens.
  4. After signing out, Maker A signs in and sees the queue.

  No order was placed.
- **One Metro warning:** `@noble/hashes/crypto.js` is not listed in the package's `exports`, so Metro falls back to file-based resolution. The import comes from inside `@noble/hashes` 1.4.0 (`utils.js`), which is the same hoisted version as before PR #108. Resolution succeeds, and nothing on the phone was affected.

## Tests run (commands and results)

```sh
adb reverse tcp:3000 tcp:3000 && adb reverse tcp:8081 tcp:8081
npm run dev -w @sah/api                                   # sandbox API on :3000, /health 200
EXPO_PUBLIC_API_URL=http://localhost:3000 npm run start -w @sah/mobile -- --localhost --clear
                                                          # Android Bundled 18862ms, 1493 modules
adb shell am start -a android.intent.action.VIEW -d exp://127.0.0.1:8081 host.exp.exponent
```

The four founder observations on the phone are listed above.

## Contract

None.

## Requests to other lanes

- **CX-1:** the `@noble/hashes` exports warning is cosmetic. It goes away if `@noble/hashes` moves to a version that exports `./crypto.js`. That is optional, and outside this ticket.

## Known gaps

- Only Android in Expo Go was checked; iOS was not run. This is a smoke check of the bundler, not an A01–A12 acceptance case.

## Next ticket can start (yes/no and why)

**Yes.** The Metro 0.88 upgrade doesn't block mobile QA on Android.
