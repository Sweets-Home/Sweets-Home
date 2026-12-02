# A09 part-3 timing forks · 2 December 2026

Q3-A09 run by CL-1 for founder Ahmed Salah on the founder's PC. Synthetic personas and the fake payment provider only; no keys, provider calls or real payments. It completes the forks the [day-12 rehearsal](day12-rehearsal-2026-12-02.md) left open.

## Build and environment

| Item | Value |
|---|---|
| Source | `main` at `1099a74` (application code identical to the day-12 rehearsal build plus the mobile-only M2-FIX) |
| Database | Local PostgreSQL 16.16 with PostGIS 3.4.2 |
| API tests | `vitest run test/maker-queue.test.ts test/checkout.test.ts` in `apps/api`, each suite on its own owned run database |
| Live API | `apps/api/src/main-api.ts` on `127.0.0.1:3100`, `SANDBOX_CLOCK_START=2026-12-07T15:00:00.000Z`, `PAYMENT_PROVIDER=fake`, embedded worker on. A fresh seeded run database for every fork |
| Live driver | [`docs/qa/a09-live-forks.mts`](../../qa/a09-live-forks.mts): `node --import tsx docs/qa/a09-live-forks.mts [fork ...]` |

The sandbox clock keeps running in real time, so the live forks land within about 0.1 s of each target; the exact-millisecond variants are proved by the owned-PostgreSQL tests. A fork pauses the response-expiry handler by holding a row lock on that job (the worker claims jobs with `SKIP LOCKED`) and blocks release by holding the seller order row, the same method the API tests use.

## 1. Owned-PostgreSQL API tests

2026-12-02, **2 files, 167 tests passed** (`maker-queue` 26 on its own, then both files together). The A09 cases among them:

| A09 fork | Test | What it asserts |
|---|---|---|
| Accept at 15:34:59.999 | `maker-queue` › accepts at the last open millisecond and ignores subsequent response expiry | Clock set to 15:34:59.999: 202; after expiry runs at 15:35, still `accepted`, one operation, `order.accepted` only |
| 409 at 15:35, then expiry | `maker-queue` › closes both actions at equality before the expiry job has run | At 15:35:00.000 with expiry not run: `maker_pending`, no actions, accept and decline 409 `response_window_closed`; then `expired` / `maker_response_expired`, stock 1 / 0, no attempts |
| Release blocked until 15:06 | `maker-queue` › arms expiry from delayed actual release… | Release waits on the order row until 15:06; deadline 15:36, one expiry job created 15:06 due 15:36, one maker release notification |
| Cancel racing release | `checkout` › resolves a cancel/release race to one consistent outcome… | Cancel and drain at 15:05 together end `canceled` either way; a replayed release changes nothing; stock 1 / 0 / 1 |
| Multi-maker lock timing | `checkout` › starts each maker's five-minute buffer when that maker's stock hold is made (R2), 20 runs | A committed while B waits on its stock lock; clock +40 s; buffer ends exactly 15:05:00.000 and 15:05:40.000 in every run |
| Hidden until release | `checkout` › hides the request… / `maker-queue` › never reveals a cancellation during the buffer… | Maker sees nothing before 5:00; a canceled request stays hidden after the release worker runs |

## 2. Live API forks

Sandbox times on 2026-12-07. Every fork passed.

| Fork | Observed |
|---|---|
| Hidden at 4:59.9 (every fork) | 0.13 s before the five-minute mark: maker detail 404, not in the maker queue, buyer's only action **Cancel** |
| Accept in the last moment | Released 15:05:01.255, `maker_pending`, deadline 15:35:01.277 (30 min after actual release), 1 maker notification. Accept sent between 15:35:01.168 and 15:35:01.193 (84–109 ms before the deadline): accepted. After deadline + 5 s and jobs drained: `confirmed`, payment `succeeded`, 1 attempt, never expired |
| Closed at the deadline, then expiry | Expiry job paused (1 row locked). At 15:35:01.291, 19 ms past the 15:35:01.272 deadline: still `maker_pending` with no actions; accept and decline both **409 `response_window_closed`**. Expiry resumed: `expired`, `maker_response_expired`, stock 1 / 0 / 1, 0 payment attempts |
| Release blocked until 15:06 | Buffer ended 15:05:00.712. The worker's release waited on the held order row; maker detail still 404 at 15:06:00.731. Released at 15:06:00.731: `maker_pending`, deadline **15:36:00.759** (31.0 min after the buffer end, 30 min after actual release), 1 maker notification |
| Cancel racing release | Cancel and drain sent together just after 15:05 in **5 separate fresh runs**: cancel won the lock every time. Final `canceled` / `customer_free_cancel`, stock 1 / 0 / 1, 0 payment attempts, 0 maker release notifications. The release-first ordering was not observed live; the API test accepts both orderings and checks the release-first branch still ends canceled with the tray available |
| Multi-maker lock timing | Maker B's stock row locked; checkout for A + B. B's admission waited on the lock; A's order committed first; clock moved 40.010 s during the wait. Buffer ends **Maker A 15:05:00.822, Maker B 15:05:40.898** (gap 40.076 s: the 40 s move plus real elapsed time) |

## Notes

- **QA note (test gap, minor):** the API cancel/release race test checks the final status and stock but not payment attempts. The live run checked them (0). Owner: CX-2, add `attempts: 0` to that test.
- Each live fork leaves its seeded run database (`sah_test_*`) in place, as `npm run seed` does. They were not swept (T01 R4).
