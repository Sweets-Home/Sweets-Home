# M1 device evidence: Android startup, persona, language and TalkBack

**Run:** 2 December 2026, by a founder on a physical phone, with Claude (CL-1) running the development server and recording results.
**Revision:** main `9f0ce8c5fc22ee76d0b4f1a4c8714031476809ff`; `apps/mobile` tree `8a58ecc44f2b62fea0cc0a7faae0105bab1b0777`, unchanged since M1 PR #22 apart from integration.
**Scope:** the M1 device criterion only (Plan 02 Task 4). This record does not verify M2/M3 journeys, any A01–A12 case, or bilingual approval of the draft Arabic copy.

## Setup

| Item | Value |
|---|---|
| Device | Salah's phone (physical Android phone) |
| OS | Android 17 |
| Client | Expo Go (store build), SDK 58.0.0, Hermes engine. Expo Go's own version number was not captured |
| App | Online Cook Portal 0.0.0, development build served by Metro over the local network, fixture API |
| Server | Windows 11 PC, Node 24.16.0, `npm ci` then `npm run start -w @sah/mobile -- --lan` |
| Pre-checks on the same checkout | `npm test -w @sah/mobile`: 4 suites, 22 tests passed. `npm run typecheck -w @sah/mobile`: exit 0 |

Metro bundled `expo-router/entry.js` (1,454 modules) for Android in about 18 seconds. The only log warning was the known `@noble/hashes` `./crypto.js` export fallback already listed in the M1 handoff; it did not affect the run.

## Results

| Check | Result | Observed |
|---|---|---|
| Startup | **Pass** | The app opened in Expo Go. The sandbox banner showed "Sandbox: test data and test payments only" and "API build fixture · Maryland pilot (sandbox)" |
| Persona sign-in | **Pass** | Choosing a persona opened Home with the persona name (for example "Buyer One (sandbox)"), the **Switch persona** button and the language button. Switch persona returned to the picker |
| Language switch | **Pass, with defect D-M1-01** | English ↔ Arabic switched every visible string, banner included. See D-M1-01 for alignment |
| TalkBack, English | **Pass** | Each element was announced with its text and role |
| TalkBack, Arabic | **Pass, with note N-M1-01** | After an Arabic text-to-speech voice was installed on the phone, TalkBack read the Arabic text and roles |
| VoiceOver (iOS) | **Not run** | No iPhone or iOS simulator was available. This remains open |

## Findings

### D-M1-01 · Arabic text is left-aligned (owner: mobile; fixed in M1-RTL)

In Arabic, the **English** button sits on the right as expected, but the sandbox banner text, the Home heading (the persona name) and the **تبديل الشخصية التجريبية** button label render left-aligned.

Suspected cause: `LocalizedText` in `apps/mobile/src/locale.tsx` sets `textAlign: 'right'` for RTL, while `LocaleProvider` also sets the container's layout `direction: 'rtl'`. On Android, React Native swaps `left` and `right` text alignment inside an RTL layout, so `right` renders as left. The unit test only checks the container's `direction`, so it does not catch the rendered alignment. Not yet confirmed by a fix and re-run.

### N-M1-01 · Arabic speech depends on the phone's text-to-speech voice (no code change)

Before an Arabic voice was installed, TalkBack announced only roles such as "button" in Arabic and skipped the text. After installing the Arabic voice (Settings → Text-to-speech → Install voice data), it read everything. This is device configuration, not an app defect. Keep it in the founder device checklist and any support notes for Arabic-speaking users.

### N-M1-02 · Market name stays in English in the Arabic banner

The Arabic banner shows "Maryland pilot (sandbox)" untranslated. Likely acceptable for a place name; leave it to the bilingual copy review.

## What remains for the M1 device criterion

- VoiceOver on an iPhone or iOS simulator with SDK 58.
- Integration of the D-M1-01 fix (ticket M1-RTL, `docs/delivery/handoffs/M1-RTL.md`). It was rechecked on the same Android phone before commit: banner, heading and button label are right-aligned in Arabic.

## Expected behaviour noted during the run

Persona display names are fixture data, not translated copy. "Buyer One (sandbox)" stays in English after switching to Arabic, and the maker persona's Arabic name stays in Arabic in English, the same way a real user's name stays as entered.
