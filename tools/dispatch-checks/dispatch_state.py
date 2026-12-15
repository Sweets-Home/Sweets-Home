"""Validate dispatch snapshots and coordinator publication targets without network access."""

import argparse
import hashlib
from datetime import datetime
import json
import re
import sys
from pathlib import Path


REPOSITORY = "Sweets-Home/Sweets-Home"
CAP = 8
ACTIVE = {"reserved", "launching", "running", "unknown"}
ROLES = {"coordinator", "implementer", "policy_editor", "reviewer"}
RELEASE_KINDS = {"submitted", "terminal", "surrendered", "no-start", "owner-reassigned", "founder-retired"}
# Exact pre-release rows from the founder-designated 638b188 snapshot, including
# unknown session IDs, quarantine, revocation evidence and all historical scope.
REL6 = {
    "legacy-atlas-f1-85295e7": ("unknown", "54a7e71a3522f9e9432ad1160dede9b9b55529a9b676736931e0cee2cf5f3d5d"),
    "atlas-cto10-mx3m6jwv": ("unknown", "ccc1c6218b0ad08156cc6faf369a7a8fb9805b0c5f559a89932df417195950e9"),
    "rami-w8c3-mx3nm2i0": ("unknown", "8e78d4506ad572c900e9ce389987f2875d6fb5169e63a938c763ed1e654e818b"),
    "atlas-cto14-mx5kauk9": ("unknown", "126d4075b1df12e3c8418c0b93a67023222f4c100f276ca892564ded067c2493"),
    "atlas-cto20-stripe-20261208-43c7b731": ("unknown", "fd38ecc9232de89fac4f0b3a1129b727edaf5e3c88dbad82519531a056af01dc"),
    "mobile-real-integrate-b375-20261209": ("running", "2312f56db523210c08fb5dae457a02178c07140975c1c608d370bdceebc0f961"),
}
# One finite founder-directed handover, not a general timeout/cancellation rule.
# Its administrative retirement does not attest termination of the old executors.
FOUNDER_M4_HANDOVERS = {
    "atlas-cto21-stripe-ea4a4385-20261209": (
        "coordinator", "ops/CTO21-stripe-client-completion",
        "foreground:/workspace/scratch/ea4a4385fad9:/root:CTO21-STRIPE-20261209"),
    "noor-m4-stripe-ea4a4385-20261209": (
        "implementer", "cl1/M4-stripe-test-mode", "/root/noor_m4_stripe"),
}
STATE_FIELDS = {
    "schemaVersion", "repository", "maxActiveEngineering", "activeReservations", "releases",
    "ticketOwners", "quarantinedBranches", "policyAuthority", "bootstrappedAt", "updatedAt",
    "bootstrapEvidence",
}
RESERVATION_FIELDS = {
    "id", "ownerToken", "ticketId", "employeeId", "task", "role", "status", "repository",
    "branch", "sessionId", "parentReservationId", "exclusiveWritePaths", "scopeNeedsReconciliation",
    "legacy", "requestedModel", "requestedReasoning", "confirmedModel", "confirmedReasoning",
    "observedAt", "evidence", "reason", "scopeEvidence", "releasedAt", "releaseReason",
    "releaseEvidence", "releaseKind", "submission", "quarantined", "deliverableAuthority",
    "historicalBranch", "historicalExclusiveWritePaths", "nonQuarantinedEffects",
    "authorityRevocation",
}
OWNER_FIELDS = {"epoch", "reservationId", "ownerToken", "branch", "repository", "status"}
QUARANTINE_FIELDS = {
    "repository", "branch", "ticketId", "epoch", "reservationId", "ownerToken",
    "observedHead", "reason", "createdAt",
}
QUARANTINE_MARKERS = {
    "quarantined", "deliverableAuthority", "historicalBranch", "historicalExclusiveWritePaths",
}
REVOCATION_FIELDS = {
    "incident", "policyCommit", "branch", "observedHead", "observedStateHead",
    "authorizationEvidence", "reviewEvidence", "scopeEvidence", "revokedAt", "ticketEpoch",
}
RELEASE_FIELDS = {"releaseKind", "releaseReason", "releaseEvidence", "releasedAt", "submission"}
LIFECYCLE = {
    "reserved": {"reserved", "launching"},
    "launching": {"launching", "running", "unknown"},
    "running": {"running", "unknown"},
    "unknown": {"unknown", "running"},
}


class ValidationError(ValueError):
    """A malformed or unsafe coordinator decision."""


def require(condition, message):
    if not condition:
        raise ValidationError(message)


def check_object(value, fields, where, *, exact=False):
    require(isinstance(value, dict), f"{where} must be an object")
    require(value.keys() <= fields, f"{where} contains an unsupported field")
    if exact:
        require(value.keys() == fields, f"{where} is missing required fields")


def nonempty(value):
    return (isinstance(value, str) and bool(value) and value == value.strip()
            and all(c.isprintable() for c in value))


def identifier(value):
    return isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", value)


def branch_name(value):
    return (isinstance(value, str) and re.fullmatch(r"[^\x00-\x20\x7f~^:?*\[\\]+", value)
            and not value.startswith(("-", "refs/"))
            and value not in {"main", "HEAD", "@", "ops/engineering-dispatch-state", "ops/CTO3-admission-proof"}
            and ".." not in value and "@{" not in value and not value.endswith(".")
            and all(part and not part.startswith(".") and not part.endswith(".lock")
                    for part in value.split("/")))


def epoch_number(value):
    return type(value) is int and 1 <= value <= 2**53 - 1


def exact_head(value):
    return isinstance(value, str) and re.fullmatch(r"[0-9a-f]{40}", value) and value != "0" * 40


def timestamp(value):
    if not isinstance(value, str) or not re.fullmatch(
        r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d+)?(?:Z|[+-]\d\d:\d\d)", value
    ):
        return False
    try:
        datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return False
    return True


def path_scope(value, where):
    require(isinstance(value, list), f"{where} must be a list of repository-relative paths")
    paths = set()
    for path in value:
        require(nonempty(path) and "\\" not in path and not any(c in path for c in "*?[]"),
                f"{where} contains an invalid path")
        normalized = path.removesuffix("/")
        require(all(part not in {"", ".", "..", ".git"} for part in normalized.split("/")),
                f"{where} contains an invalid path")
        require(normalized not in paths, f"{where} contains a duplicate path")
        paths.add(normalized)
    return paths


def release_check(row, where):
    require(timestamp(row.get("releasedAt")), f"{where}.releasedAt must be a timestamp")
    for field in ("releaseReason", "releaseEvidence"):
        require(nonempty(row.get(field)), f"{where}.{field} is required")
    if "releaseKind" not in row:
        require("submission" not in row, f"{where}.submission needs an explicit releaseKind")
        return  # Legacy evidence can be read but grants no publication authority.
    kind = row["releaseKind"]
    require(isinstance(kind, str) and kind in RELEASE_KINDS, f"{where}.releaseKind is invalid")
    if kind == "founder-retired":
        require(row["id"] in REL6, f"{where}: outside the founder retirement list")
        status, digest = REL6[row["id"]]
        original = {k: v for k, v in row.items() if k not in RELEASE_FIELDS}
        original["status"] = status
        encoded = json.dumps(original, sort_keys=True, separators=(",", ":")).encode()
        require(hashlib.sha256(encoded).hexdigest() == digest
                and row["releaseReason"] == "Founder-directed capacity release on 2026-12-14. Execution termination unconfirmed."
                and row["releaseEvidence"] == (
                    "REL6 founder instruction to free all six reservations observed at "
                    "638b188afc0b4f3405ec8b698dbf5db989ea0625. Original branches remain closed to publication and reuse."),
                f"{where}: incorrect founder retirement evidence or assignment")
    if kind == "owner-reassigned":
        require(FOUNDER_M4_HANDOVERS.get(row["id"])
                == (row["role"], row.get("branch"), row.get("sessionId"))
                and row["ownerToken"] == row["id"] and "authorityRevocation" not in row
                and not row.get("quarantined")
                and row["releaseReason"] == "Founder-directed task reassignment; execution termination unconfirmed."
                and row["releaseEvidence"].startswith("Trusted founder instruction 2026-12-09:")
                and "execution termination" in row["releaseEvidence"],
                f"{where}: owner reassignment is limited to the explicit founder M4 handover")
    if kind == "no-start":
        require(row.get("sessionId") is None and not row.get("quarantined"),
                f"{where}: no-start is inconsistent with observed execution")
    if kind != "submitted":
        require("submission" not in row, f"{where}: only submitted releases may include a submission")
        return
    submission = row.get("submission")
    check_object(submission, {"sessionId", "sourceCommit", "observedAt", "branch"},
                 f"{where}.submission", exact=True)
    require(row["role"] == "implementer" and not row.get("quarantined"),
            f"{where}: submission requires a non-quarantined implementer")
    require(nonempty(row.get("sessionId")) and submission["sessionId"] == row["sessionId"],
            f"{where}.submission must match an observed session")
    require(branch_name(row.get("branch")) and submission["branch"] == row["branch"],
            f"{where}.submission must match the recorded branch")
    require(exact_head(submission["sourceCommit"]), f"{where}.submission.sourceCommit must be a full SHA")
    require(timestamp(submission["observedAt"]), f"{where}.submission.observedAt must be a timestamp")


def check_revocation(row, where):
    marker = row["authorityRevocation"]
    where = f"{where}.authorityRevocation"
    check_object(marker, REVOCATION_FIELDS, where, exact=True)
    require(row["status"] in {"unknown", "released"} and row["exclusiveWritePaths"]
            and not row.keys() & QUARANTINE_MARKERS and not row.get("nonQuarantinedEffects"),
            f"{where} requires a retained unknown execution with known scope and no unresolved effects")
    require(branch_name(marker["branch"]) and marker["branch"] == row.get("branch"),
            f"{where} must match the original branch")
    require(identifier(marker["incident"]) and timestamp(marker["revokedAt"]),
            f"{where} requires an incident and timestamp")
    for field in ("policyCommit", "observedHead", "observedStateHead"):
        require(exact_head(marker[field]), f"{where}.{field} must be a full lowercase SHA")
    for field in ("authorizationEvidence", "reviewEvidence", "scopeEvidence"):
        require(nonempty(marker[field]), f"{where}.{field} must be concrete evidence")
    require(marker["authorizationEvidence"].casefold() != marker["reviewEvidence"].casefold(),
            f"{where} requires separate authorization and independent review evidence")
    if "observedAt" in row:
        as_datetime = datetime.fromisoformat
        require(as_datetime(marker["revokedAt"].replace("Z", "+00:00"))
                >= as_datetime(row["observedAt"].replace("Z", "+00:00")),
                f"{where} cannot predate the original observation")
    if row["role"] == "coordinator":
        require(marker["ticketEpoch"] is None and nonempty(row.get("sessionId")),
                f"{where} requires an observed coordinator session and no ticket epoch")
    else:
        require(row["role"] == "implementer" and identifier(row.get("ticketId"))
                and epoch_number(marker["ticketEpoch"])
                and (row["status"] == "released" or row.get("sessionId") is None),
                f"{where} requires a mapped implementation launch with unknown session and a prior epoch")
    if row["status"] == "released" and row.get("releaseKind") != "founder-retired":
        require(row.get("releaseKind") in ("terminal", "surrendered") and nonempty(row.get("sessionId")),
                f"{where} permits only a positively observed terminal or surrender release")


def check_reservation(row, where, *, released):
    check_object(row, RESERVATION_FIELDS, where)
    for field in ("id", "ownerToken"):
        require(identifier(row.get(field)), f"{where}.{field} must be a nonempty identifier")
    for field in ("employeeId", "task"):
        require(nonempty(row.get(field)), f"{where}.{field} is required")
    for field, predicate in (("ticketId", identifier), ("branch", branch_name)):
        if field in row:
            require(predicate(row[field]), f"{where}.{field} is invalid")
    require(row.get("repository", REPOSITORY) == REPOSITORY, f"{where}.repository is invalid")
    for field in ("sessionId", "requestedModel", "requestedReasoning", "confirmedModel", "confirmedReasoning"):
        require(row.get(field) is None or nonempty(row[field]), f"{where}.{field} is invalid")
    parent = row.get("parentReservationId")
    require(parent is None or (identifier(parent) and parent != row["id"]),
            f"{where}.parentReservationId is invalid")
    for field in ("legacy", "scopeNeedsReconciliation"):
        require(field not in row or type(row[field]) is bool, f"{where}.{field} must be boolean")
    for field in ("evidence", "reason", "scopeEvidence"):
        require(field not in row or nonempty(row[field]), f"{where}.{field} must be nonempty")
    require("observedAt" not in row or timestamp(row["observedAt"]), f"{where}.observedAt is invalid")
    require(isinstance(row.get("role"), str) and row["role"] in ROLES, f"{where}.role is unsupported")
    allowed_status = {"released"} if released else ACTIVE
    require(isinstance(row.get("status"), str) and row["status"] in allowed_status,
            f"{where}.status is unsupported")
    require("exclusiveWritePaths" in row, f"{where}.exclusiveWritePaths is required")
    paths = row["exclusiveWritePaths"]
    if paths is None:
        require(row.get("legacy") is True and row.get("scopeNeedsReconciliation") is True
                and row["status"] in {"unknown", "released"}, f"{where}: invalid unknown write scope")
    else:
        require(not row.get("scopeNeedsReconciliation"), f"{where}: unknown write scope cannot be cleared by paths")
        path_scope(paths, f"{where}.exclusiveWritePaths")
    if "nonQuarantinedEffects" in row:
        effects = row["nonQuarantinedEffects"]
        require(isinstance(effects, list) and all(nonempty(effect) for effect in effects),
                f"{where}.nonQuarantinedEffects must be an explicit list")
    if row.keys() & QUARANTINE_MARKERS:
        require(QUARANTINE_MARKERS <= row.keys() and row["quarantined"] is True
                and row["deliverableAuthority"] == "quarantined",
                f"{where}: incomplete quarantine markers")
        require(row["role"] == "implementer" and row["status"] in {"unknown", "released"}
                and paths == [] and row.get("scopeNeedsReconciliation") is False
                and nonempty(row.get("scopeEvidence")) and row.get("nonQuarantinedEffects") == [],
                f"{where}: quarantine requires known scope and no non-quarantined effects")
        require(branch_name(row["historicalBranch"]) and row.get("branch", row["historicalBranch"])
                == row["historicalBranch"], f"{where}: inconsistent historical branch")
        require(path_scope(row["historicalExclusiveWritePaths"], f"{where}.historicalExclusiveWritePaths"),
                f"{where}: original quarantine scope must be known and nonempty")
    if "authorityRevocation" in row:
        check_revocation(row, where)
    if released:
        release_check(row, where)
    else:
        require(not row.keys() & RELEASE_FIELDS,
                f"{where}: active reservation carries release fields")
        if row["status"] in {"reserved", "launching"}:
            require(row.get("sessionId") is None, f"{where}: pending reservation carries an observed session")
        if row["status"] == "running":
            require(nonempty(row.get("sessionId")), f"{where}: running status requires an observed session")


def check_binding(entry, row, ticket, *, branch, where):
    require(row is not None and row["role"] == "implementer"
            and row.get("ticketId") == ticket and row["ownerToken"] == entry["ownerToken"]
            and branch_name(branch) and branch == entry["branch"] and entry["repository"] == REPOSITORY,
            f"{where}: ticket, repository, reservation, token or branch does not match recorded ownership")


def closed_branch_owner(row):
    if row["status"] != "released" or row.get("quarantined") or "authorityRevocation" in row:
        return False
    kind = row.get("releaseKind")
    # Snapshot validation already checks the typed release evidence and any submission.
    return kind == "no-start" or (kind in {"submitted", "terminal", "surrendered"}
                                  and nonempty(row.get("sessionId")))


def check_snapshot(snapshot):
    check_object(snapshot, STATE_FIELDS, "state")
    require(type(snapshot.get("schemaVersion")) is int and snapshot["schemaVersion"] == 1,
            "state.schemaVersion must be 1")
    require(snapshot.get("repository") == REPOSITORY, "state.repository does not match this repository")
    require(type(snapshot.get("maxActiveEngineering")) is int and snapshot["maxActiveEngineering"] == CAP,
            "state.maxActiveEngineering must match the engineering capacity of 8")
    require(snapshot.get("policyAuthority", "main:AGENTS.md") == "main:AGENTS.md",
            "state.policyAuthority is invalid")
    require("bootstrapEvidence" not in snapshot or nonempty(snapshot["bootstrapEvidence"]),
            "state.bootstrapEvidence is invalid")
    for field in ("bootstrappedAt", "updatedAt"):
        require(field not in snapshot or timestamp(snapshot[field]), f"state.{field} is invalid")
    for field in ("activeReservations", "releases"):
        require(isinstance(snapshot.get(field), list), f"state.{field} must be an array")
    active, releases = snapshot["activeReservations"], snapshot["releases"]
    require(len(active) <= CAP, "engineering capacity exceeded, including pending and unknown execution")

    reservations, tokens, branch_groups = {}, set(), {}
    authoritative = []
    scopes = []
    for field, rows in (("activeReservations", active), ("releases", releases)):
        for index, row in enumerate(rows):
            where = f"{field}[{index}]"
            check_reservation(row, where, released=field == "releases")
            require(row["id"] not in reservations and row["ownerToken"] not in tokens,
                    f"{where}: duplicate reservation ID or owner token")
            reservations[row["id"]] = row
            tokens.add(row["ownerToken"])
            branch = row.get("historicalBranch", row.get("branch"))
            if branch is not None:
                branch_groups.setdefault(branch, []).append(row)
            if field == "activeReservations" and "authorityRevocation" not in row:
                authoritative.append(row)
                if row["exclusiveWritePaths"]:
                    scopes.append([p.removesuffix("/") for p in row["exclusiveWritePaths"]])
    retired = {key for key, row in reservations.items() if row.get("releaseKind") == "founder-retired"}
    require(not retired or retired == set(REL6), "partial founder retirement is invalid")
    coordinators = [row for row in authoritative if row["role"] == "coordinator"]
    require(len(coordinators) <= 1, "more than one active dispatch coordinator")
    if coordinators and any(row["role"] == "coordinator" and "authorityRevocation" in row
                            for row in reservations.values()):
        coordinator = coordinators[0]
        require(coordinator.get("branch") and coordinator["exclusiveWritePaths"],
                "replacement coordinator requires an admitted branch and exclusive write scope")
    writer_tickets = [row["ticketId"].casefold() for row in authoritative
                      if row["role"] == "implementer" and "ticketId" in row and not row.get("quarantined")]
    require(len(set(writer_tickets)) == len(writer_tickets), "ticket has multiple active implementation writers")
    for index, scope in enumerate(scopes):
        for other in scopes[:index]:
            require(not any(a == b or a.startswith(b + "/") or b.startswith(a + "/")
                            for a in scope for b in other), "active exclusive write paths overlap")

    owners = snapshot.get("ticketOwners", {})
    require(isinstance(owners, dict), "state.ticketOwners must be an object")
    if owners:
        require(not any(row["exclusiveWritePaths"] is None for row in active),
                "unknown active write scope blocks mapped ownership")
    require(all(identifier(ticket) for ticket in owners), "ticketOwners contains an invalid ticket ID")
    require(len({ticket.casefold() for ticket in owners}) == len(owners), "ticketOwners has ambiguous tickets")
    for ticket, owner in owners.items():
        check_object(owner, OWNER_FIELDS, "ticketOwners entry", exact=True)
        require(epoch_number(owner["epoch"]), "ticketOwners.epoch must be a positive safe integer")
        require(identifier(owner["reservationId"]), "ticketOwners.reservationId must be an identifier")
        row = reservations.get(owner["reservationId"])
        require(row is not None and not row.get("quarantined") and row["exclusiveWritePaths"],
                "ticketOwners requires a known, non-quarantined implementation reservation")
        check_binding(owner, row, ticket, branch=row.get("branch"), where="ticketOwners")
        expected = "released" if row["status"] == "released" else "active"
        require(owner["status"] == expected, "ticketOwners.status does not match reservation lifecycle")
        require((expected == "active" and "authorityRevocation" not in row) or ticket.casefold() not in writer_tickets,
                "ticketOwners has a competing active writer")
    revoked_epochs = set()
    for row in reservations.values():
        if "authorityRevocation" in row and row["role"] == "implementer":
            ticket = row["ticketId"]
            owner = owners.get(ticket)
            require(owner is not None, "revoked implementation must retain mapped ownership history")
            prior_epoch = row["authorityRevocation"]["ticketEpoch"]
            require((ticket, prior_epoch) not in revoked_epochs, "duplicate revoked implementation epoch")
            revoked_epochs.add((ticket, prior_epoch))
            require((owner["reservationId"] == row["id"] and owner["epoch"] == prior_epoch)
                    or (owner["branch"] != row["branch"] and owner["epoch"] > prior_epoch),
                    "revoked implementation requires its exact prior epoch or a greater owner on a distinct branch")

    entries = snapshot.get("quarantinedBranches", [])
    require(isinstance(entries, list), "state.quarantinedBranches must be an array")
    quarantines = {}
    for entry in entries:
        check_object(entry, QUARANTINE_FIELDS, "quarantine entry", exact=True)
        require(branch_name(entry["branch"]) and entry["branch"] not in quarantines,
                "quarantine branch is invalid or duplicated")
        require(identifier(entry["reservationId"]) and identifier(entry["ticketId"])
                and epoch_number(entry["epoch"]), "quarantine reservation, ticket or epoch is invalid")
        require(exact_head(entry["observedHead"]) and nonempty(entry["reason"]) and timestamp(entry["createdAt"]),
                "quarantine requires an observed head, reason and timestamp")
        row = reservations.get(entry["reservationId"])
        require(row is not None and row.get("quarantined"), "quarantine must retain its original reservation")
        check_binding(entry, row, entry["ticketId"], branch=row["historicalBranch"], where="quarantine")
        current = owners.get(entry["ticketId"])
        require(current is not None and current["epoch"] > entry["epoch"],
                "quarantine must be paired with a strictly greater current epoch")
        quarantines[entry["branch"]] = entry
    require({row["historicalBranch"] for row in reservations.values() if row.get("quarantined")}
            == quarantines.keys(), "every quarantined reservation must retain its branch evidence")
    require(len({(entry["ticketId"], entry["epoch"]) for entry in entries}) == len(entries),
            "quarantine contains conflicting records for the same ticket and epoch")
    branches = {}
    for branch, group in branch_groups.items():
        if len(group) == 1:
            branches[branch] = group[0]
            continue
        require(branch not in quarantines, "quarantined PR head branch cannot be reused")
        require(not any("authorityRevocation" in row for row in group),
                "authority-revoked branch cannot be reused or share earlier revision history")
        ticket = group[0].get("ticketId")
        owner = owners.get(ticket)
        require(owner is not None and owner["branch"] == branch,
                "shared branch history requires an exact canonical ticket and branch owner")
        require(all(row["role"] == "implementer" and row.get("ticketId") == ticket for row in group),
                "shared branch history must belong to the same implementation ticket")
        canonical = reservations[owner["reservationId"]]
        require(all(closed_branch_owner(row) for row in group if row is not canonical),
                "other owners of a shared branch must have positively closed")
        branches[branch] = canonical
    return reservations, branches, owners, quarantines


def check_transition(current, previous, *, previous_head=None):
    rows, _, owners, quarantines = current
    old_rows, old_branches, old_owners, old_quarantines = previous
    for branch, quarantine in old_quarantines.items():
        require(quarantines.get(branch) == quarantine, "quarantine history cannot be removed or changed")
    for ticket, old in old_owners.items():
        owner = owners.get(ticket)
        require(owner is not None and owner["epoch"] >= old["epoch"], "ticket owner epoch cannot disappear or roll back")
        if owner["epoch"] == old["epoch"]:
            require(all(owner[k] == old[k] for k in OWNER_FIELDS - {"status"}),
                    "owner identity is immutable at the same epoch")
        else:
            require(all(owner[k] != old[k] for k in ("reservationId", "ownerToken"))
                    and owner["reservationId"] not in old_rows,
                    "a greater epoch requires a distinct newly reserved owner")
            prior = rows.get(old["reservationId"], {})
            revoked = "authorityRevocation" in prior
            require(prior.get("status") == "released" or prior.get("quarantined") or revoked,
                    "a greater epoch cannot displace an active unquarantined owner")
            require(not revoked or owner["branch"] != old["branch"],
                    "a revoked owner can only be displaced onto a distinct branch")
    for ticket, owner in owners.items():
        if ticket not in old_owners:
            require(owner["reservationId"] not in old_rows and owner["status"] == "active",
                    "a first ticket owner requires a new reservation")
    retiring = {key for key, row in rows.items() if row.get("releaseKind") == "founder-retired"
                and old_rows.get(key, {}).get("status") != "released"}
    if retiring:
        require(retiring == set(REL6) and rows.keys() == old_rows.keys()
                and owners == old_owners and quarantines == old_quarantines
                and all(rows[k] == old_rows[k] for k in rows.keys() - retiring),
                "REL6 requires one isolated retirement of the six named reservations")
    newly_revoked = False
    for identity, old in old_rows.items():
        row = rows.get(identity)
        require(row is not None, "reservation capacity or release history cannot be removed")
        if old["status"] == "released":
            # A legacy release may attach a later verified submission without rewriting any evidence.
            enriched = ("releaseKind" not in old and row.get("releaseKind") == "submitted"
                        and {k: v for k, v in row.items() if k not in {"releaseKind", "submission"}} == old)
            require(row == old or enriched, "release history is immutable")
            continue
        if identity in retiring:
            require(old["status"] == REL6[identity][0], "unexpected pre-retirement status")
        if row.get("releaseKind") in {"owner-reassigned", "founder-retired"}:
            retained = {k: v for k, v in row.items() if k not in RELEASE_FIELDS}
            retained["status"] = old["status"]
            require(retained == old, "owner reassignment must preserve the exact original record")
            continue
        if "authorityRevocation" in old:
            if row["status"] == "released":
                require(row.get("authorityRevocation") == old["authorityRevocation"],
                        "revoked reservation history is immutable")
                retained = {k: v for k, v in row.items() if k not in RELEASE_FIELDS}
                retained["status"] = old["status"]
                original = old.copy()
                if old.get("sessionId") is None:
                    original["sessionId"] = row["sessionId"]
                require(retained == original, "revoked reservation history is immutable")
            else:
                require(row == old, "revoked reservation history is immutable")
            continue
        if "authorityRevocation" in row:
            newly_revoked = True
            require(old["status"] == row["status"] == "unknown",
                    "authority revocation requires a previously unknown execution retained as active")
            require({k: v for k, v in row.items() if k != "authorityRevocation"} == old,
                    "authority revocation must preserve the exact reservation history")
            marker = row["authorityRevocation"]
            require(exact_head(previous_head) and marker["observedStateHead"] == previous_head,
                    "authority revocation must bind the exact previous state head")
            if row["role"] == "implementer":
                owner = old_owners.get(row["ticketId"])
                require(owner is not None and owner["reservationId"] == identity
                        and owner["epoch"] == marker["ticketEpoch"],
                        "authority revocation must record the exact previous ticket owner and epoch")
            continue
        for field in ("ownerToken", "employeeId", "role", "task"):
            require(row[field] == old[field], "reservation identity is immutable")
        for field in ("requestedModel", "requestedReasoning", "legacy", "repository"):
            require(row.get(field) == old.get(field), f"reservation {field} is immutable")
        for field in ("confirmedModel", "confirmedReasoning", "scopeEvidence"):
            if old.get(field) is not None:
                require(row.get(field) == old[field], f"observed {field} is immutable")
        require(row.get("parentReservationId") == old.get("parentReservationId"),
                "parent reservation identity is immutable")
        if old.get("sessionId") is not None:
            require(row.get("sessionId") == old["sessionId"], "observed session identity is immutable")
        newly_quarantined = row.get("quarantined") and not old.get("quarantined")
        for field in ("branch", "ticketId"):
            require(row.get(field) == old.get(field)
                    or (newly_quarantined and old.get("legacy") and field not in old),
                    "reservation branch and ticket identity are immutable")
        if newly_quarantined:
            require(old["status"] == row["status"] == "unknown",
                    "quarantine must retain the original unknown execution as active")
            require(old["exclusiveWritePaths"] is not None, "cannot quarantine an unknown write scope")
            require(old["exclusiveWritePaths"] == row["historicalExclusiveWritePaths"]
                    and (old.get("branch") is None or old["branch"] == row["historicalBranch"]),
                    "quarantine must preserve the original write scope and branch")
            require(not old.get("nonQuarantinedEffects"), "cannot erase non-quarantined effects")
            entry = quarantines[row["historicalBranch"]]
            previous_owner = old_owners.get(entry["ticketId"])
            if previous_owner is not None:
                require((entry["epoch"], identity) == (previous_owner["epoch"], previous_owner["reservationId"]),
                        "quarantine must record the previous owner and epoch")
        elif old.get("quarantined"):
            require(all(row.get(k) == v for k, v in old.items() if k != "status"),
                    "quarantined execution and scope evidence are immutable")
        elif old["exclusiveWritePaths"] is None and row["exclusiveWritePaths"] is not None:
            require(nonempty(row.get("scopeEvidence")), "resolving an unknown write scope needs positive evidence")
        else:
            require(row["exclusiveWritePaths"] == old["exclusiveWritePaths"],
                    "reservation write scope cannot be overwritten")
        require(set(old.get("nonQuarantinedEffects", [])) <= set(row.get("nonQuarantinedEffects", [])),
                "reservation non-quarantined effects cannot be removed")
        if row["status"] == "released":
            require("releaseKind" in row, "new releases must record a verified release kind")
            if row["releaseKind"] == "no-start":
                require(old["status"] in {"reserved", "launching"} and old.get("sessionId") is None,
                        "no-start cannot release observed or ambiguous execution")
            else:
                require(old["status"] != "reserved" and nonempty(row.get("sessionId")),
                        "execution release requires an observed session")
            if row["releaseKind"] == "submitted":
                require(old["status"] in {"running", "unknown"} and nonempty(old.get("sessionId")),
                        "submitted release must follow observed execution")
        else:
            require(row["status"] in LIFECYCLE[old["status"]], "invalid reservation status transition")

    new_rows = [row for identity, row in rows.items() if identity not in old_rows]
    require(all(row["status"] == "reserved" for row in new_rows), "new work must begin with a reserved slot")
    require(not newly_revoked or not new_rows,
            "authority revocation requires a separate state transition before reservation")
    for row in new_rows:
        prior_owner = old_branches.get(row.get("branch"))
        require(prior_owner is None or closed_branch_owner(prior_owner),
                "same-branch admission requires a positively closed prior branch owner in the previous state")
    if any(row["exclusiveWritePaths"] for row in new_rows) or quarantines.keys() != old_quarantines.keys():
        require(not any(row["exclusiveWritePaths"] is None and row["status"] in ACTIVE for row in rows.values()),
                "unknown active write scope blocks a new writable admission or quarantine")
    for branch in quarantines.keys() - old_quarantines.keys():
        require(quarantines[branch]["reservationId"] in old_rows,
                "quarantine requires an existing original reservation")


def check_previous(current, previous_state, previous_head):
    require(previous_head is None or (previous_state is not None and exact_head(previous_head)),
            "previous state head must be a full lowercase SHA supplied with its exact snapshot")
    if previous_state is not None:
        check_transition(current, check_snapshot(previous_state), previous_head=previous_head)


def validate_state(state, previous_state=None, *, previous_head=None):
    """Raise ValidationError on an invalid snapshot or transition from the previous exact head."""
    check_previous(check_snapshot(state), previous_state, previous_head)


def check_target_branch(current, head_repository, head_branch):
    _, branches, _, quarantines = current
    same_repo = isinstance(head_repository, str) and head_repository.casefold() == REPOSITORY.casefold()
    require(same_repo and branch_name(head_branch), "actual PR head repository or branch is invalid")
    require(head_branch not in quarantines, "actual PR head branch is quarantined")
    row = branches.get(head_branch)
    require(row is None or row.get("releaseKind") != "founder-retired", "retired branch cannot publish")
    require(row is None or "authorityRevocation" not in row, "actual PR head branch has revoked authority")
    return row


def validate_publication(state, *, head_repository, head_branch, reservation_id=None, owner_token=None,
                         ticket_id=None, epoch=None, previous_state=None, previous_head=None):
    """Check actual GitHub head metadata against a trusted state-backed publication identity."""
    current = check_snapshot(state)
    reservations, _, owners, _ = current
    row = check_target_branch(current, head_repository, head_branch)
    check_previous(current, previous_state, previous_head)
    require(not any(r["exclusiveWritePaths"] is None and r["status"] in ACTIVE for r in reservations.values()),
            "unknown active write scope blocks publication")
    require(row is not None and row["role"] == "implementer" and row["exclusiveWritePaths"],
            "actual PR head branch lacks an admitted implementation reservation")
    require((reservation_id, owner_token) == (row["id"], row["ownerToken"]),
            "publication reservation or owner token does not match the admitted branch")
    recorded_ticket = row.get("ticketId")
    require(identifier(recorded_ticket) and ticket_id == recorded_ticket,
            "publication ticket does not match the actual branch reservation")
    mapped_key = next((ticket for ticket in owners if ticket.casefold() == recorded_ticket.casefold()), None)
    if mapped_key is not None:
        owner = owners[mapped_key]
        require(mapped_key == recorded_ticket and owner["reservationId"] == reservation_id
                and owner["ownerToken"] == owner_token and owner["branch"] == head_branch
                and epoch_number(epoch) and epoch == owner["epoch"],
                "publication does not match the current ticket owner, branch and epoch")
    else:
        require(epoch is None, "publication supplies an epoch for an unmapped ticket")
    if row["status"] == "released":
        require(row.get("releaseKind") == "submitted", "released reservation has no verified submitted result")
    else:
        require(row["status"] == "running" and nonempty(row.get("sessionId")),
                "publication requires a running reservation with an observed session")


def validate_coordinator(state, *, head_repository, head_branch, reservation_id, owner_token,
                         session_id, previous_state=None, previous_head=None):
    """Require an exact admitted, running coordinator identity on the actual branch."""
    current = check_snapshot(state)
    row = check_target_branch(current, head_repository, head_branch)
    check_previous(current, previous_state, previous_head)
    require(row is not None and row["role"] == "coordinator" and row["status"] == "running"
            and row["exclusiveWritePaths"], "coordinator requires a running admitted branch and write scope")
    require((reservation_id, owner_token, session_id) == (row["id"], row["ownerToken"], row["sessionId"]),
            "coordinator reservation, owner token or session does not match the admitted branch")


def reject_duplicate_keys(pairs):
    result = {}
    for key, value in pairs:
        require(key not in result, "duplicate JSON key")
        result[key] = value
    return result


def reject_json_constant(_):
    raise ValidationError("invalid JSON constant")


def load_json(path):
    source = sys.stdin.read() if path == "-" else Path(path).read_text(encoding="utf-8")
    return json.loads(source, object_pairs_hook=reject_duplicate_keys, parse_constant=reject_json_constant)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("state", nargs="?", default="-", help="JSON snapshot path or '-' for stdin")
    parser.add_argument("--previous", help="previous exact state snapshot path")
    parser.add_argument("--previous-head", help="observed SHA of the previous state snapshot")
    parser.add_argument("--target-repo", help="actual PR head repository full_name")
    parser.add_argument("--target-branch", help="actual PR head ref")
    parser.add_argument("--reservation", help="trusted reservation ID")
    parser.add_argument("--owner-token", help="trusted owner token")
    parser.add_argument("--ticket", help="expected ticket from dispatch")
    parser.add_argument("--epoch", help="expected owner epoch for a mapped ticket")
    parser.add_argument("--coordinator-session", help="check a coordinator with this observed session")
    args = parser.parse_args()
    try:
        require(args.previous != "-" or args.state != "-", "stdin can supply only one snapshot")
        previous = load_json(args.previous) if args.previous else None
        require(not args.previous or previous is not None, "previous state must be an object")
        state = load_json(args.state)
        if args.coordinator_session is not None:
            require(args.ticket is None and args.epoch is None, "coordinator mode does not accept a ticket or epoch")
            validate_coordinator(state, head_repository=args.target_repo, head_branch=args.target_branch,
                                 reservation_id=args.reservation, owner_token=args.owner_token,
                                 session_id=args.coordinator_session, previous_state=previous,
                                 previous_head=args.previous_head)
            print("Coordinator authority validated.")
        elif any(value is not None for value in (args.target_repo, args.target_branch, args.reservation,
                                                 args.owner_token, args.ticket, args.epoch)):
            epoch = args.epoch
            if epoch is not None and re.fullmatch(r"[0-9]{1,16}", epoch):
                epoch = int(epoch)
            validate_publication(state, head_repository=args.target_repo, head_branch=args.target_branch,
                                 reservation_id=args.reservation, owner_token=args.owner_token,
                                 ticket_id=args.ticket, epoch=epoch, previous_state=previous,
                                 previous_head=args.previous_head)
            print("Publication target validated.")
        else:
            validate_state(state, previous, previous_head=args.previous_head)
            print("Dispatch state validated.")
    except (ValueError, OSError, RecursionError) as error:
        print(f"Dispatch validation rejected: {error}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
