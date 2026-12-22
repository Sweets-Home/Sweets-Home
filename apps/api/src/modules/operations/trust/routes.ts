import { z } from 'zod';
import { publicQuery, query } from '../../../http/command';
import { err } from '../../../platform/errors';
import type { RouteModule } from '../../../routes';
import { uuid } from '../../orders/validation';
import { makerTrust, publicTrust, type Scope } from './badge';

const noFilters = z.strictObject({});

export const trustRoutes: RouteModule = (app, deps) => {
  app.get('/v1/maker/trust', query(deps, async ({ tx, actor }, input) => {
    noFilters.parse(input.query);
    const { rows: [scope] } = await tx.query<Scope>(`SELECT id AS "makerId",market_id AS "marketId"
      FROM makers WHERE person_id=$1 FOR SHARE`, [actor.personId]);
    if (!scope) throw err.forbidden('maker_required');
    return makerTrust(tx, scope, deps.clock.now());
  }));

  app.get('/v1/makers/:makerId/trust', { onRequest: async (_, reply) => { reply.header('cache-control', 'no-store'); } },
    publicQuery(deps, async ({ tx }, { params, query }) => {
      noFilters.parse(query);
      const makerId = uuid.parse(params.makerId);
      const { rows: [scope] } = await tx.query<Scope>(`SELECT id AS "makerId",market_id AS "marketId"
        FROM makers WHERE id=$1`, [makerId]);
      if (!scope) throw err.notFound('maker_not_found');
      return publicTrust(tx, scope, deps.clock.now());
    }));
};
