# Installed Android · Plan 05 follow-up

**PARTIAL.** Automated observations on 26 December 2026 UTC (25 December in Maryland). This supplements the [integrated report](../p05-resume25c/REPORT.md). It does not replace the [founder checks](../plan05/FOUNDERS.md), approve a release or start a shared producer.

## Tested versions

- Samsung SM-S928U1, Android 17, installed development client 0.0.0 (1), physical 1440 × 3120, initial font scale 1.0. ADB reported one authorized USB device. The binary was already installed. Its underlying build commit is unknown.
- Android JavaScript, packages and Metro source from `482ec7f52ac3e551af162dcabc9c44afd000c7e1`, tree `494476310372f246885c8048eac84fed943f13ea`. The app initially showed a load error before Metro was listening. After Metro readiness and reload the sandbox banner and both server identities were verified in the installed UI.
- Isolated fake Maryland pilot servers and Chromium from `938a45c99efd883b5034e052250f6d737eb5c7ef`, tree `fc87995c5a9f30719ebc679345dcc3238a41011f`. Premium used p05-human-938a45c9 and Basic used p05-basic-938a45c9 in distinct retained PostGIS databases. Node 24 and an artificial December clock. No difference in mobile, web or packages between the revisions. #289 changed payment code. These results do not exercise that API change or establish same-revision acceptance.
- [Observations](observations.json) contain selected Android UI labels and UTC capture times. App nodes only. Duplicate text, direction control characters and private identifiers were excluded. This text cannot prove visual order, clipping, contrast or actual speech. Browser observations are separate operator notes.

## Results and reproduction

| Check | Expected and observed | Evidence and limits |
| --- | --- | --- |
| F02 · PASS for cancellation | Maker A → Earnings → Weekly progress → Share my store. The Samsung system chooser opened. Android Back returned to the same maker with share controls. No recipient selected. | after-cancel plus observed Android ChooserActivityLauncher. No delivery to another application tested. |
| F04 · PASS for restart | Buyer One opened the completed Brownie tray ($21.20), submitted five stars once and saw Verified purchase. The operator reopened the portal from Recents dismissal. A new app process displayed five stars and Edit review. | review-en, restart-en. English and Arabic Chromium receipts separately showed five stars and no second submit. No claim of a full isolation sweep. |
| F05 · PASS for lost response | On a distinct Basic Brownie order one tap submitted three stars. The fixture withheld the first 201 after confirming one saved rating. Two POSTs reached the API 36 ms apart, both with one stored review. Reads and reopening showed three stars, including Arabic. | trace, lost-native, reopened-native, review-ar. Chromium separately showed the same three stars and no submit action in both languages. No manual resubmission or kill during this loss. |
| F06 · PASS for displayed corrections | Maker A, Earnings → Weekly progress, week of 7 December 2026, $100 sale. Premium $16 → $12 → $14 with +$4 and −$2. Basic $16 → $14 → $15 with +$2 and −$1. Both languages distinguished assignment to payout from bank receipt. The separate Premium acquired sale showed 8% of $18 ($1.44). | sale-en, sale-ar, adj-en, basic-en, basic-ar. The timestamps refer to America/New_York. See the separate financial rehearsal for batch amounts. |
| F07 · PASS for values | Before new reviews Maker A showed Recommended, 19 weighted points over 20 orders (95%) and ten reviews averaging 4.80/5. Maker B showed insufficient history, no measured percentage. | trust-en, trust-ar, empty-en, empty-ar. Test-only historical decisions and explicit refresh. |
| F12 · PASS for automated two-client conflict | Buyer One opened one Premium Date maamoul order in both clients. Android submitted four stars. Chromium submitted five from its previously opened form and received 409 with a status check. Fresh English and Arabic browser views and Android showed four stars. | double-en plus browser observations. This is an ordered stale-form test. No claim of simultaneous execution or two human testers. |

The temporary test harness extended the [rehearsal](../plan05/drill.test.ts.txt) after its replay assertions. It completed three additional orders with synthetic personas and explicitly refreshed both stores. No shared inventory or private payment setup was used. For Basic only, a Fastify onSend hook was scoped to one synthetic order's review route. It counted saved reviews and stars after each request, then withheld only the first successful POST response after verifying the saved count was one. The trace covers the first nine observations, including the automatic retry. It counts POST attempts separately from stored records. The temporary harness and Android driver are local diagnostic tools, not shipped app code.

## Still open

- F01 and F03 need a controlled camera/installed link path and verified new-account fixture. An HTTP localhost QR and a custom app scheme are different paths. No real contact or public development endpoint should be used.
- F08–F11 require actual founder keyboard zoom, TalkBack, bilingual evaluation and installed iOS/VoiceOver evidence. Preserve human reports separately. F12 still needs two people for the founder observation.
- Follow the [founder evidence format](../plan05/FOUNDERS.md#what-to-report). Earlier phone evidence, simulated access and browser results do not close these gaps. Retrospective reviews, Plan 03 integration, independent final acceptance and the other open gates in the integrated report remain separate.
