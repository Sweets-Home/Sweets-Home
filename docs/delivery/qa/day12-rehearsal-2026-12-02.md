# Day-12 founder rehearsal · 2 December 2026

Q3 rehearsal of gate G4 ("two buyers and the last tray; cancel at 4:59; a fresh order at 5:00"), run by founder Ahmed Salah with CL-1 on the founder's PC. Synthetic personas and the fake payment provider only; no keys, provider calls or real payments.

## Build and environment

| Item | Value |
|---|---|
| Source | `main` at `ac3f46ad69dc78caaf5b83474769e46ca282ceda` |
| Database | Local PostgreSQL 16.16 with PostGIS 3.4.2; a fresh seeded run database (`npm run seed -w @sah/api`) for the live run |
| API | `npm run dev -w @sah/api` with `SANDBOX_CLOCK_START=2026-12-07T15:00:00.000Z`, `PAYMENT_PROVIDER=fake`, embedded worker |
| Buyer One client | Mobile app (Expo Go 58.0.5) on Salah's phone, Android 17, linked over USB (`adb reverse` 3000/8081), `EXPO_PUBLIC_API_URL=http://localhost:3000`, English |
| Buyer Two client | Web app (`npm run dev -w @sah/web`, `SAH_WEB_BACKEND=real`, Chrome on the same PC), English |
| Clock control | Founder A persona via `POST /v1/dev/clock/advance` and `POST /v1/dev/jobs/drain` |

## 1. Backend founder scenarios

`npm run scenarios -w @sah/api` on its own owned database, 2026-12-02T20:13:16Z, 63.9 s, **all nine checks passed**. The private JSON evidence file stays under the git-ignored `evidence/runs/`.

| Check | Result |
|---|---|
| S1 Pickup charge, payable, signed event replay | Pass: 2,120 charged once, 1,680 payable, 1 capture, 1 stock commit, 10 signed deliveries |
| S2.1–S2.3 100 distinct buyers, one tray (three runs) | Pass each run: 100 submitted and settled, 1 held order, 1 stock commit, final on hand 0 and held 0 |
| S3 Free cancel at 4:59, fresh release at 5:00 | Pass: canceled at 299 s, fresh release at 300 s, 0 charged orders |
| S4 Retry window and one late-capture refund | Pass: 300 s window, 1 refund of 2,120 |
| S5 Pickup proof earns one payable | Pass: wrong code 422, 1,680 earned, 48 h eligibility |
| S6 Maker cancel, owed cash, separate goodwill | Pass: 2,120 refund, 91 processor cost, 1,200 owed, 500 goodwill, aggregate 1,700 |
| S7 Reconciliation one-cent difference | Pass: difference 1, final fee 92, 0 open exceptions |

The runner itself reports every A01–A12 case as pending further evidence.

## 2. Live two-client rehearsal (real API)

Fresh seed: Maker A's Brownie tray has exactly 1 unit. Times are sandbox UTC on 2026-12-07.

| Sandbox time | Step | Observed |
|---|---|---|
| 15:10:54 | Buyer Two (web) and Buyer One (phone) both reviewed and placed the last tray | Buyer Two's request was admitted and held (buffer end 15:15:54.8); Buyer One's request at 15:11:35 was recorded and rejected `insufficient_stock`. Stock went 1 → 0, never negative. The phone showed "Someone else just took the last one." |
| 15:15:53.87 | One second before Buyer Two's five-minute mark | Buyer Two saw `held` with **Cancel**. Maker A's queue was empty and `GET /v1/orders/:id` as Maker A returned **404 `order_not_found`** |
| 15:15:53.94 | Buyer Two canceled with the current version | `canceled`, `customer_free_cancel` |
| 15:15:56.94 | Past the original release, jobs drained (2) | Maker A still had nothing (empty queue, 404). The order had **0 payment attempts and 0 refunds**. Brownie tray available again: 1 |
| 15:24:44 | Buyer One placed a fresh request (Brownie tray + Date maamoul box, 4,028) from the phone | Admitted and held, buffer end 15:29:44.2 (see finding F-Q3-02 for why the contents included the maamoul) |
| 15:29:43.25 | One second before release | Maker A: 404 and an empty queue |
| 15:29:44.8 | Released and drained (2 jobs) | `maker_pending` with **Accept / Decline**, reply deadline **15:59:44.788**, 30 minutes after the actual release. Maker A saw the request under Requests on the phone |

The 4:59 and 5:00 checks were driven through the same API the clients use, in one quick sequence, because the sandbox clock keeps running in real time and a manual tap cannot land at exactly 4:59.

## Findings

- **F-Q3-01 · Mobile basket quantity (mobile, minor).** After a fully rejected request the basket keeps its line, as designed for a retry. Adding the same listing again silently raised the quantity to 2 and the server correctly rejected 2 trays against 1 in stock (`insufficient_stock`, `available: 1`). The mobile basket has no quantity control (web has − and +), so this is easy to miss; the review showed the doubled total. Owner: CL-1.
- **F-Q3-02 · A fully rejected checkout still claims the basket (server/checkout, needs a decision).** Buyer One's first request (15:11:35) was rejected for every maker and created no order. A fresh request for the same contents at 15:16 and later was answered with that old purchase as `claimedBy` (`registration.ts` returns the active family claim), so no new order could be placed for about 30 minutes even though the tray was back in stock. R4-A6 clearly covers a claim that is still pending or placed orders; whether a claim that placed nothing should block is for CX-2 (O4) and the founders to decide. Owner: CX-2, with CX-4 for client wording.
- **F-Q3-03 · Mobile loop on a claimed, all-rejected result (mobile).** Because of F-Q3-02 the phone's basket, on every open, recovered the stored claimed result and navigated to it; that screen shows "already sent from your other device" with only **Done**, so the buyer had no way forward short of changing the basket. Owner: CL-1 (follow-up ticket).
- **F-Q3-04 · Web result page appeared late (web, minor).** Buyer Two's **Place request** created the held order on the server; four seconds later the page still showed the basket, and later the tab was on the result page for that purchase. The delay was not measured. Owner: CX-4, to check whether navigation waits on a slow step.
- **F-Q3-05 · Expo Go first load.** Seen in M2-API and not repeated here: the app needed a clean relaunch after the USB link was restored. No code change.

## Not covered today

- A09 forks: accept at 15:34:59.999; accept at exactly 15:35 (`response_window_closed`) then expiry; release blocked until 15:06; cancel racing release; multi-maker lock timing (15:05:00 and 15:05:40).
- Arabic locale and screen readers during the rehearsal; iPhone.
- The device checklist (`docs/qa/p1-device-checklist.md`) is not written yet; it belongs with W6 and CX-4.
- Day-30 rehearsal: needs F5's Stripe TEST proof and M4/W7.
