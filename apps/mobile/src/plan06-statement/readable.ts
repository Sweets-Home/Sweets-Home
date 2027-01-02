import { Subscriptions } from '@sah/contracts';
import { useEffect, useState } from 'react';

export type MakerPlanStatementProps = {
  session: {
    scope: symbol;
    personId: string;
    owner: Subscriptions.Maker;
    expiresAtMs: number;
  } | null;
  /** The signed-in maker's market clock. */
  timezone: string;
  online: boolean;
  /**
   * Separate reviewed decisions for this exact build, platform and region. The
   * host supplies them. There is no default here, and both are required because
   * a plan statement cannot be read without its amounts.
   */
  allowed: { statement: boolean; prices: boolean } | null;
  /** One finished read, tagged with the session that started it. */
  read: { scope: symbol; statement: unknown; validUntilMs: number } | null;
};

// A longer delay overflows and fires at once, so a distant limit is checked in steps.
const longestTimer = 2 ** 31 - 1;
const fields = ['actorId', 'makerId', 'marketId', 'currency'] as const;

function validZone(zone: string) {
  if (!zone) return false;
  try { new Intl.DateTimeFormat('en', { timeZone: zone }); return true; } catch { return false; }
}

type Readable = { data: Subscriptions.Statement; until: number };

/** Returns the statement only while every condition for showing it still holds. */
function readable({ session, timezone, online, allowed, read }: MakerPlanStatementProps): Readable | null {
  if (online !== true || allowed?.statement !== true || allowed.prices !== true || !session || !read
    || typeof session.scope !== 'symbol' || read.scope !== session.scope
    || session.personId !== session.owner.actorId || !validZone(timezone)
    || !Number.isSafeInteger(session.expiresAtMs) || !Number.isSafeInteger(read.validUntilMs)) return null;
  const parsed = Subscriptions.Statement.safeParse(read.statement);
  if (!parsed.success) return null;
  const data = parsed.data;
  if (!fields.every(key => data.owner[key] === session.owner[key])
    || (data.invoice && data.invoice.timezone !== timezone)) return null;
  // Coverage, a grace period or a scheduled grant can change state before the next read.
  const change = data.period?.endsAt ?? data.awaitingInvoice?.deadlineAt
    ?? (data.invoice?.status === 'scheduled' ? data.invoice.startsAt : null);
  const until = Math.min(session.expiresAtMs, read.validUntilMs, change ? Date.parse(change) : Infinity);
  return Date.now() < until ? { data, until } : null;
}

export function useReadableStatement(props: MakerPlanStatementProps): Subscriptions.Statement | null {
  const [checked, recheck] = useState(0);
  const current = readable(props);
  const until = current?.until;
  useEffect(() => {
    if (until === undefined) return;
    const timer = setTimeout(() => recheck(n => n + 1), Math.min(until - Date.now(), longestTimer));
    return () => clearTimeout(timer);
  }, [until, checked]);
  return current?.data ?? null;
}
