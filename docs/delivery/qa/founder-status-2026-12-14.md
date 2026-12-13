# Founder-reported status · 14 December 2026

Lane CL-1, contributed by Ahmed Salah. Shared admissions `ahmed-fstatus-mxmevgmm` and, for the update, `ahmed-fstatusb-mxmfh6dh`. **This is a founder report, not acceptance evidence.** No acceptance row changes status here. Independent QA decides each row from evidence on the integrated build (AGENTS.md rule 10).

## Reported complete by Abdulrahman Ibrahim

Ahmed Salah reports that Abdulrahman Ibrahim completed these founder checklist items, from [m1-fin13/FOUNDERS.md](m1-fin13/FOUNDERS.md) and [m1-auto13/FOUNDERS.md](m1-auto13/FOUNDERS.md), by 14 December 2026:

| Item | Checklist source | Rows it feeds | Details still needed for QA |
|---|---|---|---|
| **Independent setup on a separate computer.** Clean clone, `npm ci`, typecheck, full `npm test` on a throwaway PostGIS 16 database, restore drill with PostgreSQL 16 tools. | [Ahmed · independent setup](m1-fin13/FOUNDERS.md#ahmed--independent-setup) | P01.01 | Machine alias and OS, the exact merged SHA and lockfile hash, Node and PostgreSQL versions, the commands with exit codes, the test totals, and a dated statement. **The machine must be separate from the one used for the main evidence runs.** The 13 December verdict listed this procedure as still open. |
| **Supervised physical checks.** Connection loss and recovery mid-checkout with no duplicate, plus small-screen legibility and digit order in English and Arabic at enlarged text. | [Both founders · supervised checks](m1-fin13/FOUNDERS.md#both-founders--supervised-checks) | A01, E09, P02.03, D07, D12 | Tester, time zone, build, device and OS, designated order references, observed versus expected result, and redacted evidence filenames. |
| **Customer rejection wording decision.** The generic "could not place this maker's request; no charge" explanation, or an approved list of customer-safe reasons. | [m1-auto13/FOUNDERS.md step 3](m1-auto13/FOUNDERS.md#now) | Staff rejection copy (CX-4 and Product) | **Decided (Ahmed Salah, 14 December 2026): keep the existing generic "no charge" explanation for now.** No implementation change is needed. Staff free text stays an internal audit note. Specific customer-safe reasons can be proposed later as a separate ticket. |

## Day-30 Stripe demo

Abdulrahman Ibrahim ran the joint day-30 Stripe test demonstration on 14 December 2026, and Ahmed Salah observed. **The founders report it done** and will not repeat it. Abdulrahman's Stripe listener showed HTTP `[200]` for the delivered events. The terminal was closed afterwards, so **no order IDs, amounts, `pi_…`, `re_…` or `evt_…` references were retained** from that run.

The founders consider the demo complete. Without retained references, QA cannot match this run to the integrated build or the Stripe balance transactions. A08, E14, P02.05 and P02.06 therefore stay for QA to decide. If QA needs them, the references are normally still available without repeating the demo: in the Stripe Dashboard (test mode → Payments and Events, filtered to 14 December) and in the `provider_events`, `payment_attempts` and `refunds` tables of the sandbox database used for the run.

## Already complete on main

- The decision review and goodwill selection are complete, per the [13 December verdict](m1-integrated13/FINAL-VERDICT.md). Goodwill above $250 now needs an Owner plus a distinct Finance approver (#170).
