# Founder-reported status · 14 December 2026

Lane CL-1, contributed by Ahmed Salah. Shared admission `ahmed-fstatus-mxmevgmm`. **This is a founder report, not acceptance evidence.** No acceptance row changes status here. Independent QA decides each row from evidence on the integrated build (AGENTS.md rule 10).

## Reported complete by Abdulrahman Ibrahim

Ahmed Salah reports that Abdulrahman Ibrahim completed these founder checklist items, from [m1-fin13/FOUNDERS.md](m1-fin13/FOUNDERS.md) and [m1-auto13/FOUNDERS.md](m1-auto13/FOUNDERS.md), by 14 December 2026:

| Item | Checklist source | Rows it feeds | Details still needed for QA |
|---|---|---|---|
| **Independent setup on a separate computer.** Clean clone, `npm ci`, typecheck, full `npm test` on a throwaway PostGIS 16 database, restore drill with PostgreSQL 16 tools. | [Ahmed · independent setup](m1-fin13/FOUNDERS.md#ahmed--independent-setup) | P01.01 | Machine alias and OS, the exact merged SHA and lockfile hash, Node and PostgreSQL versions, the commands with exit codes, the test totals, and a dated statement. **The machine must be separate from the one used for the main evidence runs.** The 13 December verdict listed this procedure as still open. |
| **Supervised physical checks.** Connection loss and recovery mid-checkout with no duplicate, plus small-screen legibility and digit order in English and Arabic at enlarged text. | [Both founders · supervised checks](m1-fin13/FOUNDERS.md#both-founders--supervised-checks) | A01, E09, P02.03, D07, D12 | Tester, time zone, build, device and OS, designated order references, observed versus expected result, and redacted evidence filenames. |
| **Customer rejection wording decision.** The generic "could not place this maker's request; no charge" explanation, or an approved list of customer-safe reasons. | [m1-auto13/FOUNDERS.md step 3](m1-auto13/FOUNDERS.md#now) | Staff rejection copy (CX-4 and Product) | **Which option was chosen**, and any English or Arabic wording corrections. A change of policy needs its own implementation ticket and review. |

## Day-30 Stripe demo

Abdulrahman Ibrahim ran the joint day-30 Stripe test demonstration today, and Ahmed Salah observed. The 13 December verdict already records a founder walkthrough without signed Stripe evidence. **Abdulrahman will send the run details** (date, time and build; both order IDs; the amounts 2,120 charged, 1,680 earned and one 2,120 refund; `pi_…`, `re_…` and signed `evt_…` references; and whether the listener returned `[200]` and the API stored the events). They will be recorded separately. A08, E14, P02.05 and P02.06 stay open until QA accepts that evidence.

## Already complete on main

- The decision review and goodwill selection are complete, per the [13 December verdict](m1-integrated13/FINAL-VERDICT.md). Goodwill above $250 now needs an Owner plus a distinct Finance approver (#170).
