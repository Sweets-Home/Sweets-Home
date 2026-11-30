# Merge queue

Snapshot: main `85295e7968a259d15d7b498d4e391e4a23920d5a`, post-merge CI `46343194911` success. CTO1, L2 and O1 are integrated after separate exact-head/base QA and required passing checks. Follow [merge policy](merge-policy.md); inspect current state again before every merge.

| Item | State | Next action |
|---|---|---|
| F0 PR #2, head `cd9df3d5d8f5e140489b241048721034ae938f99` | Held for independent review/risk classification; existing human-signoff label preserved | Obtain actual diff review and current-policy classification; do not infer human approval |
| CTO2, branch `ops/CTO2-delivery-queue` | Documentation checkpoint under coordinator ownership | Independent current-head/base review and relevant checks before routine merge |
| F1, branch `cx3/F1-provider-fake` | Actual bounded Maya session assigned after O1 integration | Await its provider/fake tests, handoff and PR; then obtain independent exact-revision QA. Not merge-ready from launch evidence |

The F1 branch was atomically reserved from main by the event automation; its [dispatch record](https://github.com/Sweets-Home/Sweets-Home/pull/9#pullrequestreview-6106345801) prevents duplicate writers. Zain's temporary queue task was released to Atlas before this coordinator edit; there is one board writer. L3 waits for F1 and retains the named human permission-approval gate. W1/W2 are ready but unassigned. F2 still waits for O4. No new product acceptance or automatic database sweep is authorized.

Current dispatch follows AGENTS.md: automatic P0-P3 priority and per-task model/reasoning selection by Atlas, at most eight active engineering agents including coordination/review (or the lower runtime limit), shared atomic admission, and included weekly allowance/resets only. No extra purchases or paid fallback.
