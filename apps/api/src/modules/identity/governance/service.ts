import type { Tx } from '../../../db/pool';
import { created, ok } from '../../../http/command';
import { recordAudit } from '../../../platform/audit';
import { err } from '../../../platform/errors';
import { notify } from '../../../platform/notifications';
import { SANDBOX_IDS } from '../../../sandbox/seed';
import type { AuthorizeStaff } from '../../operations/approvals';
import type { Actor } from '../actor';
import { lockGrantAdministration } from '../grants';
import {
  append, currentSetting, readRequest, receipt, subjectKey, type Review, type Terms, type Vote,
} from './records';
import { applyChange, lockTarget, notifyMaker, validateAccess } from './targets';

const founders: readonly string[] = [SANDBOX_IDS.people.founderA, SANDBOX_IDS.people.founderB];

// A new platform Owner is not a replacement for either named sandbox founder.
export function signingGrant(actor: Actor) {
  const grant = actor.grants.find(g => g.role === 'OWN' && g.marketId === null);
  if (!grant || !founders.includes(actor.personId)) throw err.forbidden('founder_required');
  return grant;
}

async function notifyReviewers(tx: Tx, review: Review, kind: string, now: Date) {
  for (const recipientId of founders) {
    await notify(tx, {
      recipientId, kind: 'governance.' + kind, eventKey: 'governance.' + kind + ':' + review.requestId,
      payload: { requestId: review.requestId }, now,
    });
  }
}

export function requireResponseWindow(terms: Terms, now: Date) {
  if (terms.action === 'suspend' && new Date(terms.responseDueAt) <= now) throw err.invalid('response_opportunity_required');
}

/** Acquire the normal INSERT locks before dating the in-account notice. They remain
 * compatible with other writers. Also cover FK waits on the named recipients. */
async function lockNoticeDelivery(tx: Tx, recipientId: string, proposing: boolean) {
  await tx.query('LOCK TABLE notifications, audit_events IN ROW EXCLUSIVE MODE');
  if (!proposing) await tx.query('LOCK TABLE commands IN ROW EXCLUSIVE MODE');
  const recipients = proposing ? [...founders, recipientId] : [recipientId];
  await tx.query('SELECT id FROM persons WHERE id=ANY($1::uuid[]) ORDER BY id FOR KEY SHARE', [recipients]);
}

export async function propose(tx: Tx, authorize: AuthorizeStaff, terms: Terms) {
  await lockGrantAdministration(tx);
  const { marketId, subjectPersonId } = await lockTarget(tx, terms);
  const key = subjectKey(terms);
  const previous = await currentSetting(tx, key);
  if (terms.action === 'suspend') await lockNoticeDelivery(tx, subjectPersonId!, true);
  const { actor, now } = await authorize();
  const grant = signingGrant(actor);
  if (actor.personId === subjectPersonId) throw err.forbidden('self_governance_forbidden');
  requireResponseWindow(terms, now);
  await validateAccess(tx, terms, now);
  const { rows: [{ id }] } = await tx.query<{ id: string }>(
    `INSERT INTO governance_requests(subject_key,proposed_by,grant_id,market_id,subject_person_id,previous_request_id,terms,proposed_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8) RETURNING id`,
    [key, actor.personId, grant.id, marketId, subjectPersonId, previous?.requestId ?? null, terms, now],
  );
  const review = await readRequest(tx, id);
  await recordAudit(tx, {
    actorId: actor.personId, action: 'governance.proposed', subjectType: 'governance_request', subjectId: id,
    marketId, at: now, after: { grantId: grant.id, action: terms.action, termsHash: review.termsHash },
  });
  if (terms.action === 'suspend') await notifyMaker(tx, review, 'response_requested', now);
  await notifyReviewers(tx, review, 'review_requested', now);
  return created(receipt(review));
}

export async function makerStatement(tx: Tx, authorize: AuthorizeStaff, id: string, kind: 'response' | 'appeal', statement: string) {
  await lockGrantAdministration(tx);
  const review = await readRequest(tx, id);
  const { actor, now } = await authorize();
  if (review.terms.action !== 'suspend' || review.subjectPersonId !== actor.personId) throw err.notFound();
  if (kind === 'response') {
    if (review.response || review.status !== 'pending' || now >= new Date(review.terms.responseDueAt)) {
      throw err.conflict('response_closed');
    }
  } else if (review.status !== 'suspended' || !review.appealBy || now >= new Date(review.appealBy)) {
    throw err.conflict('appeal_closed');
  }
  await append(tx, review, kind, actor.personId, now, { statement });
  await notifyReviewers(tx, review, kind, now);
  return ok({ requestId: id, recorded: kind });
}

/** Check the exact grants used for this set of signatures. A regrant never revives an earlier vote. */
export async function verifyVotes(tx: Tx, id: string, hash: string, authorize: AuthorizeStaff) {
  const { rows } = await tx.query<{
    signer: string; signedAt: Date; signedExpiry: Date | null; grantedAt: Date; expiresAt: Date | null; valid: boolean;
  }>(
    `SELECT e.actor_id AS signer, e.occurred_at AS "signedAt", e.grant_expires_at AS "signedExpiry",
       g.granted_at AS "grantedAt", g.expires_at AS "expiresAt",
       (g.person_id=e.actor_id AND g.role='OWN' AND g.market_id IS NULL AND g.revoked_at IS NULL) AS valid
     FROM governance_events e JOIN role_grants g ON g.id=e.grant_id
     WHERE e.request_id=$1 AND e.terms_hash=$2 AND e.kind='vote' ORDER BY g.id FOR SHARE OF g`, [id, hash],
  );
  const access = await authorize();
  const { now } = access;
  if (rows.some(s => !s.valid || !founders.includes(s.signer) || s.grantedAt > s.signedAt || s.signedAt > now ||
      (s.expiresAt && s.expiresAt <= now) || (s.signedExpiry && s.signedExpiry <= now))) {
    throw err.conflict('founder_signature_invalid');
  }
  return access;
}

export async function decide(tx: Tx, authorize: AuthorizeStaff, id: string, vote: Vote) {
  // Serialize with both the routine delegation path and competing decisions on this setting.
  await lockGrantAdministration(tx);
  const review = await readRequest(tx, id);
  const { terms, votes, phase } = review;
  if (review.status !== 'pending' || votes.length >= 2) throw err.conflict('decision_recorded');
  if (vote.termsHash !== review.termsHash) throw err.conflict('terms_changed');
  const joint = phase === 'joint_reconsideration';
  if (joint !== ['lift','uphold'].includes(vote.decision)) throw err.invalid('incorrect_review_phase');
  const current = await currentSetting(tx, review.subjectKey);
  if ((current?.requestId ?? null) !== (joint ? id : review.previousRequestId)) throw err.conflict('setting_changed');
  await lockTarget(tx, terms, review);

  const prior = votes[0];
  if (prior && prior.termsHash !== review.termsHash) throw err.conflict('terms_changed');
  const { actor, now } = await verifyVotes(tx, id, review.termsHash, authorize);
  const grant = signingGrant(actor);
  if (actor.personId === review.subjectPersonId) throw err.forbidden('self_governance_forbidden');
  if (actor.personId === prior?.actorId) throw err.conflict('distinct_founders_required');
  if (terms.action === 'suspend' && !review.response && now < new Date(terms.responseDueAt)) {
    throw err.conflict('awaiting_maker_response');
  }
  await validateAccess(tx, terms, now);
  await append(tx, review, 'vote', actor.personId, now, { decision: vote.decision, reason: vote.reason }, grant);
  if (prior && prior.payload.decision === vote.decision) {
    if (terms.action === 'suspend') await lockNoticeDelivery(tx, review.subjectPersonId!, false);
    const { now: decisionAt } = await verifyVotes(tx, id, review.termsHash, authorize);
    await validateAccess(tx, terms, decisionAt);
    const outcome = vote.decision === 'reject' ? { status: 'rejected' } :
      vote.decision === 'uphold' ? { status: 'upheld' } : await applyChange(tx, review, decisionAt);
    // A maker update can itself wait. Start the appeal period at in-account notice,
    // after that wait, and roll back the decision if the notification cannot be placed.
    const noticeAt = terms.action === 'suspend' ? (await authorize()).now : decisionAt;
    if (terms.action === 'suspend') await notifyMaker(tx, review, outcome.status, noticeAt);
    const result = outcome.status === 'suspended'
      ? { ...outcome, appealBy: new Date(+noticeAt + 7 * 24 * 60 * 60 * 1000).toISOString() }
      : outcome;
    await append(tx, review, 'execution', null, noticeAt, result);
  }
  return ok(receipt(await readRequest(tx, id)));
}
