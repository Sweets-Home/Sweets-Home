# Strict A09 pressure proof

**Executed result: PASS, proposed for separate qualified acceptance.** This closes a genuinely missing automated proof, not a new oversell defect or a whole A09/device pass. Source main7ff4c9bb, Windows Node24.21, owned local PostgreSQL16.4/PostGIS3.4 image, track_commit_timestamp=on, fake provider only. Existing sandbox/data/configuration are untouched.

The old fixture released its control stock lock450ms after dispatch regardless of whether real admission had reached that lock, and discarded samples on failure. Its two failed runs remain historical. This separately admitted investigation inspected the actual admission order and exact `SELECT id FROM stock_items ... FOR UPDATE` query. The new runner retains every business/pressure assertion, retains all samples on failure, and starts the450ms controlled interval only after observing a real stock-lock waiter blocked by its known holder. The total lock duration must still stay below the unchanged10000ms admission timeout. This changes test orchestration and owned retention only; it does not modify application locks, policy, assertions or production code.

On this run, the first real stock waits appeared at778.980,810.650 and813.940ms, all later than the old450ms release. The new total lock durations were1242.742,1277.931 and1271.451ms. This supplies direct timing evidence for the fixture's race on this environment; it does not retroactively invent lost samples from older failures.

| Trial | Distinct buyers/references | Observed pool queue / stock waiters / direct control blockers | Held stock | Final stock | Result |
| --- | --- | --- | --- | --- | --- |
| 1 |100/100|90/4/1|1/1/0|0/0/0|PASS|
| 2 |100/100|90/4/1|1/1/0|0/0/0|PASS|
| 3 |100/100|90/4/1|1/1/0|0/0/0|PASS|

There are300 distinct authenticated purchase sessions and300 distinct actual fake payment-method references across the trials. Each trial has exactly one winner held then confirmed/captured2120 with payable1680;99 final insufficient-stock outcomes, zero loser capture and zero negative stock. Commit/hold/buffer/deadline, release-before5:00 and acceptance/payment/event/stock/journal/receipt identity checks remain in the full per-trial records. This does not supply missing native timing views or human day-12 proof.

Command: `node --import tsx docs/delivery/qa/m1-android-web-closeout-2026-12-11/strict-a09.mjs`, exit0. [Summary](pressure/2026-12-11T08-27-03-056Z/RESULT.json), [stdout](pressure.stdout.txt), [stderr](pressure.stderr.txt), [repeatable runner](strict-a09.mjs). Each timestamped trial JSON includes all100 safe synthetic references and observations; each trial-pressure.jsonl includes raw sampled pool counters and actual pg_stat_activity/pg_blocking_pids holder/waiter evidence. The observer uses the [PostgreSQL16 dynamic activity facilities](https://www.postgresql.org/docs/16/monitoring-stats.html).

Retained marker-owned databases: sah_test_9b21ac1ab90c, sah_test_e25b98ab7915, sah_test_e4921224bcfa. The ownership-checked retention replaces only the old cleanup's drop/absence assertions; all business and pressure assertions are retained. No uncertain hold, existing reservation, source artifact or older failure was deleted or weakened. Independent reviewer must assess the new observation gate and exact integrated source before accepting A09's automated portion.
