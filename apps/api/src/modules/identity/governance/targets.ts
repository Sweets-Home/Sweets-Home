import type { Tx } from '../../../db/pool';
import { recordAudit } from '../../../platform/audit';
import { err } from '../../../platform/errors';
import { notify } from '../../../platform/notifications';
import type { Review, Terms } from './records';

const appealPeriod = 7 * 24 * 60 * 60 * 1000;

export function suspensionPath(requestId: string) {
  return '/v1/makers/me/suspensions/' + requestId;
}

/** Lock the effective target before sampling decision time. Scope comes from the stored proposal. */
export async function lockTarget(tx: Tx, terms: Terms, review?: Review) {
  const marketId = 'marketId' in terms ? terms.marketId : null;
  if (marketId) {
    const { rows: [market] } = await tx.query<{ currency: string }>(
      'SELECT currency FROM markets WHERE id=$1 FOR SHARE', [marketId],
    );
    if (!market) throw err.notFound('market_not_found');
    if ('currency' in terms && market.currency !== terms.currency) throw err.conflict('currency_mismatch');
  }
  if (terms.action === 'suspend') {
    const { rows: [maker] } = await tx.query(
      'SELECT person_id, status, suspension_request_id FROM makers WHERE id=$1 AND market_id=$2 FOR UPDATE',
      [terms.makerId, marketId],
    );
    if (!maker || (review && maker.person_id !== review.subjectPersonId)) throw err.notFound('maker_not_found');
    const appeal = review?.phase === 'joint_reconsideration';
    if (appeal ? maker.status !== 'restricted' || maker.suspension_request_id !== review.requestId : maker.status !== 'active') {
      throw err.conflict('maker_restriction_changed');
    }
    return { marketId, subjectPersonId: maker.person_id as string };
  }
  if (!('personId' in terms)) return { marketId, subjectPersonId: null };
  if (!(await tx.query('SELECT id FROM persons WHERE id=$1 FOR KEY SHARE', [terms.personId])).rowCount) {
    throw err.notFound('person_not_found');
  }
  if (terms.action === 'revoke' && !(await tx.query(
    `SELECT id FROM role_grants WHERE id=$1 AND person_id=$2 AND role=$3 AND market_id IS NOT DISTINCT FROM $4
       AND expires_at IS NOT DISTINCT FROM $5 AND revoked_at IS NULL FOR UPDATE`,
    [terms.grantId, terms.personId, terms.role, marketId, terms.expiresAt],
  )).rowCount) throw err.conflict('grant_target_changed');
  return { marketId, subjectPersonId: terms.personId };
}

export async function validateAccess(tx: Tx, terms: Terms, now: Date) {
  if (!('personId' in terms)) return;
  if (terms.expiresAt && now >= new Date(terms.expiresAt)) throw err.invalid('invalid_grant_expiry');
  if (terms.action === 'grant' && (await tx.query(
    `SELECT 1 FROM role_grants WHERE person_id=$1 AND role=$2 AND revoked_at IS NULL AND
       (market_id IS NULL OR $3::uuid IS NULL OR market_id=$3) AND (expires_at IS NULL OR expires_at>$4)`,
    [terms.personId, terms.role, terms.marketId, now],
  )).rowCount) throw err.conflict('overlapping_grant');
}

/** Called only after both founder votes verify, in the same transaction as the execution event. */
export async function applyChange(tx: Tx, review: Review, now: Date) {
  const { terms, requestId, marketId, proposedBy } = review;
  if (terms.action === 'grant' || terms.action === 'revoke') {
    let grantId: string;
    if (terms.action === 'grant') {
      const { rows: [grant] } = await tx.query<{ id: string }>(
        `INSERT INTO role_grants (person_id,role,market_id,granted_by,granted_at,expires_at)
         VALUES ($1,$2,$3,$4,$5,$6) RETURNING id`,
        [terms.personId, terms.role, marketId, proposedBy, now, terms.expiresAt],
      );
      grantId = grant.id;
    } else {
      grantId = terms.grantId;
      await tx.query('UPDATE role_grants SET revoked_at=$2, revoked_by=$3, revoke_reason=$4 WHERE id=$1',
        [grantId, now, proposedBy, terms.reason]);
    }
    await recordAudit(tx, {
      actorId: proposedBy, action: terms.action === 'grant' ? 'grant.created' : 'grant.revoked',
      subjectType: 'person', subjectId: terms.personId, marketId, at: now, reason: terms.reason,
      after: { requestId, grantId, role: terms.role, marketId, expiresAt: terms.expiresAt },
    });
    return { status: terms.action === 'grant' ? 'granted' : 'revoked', grantId };
  }
  if (terms.action === 'suspend') {
    const lifting = review.phase === 'joint_reconsideration';
    const changed = await tx.query(
      `UPDATE makers SET status=$2, suspension_request_id=$3, version=version+1
       WHERE id=$1 AND suspension_request_id IS NOT DISTINCT FROM $4`,
      [terms.makerId, lifting ? 'active' : 'restricted', lifting ? null : requestId, lifting ? requestId : null],
    );
    if (!changed.rowCount) throw err.conflict('maker_restriction_changed');
    return lifting ? { status: 'lifted' } : { status: 'suspended', appealBy: new Date(+now + appealPeriod).toISOString() };
  }
  // Store the jointly accepted policy revision. Neither provider nor payment execution is activated here.
  return { status: 'recorded' };
}

export async function notifyMaker(tx: Tx, review: Review, kind: string, now: Date) {
  await notify(tx, {
    recipientId: review.subjectPersonId!, eventKey: 'governance.' + kind + ':' + review.requestId,
    kind: 'governance.' + kind, now, payload: { requestId: review.requestId, path: suspensionPath(review.requestId) },
  });
}

export function makerNotice(review: Review) {
  if (review.terms.action !== 'suspend') throw err.notFound();
  const restricted = !!review.appealBy && review.status !== 'lifted';
  return {
    requestId: review.requestId, status: review.status, phase: review.phase, disagreement: review.disagreement,
    effect: restricted ? 'new_orders_restricted' : 'unchanged', reason: review.terms.reason,
    responseDueAt: review.terms.responseDueAt, responsePath: suspensionPath(review.requestId) + '/responses',
    response: review.response, appealBy: review.appealBy, appealPath: suspensionPath(review.requestId) + '/appeals',
    appeal: review.appeal,
  };
}
