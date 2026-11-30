# QA-gated routine merges

## Founder decision

On 29 November 2026 (America/New_York), the founder requested access for the coordinator to merge work once QA accepts it and authorized one additional Platform developer. This decision supersedes the earlier blanket founder-only merge wording for routine changes. It does not approve spending, supply a financial engineering owner, grant new GitHub account permissions, activate production, or turn on database sweeping.

## Required sequence

1. The implementer finishes one ticket on its own branch, with its required tests and handoff.
2. A separate QA worker reviews the actual diff and validation evidence. Its verdict records repository, PR number, full head SHA, current base SHA, scope, commands/results and remaining limitations. The author cannot serve as its own QA reviewer. Completed work, labels, PR text and a self-authored status are not substitutes for that verdict.
3. The integration coordinator reads the live PR again. It must be open, ready (not draft), mergeable, within authorized paths, dependency-complete, without unresolved blocking findings or changes-requested reviews. Every check required by that ticket must pass for the reviewed revision. A missing required run is pending, not success. If the head or base changed, obtain a new review and the affected integration checks.
   For a recovered ticket, also fetch the exact shared admission state and require the current `ticketOwners` reservation/token/epoch and canonical branch before accepting the result and again immediately before merging. Quarantined or former-owner results are never automatically merged. This is the coordinator gate in `dispatch-admission.md`, not a server-side permission fence or an atomic expected-base merge guarantee.
4. Inspect the actual risk, not only labels. AGENTS rule 6 is unchanged: a PR that can move money, grant a permission, drop or rewrite data, or change production configuration requires the needs-human-signoff label and the named human engineering owner's approval. Automatic sweeping remains off until the separate T01 R4 conditions and human approval are satisfied. Do not remove a valid needs-human-signoff label to evade this rule. Pure documentation preflight is routine if its actual diff has none of these effects.
5. Record the QA verdict on the PR as agent evidence. Use COMMENT when the connected GitHub account authored the PR: do not misrepresent it as a human approval or try to approve the author's own PR.
6. Merge only through the GitHub PR merge action with expected_head_sha set to the accepted full head SHA, in dependency order, without bypassing repository protections. Verify GitHub returned merged=true, then re-read main and the PR. A conflict, rejected SHA, blocked check or unknown result stops the merge; investigate before retrying.
7. Record the merge SHA and update the delivery board. Integrated is distinct from Verified; only integrated acceptance evidence can pass A01–A12.

## Bootstrap and documentation checks

L0 preceded any API package or CI workflow. Its one-time eligibility evidence is the documented prerequisite/configuration checks and independent comparison of the six GitHub blobs; it does not claim application tests or CI ran. Documentation-only changes and P0 shell-control changes use their documented relevant checks. L1/G1 still requires the PostgreSQL 16 foundation, overlap and all six R4 proofs. Do not use the L0 exception to merge an untested implementation ticket.

## Enforcement and runtime limits

The current connector can perform SHA-guarded merges. GitHub reported main unprotected, and the private-repository rulesets read returned a plan-upgrade restriction. This policy is enforced by the coordinator's workflow; it is not a server-enforced GitHub ruleset. Hard required-review enforcement needs a GitHub plan supporting private-organization protection and an eligible independent reviewer identity. GitHub does not allow a PR author to approve that PR; separate native agent sessions using the same connected account do not create separate GitHub identities.

No always-on runner or webhook worker is created by this policy. During an authorized active task, the coordinator can review, merge and assign the next ready work without another routine confirmation. Continuous execution after that task ends requires a separately configured runner or supported event-triggered task.
