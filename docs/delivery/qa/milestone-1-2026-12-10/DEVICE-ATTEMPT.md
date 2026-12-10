# Device preflight and native execution boundary

- Physical ADB detection: R5CX81QDEXJ, SM_S928U1/e3q. The phone was initially absent; the founder reconnected it and authorized QA on the unlocked app. Recheck showed device, not unauthorized/offline.
- `settings get system font_scale` returned1.0; `settings get global stay_on_while_plugged_in` returned0. `adb reverse --list` was empty. This audit changed none of these values or existing app data/draft/locale.
- The fresh unique-XML native snapshot stopped with Target app is not visible. The later focus read showed NotificationShade and mDreamingLockscreen=true. No unredacted screenshot of the lock/notification surface was exported.
- The current-main Metro launch command was automatically rejected with blocked by policy. It was first in a tool batch, so the following planned reverse/awake/navigation calls did not run. No bypass or credential handling occurred. The existing patched older runtime was not substituted for exact-main native acceptance.
- `run-missing.mts native-server` did create a separate marker-owned fake database sah_test_19e6233f037b and loopback3301 API; it stopped cleanly through its unique stop file at2026-12-10T05:50:00.338Z. The original API3000/Stripe TEST/Metro8081 services and private configuration were not altered.
- H09/H03 remain pending. iPhone and screen-reader execution were not available. Existing historical/patched-runtime device reports remain evidence for their recorded builds, not proof of every changed current-main path.
