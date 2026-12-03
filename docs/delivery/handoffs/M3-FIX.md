# M3-FIX · Maker pickup-code lock message

Lane CL-1, contributed by Ahmed Salah. Shared admission: reservation `ahmed-m3fix-mx6w5xtq`, branch `cl1/M3-FIX-code-lock`, exclusive paths `apps/mobile/` and this handoff. Fixes finding F-A10-02 from [`docs/delivery/qa/a10-recheck-2026-12-03.md`](../qa/a10-recheck-2026-12-03.md) (device checklist row 11).

## Done

- On the maker's pickup-code screen (`apps/mobile/src/components/CodeEntry.tsx`), once no attempts are left (a 422 `invalid_code` with `remainingAttempts: 0`) or the server reports the lock (429 `code_locked`):
  - it shows "Too many attempts. Try again later." (an alert for screen readers) in place of "0 attempts left";
  - it disables **Complete pickup**.
- Typing a different code clears the lock state and turns the button back on, so the maker can try again once the 15-minute lock has ended. The server still decides whether the order is locked.
- No unlock time is shown: the server returns `retryAt` only on the 429, and device and sandbox clocks differ.

## Tests run (commands and results)

```sh
npx -w @sah/mobile jest --runInBand __tests__/maker.test.tsx -t "pickup code"   # before the fix: 2 failed, 2 passed; after: 4 passed
npx -w @sah/mobile jest --runInBand                                            # 14 suites, 87 tests passed
cd apps/mobile && npx tsc --noEmit                                             # no errors
```

New tests in `apps/mobile/__tests__/maker.test.tsx`:
- 0 attempts left shows the lock message and disables Complete pickup;
- a 429 `code_locked` disables it until a new code is typed.

Checked on Salah's phone (Android 17, Expo Go) as Maker A against the local sandbox API, twice on fresh orders. After five wrong codes the lock message appeared straight away and the button was greyed out; changing a digit turned it back on. The server recorded 5 failed attempts and a 15-minute lock on both orders.

`main` now declares `@react-native-async-storage/async-storage` for mobile; a local `npm install` was needed before the tests would run.

## Contract

None changed.

## Requests to other lanes

- **QA (CL-1 / Q3):** record the device checklist row 11 retest as passing once this merges.
- **CX-2 (optional):** returning the unlock time with the fifth rejection would let clients show when to try again.

## Known gaps

- What TalkBack read for the lock message was not recorded.
- iPhone and VoiceOver not checked.

## Next ticket can start (yes/no and why)

**Yes.** Row 11 can be marked passing in the checklist; A10 then waits on row 13 and screen-reader notes.
