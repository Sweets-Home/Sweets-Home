import type { Tx } from '../../../db/pool';
import { query } from '../../../http/command';
import { err } from '../../../platform/errors';
import type { RouteModule } from '../../../routes';
import { staffCommand } from '../../operations/scoped-command';
import { loadActor, lockActorAuthority } from '../actor';
import { currentSetting, decision, proposal, readRequest, statement, uuid } from './records';
import { decide, makerStatement, propose, requireResponseWindow, signingGrant, verifyVotes } from './service';
import { makerNotice } from './targets';

export const governanceRoutes: RouteModule = (app, deps) => {
  const permission = async (tx: Tx, personId: string, initial: boolean) => {
    if (!initial) return lockActorAuthority(tx, personId, () => deps.clock.now());
    const now = deps.clock.now();
    return { actor: await loadActor(tx, personId, now), now };
  };
  const founder = async (tx: Tx, personId: string, _input: unknown, mode: string) => {
    const access = await permission(tx, personId, mode === 'initial');
    signingGrant(access.actor);
    return access;
  };
  const maker = async (tx: Tx, personId: string, { params }: { params: Record<string, string> }, mode: string) => {
    const { rowCount } = await tx.query(
      `SELECT r.id FROM governance_requests r JOIN makers m ON m.person_id=r.subject_person_id AND m.market_id=r.market_id
       WHERE r.id=$1 AND r.subject_person_id=$2 AND r.terms->>'action'='suspend' AND r.terms->>'makerId'=m.id::text
       ${mode === 'initial' ? '' : 'FOR SHARE OF m'}`, [uuid.parse(params.id), personId],
    );
    if (!rowCount) throw err.notFound('suspension_not_found');
    return permission(tx, personId, mode === 'initial');
  };

  app.post('/v1/ops/governance', staffCommand(deps, 'governance.propose', proposal,
    async (tx, personId, { body }, mode, receipt) => {
      const access = await founder(tx, personId, null, mode);
      // A command receipt can wait after the notification insert. The maker still
      // needs time to respond at commit. Historical receipts keep their original result.
      const replayed = receipt && 'replayed' in receipt && receipt.replayed === true;
      if (mode === 'receipt' && !replayed) requireResponseWindow(body, access.now);
      return access;
    },
    (tx, authorize, { body }) => propose(tx, authorize, body)));
  app.post('/v1/ops/governance/:id/decisions', staffCommand(deps, 'governance.decide', decision,
    (tx, personId, { params, body }, mode) => {
      const authorize = () => founder(tx, personId, null, mode);
      // Check again after any wait on the execution, audit, notification or command receipt.
      return mode === 'receipt' ? verifyVotes(tx, uuid.parse(params.id), body.termsHash, authorize) : authorize();
    },
    (tx, authorize, { body, params }) => decide(tx, authorize, uuid.parse(params.id), body)));
  app.get('/v1/ops/governance/:id', query(deps, async ({ tx, actor }, { params }) => {
    signingGrant(actor);
    const review = await readRequest(tx, uuid.parse(params.id));
    const current = await currentSetting(tx, review.subjectKey);
    await founder(tx, actor.personId, null, 'read');
    return { ...review, current };
  }));

  const path = '/v1/makers/me/suspensions/:id';
  app.get(path, query(deps, async ({ tx, actor }, { params }) => {
    await maker(tx, actor.personId, { params }, 'read');
    return makerNotice(await readRequest(tx, uuid.parse(params.id)));
  }));
  for (const kind of ['response', 'appeal'] as const) {
    app.post(path + '/' + kind + 's', staffCommand(deps, 'governance.' + kind, statement, maker,
      (tx, authorize, { body, params }) => makerStatement(tx, authorize, uuid.parse(params.id), kind, body.statement)));
  }
};
