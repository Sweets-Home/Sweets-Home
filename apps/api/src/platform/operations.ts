import type { Queryable } from '../db/pool';
import { err } from './errors';

type TerminalOperationStatus = 'succeeded' | 'failed' | 'abandoned';

export interface OperationView { id: string; kind: string; status: 'pending' | TerminalOperationStatus; result: unknown; updatedAt: Date }

export async function createOperation(db: Queryable, input: { kind: string; subjectId: string; visibleTo: string[]; now: Date }): Promise<string> {
  const r = await db.query<{ id: string }>(
    `INSERT INTO operations (kind, subject_id, visible_to, status, created_at, updated_at) VALUES ($1, $2, $3, 'pending', $4, $4) RETURNING id`,
    [input.kind, input.subjectId, input.visibleTo, input.now],
  );
  return r.rows[0].id;
}

export async function settleOperation(db: Queryable, input: { operationId: string; status: TerminalOperationStatus; result: unknown; now: Date }): Promise<void> {
  await db.query(`UPDATE operations SET status = $2, result = $3, updated_at = $4 WHERE id = $1 AND status = 'pending'`,
    [input.operationId, input.status, JSON.stringify(input.result), input.now]);
}

export async function getOperationFor(db: Queryable, operationId: string, personId: string): Promise<OperationView> {
  const r = await db.query<OperationView>(
    `SELECT id, kind, status, result, updated_at AS "updatedAt" FROM operations WHERE id = $1 AND $2 = ANY(visible_to)`,
    [operationId, personId],
  );
  if (!r.rowCount) throw err.notFound('operation_not_found');
  return r.rows[0];
}
