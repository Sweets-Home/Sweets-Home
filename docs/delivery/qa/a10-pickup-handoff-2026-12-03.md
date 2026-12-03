# A10 pickup handoff · 3 December 2026

Q3-A10 run by CL-1 with founder Ahmed Salah on the founder's PC and Salah's phone. Synthetic personas and the fake payment provider only; no keys, provider calls or real payments. Pickup codes below are synthetic sandbox values.

## Build and environment

| Item | Value |
|---|---|
| Source | `main` at `dd1e492` |
| Database | Local PostgreSQL 16.16 with PostGIS 3.4.2 |
| API tests | `vitest run test/handoff.test.ts` in `apps/api` on its own owned run database |
| Scenarios | `npm run scenarios -w @sah/api` |
| Live API driver | [`docs/qa/a10-live-handoff.mts`](../../qa/a10-live-handoff.mts) on a fresh seeded database, API on `127.0.0.1:3100` with the sandbox clock from 15:00 |
| Device run | Mobile app (Expo Go) on Salah's phone, Android 17, USB (`adb reverse` 3000/8081), against the local sandbox API on `127.0.0.1:3000`; web app (`SAH_WEB_BACKEND=real`) in Chrome as Buyer Two |

## 1. Owned-PostgreSQL API tests

**18 passed.** They cover: codes per order with leading zeros kept; safe comparison of unequal lengths, whitespace and Unicode; only the customer reads the code and only the maker submits it, only while confirmed; wrong attempts commit and a replay is answered once; the 15-minute lock starts on the fifth wrong attempt and ends exactly at its boundary; two correct submissions serialize to one completion with charge, ledger and stock unchanged; independent parties each confirm once and only both complete it; the same person as buyer and maker records one confirmation and cannot use the code; a code racing the final confirmation completes once; support review needs a genuine request, a reason, current market authority, an independent reviewer and evidence; completion rolls back if the payable can't be earned.

## 2. Scenario S5

`npm run scenarios -w @sah/api`: **9/9 passed**, including **S5 Pickup proof earns one payable**.

## 3. Live API run

Fresh seeded database, sandbox times on 2026-12-07. **13/13 checks passed.**

| Check | Observed |
|---|---|
| Two confirmed Brownie tray orders from different buyers | Each charged 2,120 with 1 capture; payable pending 1,680 |
| Codes | Six digits, different per order |
| Only the owning buyer reads the code | Buyer Two 404, Maker B 404, Maker A 404 |
| Only Maker A submits it | Buyer Two 404, Maker B 404 |
| Order 2's code on order 1, then four wrong codes | Each 422 `invalid_code`; attempts left 4, 3, 2, 1, 0 |
| Locked after the fifth wrong attempt | Even the correct code 429 `code_locked`, `retryAt` 15 minutes on; still 429 at 14 minutes |
| At unlock, the correct code twice at once | Both 200 `completed`: one `alreadyCompleted: false`, one `true`; again after refresh `true` |
| Effects | 1 handoff (`code`), payable earned 1,680, 1 capture, payment attempts 1 → 1, stock movements 1 → 1 |
| Statement and buyer | One statement line, `verified_handoff`, earned; buyer sees `completed` |
| Buyer confirms twice, then from a second session on the same account | `pending_other_party` each time; order stays `confirmed`, no handoff |
| Maker A confirms independently, then replays | `completed` once (`dual_confirmation`), payable earned for the full amount due (1,512 for the maamoul box); the replay returns `completed` with nothing added |
| Buyer confirmed; maker confirmation and correct code sent together, then both replayed | One handoff, payable earned, 1 capture |

## 4. Device run

Three confirmed Maker A orders, all bought by Buyer Two, prepared through the API. The leading-zero code came from a batch of eleven confirmed orders (codes derive from order ids, so the batch was searched for one starting with 0).

| Order | What was done on the phone | Server record afterwards |
|---|---|---|
| Brownie tray + Date maamoul box, 40.28 | Maker A, **Arabic locale with TalkBack on**, entered code **000269** as Arabic digits **٠٠٠٢٦٩** | `completed` by `code` at 17:44:53, first try (0 wrong attempts), 1 handoff, payable earned 31.92 |
| Date maamoul box, 19.08 | Maker A, English, entered **940418** in Western digits | `completed` by `code` at 17:47:16, first try, 1 handoff, payable earned 15.12 |
| Brownie tray, 21.20 | Buyer Two tapped **Confirm handoff** twice (waiting for the maker), then Maker A tapped **Confirm handoff** | `completed` by `dual_confirmation` at 18:11:21; exactly one customer and one maker confirmation; payable earned 16.80. The web, signed in as Buyer Two, then showed **Picked up** |

## Findings

- **F-A10-01 · Web real mode has no buyer pickup actions (web).** For a confirmed order the API offers the buyer `show_handoff_code` and `confirm_handoff`. The web in real mode only enables cancel, accept and decline (`apps/web/src/components/order.tsx`, `realOrderActions`), so Buyer Two saw "Show this code to the maker at pickup." with no code and no buttons. A real-mode web buyer can't show the code or confirm pickup. Owner: CX-4.

## Not covered

- What TalkBack announced for the code field and the submit button was not recorded.
- The maker statement screen on the phone was not checked; the statement was checked through the API.
- Same account on two physical devices: tested with two sessions through the API, not two phones.
- Support review on a device.
- Device checklist rows 11, 13 and 19: the checklist (`docs/qa/p1-device-checklist.md`) is not written yet (W6 and CX-4).
