# CTO3 · Engineering priorities, automatic reasoning and included-only budget

## Done

- Applied the founder's policy in AGENTS.md: Atlas is CTO with standing automatic delegation and supported per-task model/reasoning selection, P0 blockers / P1 launch essentials / P2 improvements / P3 expansion, at most eight active engineering agents, and included ChatGPT weekly allowance/available resets only. No extra purchases or paid fallback.
- Count coordination, independent review, pending launches, unknown sessions and nested engineering work; obey lower runtime limits. Quota blocks require a durable checkpoint and genuine included availability, without guessed reset times or repeated quota retries.
- Updated CTO charter, delivery guide, board decisions, walkthrough and merge queue. Preserved CTO2's live F1 assignment, dependency corrections and integration evidence while refreshing source to main `a5bd76a7588c8ffc7f6f7687f5fbe006888e12c9`.
- Added shared admission instructions using state-only GitHub ref `ops/engineering-dispatch-state`. Capacity and paths are published through leased non-force fast-forward commits before a launch; pending/ambiguous starts hold capacity. One dispatch coordinator is allowed; clean closeout requires surrender and no further engineering actions without re-admission.
- Initialized the administrative state ref at `3f45579d9f4c8868668a6cf251905c52b9b9b37f` from actual HQ reports and the observed policy sessions: three conservative legacy unknown holds plus this scoped policy editor and its independent reviewer. This bootstrap snapshot is not a claim of retroactive admission or current permanent liveness.
- Saved Atlas's office profile and re-read it through the connector at office version 11. Profile settings describe requested behavior; actual execution settings must still be applied and confirmed per task. The existing GitHub dispatch automation must receive this policy after CTO3 integration, preserving its subscriptions and feedback-loop guard. This handoff does not claim that later update has already happened.

## Tests run (commands and results)

`git diff --check` passed. An inline Python check verified documentation-only scope, byte-identical AGENTS working rules 6/8/9/10, resolving relative Markdown links, all priority/reasoning tiers, included-only spending text and removal of current four-worker guidance. Historical handoffs retain their historical facts. Independent QA reviews the exact remote head/base before merge.

The following actual GitHub connector operations exercised the shared update mechanism on isolated metadata-only ref `ops/CTO3-admission-proof` (never an implementation branch):

| Check | Observed result |
|---|---|
| Base `bfa8869fa150d2e484005ea4063eb4cbe3550252`, two sibling candidate commits | Both have the same sole parent and standalone state-only trees |
| Advance base to candidate A `daf888666f014f4aa266289227cc96aaa4e7f5b7`, with expected base and force=false | Success |
| Try sibling B `b2b5014e3805c4f9eb8d32655e1e7bb17ba7198f`, with expected A and force=false | Rejected explicitly: non-fast-forward update; reread remained A |
| Try a valid descendant C using stale base as expected SHA | Failed; GitHub returned a generic error rather than a typed lease mismatch |
| Try the exact same descendant C with expected A and force=false | Success; establishes that the descendant itself was valid |
| GET Actions runs filtered by each administrative branch | `total_count=0` for both proof and operational refs; their trees contain no workflow files |

The connector calls were `create_tree` with only `dispatch/state.json`, `create_commit` with the observed head as sole parent, `update_ref` with `expected_sha` and `force=false`, and `fetch` of the resulting refs and `/actions/runs?branch=...`. No force update, CI skip or workflow change was used. A generic failed request is not represented as a typed mismatch proof; the explicit sibling rejection independently proves the lost-update guard.

No application code, schema, money movement, permission grant, production setting or provider billing control changes. Application/database/A01-A12 acceptance tests are not claimed for this policy change. Existing required CI and independent review are preserved.

## Contract (endpoints, sample requests and responses, or none)

No application API changes. The administrative ref uses `dispatch/state.json`, schema version 1, repository identity, policy reference, cap 8, active reservations with stable owner tokens/roles/settings/sessions/scopes/statuses, and release history. Missing, malformed or uninspectable state blocks new work. AGENTS.md remains the authorization source.

## Requests to other lanes

- Atlas applies the policy through the existing event automation and actual executor after integration; use live assignments rather than historical profile waves. Prompt-only automation changes preserve the existing webhook subscriptions; no new polling/reset watcher is created.
- Every engineering run obeys shared admission, including nested/direct runs. Reconcile legacy unknown owners positively; never infer spare capacity from stale reports or claim a provider-enforced concurrency/billing cap.
- Implementation workers retain exclusive paths. Independent QA, exact-head/base validation, human signoff and all product acceptance gates remain mandatory.

## Known gaps

- A platform can create an event wake-up before in-run admission. Unadmitted runs perform only preflight and exit if blocked; this policy does not alter account-level concurrency controls.
- Existing weekly allowance balance/reset times and billing settings are not exposed by these tools. No balances, reset schedule or hard dollar cap is invented. The policy forbids paid continuation and requires checkpointing when a real quota block is observed.
- Reported disconnected legacy sessions retain unknown holds until positive reconciliation. Shared state does not make those sessions inspectable or automatically terminate them. A missing executor or admission capability leaves work queued.
- PR events do not cover every CI-only completion, native-session end or quota reset; no continuously resident worker or automatic reset wake-up is claimed.

## Next ticket can start (yes or no, and why)

Yes, only if it is the highest-priority eligible live ticket, its dependencies and exclusive scope are satisfied, its required review path exists, included execution is available, and shared admission succeeds within the lower of eight or the runtime limit. Otherwise it remains queued. This policy does not launch a duplicate F1 worker or mark any A01-A12 case passed.
