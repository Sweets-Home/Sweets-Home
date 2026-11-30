import type { Queryable } from '../db/pool';

export interface OutboxEvent {
  eventType: string;
  aggregateType: string;
  aggregateId: string;
  aggregateVersion: number;
  marketId: string | null;
  payload: Record<string, unknown>;
  occurredAt: Date;
}

export async function appendOutbox(db: Queryable, e: OutboxEvent): Promise<void> {
  await db.query(
    `INSERT INTO outbox (event_type, aggregate_type, aggregate_id, aggregate_version, market_id, payload, occurred_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7)`,
    [e.eventType, e.aggregateType, e.aggregateId, e.aggregateVersion, e.marketId, JSON.stringify(e.payload), e.occurredAt],
  );
}
