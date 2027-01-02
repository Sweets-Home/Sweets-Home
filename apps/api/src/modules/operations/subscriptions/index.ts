import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Tx } from '../../../db/pool';
import { recordAudit } from '../../../platform/audit';
import type { Clock } from '../../../platform/clock';
import { DomainError, err } from '../../../platform/errors';
import { digest, runIdempotent } from '../../../platform/idempotency';
import { appendOutbox } from '../../../platform/outbox';
import { loadActor, lockActorAuthority } from '../../identity/actor';
import { lockTarget, type Key } from '../../ledger/desk/actions';
import type { PayoutScope } from '../../ledger/payouts/inputs';
import { timeline } from '../../ledger/subscription-statement/records';
import { uuid, validKey } from '../../payments/subscriptions/acceptance';
import {
  explanation, investigation, publicFinding, reason, reconcile, report,
} from '../../reconciliation/subscriptions';
import { selectSigningGrant } from '../approval-signatures';

const target = z.strictObject({ marketId: uuid, makerId: uuid });
interface Access {
  actorId: string;
  grantId: string;
  scope: PayoutScope;
  verify: () => Promise<Date>;
}

// Privileged reads and command replays share the same original-grant fence.
// Do not hold staff row locks while queueing behind another payout transaction.
async function scoped<T>(tx: Tx, personId: string, clock: Clock, key: Key, role: 'FIN' | 'SUP',
  action: (access: Access) => Promise<T>) {
  const actor = uuid.safeParse(personId);
  if (!actor.success) throw err.unauthenticated();
  const targetKey = target.safeParse(key);
  if (!targetKey.success) throw err.notFound();
  const actorId = actor.data;
  const { marketId, makerId } = targetKey.data;
  const grant = selectSigningGrant(await loadActor(tx, actorId, clock.now()), [role], marketId);
  const verify = async () => {
    const access = await lockActorAuthority(tx, actorId, () => clock.now());
    selectSigningGrant({ personId: actorId, grants: access.actor.grants.filter(g => g.id === grant.id) }, [role], marketId);
    if (grant.expiresAt && access.now >= grant.expiresAt) throw err.forbidden();
    return access.now;
  };
  try {
    const { scope } = await lockTarget(tx, targetKey.data);
    if (scope.makerPersonId === actorId) throw err.forbidden();
    const result = await action({ actorId, grantId: grant.id, scope: { makerId, marketId, currency: scope.currency }, verify });
    await verify();
    return result;
  } catch (error) {
    if (error instanceof DomainError) await verify();
    throw error;
  }
}

// The views add who asked, the exact scope and the instant the evidence was
// read at. Only this module knows that instant, so a caller never guesses it.
const owned = ({ actorId, scope: { makerId, marketId, currency } }: Access, role: 'FIN' | 'SUP') =>
  ({ actorId, makerId, marketId, currency, role });

export function historyView(tx: Tx, personId: string, clock: Clock, key: Key) {
  return scoped(tx, personId, clock, key, 'SUP', async access => {
    const entries = await timeline(tx, access.scope, clock.now());
    return { owner: owned(access, 'SUP'), timeline: entries.map(({ at, status }) => ({ at, status })) };
  });
}
export async function supportSubscriptionHistory(tx: Tx, personId: string, clock: Clock, key: Key) {
  return { timeline: (await historyView(tx, personId, clock, key)).timeline };
}

function reconciled<T>(tx: Tx, personId: string, clock: Clock, key: Key, invoiceId: string,
  shape: (access: Access, now: Date, result: Awaited<ReturnType<typeof report>>) => T) {
  return scoped(tx, personId, clock, key, 'FIN', async access => {
    const id = uuid.safeParse(invoiceId);
    if (!id.success) throw err.notFound();
    const now = clock.now();
    return shape(access, now, await report(tx, access.scope, now, id.data));
  });
}
export const subscriptionReconciliation = (tx: Tx, personId: string, clock: Clock, key: Key, invoiceId: string) =>
  reconciled(tx, personId, clock, key, invoiceId, (_access, _now, result) => result);
export const reconciliationView = (tx: Tx, personId: string, clock: Clock, key: Key, invoiceId: string) =>
  reconciled(tx, personId, clock, key, invoiceId, (access, now, { makerId: _maker, marketId: _market, currency: _currency, ...result }) =>
    ({ owner: owned(access, 'FIN'), asOf: now.toISOString(), ...result }));

const page = z.strictObject({ cursor: z.string().max(128).optional(), limit: z.int().min(1).max(50).default(20) });

export function exceptionView(tx: Tx, personId: string, clock: Clock, key: Key, query: unknown = {}) {
  return scoped(tx, personId, clock, key, 'FIN', async access => {
    const { scope, actorId, grantId } = access;
    const parsed = page.safeParse(query);
    if (!parsed.success) throw err.invalid('invalid_exception_page');
    const now = clock.now();
    const { findings } = await reconcile(tx, scope, now);
    const { limit, cursor } = parsed.data;
    const anchor = (f: typeof findings[number]) => digest({ scope, actorId, grantId, invoiceId: f.invoiceId,
      evidenceId: f.evidenceId, reason: f.reason });
    const from = cursor === undefined ? 0 : findings.findIndex(f => anchor(f) === cursor) + 1;
    if (cursor !== undefined && !from) throw err.notFound();
    const items = findings.slice(from, from + limit).map(f => publicFinding(f, now));
    return { owner: owned(access, 'FIN'), asOf: now.toISOString(), items,
      nextCursor: from + limit < findings.length ? anchor(findings[from + limit - 1]) : null };
  });
}
export async function subscriptionExceptions(tx: Tx, personId: string, clock: Clock, key: Key, query: unknown = {}) {
  const { items, nextCursor } = await exceptionView(tx, personId, clock, key, query);
  return { items, nextCursor };
}

const command = z.strictObject({
  invoiceId: uuid, evidenceId: uuid, reason, expectedVersion: z.int().positive(), explanation,
});
const conflict = () => err.conflict('refresh_subscription_investigation');

/** Append an explanation only. A refund review must retain its original
 * reason on every revision. No resolution, consent or compensating posting. */
export function explanationView(tx: Tx, personId: string, clock: Clock, key: Key, commandKey: string, body: unknown) {
  return scoped(tx, personId, clock, key, 'FIN', async access => {
    const { actorId, grantId, scope, verify } = access;
    validKey(commandKey);
    const parsed = command.safeParse(body);
    if (!parsed.success) throw err.invalid('invalid_subscription_investigation');
    const input = parsed.data;
    const { invoiceId, evidenceId, expectedVersion } = input;
    const result = await runIdempotent(tx, {
      actorId, verb: investigation, key: commandKey, body: { scope, input, grantId }, now: clock.now(),
    }, async () => {
      const { findings, investigations } = await reconcile(tx, scope, clock.now(), invoiceId);
      const finding = findings.find(f => f.evidenceId === evidenceId && f.reason === input.reason);
      if (!finding) throw err.notFound();
      const at = await verify();
      if (finding.version !== expectedVersion || at < finding.opened || investigations.some(n =>
        n.evidenceId === evidenceId && n.reason === input.reason && Date.parse(n.at) > at.getTime())) throw conflict();
      const version = expectedVersion + 1;
      const id = randomUUID();
      if (finding.durable) {
        const changed = await tx.query(`
          INSERT INTO subscription_exceptions(event_id,actor_id,reason,state,version,recorded_at)
          SELECT x.event_id,$2,x.reason,'investigating',$3,$4 FROM subscription_exceptions x
          WHERE x.event_id=$1 AND x.version=$3-1 AND x.state<>'resolved' AND x.recorded_at<=$4
          ON CONFLICT (event_id,version) DO NOTHING`, [evidenceId, actorId, version, at]);
        if (!changed.rowCount) throw conflict();
      }
      const receipt = { id, invoiceId, evidenceId, reason: input.reason, status: 'investigating' as const, version };
      await recordAudit(tx, { actorId, marketId: scope.marketId, subjectType: 'subscription_investigation',
        subjectId: id, action: investigation, after: { ...receipt, grantId, explanation: input.explanation }, at });
      await appendOutbox(tx, { eventType: investigation, aggregateType: 'subscription_investigation',
        aggregateId: id, aggregateVersion: 1, marketId: scope.marketId, payload: { id }, occurredAt: at });
      return { statusCode: 201, body: receipt };
    });
    const receipt = result.body as { id: string; invoiceId: string; evidenceId: string; reason: string;
      status: 'investigating'; version: number };
    return { owner: owned(access, 'FIN'), receipt };
  });
}
export async function explainSubscriptionException(tx: Tx, personId: string, clock: Clock, key: Key,
  commandKey: string, body: unknown) {
  return (await explanationView(tx, personId, clock, key, commandKey, body)).receipt;
}
