import { z } from 'zod';
import type { Tx } from '../../../db/pool';
import { recordAudit } from '../../../platform/audit';
import { err } from '../../../platform/errors';
import { digest } from '../../../platform/idempotency';
import type { Grant } from '../actor';

export const uuid = z.uuid().transform(value => value.toLowerCase());
const instant = z.iso.datetime({ offset: true, precision: 3 }).transform(value => new Date(value).toISOString());
const reason = z.string().trim().min(3).max(500).refine(value => !value.includes('\0'));
const access = {
  personId: uuid, role: z.enum(['OWN', 'FIN']), marketId: uuid.nullable(), expiresAt: instant.nullable(), reason,
};
export const proposal = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('grant'), ...access }),
  z.strictObject({ action: z.literal('revoke'), ...access, grantId: uuid }),
  z.strictObject({ action: z.literal('platform_bank'), providerChangeRef: uuid, reason }),
  z.strictObject({ action: z.literal('refund_limit'), marketId: uuid, currency: z.string().regex(/^[A-Z]{3}$/),
    role: z.enum(['SUP','LEAD','OWN']), amountMinor: z.number().int().nonnegative().max(2147483647), reason }),
  z.strictObject({ action: z.literal('suspend'), marketId: uuid, makerId: uuid, evidenceRef: uuid, responseDueAt: instant, reason }),
]).refine(t => !('role' in t && 'personId' in t && t.role === 'OWN' && t.marketId !== null));
export const decision = z.strictObject({
  termsHash: z.string().regex(/^[0-9a-f]{64}$/), decision: z.enum(['approve','reject','lift','uphold']), reason,
});
export const statement = z.strictObject({ statement: reason });

export type Terms = z.infer<typeof proposal>;
export type Vote = z.infer<typeof decision>;
export interface Request {
  requestId: string;
  subjectKey: string;
  proposedBy: string;
  previousRequestId: string | null;
  subjectPersonId: string | null;
  marketId: string | null;
  terms: Terms;
}
export interface Event {
  kind: 'response' | 'appeal' | 'vote' | 'execution';
  phase: 'initial' | 'joint_reconsideration';
  actorId: string | null;
  grantId: string | null;
  grantExpiresAt: Date | null;
  termsHash: string;
  payload: { decision?: Vote['decision']; statement?: string; status?: string; appealBy?: string; grantId?: string };
  at: Date;
}

export function subjectKey(t: Terms) {
  switch (t.action) {
    case 'platform_bank': return t.action;
    case 'refund_limit': return [t.action, t.marketId, t.role].join(':');
    case 'suspend': return [t.action, t.makerId].join(':');
    default: return ['access', t.personId, t.role, t.marketId ?? 'platform'].join(':');
  }
}

export async function currentSetting(tx: Tx, key: string) {
  const { rows } = await tx.query<{ requestId: string; terms: Terms; status: string }>(
    `SELECT r.id AS "requestId", r.terms, e.payload->>'status' AS status
     FROM governance_requests r JOIN governance_events e ON e.request_id=r.id
     WHERE r.subject_key=$1 AND e.kind='execution' AND e.payload->>'status'<>'rejected'
     ORDER BY e.sequence DESC LIMIT 1`, [key],
  );
  return rows[0] ?? null;
}

export async function readRequest(tx: Tx, requestId: string) {
  const { rows: [request] } = await tx.query<Request>(
    `SELECT id AS "requestId", subject_key AS "subjectKey", proposed_by AS "proposedBy", terms,
       previous_request_id AS "previousRequestId", subject_person_id AS "subjectPersonId", market_id AS "marketId"
     FROM governance_requests WHERE id=$1 FOR SHARE`, [requestId],
  );
  if (!request) throw err.notFound('governance_request_not_found');
  const { rows: history } = await tx.query<Event>(
    `SELECT kind, phase, actor_id AS "actorId", grant_id AS "grantId", grant_expires_at AS "grantExpiresAt",
       terms_hash AS "termsHash", payload, occurred_at AS at FROM governance_events WHERE request_id=$1 ORDER BY sequence`,
    [requestId],
  );
  const response = history.find(e => e.kind === 'response')?.payload.statement ?? null;
  const appeal = history.find(e => e.kind === 'appeal')?.payload.statement ?? null;
  const phase = appeal ? 'joint_reconsideration' as const : 'initial' as const;
  const votes = history.filter(e => e.phase === phase && e.kind === 'vote');
  const execution = history.find(e => e.phase === phase && e.kind === 'execution');
  const appealBy = history.find(e => e.kind === 'execution' && e.phase === 'initial')?.payload.appealBy ?? null;
  const termsHash = digest({ request, response, appeal, phase });
  const status = execution?.payload.status ?? 'pending';
  const disagreement = votes.length === 2 && votes[0].payload.decision !== votes[1].payload.decision;
  return { ...request, history, votes, response, appeal, phase, termsHash, status, disagreement, appealBy };
}
export type Review = Awaited<ReturnType<typeof readRequest>>;

export async function append(tx: Tx, review: Review, kind: Event['kind'], actorId: string | null,
  now: Date, payload: Record<string, unknown>, grant?: Grant) {
  const phase = kind === 'appeal' ? 'joint_reconsideration' : review.phase;
  await tx.query(
    `INSERT INTO governance_events(request_id,phase,kind,actor_id,grant_id,grant_expires_at,terms_hash,payload,occurred_at)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [review.requestId, phase, kind, actorId, grant?.id ?? null, grant?.expiresAt ?? null, review.termsHash, payload, now],
  );
  await recordAudit(tx, {
    actorId, action: 'governance.' + kind, subjectType: 'governance_request', subjectId: review.requestId,
    marketId: review.marketId, at: now, after: { phase, termsHash: review.termsHash,
      grantId: grant?.id, decision: payload.decision, status: payload.status },
  });
}

export function receipt(review: Review) {
  const outcome = review.history.find(e => e.kind === 'execution' && e.phase === review.phase);
  return {
    requestId: review.requestId, termsHash: review.termsHash, phase: review.phase, status: review.status,
    disagreement: review.disagreement, appealBy: review.appealBy, grantId: outcome?.payload.grantId,
  };
}
