# M1-DEVICE · Android device run of the M1 shell

## Done

- Ran the M1 Expo shell on a physical Android phone (Salah's phone), Android 17, in Expo Go (SDK 58.0.0) at main `9f0ce8c5`.
- Recorded startup, persona, language and TalkBack results in [`docs/delivery/qa/M1-device-evidence.md`](../qa/M1-device-evidence.md).
- Startup, persona sign-in and TalkBack (English and Arabic) pass on Android. One Arabic alignment defect was found (D-M1-01).

## Tests run (commands and results)

```sh
npm ci                              # added 1192 packages
npm test -w @sah/mobile             # 4 suites, 22 tests passed
npm run typecheck -w @sah/mobile    # exit 0
npm run start -w @sah/mobile -- --lan   # Android bundle built, 1454 modules
```

Device steps and observations are in the evidence file.

## Contract

None. No source or contract change.

## Requests to other lanes

- **Atlas (board):** record the Android device evidence against M1. The M1 device criterion stays partly open: iOS VoiceOver has not been run and D-M1-01 needs a fix and an Android re-check.
- **Founder device checklist:** add "install an Arabic text-to-speech voice before testing TalkBack in Arabic" (N-M1-01).

## Known gaps

- No iPhone or iOS simulator was available, so VoiceOver is untested.
- D-M1-01 has a suspected cause but no fix yet.
- Expo Go's own version number was not captured.
- No A01–A12 case is affected or passed by this run.

## Next ticket can start (yes/no and why)

**Not yet for M2/M3 on device evidence alone.** Android startup and TalkBack now have evidence, but iOS VoiceOver and the D-M1-01 fix remain. M2 also needs its other listed dependencies.
