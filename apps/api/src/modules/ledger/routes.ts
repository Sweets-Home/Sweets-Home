import { z } from 'zod';
import { isSandboxEnvironment } from '../../config';
import { uuid } from '../orders/validation';
import { requireCommissionFixture } from '../payments/commission-snapshot';
import { readTrace, recheck } from './tiers/review';
import { query } from '../../http/command';
import type { RouteModule } from '../../routes';
import { requireOwnMaker } from '../catalog/makers';
import { deskRoutes } from './desk';
import { economicsStatement, getMakerStatement, statementQuery } from './statement';

export const ledgerRoutes: RouteModule = (app, deps) => {
  deskRoutes(app, deps);
  app.get('/v1/maker/statement', query(deps, async ({ tx, actor }) => {
    const maker = await requireOwnMaker(tx, actor);
    return getMakerStatement(tx, maker.id);
  }));


  if (!isSandboxEnvironment(deps.config.APP_ENV) || deps.config.RESTORE_FENCE === '1' ||
      deps.config.PAYMENT_PROVIDER !== 'fake' || deps.payments.name !== 'fake' || deps.payments.environment !== 'test') return;
  app.get('/v1/maker/economics', query(deps, async ({ tx, actor }, input) => {
    await requireCommissionFixture(tx, deps);
    const maker = await requireOwnMaker(tx, actor, 'share');
    return economicsStatement(tx, maker, statementQuery.parse(input.query), deps.payments.account, () => deps.clock.now());
  }));
  app.get('/v1/ops/economics/orders/:id', query(deps, async ({ tx, actor }, input) => {
    await requireCommissionFixture(tx, deps);
    z.strictObject({}).parse(input.query);
    return readTrace(tx, actor, uuid.parse(input.params.id), deps);
  }));
  app.post('/v1/ops/economics/reviews/:id/recheck', recheck(deps));
};
