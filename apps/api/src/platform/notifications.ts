import type { Queryable } from '../db/pool';

export interface NotificationInput {
  recipientId: string;
  eventKey: string;
  kind: string;
  /** Never put codes, exact addresses or allergy notes here: payloads may reach lock screens. */
  payload: Record<string, unknown>;
  now: Date;
  channel?: 'in_app' | 'email' | 'push';
}

export async function notify(db: Queryable, n: NotificationInput): Promise<boolean> {
  const r = await db.query(
    `INSERT INTO notifications (recipient_id, event_key, channel, kind, payload, created_at)
     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT (recipient_id, event_key, channel) DO NOTHING`,
    [n.recipientId, n.eventKey, n.channel ?? 'in_app', n.kind, JSON.stringify(n.payload), n.now],
  );
  return r.rowCount === 1;
}

/** The stored notification for this event, whether this call or an earlier delivery created it. */
export async function notifyOnce(db: Queryable, n: NotificationInput): Promise<string> {
  await notify(db, n);
  const { rows: [row] } = await db.query<{ id: string }>(
    'SELECT id FROM notifications WHERE recipient_id = $1 AND event_key = $2 AND channel = $3', [n.recipientId, n.eventKey, n.channel ?? 'in_app']);
  return row.id;
}

export async function listNotifications(db: Queryable, recipientId: string, limit = 50) {
  const r = await db.query(
    `SELECT id, kind, event_key AS "eventKey", payload, created_at AS "createdAt"
     FROM notifications WHERE recipient_id = $1 AND channel = 'in_app' ORDER BY created_at DESC LIMIT $2`,
    [recipientId, limit],
  );
  return r.rows;
}
