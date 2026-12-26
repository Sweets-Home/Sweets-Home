> Historical checkpoint. See [current scope and subsequent reports](FINAL-VERDICT.md).

# Plan 05 · Evidence map

Candidate [fe5c6697](https://github.com/Sweets-Home/Sweets-Home/commit/fe5c66971c74c4736129e1bcf10536d684d9eab4). See [the verdict](REPORT.md) for the distinction between current execution, reused coverage and human acceptance. No A-case is marked passed by this file.

## P05-01 through P05-20

The independent reviewer matrix25e mapped all 20 application tickets. Counts below are file-level counts where reported from the [preceding identical-source CI](https://github.com/Sweets-Home/Sweets-Home/actions/runs/51808338476/job/160167289699), not additional tests to add to this build. See the [API suites](https://github.com/Sweets-Home/Sweets-Home/tree/fe5c66971c74c4736129e1bcf10536d684d9eab4/apps/api/test/plan05) and [ticket handoffs](https://github.com/Sweets-Home/Sweets-Home/tree/fe5c66971c74c4736129e1bcf10536d684d9eab4/docs/delivery/handoffs).

| Ticket | Evidence | Scope and limitation |
| --- | --- | --- |
| 01 | upgrade (17), migrations 031–033 | Populated and interrupted upgrades |
| 02 | policies (22), policy-expiry (8) | Scoped notices and expired authority |
| 03 | links (20) | Expiry and first link. Camera delivery open |
| 04 | signup (22) | Synthetic identity, merge, recovery. Cross-device verified signup open |
| 05 | rates (18) | Six rates, expiry, dated entitlement fixtures |
| 06 | confirmation-writer (15), capture (23) | Opt-in split, immutable estimates, retry, failure and restart |
| 07 | qualification (21), revision-basis (11) | Completion and refunds. Final changed-order accounting depends on Plan 03 |
| 08 | weeks (23), projection-weeks (7) | Local cutoff, DST, location and close |
| 09 | benefits (18), payout batches | Activation, grace and prospective cadence. Plan 06 owns enrolment |
| 10 | recompute (19) | Original beneficiaries, discount, reversal. Unsupported invoice held |
| 11 | postings (30), tier-post-restart, recovery/tier, concurrent.json | One balanced credit and debit per history. Test allocations only |
| 12 | trace (17), tier-recheck (17) | Statement and Finance review with explicit recheck |
| 13 | reviews (16), trust-drill, W6 | One rating, lost response and other-account refusal |
| 14 | score (13) | Appeals and corrected windows with synthetic rulings |
| 15 | badge (9), registry (4), projections | Sample boundary, restrictions and expiry. Explicit test delivery |
| 16 | discovery (7), trust-drill | Relevance, availability and privacy |
| 17 | contracts plan05 (30) | Legacy and current shapes, scope and recovery |
| 18 | web flows (31), Chromium | Recovery, operator keyboard and zoom. Human review open |
| 19 | mobile plan05, [Samsung supplement](https://github.com/Sweets-Home/Sweets-Home/pull/290) | Installed observations only for identified combinations. Human and iOS gaps remain |
| 20 | observations.json, concurrent.json, main CI, independent reviews | Current scope in REPORT.md. Final acceptance remains partial |

## Roadmap regression evidence

These are cross-plan evidence gaps under the [roadmap](https://github.com/Sweets-Home/Sweets-Home/blob/fe5c66971c74c4736129e1bcf10536d684d9eab4/docs/superpowers/plans/2026-11-19-00-roadmap.md). They do not mean twelve Plan 05 defects.

| Case | Automated support | Additional evidence before a complete A-case verdict |
| --- | --- | --- |
| A01 | Checkout and PG16 recovery | Native interruption, child admission, session and multi-client trace |
| A02 | Confirmation, cancellation and recovery | Both clients across dispatch and restart |
| A03 | Deadline and lock waits | Buyer and maker cutoff and late-result views |
| A04 | Retry, same-attempt and SDK suites | Integrated authentication and card replacement |
| A05 | Reconciliation, remedies and approvals | Fee revisions and reserved balances across views |
| A06 | Approvals and authority | Staff and customer threshold, actor and revision trail |
| A07 | Split, changed offer, claim and contracts | Installed consent, original card and concurrent revisions |
| A08 | Fake order and separate earlier provider contract | [Founder demo already reported complete](https://github.com/Sweets-Home/Sweets-Home/blob/fe5c66971c74c4736129e1bcf10536d684d9eab4/docs/delivery/qa/founder-status-2026-12-14.md). Its references and balance links were not retained. The earlier $21.20 contract with $0.91 fee and $20.29 net belongs to a different run |
| A09 | Load and queue tests | Both client timing and timeout |
| A10 | Handoff and earned payable | Paired client lock, unlock and concurrent confirmations |
| A11 | Jobs, factory and resilience | Stale worker and restored readback |
| A12 | Reconciliation including DST and late imports | Staff rerun and founder/provider matching |
