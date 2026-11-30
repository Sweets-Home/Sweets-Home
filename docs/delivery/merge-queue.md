# Merge queue

Snapshot: default branch `main` at `a8ac8f4f5bed0071e5d4feeae135c395160a7139`. Apply [merge-policy.md](merge-policy.md) to the live head/base before any merge. This listing is not an acceptance verdict.

| Candidate | Observed head | Remaining gates |
|---|---|---|
| [PR #2 — F0](https://github.com/Sweets-Home/Sweets-Home/pull/2) | `cd9df3d5d8f5e140489b241048721034ae938f99` | Independent exact-revision review and actual-diff risk classification under M0. Its current `needs-human-signoff` label remains; no named human approval is supplied here |
| L4 — this integration record | Independent QA captures the opened PR head | Exact-head/base independent review, documentation checks and required live CI; the implementer does not merge it |

**No pending candidate is declared merge-ready.** PR #2 reports base `cd5ee35dfd933d7a78df588879019e99864b4d1a`; reconcile its review context with live current `main`. Pure documentation preflight is routine only after its actual diff is classified under M0. A valid human-signoff requirement cannot be bypassed by relabeling.

[Board integration evidence](board.md#current-coordination-evidence) records the completed order: L0 #1 → M0 #3 → P0 #4 → L1 #5. L1's accepted head `557da6a0e193af801b377ab82608dc95a56dc9ac` and merged main have identical tree `d05d3e0382903eced590d3b1cec022e80a42e4da`; both head CI runs and [post-merge main CI](https://github.com/Sweets-Home/Sweets-Home/actions/runs/46338968203) succeeded.

- L2, O1 and W2 are ready; this record does not launch them.
- F1 waits for O1. F2 waits for L2/O1/O4.
- Authorized capacity remains Zain, Maya, Lina and Kareem; no always-on runner is established.
- Automatic sweeping remains **OFF**. A01–A12 product acceptance remains **unverified**; integrated tickets are not marked Verified.
