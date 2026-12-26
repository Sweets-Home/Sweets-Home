> Historical checkpoint. See [current scope and subsequent reports](../FINAL-VERDICT.md).

# Plan 05 · Founder observations

## F10 · Correction screenshots

**PASS for copy review only.** Ahmed reported that the [English](../../plan05/web/en-correction.png) and [Arabic](../../plan05/web/ar-correction.png) commission correction panels passed bilingual review. Scope included equivalent meaning, amounts, signs, percentages, reading direction and payout wording. This is a founder report on the supplied images. It does not establish interactive use, other screens, installed delivery or assistive technology results.

## F08 · Keyboard navigation

**PASS for header navigation.** Abdulrahman reported the English and Arabic keyboard test passed at 200% browser zoom on the p05-human-fe5c6697 demo. Actual viewport width was not reported. Policy preview and cancellation are separate observations.

## F08 · Policy preview

**PASS for the requested preview.** Abdulrahman reported the Global preview passed for 3/5 → 4/6, including affected markets and local effective times. The instructions called for closing without publishing. No separate Arabic preview, viewport width or independent audit of publication is inferred.

## F07 · Maker trust

**PASS as reported by Abdulrahman.** Maker A showed Recommended, 95% across 20 eligible orders and 4.80/5 across 10 verified reviews in English and Arabic. Maker B showed insufficient history rather than measured zero.

## F06 · Premium

**PASS as reported by Abdulrahman.** Maker A, week starting 7 December 2026. The $100 marketplace sale showed $16 original commission, +$4 and −$2 maker adjustments, $14 final commission and $86 proceeds. The check included Arabic signs and allocation versus bank receipt.

## F06 · Basic

**PASS as reported by Abdulrahman.** Maker A, week starting 7 December 2026. The $100 marketplace sale showed $16 original commission, +$2 and −$1 maker adjustments, $15 final commission and $85 proceeds. The qualifying week began 30 November. The check included Arabic amounts and signs.

## F01 · Samsung camera, app closed

**PASS for the web destination. BLOCKED for installed delivery.** Abdulrahman reported that the Samsung Camera opened Maker A in the phone browser with the portal closed. The installed portal declares its own online-cook-portal scheme. The sandbox QR uses the HTTP web origin. No referral URL or QR was retained. The open-app case and address cleanup need separate observations.

## F01 · Samsung camera, app in background

**PASS for the web destination. BLOCKED for installed delivery.** Abdulrahman reported that Maker A opened again in the Samsung browser with the installed app already running. Android resolved no portal activity for the sandbox HTTP route. No further scan required. Address cleanup remains to be checked.

## F01 · Browser address cleanup

**PASS for visible address cleanup.** Abdulrahman observed the English store page with a store identifier in the query string and no referral code or /r/ route. Both camera scans opened Maker A in the browser. Installed delivery remains blocked.

## F02 · Android sharing

**PASS for opening and cancellation.** Abdulrahman reported the installed Samsung sharing check passed for Maker A. No delivery to a recipient was tested.

## Automated supplement · fe5c66971c74c4736129e1bcf10536d684d9eab4

Samsung SM-S928U1 Android 17 via ADB and separate Chromium sessions on Windows. Local fake API p05-human-fe5c6697, isolated Basic fixture. No real purchases. No account details or link values retained here.

- F04 PASS. One five-star submission on Buyer One’s completed $21.20 Brownie order. Verified purchase and Edit review survived a cold process restart (13556 to 28784) and same-buyer sign-in. English and Arabic web receipts agreed. Buyer Two received 404 and had no edit action.
- F12 PASS for the two-client conflict. Two open forms on the same 1:10 Ghorayeba $15.90 order. Samsung saved four stars first. Chromium attempted five, received 409, then GET 200 and Check review status showed four. The phone also showed four. These were sequential writes from stale forms, not simultaneous human taps. The first isolated test suite finished 1/1.

## Isolated interruption and signup · p05-drop-fe5c6697

- F05 PASS. Fresh Basic database, new $21.20 completed order. One tap for three stars. The server dropped the first 201 only after verifying one committed row. The transport repeated POST once. Subsequent GETs and reopened Samsung screen showed one three-star review. English and Arabic Chromium showed three stars, verified purchase, Edit review and zero submit controls. See status.jsonl and f25-drop.json. The other three f25 files contain filtered native accessibility labels before and after cold restart and after the competing submission.
- F03 PASS for first-link attribution. A cold custom-scheme intent opened Maker A. A warm B intent resolved and signup still showed A. The real sandbox signup endpoint with synthetic identity verification returned 201. Database lookup found exactly one acquisition for A. Separate two-maker fixture assertions verified A acquired at 8% and B marketplace at 16%. Already signed-in Buyer One received no additional referral context or acquisition on opening A. Ordinary Brownie search showed Maker A. See ref.jsonl. Resolve rows check Buyer One, signup checks the new buyer. Link-before-login for an existing account was not repeated in the installed app.
- F01 PARTIAL. Android custom-scheme delivery worked. The camera opened HTTP in the browser twice. Automatic camera-to-installed-app delivery is BLOCKED on this localhost setup.
- F09 PARTIAL. Automated labels and saved states do not establish spoken output or the full large-text journey. The historical four-star report lacked matching persisted evidence. F10 remains limited to the reported bilingual review. F11 BLOCKED without an installed iPhone build.
- Second isolated suite passed 1/1. Returned to English persona selection before shutdown. Verified no reverse routes or test listeners on 3200, 34125 and 8107. Font scale 1.0, accessibility off. No shared activation or product edits. This is supplemental local evidence, not a formal gate decision.
