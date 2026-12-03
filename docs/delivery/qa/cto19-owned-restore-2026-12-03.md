# CTO19 · Owned A11 restore rehearsal

On 3 December 2026, independent Platform QA ran the real fenced API and worker, then recovered pending work in a separate owned fake-provider copy. Q1 steps 2 and 3 passed as a synthetic machine rehearsal. Named current-main PostgreSQL CI supports step 1. The final founder-run rehearsal and A11 acceptance remain pending. [A11 expectations](expectations.md#a11--stale-leases-and-fenced-restore) · [A11 case record](evidence/A11.md)

## Build and fixture

The runtime selection started at actual main `44216a7f58bc8fbfe81a773ccdf01f521c2c1ee3`, tree `50a842d24178abe20f6aefb5308024e9b09e39f6`. PR #103 then moved main to `721f2d8dd847928dffc08996525a40e5d6c4788d`, tree `923f78da51e1a8770f3c50ce329998d5cf1a2357`. Its four web/handoff changes are outside the 233 verified runtime, test and policy paths. All 233 blob identities and modes matched current main before and after, with manifest SHA-256 `79552954c76f3138392458114bc866d1228a573f1b14b900ebd4d4bd1c55af09`. [Integrated comparison](https://github.com/Sweets-Home/Sweets-Home/compare/44216a7f58bc8fbfe81a773ccdf01f521c2c1ee3...721f2d8dd847928dffc08996525a40e5d6c4788d)

The owned cluster used PostgreSQL and archive tools 16.16, PostGIS 3.7.0 and Node 24.22.3. Two setup attempts stopped before fixture creation, one because Unix socket creation was denied and one when the separate command session ended. The successful TCP-only run owned the loopback cluster, archive, source and restored copies from startup through verified shutdown.

The committed L6 owner helper and seed created a fresh source with seven synthetic people. Buyer One's 2,120¢ tray had been captured and then canceled by the maker through the normal API. The cancellation returned the tray to stock and left a due full refund. Buyer Two's second 2,120¢ tray was accepted, staging its charge. An authentic synthetic signed `charge.updated` request entered the normal event route for Buyer One's original captured charge. The `payment.start`, `refund.send` and `provider_event.process` jobs were due, ready, unleased and at zero attempts. Their payloads referenced the actual operation, refund attempt and persisted event.

Control totals and archive used the same exported repeatable-read snapshot. The two separately retained restored copies matched the source at restore, with each restored database OID and private ownership marker checked before and after archive load. Accepted L5 PR #57 had already exercised owned restore with both normal entrypoints in hosted PostgreSQL CI. This run also executed unchanged `runRestoreDrill` on the idle L6 source. It found all three genuine jobs, inserted zero synthetic probes, reported zero total differences and provider-job changes, and recorded two polls per entrypoint, healthy API, zero adapter and outbound attempts and clean shutdown. The drill's strict OID and owner-marker cleanup removed only its own temporary restored copy and associated archive. [Accepted L5 source](https://github.com/Sweets-Home/Sweets-Home/pull/57) · [L5 hosted PR CI](https://github.com/Sweets-Home/Sweets-Home/actions/runs/46805673647) · [L5 hosted push CI](https://github.com/Sweets-Home/Sweets-Home/actions/runs/46805669751)

## Step 2 · Restored provider fence

| Phase on the retained fenced copy | Successful polls | Factory / adapter / outbound attempts | State and readback |
| --- | --- | --- | --- |
| Normal API and embedded worker alone | Two, zero work | 0 / 0 / 0 | Healthy. Both buyers and Maker A read the same IDs and state as the source. |
| Normal dedicated worker alone | Two, zero work | 0 / 0 / 0 | Provider jobs and control totals unchanged. |
| Both normal entrypoints together | Two per process, zero work | 0 / 0 / 0 per process | Healthy. Readback, job state and control totals unchanged. |

The children used `RESTORE_FENCE=1`, requested Stripe mode and had no Stripe credentials or proxy variables. Module-resolution and load guards and the L5 fetch, HTTP, HTTPS, HTTP/2 and TCP probe were installed before importing either entrypoint. The only allowed socket was the owned database connection. A separate negative child confirmed the factory and outbound guards detected attempts. The standalone fenced-adapter test refused all 12 payment-port operations with zero network calls. The ordinary fenced phases made zero adapter calls. All four API/worker children exited successfully. The source/fenced comparison covered stock, captures, refunds, journals, payables and provider jobs.

## Step 3 · Fake recovery and replay

Before recovery the second copy matched the source totals. The harness used the canonical `FakePaymentProvider` and the normal job runner. The first Fastify instance found the restored signed event already recorded. The harness claimed a 60-second event lease and left its effect unapplied, closed the instance, started a new API instance and advanced the artificial clock by 60.001 seconds. Both instances ran within one Node process and the harness retained the provider fixture across them. This demonstrates API-instance recreation and PostgreSQL-backed job recovery. Provider persistence across an OS-process restart was outside the run.

The real runner reclaimed the event on attempt two, and the event handler retrieved the original fake charge once. The apply outcome was duplicate because that capture was already booked. The refund worker verified the same original capture independently. The stale owner's complete, fail and renew calls all returned false. The signed ingress replay returned duplicate, and another drain made no additional provider calls or local changes. The two due money operations each made one new fake provider call using the stable operation identity. Buyer Two's payment operation and queued attempt ordinal survived the restore, as did Buyer One's refund and reservation identities.

Authenticated real loopback HTTP through the contract client read both buyer and maker views in the source, fenced API phases, both recovery instances and after replay. The same original order and session IDs remained visible. Buyer Two's order became confirmed. Buyer One's canceled order showed its settled refund. The run did not use browser or physical device UI.

| Scoped control | Source and fenced copy | Separate fake copy after replay |
| --- | ---: | ---: |
| Orders | 1 accepted, 1 canceled | 1 confirmed, 1 canceled |
| Captures | 1 / 2,120¢ | 2 / 4,240¢ |
| Full refund | 2,120¢ due | 2,120¢ settled |
| Payables | 1,680¢ reversed | 1,680¢ pending, 1,680¢ reversed |
| All-fixture stock on hand / held | 9 / 1 | 8 / 0 |
| Journals | 4 | 7 |
| Unprocessed events | 1 | 0 |

The 4,240¢ total includes the historical 2,120¢ canceled capture. Recovery added one 2,120¢ capture, one 2,120¢ refund, one new stock commitment and one pending 1,680¢ payable. The canceled order's payable stayed reversed. The three added journals were capture, processing fee and refund settled.

## Step 1 · Current-main PostgreSQL CI

The exact main push at `721f2d8dd847928dffc08996525a40e5d6c4788d` ran PostgreSQL 16.4 and passed three `platform/jobs.test.ts`, 11 `platform/kernel.test.ts` and five `resilience.test.ts` cases. The jobs tests at lines 22 and 55 pause a worker before its guarded write, prove a reclaimed worker commits once and verify the row lock through a second connection during the same guarded transaction. The kernel cases at lines 69 and 84 verify the 61-second batch's later job is skipped and reclaimed once, and that stale completion, failure and renewal return false. These are the reported step 1 CI fixtures. The new local machine run adds the restored event lease chronology and stable charge/refund identities. [Exact main job](https://github.com/Sweets-Home/Sweets-Home/actions/runs/47112299746/job/144273944996) · [Jobs tests](https://github.com/Sweets-Home/Sweets-Home/blob/721f2d8dd847928dffc08996525a40e5d6c4788d/apps/api/test/platform/jobs.test.ts#L22) · [Kernel tests](https://github.com/Sweets-Home/Sweets-Home/blob/721f2d8dd847928dffc08996525a40e5d6c4788d/apps/api/test/platform/kernel.test.ts#L69)

## Commands and closeout

| Command or record | Observed result |
| --- | --- |
| `bash -n ./run-owned.sh` and `bash ./run-owned.sh` | The independent scratch launcher validated and ran the full owned drill. `node --import tsx ../a11-run.mts` used the verified source. |
| PostgreSQL 16.16 `pg_dump` and `pg_restore` | A private custom archive used the exported snapshot. Single-transaction restore with exit-on-error reproduced the control totals and pending jobs in both owned copies. |
| `node --import tsx --test --test-name-pattern='restore adapter refuses the full current payment port' apps/api/test/platform/resilience.node.ts` | The selected negative adapter test passed. |

Independent evidence is identified by the allowlisted `A11-runtime-QA.md` SHA-256 `50e906dcdd8d6bade88866829d473bfde34430ba321c9af8e3f5939369386c3f` and redacted `a11-evidence.json` SHA-256 `397b8ab47b85255516cff5f979c8bdaf556e2102082961e4cba9d044fb25d480`. The source and the two restored databases were retained. The owned postmaster was stopped after marker, path, PID and port checks. Status exit 3, no PID file and a refused loopback connection confirmed stop. All owned application processes had exited. Automatic sweeping stayed off. [Independent QA closeout](https://github.com/Sweets-Home/Sweets-Home/commit/c79d156717e9256c1a4243b18ffc96840fd80330)

## Remaining acceptance

The L5 and L6 records retain the final founder-run L6-seeded rehearsal. The machine run supplies steps 2 and 3 and current-main CI supplies the named step 1 checks. Founder execution and formal A11 acceptance remain pending. All payment results are synthetic. [L5 handoff](../handoffs/L5.md) · [L6 handoff](../handoffs/L6.md)
