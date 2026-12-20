# P03-DECISIONS · Founder policy decisions for Plan 03

Lane CL-1, contributed by Ahmed Salah. Shared admissions `ahmed-p03dec-mxr5hdfb`, `ahmed-p03decb-mxr5pr9f` and `ahmed-p03decc-mxr5so4z`, branch `cl1/P03-DECISIONS-founder-policy`. Paths: this handoff and `docs/delivery/qa/p03-founder-decisions-2026-12-17.md`. Documentation only.

## Done

- Recorded Ahmed Salah's 14 policy decisions for Plan 03 in [p03-founder-decisions-2026-12-17.md](../qa/p03-founder-decisions-2026-12-17.md), with sources, reasons and affected tickets.
- Checked them against specification pages 9–14, 24 and 26, the backlog, the decision log and Plan 03.
- Added Ahmed's answers on required location, the second location record and what happens if it is missing, 180-day location retention and deliveries that fail after closing, with a technical check from the Expo and Android documentation.
- Marked where they differ from the 11-item list Ahmed was sent: items 4, 7, 8, 9 and 10. Items 12 to 14 were missing from that list.

## Tests run (commands and results)

None. This is a decision record. `git diff --cached --check` passed.

## Contract

None.

## Requests to other lanes

- **Abdulrahman Ibrahim:** confirm or correct each decision, and review the items under "Still open". Items 4, 7, 8, 9 and 10 need the closest look. Requiring location changes an agreed rule (R12.03).
- **CX-1 / coordinator:** after both founders agree, add the decisions to `docs/decision-log.md` and update the policy table in Plan 03. This lane doesn't edit either file.
- **CX-2 and CX-3:** keep the affected features gated until then. Tickets 01, 04 and 09 can start without these decisions.

## Known gaps

- The second founder has not confirmed anything here.
- Privacy review, phone permissions and live-readiness approval remain open.

## Next ticket can start (yes or no, and why)

Yes. The first Plan 03 tickets don't depend on these decisions, and policy-dependent features stay gated.
