# Plan 05 · Sandbox closure

**Proposed verdict — PASS for the agreed Android and web sandbox scope**, subject to independent acceptance of this exact PR head and base, protected checks and GitHub approval. The independent verdict belongs in the PR conversation. A merge alone cannot confer acceptance. No runtime behavior changes here.

Tested source [fe5c6697](https://github.com/Sweets-Home/Sweets-Home/commit/fe5c66971c74c4736129e1bcf10536d684d9eab4), tree `add159f236e5222ac7d0377cbe2f533a96b90dd4`. Evidence consolidated 26 December 2026 UTC. This page supersedes the open human-check statuses in the earlier snapshots. Those reports retain the limitations observed at each stage.

## Decision record

The founder explicitly deferred iPhone and VoiceOver (F11) and the camera-to-installed-app portion of F01. Both remain unverified. The founder later answered “Both passed” when asked specifically about Abdulrahman's TalkBack test and Ahmed's interactive bilingual test. These are human reports relayed in chat. No new recording, hardware identifier, precise execution time or per-control transcript accompanied that confirmation. It does not validate the earlier disputed four-star save.

## Evidence by requirement

| Founder check | Result and evidence |
| --- | --- |
| F01 | Browser landing and address cleanup passed on both camera paths. Custom scheme reached the installed app separately. Camera-to-app deferred. |
| F02 | Samsung share sheet opened and cancelled. No recipient or message delivery tested. |
| F03 | New synthetic signup retained A after B. A later existing login through B preserved A. See [signup](founders/ref.jsonl), [login](supplement/ref.jsonl) and [economics](observations.json). Resolve rows use a control buyer. |
| F04 | Five stars persisted through a Samsung cold restart and matched both browser languages. A different buyer had no edit access. |
| F05 | [Lost reply](founders/status.jsonl) after commit. Automatic replay left one three-star record. |
| F06 | Basic and Premium corrections passed. A $100 sale left $85 and $86 respectively. Allocations do not prove bank receipt. |
| F07 | 95% success and 4.80/5 displayed separately. No-history store displayed insufficient history. |
| F08 | Keyboard and policy preview passed. At 200% zoom both languages fit 591 CSS pixels. No policy published. |
| F09 | Human TalkBack PASS as reported. Independent of the [automated 150% text and label checks](supplement/RESULTS.md). |
| F10 | Human interactive bilingual PASS as reported for Ahmed, in addition to the earlier copy review. No claim of a particular remote fixture or time zone. |
| F11 | Deferred by founder. No installed iOS or VoiceOver pass. |
| F12 | Two clients on one synthetic order. Android saved four, Chromium's competing five received 409 and read back four. Ordered stale forms, no simultaneous human trial claimed. |

See [founder observations and two-client results](founders/RESULTS.md) and [supplement](supplement/RESULTS.md) for platform boundaries. [Ticket trace](TRACE.md) maps P05-01 through P05-20 and distinguishes broader A01–A12 gaps. [Integrated results](REPORT.md) cover the protected main build, isolated finance comparisons, regression tests and replay. [Prior decisions](DECISIONS.md) identify retrospective approvals. Database names and financial references in the technical exports belong to isolated synthetic fixtures. Local artifact paths describe provenance only.

## Scope after merge

- Keep producers off. No live activation, bank settlement, production identity verification or roadmap A-case verdict.
- Plan 03 owns upstream changed-order accounting. Recheck affected commission, statement and payout flows upon integration. Plan 06 owns enrolment transitions. Plan 07 owns production link association. External provider reconciliation remains separate.
- Revisit camera delivery with a verified domain and cold and warm scans. Revisit F11 on an installed iPhone with VoiceOver and larger text. Capture the landing, persisted review and spoken focus behavior.
- From the repository root run `node docs/delivery/qa/p05-close25h/check.mjs` for offline evidence checks. This validates saved observations without reopening databases or reproducing human tests.
