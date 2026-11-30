import type { Queryable } from '../db/pool';

export interface AuditEntry {
  actorId: string | null;
  action: string;
  subjectType: string;
  subjectId: string;
  marketId?: string | null;
  before?: unknown;
  after?: unknown;
  reason?: string | null;
  at: Date;
}

export async function recordAudit(db: Queryable, e: AuditEntry): Promise<void> {
  await db.query(
    `INSERT INTO audit_events (actor_id, actor_kind, action, subject_type, subject_id, market_id, before, after, reason, at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
    [e.actorId, e.actorId ? 'person' : 'service', e.action, e.subjectType, e.subjectId, e.marketId ?? null,
      e.before === undefined ? null : JSON.stringify(e.before), e.after === undefined ? null : JSON.stringify(e.after), e.reason ?? null, e.at],
  );
}
