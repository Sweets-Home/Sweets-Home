import type { FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { isSandboxEnvironment } from '../../../config';
import type { Tx } from '../../../db/pool';
import { query } from '../../../http/command';
import { DomainError, err } from '../../../platform/errors';
import type { CommandResult } from '../../../platform/idempotency';
import type { RouteModule } from '../../../routes';
import type { AppDeps } from '../../../worker-deps';
import { requireOwnMaker } from '../../catalog/makers';
import { loadActor, lockActorAuthority, type Actor } from '../../identity/actor';
import { signingGrant } from '../../identity/governance/service';
import { selectSigningGrant } from '../../operations/approval-signatures';
import { staffCommand } from '../../operations/scoped-command';
import { uuid } from '../../orders/validation';
import { changeHold, cycle, lockTarget, release, review, safeguard, setCycle, type Authority } from './actions';
import { statement } from './statement';

const desk = '/v1/ops/markets/:marketId/makers/:makerId/payouts';
type Params = Record<string, string>;
const key = (params: Params) => ({ marketId: uuid.parse(params.marketId), makerId: uuid.parse(params.makerId) });

function signature(actor: Actor, marketId: string, founder: boolean, expected?: string) {
  const signer = expected ? { ...actor, grants: actor.grants.filter(g => g.id === expected) } : actor;
  return founder ? signingGrant(signer) : selectSigningGrant(signer, ['FIN'], marketId);
}

type Scope = Awaited<ReturnType<typeof lockTarget>>['scope'];
type Write<S extends z.ZodTypeAny> = (tx: Tx, scope: Scope, body: z.infer<S>, params: Params,
  actorId: string, authorize: () => Promise<Authority>) => Promise<CommandResult>;

function action<S extends z.ZodTypeAny>(deps: AppDeps, verb: 'cycle' | 'hold' | 'release', schema: S, write: Write<S>) {
  return async (req: FastifyRequest, reply: FastifyReply) => {
    let grantId: string;
    const clock = () => deps.clock.now();
    return staffCommand(deps, 'payout.' + verb, schema, async (tx, actorId, { params, body }, mode, receipt) => {
      const { marketId, makerId } = key(params);
      if (receipt) {
        const { actionId } = receipt.body as { actionId: string };
        const result = await tx.query(
          `SELECT 1 FROM finance_desk_actions WHERE id=$1 AND actor_id=$2 AND grant_id=$3 AND kind=$4
             AND market_id=$5 AND maker_id=$6`, [actionId, actorId, grantId, verb, marketId, makerId]);
        if (!result.rowCount) throw err.forbidden('payout_authority_changed');
      }
      const access = mode === 'initial'
        ? { actor: await loadActor(tx, actorId, clock()), now: clock() }
        : await lockActorAuthority(tx, actorId, clock);
      grantId = signature(access.actor, marketId, verb === 'release', grantId).id;
      // Historical receipts remain readable by the same active signer.
      if (receipt && !('replayed' in receipt && receipt.replayed)) {
        const terms = body as { effectiveAt?: Date; reviewAt?: Date };
        if (terms.reviewAt && terms.reviewAt <= access.now) throw err.invalid('payout_review_time_required');
        if (terms.effectiveAt && terms.effectiveAt < access.now) throw err.invalid('payout_backdated_cycle');
      }
      return access;
    }, async (tx, current, { params, body }) => {
      const { scope } = await lockTarget(tx, key(params));
      const { actor } = await current();
      if (scope.makerPersonId === actor.personId) throw err.forbidden('self_payout_forbidden');
      const authorize = async () => ({ actorId: actor.personId, grantId, now: (await current()).now });
      return write(tx, scope, body, params, actor.personId, authorize);
    })(req, reply);
  };
}

export const deskRoutes: RouteModule = (app, deps) => {
  if (!isSandboxEnvironment(deps.config.APP_ENV) || deps.config.PAYMENT_PROVIDER !== 'fake' ||
    deps.config.RESTORE_FENCE === '1' || deps.payments.name !== 'fake' || deps.payments.environment !== 'test') return;
  const clock = () => deps.clock.now();
  app.get('/v1/maker/payouts', query(deps, async ({ tx, actor }) => {
    const { id: makerId, marketId } = await requireOwnMaker(tx, actor);
    const { scope, market } = await lockTarget(tx, { makerId, marketId });
    if (scope.makerPersonId !== actor.personId) throw err.notFound('maker_not_found');
    return statement(tx, scope, market, clock(), deps.payments.account, false);
  }));

  const staffRead = (founder: boolean) => query(deps, async ({ tx, actor }, { params }) => {
    const target = key(params);
    const grant = signature(actor, target.marketId, founder);
    const verify = async () => signature(
      (await lockActorAuthority(tx, actor.personId, clock)).actor, target.marketId, founder, grant.id);
    try {
      const { scope, market } = await lockTarget(tx, target);
      if (scope.makerPersonId === actor.personId) throw err.forbidden('self_payout_forbidden');
      const result = founder ? await review(tx, scope, uuid.parse(params.holdId), actor.personId)
        : await statement(tx, scope, market, clock(), deps.payments.account, true);
      await verify();
      return result;
    } catch (error) {
      if (error instanceof DomainError) await verify();
      throw error;
    }
  });
  app.get(desk, staffRead(false));
  app.get(desk + '/safeguards/:holdId', staffRead(true));
  app.post(desk + '/cycles', action(deps, 'cycle', cycle, async (tx, scope, body, _params, _actor, authorize) =>
    setCycle(tx, scope, body, await authorize(), deps.clock)));
  app.post(desk + '/safeguards', action(deps, 'hold', safeguard, (tx, scope, body, _params, actor, authorize) =>
    changeHold(tx, scope, body, actor, authorize)));
  app.post(desk + '/safeguards/:holdId/release', action(deps, 'release', release, (tx, scope, body, params, actor, authorize) =>
    changeHold(tx, scope, { ...body, holdId: uuid.parse(params.holdId) }, actor, authorize)));
};
