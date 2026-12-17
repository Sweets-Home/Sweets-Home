# Plan 04 · Samsung observations · 16 December 2026

Atlas exercised the installed Android portal using ADB UI Automator on a Samsung SM-S928U1, Android 17, 1440 × 3120. Existing development shell `com.anonymous.onlinecookportal` 0.0.0 code 1, binary SHA unknown. Metro 8099 served JavaScript from `6b3d1987925024c97917b779cb9580f36deadecb` (includes #216 and #217). Both isolated fake APIs displayed `qa-fddab8411f`, tree `fddab8411f6b2028c6257fbd60fa9634b0b85477`. Synthetic dates use the fixture clock. All amounts are USD.

## Observations pending independent acceptance

| Check | Expected and observed | Evidence |
|---|---|---|
| Buyer credit · PASS | Reserving $3 of $24 left $23.20 on card. After reopening in Arabic, release restored $24 available and zero held. $24.01 was invalid. Buyer Two saw no orders. | [Hold](reserved-en.png), [release](release-ar.png), [limit](credit-limit-ar.png), [other buyer](buyer-two-ar.png) |
| Delivery refund · PASS | For a **new** $23.20 credit reservation and $3 card portion, cancellation before dispatch returned $3 to card and $2 to credit. Both buyer locales showed $21.20 retained of $26.20. Maker receipts omitted funding details. | [Buyer EN](refund-en.png), [buyer AR](refund-ar.png), [maker EN](maker-en.png), [maker AR](maker-ar.png) |
| Maker statement · PASS | Schedule distinguished unavailable bank arrival from cutoff. After refresh, the failed attempt, returned balance and linked replacement appeared in English and Arabic. The fake provider reported $30.24 paid. Maker B saw zero. | [Schedule](schedule-ar.png), [history](refreshed-en.png), [Arabic text](native-excerpts.md), [other maker](maker-b-ar.png) |
| Missing item · PASS | After a committed first request and simulated 503, restart offered the same request. Replay retained one $19.08 obligation. Quantity two returned 409 with one unit left. Correcting to one in Arabic created the second $19.08 obligation. Neither was settled. | [Restart](reopened.png), [recovery](recovered.png), [refusal](refusal.png), [second](second-ar.png), [POST counts](replay.json) |
| Suspension · PASS | Maker A responded in English. After two different founders voted, the Arabic appeal moved to joint reconsideration with restrictions still active. Maker B could not retrieve that notice. | [Response](response.png), [appeal](appeal-status-ar.png), [Arabic text](native-excerpts.md), [denial](notice-denied.png), [database](reconciled.json) |

## Fixture boundaries and reconciliation

1. Source `a8f68282-7065-4812-9901-1086aa788daa`, delivery order `9687b907-01ea-4a2b-a61f-27a1f7d3c5a3`. The fixture used API calls for the second reservation, acceptance, Finance application and cancellation. A service drill drove allocation `f570aa07-f5a0-47e6-bdec-7d6c397d4b5f` through independent holds and replacement. Attempt `5c7aeaaf-8529-4ca9-8fa9-accf73ced756` failed. Replacement `386bc773-b1ee-405d-99e5-576f5520899b` produced one payout journal. The phone displayed the results.
2. Order `b6323080-fbde-4443-9500-cc87407ef332`, notice `7430f699-e844-41bd-a774-56ded5cca2db`. The hook logged server status 200 before substituting 503 on the first response. The fixture supplied the founder votes via API. **Export failed** on an incorrect column. Atlas checked the retained isolated database read-only by joining `refunds.reservation_id` to `refund_reservations.id` and reading ordered governance events. [Reconciliation](reconciled.json) records the two distinct refund IDs, unsettled status, two voters, execution and appeal.

## Execution limits

Each disposable harness used [the native runner](../plan04-integrated/check.ps1) with a different temporary journey script for the stages above. In PowerShell, `$d` identified that harness directory.

```powershell
$h='6b3d1987925024c97917b779cb9580f36deadecb'
$env:P04_FIXTURE_SMOKE='0'
pwsh -NoProfile -File "$d/check.ps1" -Base $h -Heads $h -Mode native
```

The stock journey alone will not reproduce those temporary fixtures or phone inputs. Screenshots are cropped. Two overlay frames were excluded and app-only text excerpts retained. Atlas reported temporary routes removed, English restored, font scale 1.0 and services stopped. This evidence excludes staff phone flows, TalkBack, iOS, real provider settlement and final milestone acceptance.
