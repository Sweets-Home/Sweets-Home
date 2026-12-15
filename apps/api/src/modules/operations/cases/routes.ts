import { z } from 'zod';
import type { Tx } from '../../../db/pool';
import { created, ok, query } from '../../../http/command';
import { err } from '../../../platform/errors';
import type { CommandResult } from '../../../platform/idempotency';
import type { RouteModule } from '../../../routes';
import { loadActor, lockActorAuthority, type Actor } from '../../identity/actor';
import { getOrder, lockOrder, type OrderRow } from '../../orders/repo';
import { uuid } from '../../orders/validation';
import { allRelatedRemediesMinor, refreshApprovalsAtAggregate } from '../approval-terms';
import { caseExecutionEnabled, requireExecutionAuthority } from './execution';
import { staffCommand } from '../scoped-command';
import { alertCase } from './deadlines';
import { requireSigners } from './decisions';
import { action, decisionAuthorities, intake, type Action, type CaseRow, type Intake } from './model';
import { access, appendEvent, caseById, makerOf, openCase, receipt, viewer } from './records';
import { detail, forOrder, inbox, inboxScope } from './views';
import { applyAction } from './workflow';

async function checkReceipt(tx: Tx, actor: Actor, result: CommandResult) {
  const { caseId, version } = result.body as ReturnType<typeof receipt>;
  const { rows: [event] } = await tx.query<{ grantId: string | null; role: string }>(
    `SELECT grant_id AS "grantId", role FROM support_case_events WHERE case_id = $1 AND version = $2 AND actor_id = $3`,
    [caseId, version, actor.personId]);
  if (!event || (event.grantId && !actor.grants.some(g => g.id === event.grantId && g.role === event.role))) {
    throw err.forbidden('case_authority_changed');
  }
}

export const caseRoutes: RouteModule = (app, deps) => {
  const clock = () => deps.clock.now();
  const current = (tx: Tx, personId: string) => lockActorAuthority(tx, personId, clock);
  async function authorize(tx: Tx, personId: string, orderId: string, issue: Intake['issue'],
    type: Action['type'] | 'open', mode: 'initial' | 'write' | 'receipt', result?: CommandResult) {
    const initial = mode === 'initial';
    const order = await (initial ? getOrder : lockOrder)(tx, orderId);
    const maker = await makerOf(tx, order, !initial);
    const now = clock();
    const authority = initial ? { actor: await loadActor(tx, personId, now), now } : await current(tx, personId);
    access(order, maker, authority.actor, issue, type);
    if (result) await checkReceipt(tx, authority.actor, result);
    return authority;
  }

  async function commit(tx: Tx, row: CaseRow, order: OrderRow, maker: string, actor: Actor,
    authorization: ReturnType<typeof access>, type: Action['type'] | 'open', details: object, now: Date) {
    await appendEvent(tx, row, order, actor, authorization, type, details, now);
    if (type === 'decide' || type === 'withdraw' || type === 'review' || type === 'execute') {
      await refreshApprovalsAtAggregate(tx, order, await allRelatedRemediesMinor(tx, order.id), actor.personId, now);
    }
    await alertCase(tx, row, order, maker, now, caseExecutionEnabled(deps));
    if (type === 'execute') await requireExecutionAuthority(tx, order, row, row.state.decision!, clock);
    if (row.state.decision && (type === 'decide' || type === 'finance_review' || type === 'accept' || type === 'release'
      || (type === 'review' && row.state.status === 'awaiting_execution'))) {
      await requireSigners(tx, order, decisionAuthorities(row.state.decision), clock);
    }
    if (type === 'review' && row.state.review) await requireSigners(tx, order, row.state.review.votes, clock);
    return receipt(row);
  }

  app.post('/v1/orders/:orderId/cases', staffCommand(deps, 'case.open', intake,
    (tx, id, { params, body }, mode, result) =>
      authorize(tx, id, uuid.parse(params.orderId), body.issue, 'open', mode, result),
    async (tx, permit, { params, body }) => {
      const { actor, now } = await permit();
      const order = await getOrder(tx, uuid.parse(params.orderId));
      const maker = await makerOf(tx, order);
      const authorization = access(order, maker, actor, body.issue, 'open');
      const row = await openCase(tx, order, body, now);
      return created(await commit(tx, row, order, maker, actor, authorization, 'open', body, now));
    }));

  app.post('/v1/cases/:caseId/actions', staffCommand(deps, 'case.action', action,
    async (tx, id, { params, body }, mode, result) => {
      const row = await caseById(tx, uuid.parse(params.caseId));
      return authorize(tx, id, row.orderId, row.issue, body.type, mode, result);
    },
    async (tx, permit, { params, body }) => {
      // permit() locks the order before we read the latest version or evaluate a time boundary.
      const { actor } = await permit();
      const row = await caseById(tx, uuid.parse(params.caseId));
      const order = await getOrder(tx, row.orderId);
      const maker = await makerOf(tx, order);
      const authorization = access(order, maker, actor, row.issue, body.type);
      const details = await applyAction(tx, order, row, actor, authorization, body, clock, deps);
      row.version++;
      return ok(await commit(tx, row, order, maker, actor, authorization, body.type, details, clock()));
    }));

  app.get('/v1/orders/:orderId/cases', query(deps, async ({ tx, actor }, { params }) => {
    const order = await getOrder(tx, uuid.parse(params.orderId));
    return forOrder(tx, order, await makerOf(tx, order, true), actor, clock());
  }));

  app.get('/v1/cases/:caseId', query(deps, async ({ tx, actor }, { params }) => {
    const row = await caseById(tx, uuid.parse(params.caseId));
    const order = await getOrder(tx, row.orderId);
    const maker = await makerOf(tx, order, true);
    const role = viewer(order, maker, actor, row, caseExecutionEnabled(deps));
    const body = await detail(tx, row, order, role, actor.personId, clock());
    if (viewer(order, maker, (await current(tx, actor.personId)).actor, row, caseExecutionEnabled(deps)) !== role) throw err.notFound('case_not_found');
    return body;
  }));

  app.get('/v1/ops/cases', query(deps, async ({ tx, actor }, { query: filters }) => {
    const { marketId } = z.strictObject({ marketId: uuid }).parse(filters);
    const initial = inboxScope(actor, marketId);
    const body = await inbox(tx, actor, marketId, clock(), caseExecutionEnabled(deps));
    const after = inboxScope((await current(tx, actor.personId)).actor, marketId);
    if (initial.safety && !after.safety || initial.finance && !after.finance || initial.ordinary && !after.ordinary) {
      throw err.forbidden('case_authority_changed');
    }
    return body;
  }));
};
