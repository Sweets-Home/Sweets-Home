import { z } from 'zod';
import { withTx } from '../../../db/pool';
import { assertRunIdentity, ownRun } from '../../../ops/truncate';
import { recordAudit } from '../../../platform/audit';
import type { Deps } from '../../../platform/deps';
import { DomainError, err } from '../../../platform/errors';
import { runIdempotent } from '../../../platform/idempotency';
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
    let grant = initial[0];

    // Leave revocation free to finish during command and insert waits. Lock and
    // recheck the original authority before any result can commit or be disclosed.
    async function current() {
      const { actor } = await lockActorAuthority(tx, actorId, clock);
      assertEnabled();
      if (!actor.grants.some(g => platformOwner(g) && g.id === grant.id &&
        g.expiresAt?.getTime() === grant.expiresAt?.getTime())) throw err.forbidden('trust_policy_owner_required');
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
      const saved = receipt.parse(result.body);
      if (result.replayed) {
        const { rows } = await tx.query<{ grantId: string }>(`
          SELECT a.after->>'grantId' AS "grantId" FROM audit_events a JOIN trust_policies p ON p.id=a.subject_id
          WHERE a.action=$1 AND a.subject_type='trust_policy' AND a.actor_id=$2 AND p.author_id=$2
            AND p.id=$3 AND p.version=1 AND p.reason=$4 AND p.valid_from=$5 AND p.created_at=a.at`,
        [action, actorId, saved.policyId, reason, saved.validFrom]);
        const original = initial.find(g => g.id === rows[0]?.grantId);
        if (rows.length !== 1 || !original) throw err.forbidden('trust_policy_owner_required');
        grant = original;
      }
      await current();
      return { ...saved, replayed: result.replayed };
    } catch (error) {
      if (error instanceof DomainError && error.httpStatus === 409) await current();
      throw error;
    }
  });
}
