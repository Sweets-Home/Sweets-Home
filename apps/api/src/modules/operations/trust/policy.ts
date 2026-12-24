import { z } from 'zod';
import { withTx } from '../../../db/pool';
import { assertRunIdentity, ownRun } from '../../../ops/truncate';
import { recordAudit } from '../../../platform/audit';
import type { Deps } from '../../../platform/deps';
import { DomainError, err } from '../../../platform/errors';
import { digest, runIdempotent } from '../../../platform/idempotency';
import { fakeSandboxEnabled } from '../../../sandbox/offset-clock';
import { loadActor, lockActorAuthority, type Grant } from '../../identity/actor';
import { uuid } from '../../orders/validation';
import { pilotThresholds } from './badge';

const request = z.strictObject({
  key: z.string().min(8).max(200).regex(/^[^,\s\0]+$/),
  reason: z.string().trim().min(3).max(500).refine(value => !value.includes('\0')),
});
const receipt = z.strictObject({ policyId: uuid, version: z.literal(1), validFrom: z.iso.datetime() });
const thresholds = Object.freeze({ ...pilotThresholds });
const platformOwner = (grant: Grant) => grant.role === 'OWN' && grant.marketId === null;
const action = 'trust_policy.recorded';

/** Internal first publication only. The trusted caller supplies the authenticated
 * person separately. No scheduling, policy replacement or runtime entrypoint. */
export async function recordPilotTrustPolicy(deps: Deps, personId: string, input: z.input<typeof request>) {
  if (!fakeSandboxEnabled(deps.config)) throw new Error('Trust policy fenced');
  const { FakePaymentProvider } = await import('../../payments/fake-provider');
  function assertEnabled() {
    if (!fakeSandboxEnabled(deps.config) || !(deps.payments instanceof FakePaymentProvider)) {
      throw new Error('Trust policy fenced');
    }
  }
  assertEnabled();
  const actorId = uuid.parse(personId);
  const { key, reason } = request.parse(input);
  const owner = ownRun();
  return withTx(deps.pool, async tx => {
    assertEnabled();
    await assertRunIdentity(tx, owner);
    await tx.query('LOCK TABLE public.test_run_identity IN SHARE MODE');
    await assertRunIdentity(tx, owner);
    const clock = () => deps.clock.now();
    const initial = (await loadActor(tx, actorId, clock())).grants.filter(platformOwner);
    if (!initial.length) throw err.forbidden('trust_policy_owner_required');
    const grant = initial[0];

    // Leave revocation free to finish during command and insert waits. Lock and
    // recheck the original authority before any result can commit or be disclosed.
    async function current(replay = false) {
      const { actor, now } = await lockActorAuthority(tx, actorId, clock);
      assertEnabled();
      const owners = actor.grants.filter(g => platformOwner(g) && (replay || g.id === grant.id) &&
        initial.some(p => p.id === g.id && p.expiresAt?.getTime() === g.expiresAt?.getTime()));
      if (!owners.length) throw err.forbidden('trust_policy_owner_required');
      return { owners, now };
    }

    const command = { actorId, verb: 'trust_policy.record', key, body: { reason }, now: clock() };
    try {
      const result = await runIdempotent(tx, command, async () => {
        // Serialize different keys and actors, including an initially empty table.
        await tx.query('LOCK TABLE trust_policies IN SHARE ROW EXCLUSIVE MODE');
        if ((await tx.query('SELECT 1 FROM trust_policies LIMIT 1')).rowCount) {
          throw err.conflict('trust_policy_already_recorded');
        }
        assertEnabled();
        const now = clock();
        command.now = now;
        const { rows: [policy] } = await tx.query<{ id: string }>(`
          INSERT INTO trust_policies(version,min_orders,min_reviews,min_success_bps,min_rating_tenths,
            window_days,valid_from,author_id,reason,created_at)
          VALUES(1,$1,$2,$3,$4,$5,$6,$7,$8,$6) RETURNING id`, [thresholds.minOrders, thresholds.minReviews,
          thresholds.minSuccessBps, thresholds.minRatingTenths, thresholds.windowDays, now, actorId, reason]);
        const body = { policyId: policy.id, version: 1, validFrom: now.toISOString() };
        await recordAudit(tx, { actorId, action, subjectType: 'trust_policy', subjectId: policy.id, reason, at: now,
          after: { ...body, grantId: grant.id, thresholds } });
        return { statusCode: 201, body };
      });
      const { owners, now } = await current(result.replayed);
      const parsed = receipt.safeParse(result.body);
      if (!parsed.success || result.statusCode !== 201) throw err.forbidden('trust_policy_owner_required');
      const saved = parsed.data;
      const validFrom = new Date(saved.validFrom);
      if (!(validFrom <= now) || validFrom.toISOString() !== saved.validFrom) throw err.forbidden('trust_policy_owner_required');

      // Reconstruct the complete publication after the last lock wait. Keep
      // every audit for this action in the result, even an invalid duplicate.
      // Compare grant, publication and command timestamps at database precision.
      const { rows } = await tx.query<{ verified: boolean; expiresAt: Date | null }>(`
        SELECT g.expires_at AS "expiresAt",
          p.version=1 AND p.author_id=$2 AND p.reason=$3 AND p.created_at=p.valid_from AND p.valid_from=$4
          AND jsonb_build_object('minOrders',p.min_orders,'minReviews',p.min_reviews,'minSuccessBps',p.min_success_bps,
            'minRatingTenths',p.min_rating_tenths,'windowDays',p.window_days)=$5::jsonb
          AND a.actor_kind='person' AND a.actor_id=p.author_id AND a.market_id IS NULL AND a.before IS NULL
          AND a.reason=p.reason AND a.at=p.created_at
          AND a.after=$6::jsonb || jsonb_build_object('grantId',g.id,'thresholds',$5::jsonb)
          AND g.id=ANY($7::uuid[]) AND g.person_id=p.author_id AND g.role='OWN' AND g.market_id IS NULL
          AND g.revoked_at IS NULL AND g.granted_at<=p.created_at AND (g.expires_at IS NULL OR g.expires_at>$8)
          AND c.created_at=p.created_at AND c.body_digest=$9 AND c.status_code=201 AND c.response=$6::jsonb AS verified
        FROM trust_policies p JOIN commands c ON c.actor_id=$2 AND c.verb=$10 AND c.idempotency_key=$11
        JOIN audit_events a ON a.subject_type='trust_policy' AND a.subject_id=p.id AND a.action=$12
        LEFT JOIN role_grants g ON g.id::text=a.after->>'grantId'
        WHERE p.id=$1`,
      [saved.policyId, actorId, reason, validFrom, thresholds, saved, owners.map(g => g.id), now,
        digest(command.body), command.verb, key, action]);
      const checkedAt = clock();
      assertEnabled();
      if (rows.length !== 1 || !rows[0].verified || !(validFrom <= checkedAt) ||
          (rows[0].expiresAt && checkedAt >= rows[0].expiresAt)) throw err.forbidden('trust_policy_owner_required');
      return { ...saved, replayed: result.replayed };
    } catch (error) {
      if (error instanceof DomainError && error.httpStatus === 409) await current();
      throw error;
    }
  });
}
