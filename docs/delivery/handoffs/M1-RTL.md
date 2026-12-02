# M1-RTL · Fix right-to-left text alignment in the mobile shell (D-M1-01)

## Done

- Fixed device defect D-M1-01 from [`docs/delivery/qa/M1-device-evidence.md`](../qa/M1-device-evidence.md): in Arabic, the sandbox banner, the Home heading and the **Switch persona** label rendered left-aligned on Android.
- Cause: `LocalizedText` set `textAlign: 'right'` for Arabic, while `LocaleProvider` already makes the layout RTL. React Native mirrors `left` and `right` inside an RTL layout (`doLeftAndRightSwapInRTL`, on by default), so `right` rendered on the left.
- Fix: `apps/mobile/src/locale.tsx` uses start alignment (`'left'`) in both directions, with a comment explaining the mirroring. `writingDirection` is unchanged.
- Rechecked on the same Android phone (Salah's phone, Android 17, Expo Go SDK 58) after Fast Refresh: in Arabic, the banner, the heading and the button label are now right-aligned.

## Tests run (commands and results)

The new test was written first and failed on the old code:

```sh
npx -w @sah/mobile jest --runInBand __tests__/locale.test.tsx
# Expected textAlign "left", received "right" · Tests: 1 failed, 1 passed
```

After the fix:

```sh
npm test -w @sah/mobile             # 5 suites, 24 tests passed
npm run typecheck -w @sah/mobile    # exit 0
```

## Contract

None.

## Requests to other lanes

- **Atlas (board):** D-M1-01 is fixed and rechecked on Android. iOS VoiceOver for M1 remains open.

## Known gaps

- Not checked on iOS. React Native documents the same mirroring there, so the fix should hold, but it has not been observed.
- The mobile `web` target is not covered. It is not a launch surface yet.
- Persona display names are data, not translated copy. "Buyer One (sandbox)" stays in English in the Arabic interface, the same way a real user's name stays as entered.

## Next ticket can start (yes/no and why)

**Not yet for M2/M3 on device evidence alone.** This removes the Android alignment defect; iOS VoiceOver and M2's other dependencies remain.
