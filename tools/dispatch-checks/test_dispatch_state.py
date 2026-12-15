"""Synthetic admission and publication cases for the v1 coordinator checks."""

from copy import deepcopy
import json
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

from dispatch_state import ValidationError, validate_publication, validate_state


REPO = "Sweets-Home/Sweets-Home"
OLD = "cx3/F1-provider-fake"
NEW = "cx3/F1-recovery-e2"
ORDINARY = "cx4/W2-i18n"
WHEN = "2026-11-30T09:41:16.101Z"


def reservation(identity, *, status="reserved", role="implementer", **fields):
    return {
        "id": identity,
        "ownerToken": f"token-{identity}",
        "employeeId": "employee",
        "task": f"Work for {identity}",
        "role": role,
        "status": status,
        "sessionId": f"/root/{identity}" if status == "running" else None,
        "exclusiveWritePaths": [f"packages/{identity}/"] if role == "implementer" else [],
        **fields,
    }


def state(*active, releases=(), **fields):
    return {
        "schemaVersion": 1,
        "repository": REPO,
        "maxActiveEngineering": 8,
        "activeReservations": list(active),
        "releases": list(releases),
        **fields,
    }


def old_reservation():
    return reservation(
        "old", status="unknown", legacy=True, sessionId="/root/old",
        scopeNeedsReconciliation=False, requestedModel=None,
        exclusiveWritePaths=["apps/api/src/modules/payments/"],
        scopeEvidence="Observed original scope and original branch in the dispatch record.",
    )


def fenced():
    old = old_reservation()
    new = reservation(
        "new", ticketId="F1", branch=NEW,
        exclusiveWritePaths=old["exclusiveWritePaths"],
    )
    original = {
        **old, "ticketId": "F1", "exclusiveWritePaths": [], "quarantined": True,
        "historicalBranch": OLD, "historicalExclusiveWritePaths": old["exclusiveWritePaths"],
        "deliverableAuthority": "quarantined", "nonQuarantinedEffects": [],
    }
    owner = {
        "epoch": 2, "reservationId": "new", "ownerToken": "token-new",
        "branch": NEW, "repository": REPO, "status": "active",
    }
    quarantine = {
        "repository": REPO, "branch": OLD, "ticketId": "F1", "epoch": 1,
        "reservationId": "old", "ownerToken": "token-old", "observedHead": "a" * 40,
        "reason": "Reviewed original branch and retained unknown execution.", "createdAt": WHEN,
    }
    return state(original, new, ticketOwners={"F1": owner}, quarantinedBranches=[quarantine])


def release(item, kind):
    result = {
        **item, "status": "released", "releaseKind": kind, "releasedAt": WHEN,
        "releaseReason": "Observed explicit closeout.", "releaseEvidence": "Observed runtime result.",
    }
    if kind == "submitted":
        result["submission"] = {
            "sessionId": item["sessionId"], "sourceCommit": "b" * 40, "observedAt": WHEN,
            "branch": item["branch"],
        }
    return result


def target(*, head_repository=REPO, head_branch=NEW, reservation_id="new",
           owner_token="token-new", ticket_id="F1", epoch=2):
    return locals()


class FounderRetirementTest(unittest.TestCase):
    def setUp(self):
        import hashlib
        from unittest.mock import patch
        self.original = reservation("fixture", status="running", role="coordinator", branch=ORDINARY)
        self.retired = {
            **release(self.original, "founder-retired"),
            "releaseReason": "Founder-directed capacity release on 2026-12-14. Execution termination unconfirmed.",
            "releaseEvidence": "REL6 founder instruction to free all six reservations observed at 638b188afc0b4f3405ec8b698dbf5db989ea0625. Original branches remain closed to publication and reuse.",
        }
        digest = hashlib.sha256(json.dumps(self.original, sort_keys=True, separators=(",", ":")).encode()).hexdigest()
        patcher = patch("dispatch_state.REL6", {"fixture": ("running", digest)}, create=True)
        patcher.start()
        self.addCleanup(patcher.stop)

    def test_retirement_preserves_history_without_publication_or_reuse(self):
        after = state(releases=[self.retired])
        validate_state(after, state(self.original))
        with self.assertRaises(ValidationError):
            validate_publication(after, head_repository=REPO, head_branch=ORDINARY,
                                 reservation_id="fixture", owner_token="token-fixture")
        with self.assertRaises(ValidationError):
            validate_state(state(reservation("next", branch=ORDINARY), releases=[self.retired]), after)

    def test_no_other_assignment_or_changed_record_can_retire(self):
        for field in ("id", "task", "branch", "sessionId", "releaseReason", "releaseEvidence"):
            with self.subTest(field=field), self.assertRaises(ValidationError):
                validate_state(state(releases=[{**self.retired, field: "changed"}]))

    def test_partial_retirement_is_invalid_even_without_previous_snapshot(self):
        from unittest.mock import patch
        import dispatch_state
        with patch.dict(dispatch_state.REL6, {"second": ("unknown", "0" * 64)}):
            with self.assertRaises(ValidationError):
                validate_state(state(releases=[self.retired]))

    def test_retirement_cannot_admit_or_change_another_assignment(self):
        for old in (state(self.original), state(self.original, reservation("other"))):
            with self.assertRaises(ValidationError):
                validate_state(state(reservation("new"), releases=[self.retired]), old)


class FounderM4HandoverTest(unittest.TestCase):
    def setUp(self):
        self.old = reservation(
            "noor-m4-stripe-ea4a4385-20261209", status="running", ticketId="M4",
            ownerToken="noor-m4-stripe-ea4a4385-20261209",
            sessionId="/root/noor_m4_stripe", branch="cl1/M4-stripe-test-mode",
        )
        self.closed = {
            **release(self.old, "owner-reassigned"),
            "releaseReason": "Founder-directed task reassignment; execution termination unconfirmed.",
            "releaseEvidence": "Trusted founder instruction 2026-12-09: all other chats deleted; current session is master. Original source39a97d5 preserved. This is authority transfer, not observed execution termination.",
        }

    def test_exact_owner_directed_handover_preserves_original_record(self):
        validate_state(state(releases=[self.closed]), state(self.old))
        self.assertEqual(self.closed["sessionId"], self.old["sessionId"])

    def test_exception_cannot_retire_unrelated_unknown_or_forge_submission(self):
        for changes in ({"id": "unrelated"}, {"sessionId": "/root/other"},
                        {"submission": {"sourceCommit": "b" * 40}},
                        {"releaseEvidence": "stale heartbeat"}):
            with self.subTest(changes=changes), self.assertRaises(ValidationError):
                validate_state(state(releases=[{**self.closed, **changes}]))

    def test_handover_does_not_authorize_original_branch_publication(self):
        with self.assertRaises(ValidationError):
            validate_publication(state(releases=[self.closed]),
                head_repository=REPO, head_branch=self.old["branch"],
                reservation_id=self.old["id"], owner_token=self.old["ownerToken"], ticket_id="M4")

    def test_original_branch_cannot_be_reused_and_history_cannot_change(self):
        before = state(releases=[self.closed])
        with self.assertRaises(ValidationError):
            validate_state(state(reservation("new", branch=self.old["branch"]),
                                 releases=[self.closed]), before)
        with self.assertRaises(ValidationError):
            validate_state(state(releases=[{**self.closed, "releaseEvidence": "changed"}]), before)

    def test_owner_handover_cannot_rewrite_any_original_evidence(self):
        for changes in ({"evidence": "rewritten source history"}, {"observedAt": "2026-12-09T08:00:00Z"},
                        {"reason": "invented prior reason"}):
            with self.subTest(changes=changes), self.assertRaises(ValidationError):
                validate_state(state(releases=[{**self.closed, **changes}]), state(self.old))


class BranchRevisionTest(unittest.TestCase):
    branch = "cx4/W1-contract"

    def assignment(self, identity, status="reserved", **fields):
        return reservation(identity, status=status, ticketId="W1", branch=self.branch, **fields)

    def claim(self, row, epoch, status):
        return {"W1": {
            "epoch": epoch, "reservationId": row["id"], "ownerToken": row["ownerToken"],
            "branch": self.branch, "repository": REPO, "status": status,
        }}

    def setUp(self):
        self.original = release(self.assignment("original", "running"), "submitted")
        self.repair = self.assignment("repair")
        self.before = state(releases=[self.original])
        self.adopted = state(self.repair, releases=[self.original],
                             ticketOwners=self.claim(self.repair, 1, "active"))
        self.revised = release(self.assignment("repair", "running"), "submitted")
        self.completed = state(releases=[self.original, self.revised],
                               ticketOwners=self.claim(self.revised, 1, "released"))

    def publication(self, snapshot, **overrides):
        args = target(head_branch=self.branch, reservation_id="repair", owner_token="token-repair",
                      ticket_id="W1", epoch=1)
        validate_publication(snapshot, **{**args, **overrides})

    def test_first_claim_preserves_submitted_original_and_reuses_ordinary_branch(self):
        validate_state(self.adopted, self.before)
        running = self.assignment("repair", "running")
        validate_state(self.completed, state(running, releases=[self.original],
                                             ticketOwners=self.claim(running, 1, "active")))
        for history in ([self.original, self.revised], [self.revised, self.original]):
            with self.subTest(first=history[0]["id"]):
                self.publication({**self.completed, "releases": history})
        with self.assertRaises(ValidationError):
            self.publication(self.completed, reservation_id="original", owner_token="token-original", epoch=None)
        with self.assertRaises(ValidationError):
            self.publication(self.completed, reservation_id="original", owner_token="token-original")

    def test_later_same_branch_epoch_requires_prior_closeout_and_new_owner(self):
        later = self.assignment("later")
        next_epoch = state(later, releases=[self.original, self.revised],
                           ticketOwners=self.claim(later, 2, "active"))
        validate_state(next_epoch, self.completed)
        finished = release(self.assignment("later", "running"), "submitted")
        after = state(releases=[self.original, self.revised, finished],
                      ticketOwners=self.claim(finished, 2, "released"))
        self.publication(after, reservation_id="later", owner_token="token-later", epoch=2)
        for fields in ({}, {"reservation_id": "later", "owner_token": "token-later", "epoch": 1}):
            with self.subTest(fields=fields), self.assertRaises(ValidationError):
                self.publication(after, **fields)
        previous = state(self.assignment("repair", "unknown", sessionId="/root/repair"),
                         releases=[self.original], ticketOwners=self.claim(self.repair, 1, "active"))
        with self.assertRaisesRegex(ValidationError, "same-branch admission requires a positively closed prior"):
            validate_state(next_epoch, previous)

    def test_group_requires_one_exact_canonical_repository_ticket_and_ref(self):
        for fields in ({"head_repository": "Fork/Sweets-Home"}, {"head_branch": "cx4/W1-other"},
                       {"ticket_id": "W2"}, {"owner_token": "token-original"}):
            with self.subTest(fields=fields), self.assertRaises(ValidationError):
                self.publication(self.completed, **fields)
        for change in ("unmapped", "other-ticket", "other-repo", "other-ref"):
            with self.subTest(change=change), self.assertRaises(ValidationError):
                record = deepcopy(self.completed)
                if change == "unmapped":
                    record.pop("ticketOwners")
                elif change == "other-ticket":
                    record["releases"][0]["ticketId"] = "W2"
                elif change == "other-repo":
                    record["releases"][0]["repository"] = "Fork/Sweets-Home"
                else:
                    record["ticketOwners"]["W1"]["branch"] = "cx4/W1-other"
                validate_state(record)

    def test_untyped_closure_unknown_history_and_unexpected_metadata_rejected(self):
        legacy = {key: value for key, value in self.original.items()
                  if key not in {"releaseKind", "submission"}}
        validate_state(state(releases=[legacy]))
        with self.assertRaisesRegex(ValidationError, "positively closed"):
            validate_state({**self.adopted, "releases": [legacy]})
        with self.assertRaisesRegex(ValidationError, "unsupported field"):
            validate_state({**self.adopted, "releases": [{**self.original, "resumeOf": "unsupported"}]})
        for kind in ("terminal", "surrendered"):
            with self.subTest(kind=kind):
                closure = release(self.assignment("original", "running"), kind)
                validate_state({**self.adopted, "releases": [closure]})
                with self.assertRaisesRegex(ValidationError, "positively closed"):
                    validate_state({**self.adopted, "releases": [{**closure, "sessionId": None}]})
        for status in ("running", "unknown"):
            with self.subTest(status=status), self.assertRaises(ValidationError):
                record = state(self.repair, self.assignment("original", status),
                               ticketOwners=self.claim(self.repair, 1, "active"))
                validate_state(record)

    def test_unknown_canonical_hold_never_grants_publication_or_reuse(self):
        launching = state(self.assignment("repair", "launching"), releases=[self.original],
                          ticketOwners=self.claim(self.repair, 1, "active"))
        unknown = state(self.assignment("repair", "unknown"), releases=[self.original],
                        ticketOwners=self.claim(self.repair, 1, "active"))
        validate_state(unknown, launching)
        with self.assertRaisesRegex(ValidationError, "running"):
            self.publication(unknown)

    def test_verified_no_start_stays_in_history_without_publication(self):
        no_start = release(self.assignment("repair", "launching"), "no-start")
        released = state(releases=[self.original, no_start],
                         ticketOwners=self.claim(self.repair, 1, "released"))
        launching = state(self.assignment("repair", "launching"), releases=[self.original],
                          ticketOwners=self.claim(self.repair, 1, "active"))
        validate_state(released, launching)
        with self.assertRaisesRegex(ValidationError, "submitted"):
            self.publication(released)
        later = self.assignment("later")
        validate_state(state(later, releases=[self.original, no_start],
                             ticketOwners=self.claim(later, 2, "active")), released)
        for patch in ({"sessionId": "/root/maybe"}, {"releaseEvidence": ""}, {"submission": {}}):
            with self.subTest(patch=patch), self.assertRaises(ValidationError):
                validate_state({**released, "releases": [self.original, {**no_start, **patch}]})

    def test_repair_cannot_drop_claim_or_rewrite_original_submission(self):
        for change in ("claim", "release", "source"):
            with self.subTest(change=change), self.assertRaises(ValidationError):
                edited = deepcopy(self.completed)
                if change == "claim":
                    edited.pop("ticketOwners")
                elif change == "release":
                    edited["releases"].pop(0)
                else:
                    edited["releases"][0]["submission"]["sourceCommit"] = "c" * 40
                validate_state(edited, self.completed)

    def test_quarantined_ref_cannot_be_reused_even_with_different_ticket(self):
        record = fenced()
        history = release(reservation("old-closed", status="running", ticketId="W1", branch=OLD),
                          "submitted")
        record["releases"].append(history)
        record["ticketOwners"].update(self.claim(history, 1, "released"))
        record["ticketOwners"]["W1"]["branch"] = OLD
        with self.assertRaisesRegex(ValidationError, "quarantine"):
            validate_publication(record, **target(head_branch=OLD, ticket_id="W1"))


class StateTest(unittest.TestCase):
    def test_v1_legacy_holds_validate_without_granting_new_writable_work(self):
        legacy = reservation("legacy", status="unknown", legacy=True, exclusiveWritePaths=None,
                             scopeNeedsReconciliation=True, requestedModel=None,
                             confirmedReasoning=None)
        writer = reservation("existing", status="running")
        earlier = state(legacy, writer)
        validate_state(earlier)
        validate_state(state(legacy, writer, reservation("review", role="reviewer")), earlier)
        with self.assertRaisesRegex(ValidationError, "unknown.*scope"):
            validate_state(state(legacy, writer, reservation("later")), earlier)
        with self.assertRaisesRegex(ValidationError, "unknown.*scope"):
            validate_state(state({**legacy, "exclusiveWritePaths": []}, writer), earlier)
        with self.assertRaisesRegex(ValidationError, "unknown.*scope"):
            validate_state(state({**legacy, "exclusiveWritePaths": [], "scopeNeedsReconciliation": False},
                                 writer), earlier)

    def test_pending_and_quarantined_unknown_count_towards_cap(self):
        record = fenced()
        record["activeReservations"] += [
            reservation(str(i), status="launching" if i % 2 else "reserved") for i in range(6)
        ]
        validate_state(record)
        record["activeReservations"].append(reservation("ninth", status="unknown"))
        with self.assertRaisesRegex(ValidationError, "capacity"):
            validate_state(record)

    def test_duplicate_ids_and_tokens_include_release_history(self):
        first = reservation("first", status="running", branch="cx/first", ticketId="T1")
        closed = release(reservation("closed", status="reserved"), "no-start")
        for key in ("id", "ownerToken"):
            with self.subTest(key=key):
                with self.assertRaisesRegex(ValidationError, "duplicate"):
                    validate_state(state({**first, key: closed[key]}, releases=[closed]))

    def test_one_coordinator_even_with_unknown_and_pending(self):
        with self.assertRaisesRegex(ValidationError, "coordinator"):
            validate_state(state(reservation("co1", role="coordinator", status="unknown"),
                                 reservation("co2", role="coordinator")))

    def test_same_ticket_cannot_have_two_active_writers_on_different_branches(self):
        with self.assertRaisesRegex(ValidationError, "multiple active"):
            validate_state(state(reservation("first", ticketId="T1", branch="cx/first"),
                                 reservation("second", ticketId="t1", branch="cx/second")))

    def test_state_shape_and_scope_conflicts(self):
        first = reservation("first", exclusiveWritePaths=["apps/api/src/payments"])
        second = reservation("second", exclusiveWritePaths=["apps/api/src/payments/files/test.ts"])
        with self.assertRaisesRegex(ValidationError, "overlap"):
            validate_state(state(first, second))
        for patch in ({"schemaVersion": True}, {"maxActiveEngineering": "8"},
                      {"repository": "Elsewhere/proj"}, {"releases": None},
                      {"ticketOwners": None}, {"quarantinedBranches": {}}, {"owners": {}}):
            with self.subTest(patch=patch), self.assertRaises(ValidationError):
                validate_state({**state(), **patch})
        for patch in ({"id": " "}, {"ownerToken": ""}, {"status": "pending"},
                      {"role": "dispatch-coordinator"}, {"exclusiveWritePaths": ["app/../tools"]},
                      {"branch": None}, {"repository": "Other/repo"}, {"ticketId": None},
                      {"previousOwnerToken": "unknown-schema"}):
            with self.subTest(patch=patch), self.assertRaises(ValidationError):
                validate_state(state({**first, **patch}))

    def test_valid_fence_retains_old_runtime_capacity(self):
        validate_state(fenced(), state(old_reservation()))
        record = fenced()
        self.assertEqual(len(record["activeReservations"]), 2)
        self.assertEqual(record["activeReservations"][0]["status"], "unknown")

    def test_malformed_owners_fail_closed(self):
        for patch in ({"epoch": 0}, {"epoch": True}, {"epoch": 2**53}, {"epoch": 2.0},
                      {"ownerToken": "forged"}, {"reservationId": "absent"}, {"branch": OLD},
                      {"repository": "Other/Repo"}, {"status": "released"}, {"unexpected": True}):
            with self.subTest(patch=patch), self.assertRaises(ValidationError):
                record = fenced()
                record["ticketOwners"]["F1"].update(patch)
                validate_state(record)
        record = fenced()
        del record["activeReservations"][1]["branch"]
        record["ticketOwners"]["F1"]["branch"] = None
        with self.assertRaisesRegex(ValidationError, "branch"):
            validate_state(record)

    def test_quarantine_requires_known_original_scope_and_no_external_effects(self):
        previous = state({**old_reservation(), "exclusiveWritePaths": None,
                          "scopeNeedsReconciliation": True})
        with self.assertRaisesRegex(ValidationError, "unknown.*scope"):
            validate_state(fenced(), previous)
        previous = state({**old_reservation(), "nonQuarantinedEffects": ["shared writable surface"]})
        with self.assertRaisesRegex(ValidationError, "effects"):
            validate_state(fenced(), previous)
        for patch in ({"exclusiveWritePaths": ["apps/api/test/"]},
                      {"historicalExclusiveWritePaths": []},
                      {"nonQuarantinedEffects": ["shared writable surface"]},
                      {"status": "running"}):
            with self.subTest(patch=patch), self.assertRaises(ValidationError):
                record = fenced()
                record["activeReservations"][0].update(patch)
                validate_state(record)

    def test_epoch_rollback_and_same_epoch_rebinding(self):
        before = fenced()
        rollback = deepcopy(before)
        rollback["ticketOwners"]["F1"]["epoch"] = 1
        with self.assertRaisesRegex(ValidationError, "epoch"):
            validate_state(rollback, before)
        rebound = deepcopy(before)
        rebound["ticketOwners"]["F1"].update(branch="cx3/other", ownerToken="other-token")
        rebound["activeReservations"][1].update(branch="cx3/other", ownerToken="other-token")
        with self.assertRaisesRegex(ValidationError, "epoch|immutable"):
            validate_state(rebound, before)

    def test_cannot_drop_quarantine_owner_or_capacity_evidence(self):
        for change in ("quarantine", "owner", "active", "head"):
            with self.subTest(change=change), self.assertRaises(ValidationError):
                before = fenced()
                after = deepcopy(before)
                if change == "quarantine":
                    after["quarantinedBranches"].clear()
                elif change == "owner":
                    after["ticketOwners"].clear()
                elif change == "active":
                    after["activeReservations"].pop(0)
                else:
                    after["quarantinedBranches"][0]["observedHead"] = "c" * 40
                validate_state(after, before)
        before = state(releases=[release(reservation("no-launch"), "no-start")])
        with self.assertRaisesRegex(ValidationError, "history"):
            validate_state(state(), before)

    def test_no_start_keeps_epoch_and_requires_positive_consistent_record(self):
        before = fenced()
        no_start = deepcopy(before)
        held = no_start["activeReservations"].pop()
        no_start["releases"].append(release(held, "no-start"))
        no_start["ticketOwners"]["F1"]["status"] = "released"
        validate_state(no_start, before)
        with self.assertRaisesRegex(ValidationError, "submitted"):
            validate_publication(no_start, **target())
        for patch in ({"releaseEvidence": ""}, {"sessionId": "/root/ambiguous"},
                      {"releaseKind": "ambiguous"}, {"submission": {}}):
            with self.subTest(patch=patch), self.assertRaises(ValidationError):
                bad = deepcopy(no_start)
                bad["releases"][0].update(patch)
                validate_state(bad, before)
        unknown = deepcopy(before)
        unknown["activeReservations"][1]["status"] = "unknown"
        with self.assertRaisesRegex(ValidationError, "no-start"):
            validate_state(no_start, unknown)
        resumed = deepcopy(no_start)
        resumed["activeReservations"].append(reservation("retry", ticketId="F1", branch="cx3/F1-recovery-e3"))
        resumed["ticketOwners"]["F1"].update(
            epoch=3, reservationId="retry", ownerToken="token-retry", branch="cx3/F1-recovery-e3",
            status="active",
        )
        validate_state(resumed, no_start)

    def test_old_owner_cannot_return_after_fence_even_if_execution_ends(self):
        before = fenced()
        closed = deepcopy(before)
        original = closed["activeReservations"].pop(0)
        closed["releases"].append(release(original, "terminal"))
        validate_state(closed, before)
        replayed = deepcopy(closed)
        replayed["ticketOwners"]["F1"].update(
            epoch=3, reservationId="old", ownerToken="token-old", branch=OLD, status="released",
        )
        with self.assertRaises(ValidationError):
            validate_state(replayed, closed)


class PublicationTest(unittest.TestCase):
    def setUp(self):
        self.record = fenced()
        self.record["activeReservations"][1].update(status="running", sessionId="/root/new")

    def test_quarantine_is_checked_before_ticket_or_credentials(self):
        for ticket in ("F1", "W2", None):
            with self.subTest(ticket=ticket), self.assertRaisesRegex(ValidationError, "quarantined"):
                validate_publication(self.record, **target(head_branch=OLD, ticket_id=ticket,
                                                           reservation_id=None, owner_token=None))

    def test_matching_current_owner_only(self):
        validate_publication(self.record, **target())
        for overrides in ({"head_repository": "Other/Sweets-Home"}, {"owner_token": "token-old"},
                          {"epoch": 1}, {"epoch": None}, {"ticket_id": "OTHER"},
                          {"reservation_id": "absent"}, {"head_branch": "unbound"}):
            with self.subTest(overrides=overrides), self.assertRaises(ValidationError):
                validate_publication(self.record, **target(**overrides))

    def test_no_active_authority_without_observed_running_session(self):
        for status in ("reserved", "launching", "unknown"):
            with self.subTest(status=status), self.assertRaisesRegex(ValidationError, "running"):
                record = deepcopy(self.record)
                record["activeReservations"][1].update(status=status, sessionId=None)
                validate_publication(record, **target())

    def test_completed_replacement_keeps_submission_eligible_for_review(self):
        after = deepcopy(self.record)
        finished = after["activeReservations"].pop()
        after["releases"].append(release(finished, "submitted"))
        after["ticketOwners"]["F1"]["status"] = "released"
        validate_state(after, self.record)
        validate_publication(after, **target())
        after["releases"][0]["submission"]["sourceCommit"] = "short"
        with self.assertRaisesRegex(ValidationError, "sourceCommit"):
            validate_publication(after, **target())

    def test_previous_submitted_result_loses_authority_when_an_epoch_advances(self):
        before = deepcopy(self.record)
        finished = before["activeReservations"].pop()
        before["releases"].append(release(finished, "submitted"))
        before["ticketOwners"]["F1"]["status"] = "released"
        after = deepcopy(before)
        after["activeReservations"].append(reservation("retry", ticketId="F1", branch="cx3/F1-recovery-e3"))
        after["ticketOwners"]["F1"].update(
            epoch=3, reservationId="retry", ownerToken="token-retry", branch="cx3/F1-recovery-e3",
            status="active",
        )
        validate_state(after, before)
        with self.assertRaisesRegex(ValidationError, "current ticket owner"):
            validate_publication(after, **target())

    def test_legacy_release_can_only_add_confirmed_submission_without_rewriting_history(self):
        ordinary = reservation("w2", status="running", branch=ORDINARY, ticketId="W2")
        closed = release(ordinary, "submitted")
        legacy = {k: v for k, v in closed.items() if k not in ("releaseKind", "submission")}
        previous = state(releases=[legacy])
        args = target(head_branch=ORDINARY, reservation_id="w2", owner_token="token-w2",
                      ticket_id="W2", epoch=None)
        validate_state(previous)
        with self.assertRaisesRegex(ValidationError, "submitted"):
            validate_publication(previous, **args)
        validate_state(state(releases=[closed]), previous)
        validate_publication(state(releases=[closed]), **args)
        changed = {**closed, "releaseReason": "Changed historical record."}
        with self.assertRaisesRegex(ValidationError, "history"):
            validate_state(state(releases=[changed]), previous)

    def test_unrelated_branch_still_works_and_cannot_alias_recovered_ticket(self):
        ordinary = reservation("w2", status="running", branch=ORDINARY, ticketId="W2")
        self.record["activeReservations"].append(ordinary)
        args = target(head_branch=ORDINARY, reservation_id="w2", owner_token="token-w2",
                      ticket_id="W2", epoch=None)
        validate_publication(self.record, **args)
        with self.assertRaises(ValidationError):
            validate_publication(self.record, **{**args, "ticket_id": "F1"})
        ordinary["ticketId"] = "f1"
        with self.assertRaises(ValidationError):
            validate_publication(self.record, **{**args, "ticket_id": "f1"})


class CliTest(unittest.TestCase):
    def test_stdin_and_path_with_previous_and_publication_target(self):
        cli = [sys.executable, str(Path(__file__).with_name("dispatch_state.py"))]
        with tempfile.TemporaryDirectory() as directory:
            before = Path(directory) / "before.json"
            before.write_text(json.dumps(state(old_reservation())), encoding="utf-8")
            record = fenced()
            good = subprocess.run(cli + ["--previous", str(before)], input=json.dumps(record),
                                  capture_output=True, text=True)
            self.assertEqual(good.returncode, 0, good.stderr)
            latest = Path(directory) / "latest.json"
            latest.write_text(json.dumps(record), encoding="utf-8")
            bad = subprocess.run(cli + [str(latest), "--target-repo", REPO, "--target-branch", OLD,
                                        "--ticket", "different", "--epoch", "malformed"],
                                 capture_output=True, text=True)
            self.assertNotEqual(bad.returncode, 0)
            self.assertIn("quarantined", bad.stderr)

    def test_duplicate_json_keys_rejected_without_echoing_owner_token(self):
        cli = [sys.executable, str(Path(__file__).with_name("dispatch_state.py"))]
        result = subprocess.run(cli, input='{"ticketOwners": {}, "ticketOwners": {"token": "hidden"}}',
                                capture_output=True, text=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("duplicate JSON", result.stderr)
        self.assertNotIn("hidden", result.stderr)


class AuthorityRevocationTest(unittest.TestCase):
    coordinator_branch = "ops/CTO-previous"
    replacement_branch = "ops/CTO-next"
    implementation_branch = "cx4/W9-original"
    recovered_branch = "cx4/W9-recovery-e2"
    previous_head = "a" * 40

    def setUp(self):
        self.coordinator = reservation(
            "atlas-old", role="coordinator", status="unknown", sessionId="/root",
            branch=self.coordinator_branch, exclusiveWritePaths=["docs/delivery/board.md"],
        )
        self.implementation = reservation(
            "worker-old", status="unknown", ticketId="W9", branch=self.implementation_branch,
        )
        self.before = state(self.coordinator, self.implementation,
                            ticketOwners=self.claim(self.implementation, 1))

    def claim(self, row, epoch, status="active"):
        return {"W9": {
            "epoch": epoch, "reservationId": row["id"], "ownerToken": row["ownerToken"],
            "branch": row["branch"], "repository": REPO, "status": status,
        }}

    def revoked(self, original, **changes):
        return {**original, "authorityRevocation": {
            "incident": "REC1", "policyCommit": "b" * 40, "branch": original["branch"],
            "observedHead": "c" * 40, "observedStateHead": self.previous_head,
            "authorizationEvidence": "Founder continuation authorization recorded in REC1.",
            "reviewEvidence": "Independent review accepted the exact REC1 policy and target.",
            "scopeEvidence": "Independent review confirmed confined effects in the recorded scope.",
            "revokedAt": WHEN, "ticketEpoch": 1 if original["role"] == "implementer" else None,
            **changes,
        }}

    def candidate(self, *additional):
        return state(self.revoked(self.coordinator), self.revoked(self.implementation), *additional,
                     ticketOwners=self.claim(self.implementation, 1))

    def coordinator_check(self, snapshot, row, **overrides):
        from dispatch_state import validate_coordinator

        args = {
            "head_repository": REPO, "head_branch": row["branch"],
            "reservation_id": row["id"], "owner_token": row["ownerToken"],
            "session_id": row["sessionId"],
        }
        validate_coordinator(snapshot, **{**args, **overrides})

    def test_real_coordinator_identity_requires_fresh_normal_admission(self):
        original_running = {**self.coordinator, "status": "running"}
        self.coordinator_check(state(original_running), original_running)
        validate_state(state(self.coordinator), state(original_running))
        replacement = reservation(
            "atlas-next", role="coordinator", branch=self.replacement_branch,
            exclusiveWritePaths=self.coordinator["exclusiveWritePaths"],
        )
        staged = self.candidate()
        validate_state(staged, self.before, previous_head=self.previous_head)
        reserved = self.candidate(replacement)
        validate_state(reserved, staged)
        with self.assertRaisesRegex(ValidationError, "separate.*transition"):
            validate_state(reserved, self.before, previous_head=self.previous_head)
        launching = self.candidate({**replacement, "status": "launching"})
        validate_state(launching, reserved)
        running_row = {**replacement, "status": "running", "sessionId": "/root"}
        running = self.candidate(running_row)
        validate_state(running, launching)
        self.coordinator_check(running, running_row, head_repository=REPO.swapcase())
        with self.assertRaisesRegex(ValidationError, "revoked"):
            self.coordinator_check(running, original_running)
        for invalid in ({"reservation_id": self.coordinator["id"]},
                        {"owner_token": self.coordinator["ownerToken"]},
                        {"session_id": "/root/other"}, {"head_branch": self.replacement_branch.swapcase()},
                        {"head_repository": "other/Sweets-Home"}):
            with self.subTest(invalid=invalid), self.assertRaises(ValidationError):
                self.coordinator_check(running, running_row, **invalid)
        with self.assertRaises(ValidationError):
            self.coordinator_check(reserved, running_row)
        with self.assertRaisesRegex(ValidationError, "one active dispatch coordinator"):
            validate_state(self.candidate(replacement, reservation("extra", role="coordinator")))
        with self.assertRaisesRegex(ValidationError, "reserved slot"):
            validate_state(running, staged)
        for incomplete in (reservation("no-branch", role="coordinator",
                                       exclusiveWritePaths=replacement["exclusiveWritePaths"]),
                           reservation("no-scope", role="coordinator", branch=self.replacement_branch)):
            with self.subTest(incomplete=incomplete["id"]), self.assertRaisesRegex(ValidationError, "scope"):
                validate_state(self.candidate(incomplete), self.candidate())

    def test_revocation_consumes_capacity_even_with_distinct_new_authority(self):
        holds = [reservation(f"hold-{i}", role="reviewer") for i in range(6)]
        before = state(*self.before["activeReservations"], *holds,
                       ticketOwners=self.claim(self.implementation, 1))
        candidate = self.candidate(*holds)
        validate_state(candidate, before, previous_head=self.previous_head)
        self.assertEqual(len(candidate["activeReservations"]), len(before["activeReservations"]))
        with self.assertRaisesRegex(ValidationError, "capacity"):
            validate_state(self.candidate(*holds, reservation("next-atlas", role="coordinator")),
                           before, previous_head=self.previous_head)
        without_hold = deepcopy(candidate)
        without_hold["activeReservations"].pop(0)
        with self.assertRaisesRegex(ValidationError, "history"):
            validate_state(without_hold, candidate)

    def test_implementation_requires_distinct_branch_token_and_greater_epoch(self):
        staged = self.candidate()
        validate_state(staged, self.before, previous_head=self.previous_head)
        new_row = reservation(
            "worker-new", ticketId="W9", branch=self.recovered_branch,
            exclusiveWritePaths=self.implementation["exclusiveWritePaths"],
        )
        valid = {**self.candidate(new_row), "ticketOwners": self.claim(new_row, 2)}
        validate_state(valid, staged)
        with self.assertRaisesRegex(ValidationError, "separate.*transition"):
            validate_state(valid, self.before, previous_head=self.previous_head)
        for changes, epoch in (({}, 1), ({"branch": self.implementation_branch}, 2),
                               ({"ownerToken": self.implementation["ownerToken"]}, 2),
                               ({"status": "launching"}, 2)):
            with self.subTest(changes=changes, epoch=epoch), self.assertRaises(ValidationError):
                invalid_row = {**new_row, **changes}
                validate_state({**self.candidate(invalid_row),
                                "ticketOwners": self.claim(invalid_row, epoch)}, staged)
        with self.assertRaisesRegex(ValidationError, "competing active writer"):
            validate_state(self.candidate(new_row), staged)
        with self.assertRaises(ValidationError):
            validate_state(self.candidate(reservation(
                "alien-ticket", ticketId="OTHER", branch=self.implementation_branch,
            )), staged)

    def test_actual_revoked_ref_precedes_title_or_claim_classification(self):
        snapshot = self.candidate()
        for repo in (REPO, REPO.lower(), REPO.upper()):
            for ticket in ("W9", "UNRELATED", None):
                with self.subTest(repo=repo, ticket=ticket), self.assertRaisesRegex(ValidationError, "revoked"):
                    validate_publication(
                        snapshot, **target(head_repository=repo, head_branch=self.implementation_branch,
                                           ticket_id=ticket, reservation_id=None, owner_token=None, epoch="bad"),
                    )
        with self.assertRaisesRegex(ValidationError, "repository or branch"):
            validate_publication(snapshot, **target(head_repository="another/Sweets-Home",
                                                    head_branch=self.implementation_branch))
        with self.assertRaisesRegex(ValidationError, "admitted implementation"):
            validate_publication(snapshot, **target(head_branch=self.implementation_branch.swapcase()))

    def test_marker_and_previous_exact_head_are_required(self):
        valid = self.candidate()
        for bad_head in (None, self.previous_head.upper(), "d" * 40, "0" * 40):
            with self.subTest(bad_head=bad_head), self.assertRaisesRegex(ValidationError, "previous state head"):
                validate_state(valid, self.before, previous_head=bad_head)
        for change in ({"observedHead": "C" * 40}, {"policyCommit": "0" * 40},
                       {"observedStateHead": "A" * 40}, {"branch": self.coordinator_branch.swapcase()},
                       {"revokedAt": "2026-11-31T00:00:00Z"}, {"reviewEvidence": ""},
                       {"authorizationEvidence": " "}, {"scopeEvidence": False}, {"ticketEpoch": 1},
                       {"unknownField": True}):
            with self.subTest(change=change), self.assertRaises(ValidationError):
                validate_state(state(self.revoked(self.coordinator, **change)))
        incomplete = self.revoked(self.coordinator)
        incomplete["authorityRevocation"].pop("reviewEvidence")
        with self.assertRaisesRegex(ValidationError, "missing"):
            validate_state(state(incomplete))
        evidence = self.revoked(self.coordinator)["authorityRevocation"]["authorizationEvidence"]
        with self.assertRaisesRegex(ValidationError, "independent"):
            validate_state(state(self.revoked(self.coordinator, reviewEvidence=evidence)))

    def test_cannot_revoke_fresh_running_or_unsupported_records(self):
        for status in ("reserved", "launching", "running"):
            row = {**self.implementation, "status": status,
                   "sessionId": "/root/worker-old" if status == "running" else None}
            before = state(row, ticketOwners=self.claim(row, 1))
            after = state(self.revoked(self.implementation), ticketOwners=self.claim(self.implementation, 1))
            with self.subTest(status=status), self.assertRaisesRegex(ValidationError, "previously unknown"):
                validate_state(after, before, previous_head=self.previous_head)
        without_coordinator = state(self.implementation, ticketOwners=self.claim(self.implementation, 1))
        with self.assertRaisesRegex(ValidationError, "reserved slot"):
            validate_state(self.candidate(), without_coordinator, previous_head=self.previous_head)
        for patch in ({"scopeNeedsReconciliation": True, "exclusiveWritePaths": None},
                      {"exclusiveWritePaths": []}, {"nonQuarantinedEffects": ["shared branch"]},
                      {"role": "policy_editor"}, {"sessionId": None}):
            with self.subTest(patch=patch), self.assertRaises(ValidationError):
                validate_state(state(self.revoked({**self.coordinator, **patch})))
        with self.assertRaises(ValidationError):
            validate_state(state(self.revoked({**self.implementation, "sessionId": "/root/known"})))
        with self.assertRaises(ValidationError):
            validate_state(state(self.revoked(self.implementation)), state(self.implementation),
                           previous_head=self.previous_head)
        with self.assertRaisesRegex(ValidationError, "epoch"):
            validate_state(state(
                self.revoked(self.implementation, ticketEpoch=2),
                ticketOwners=self.claim(self.implementation, 1),
            ))

    def test_revocation_cannot_be_added_over_earlier_same_branch_revision(self):
        prior = release(reservation("worker-prior", status="running", ticketId="W9",
                                    branch=self.implementation_branch), "submitted")
        before = {**self.before, "releases": [prior]}
        validate_state(before)
        after = {**self.candidate(), "releases": [prior]}
        with self.assertRaisesRegex(ValidationError, "revoked.*branch"):
            validate_state(after, before, previous_head=self.previous_head)

    def test_revocation_preserves_exact_history_and_disallows_revival(self):
        frozen = self.candidate()
        for patch in ({"branch": "ops/changed"}, {"exclusiveWritePaths": []}, {"task": "overwritten"},
                      {"sessionId": "/root/renamed"}, {"observedAt": WHEN}, {"evidence": "rewritten"}):
            with self.subTest(patch=patch), self.assertRaises(ValidationError):
                validate_state(state({**self.revoked(self.coordinator), **patch}), state(self.coordinator),
                               previous_head=self.previous_head)
        for patch in ({"status": "running"}, {"status": "launching", "sessionId": None},
                      {"authorityRevocation": None}, {"evidence": "rewritten"}):
            with self.subTest(patch=patch), self.assertRaises(ValidationError):
                edited = deepcopy(frozen)
                edited["activeReservations"][0].update(patch)
                validate_state(edited, frozen)
        for change in (None, "d" * 40):
            with self.subTest(change=change), self.assertRaisesRegex(ValidationError, "immutable"):
                edited = deepcopy(frozen)
                row = edited["activeReservations"][0]
                if change is None:
                    row.pop("authorityRevocation")
                else:
                    row["authorityRevocation"]["observedHead"] = change
                validate_state(edited, frozen)

    def test_later_positive_release_keeps_hold_history_and_permanent_branch_denial(self):
        before = self.candidate()
        old = before["activeReservations"][1]
        def closed(row):
            return state(before["activeReservations"][0], releases=[row],
                         ticketOwners=self.claim(row, 1, "released"))

        for bad in (release(old, "terminal"), release(old, "no-start"),
                    release({**old, "sessionId": "/root/confirmed"}, "submitted")):
            with self.subTest(kind=bad["releaseKind"]), self.assertRaises(ValidationError):
                validate_state(closed(bad), before)
        observed = release({**old, "sessionId": "/root/confirmed"}, "terminal")
        after = closed(observed)
        validate_state(after, before)
        with self.assertRaisesRegex(ValidationError, "revoked"):
            validate_publication(after, **target(head_branch=self.implementation_branch))
        with self.assertRaisesRegex(ValidationError, "revoked.*branch"):
            validate_state(state(
                reservation("worker-reused", ticketId="W9", branch=self.implementation_branch),
                releases=[observed], ticketOwners=self.claim(
                    reservation("worker-reused", branch=self.implementation_branch), 2),
            ), after)
        unmarked = deepcopy(after)
        unmarked["releases"][0].pop("authorityRevocation")
        with self.assertRaisesRegex(ValidationError, "immutable"):
            validate_state(unmarked, after)

    def test_cli_exact_previous_head_and_coordinator_mode(self):
        cli = [sys.executable, str(Path(__file__).with_name("dispatch_state.py"))]
        with tempfile.TemporaryDirectory() as directory:
            previous_path = Path(directory) / "before.json"
            previous_path.write_text(json.dumps(self.before), encoding="utf-8")
            valid = subprocess.run(
                cli + ["--previous", str(previous_path), "--previous-head", self.previous_head],
                input=json.dumps(self.candidate()), capture_output=True, text=True,
            )
            self.assertEqual(valid.returncode, 0, valid.stderr)
        cmd = cli + ["--target-repo", REPO, "--target-branch", self.coordinator_branch,
                     "--reservation", self.coordinator["id"], "--owner-token",
                     self.coordinator["ownerToken"], "--coordinator-session", "/root"]
        running = subprocess.run(cmd, input=json.dumps(state({**self.coordinator, "status": "running"})),
                                 capture_output=True, text=True)
        self.assertEqual(running.returncode, 0, running.stderr)
        denied = subprocess.run(cmd, input=json.dumps(self.candidate()), capture_output=True, text=True)
        self.assertNotEqual(denied.returncode, 0)
        self.assertIn("revoked", denied.stderr)
        self.assertNotIn(self.coordinator["ownerToken"], denied.stderr)
