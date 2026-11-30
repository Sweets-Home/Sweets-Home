import { query } from '../../http/command';
import type { RouteModule } from '../../routes';
import { requireOwnMaker } from '../catalog/makers';
import { getMakerStatement } from './statement';

export const ledgerRoutes: RouteModule = (app, deps) => {
  app.get('/v1/maker/statement', query(deps, async ({ tx, actor }) => {
    const maker = await requireOwnMaker(tx, actor);
    return getMakerStatement(tx, maker.id);
  }));
};
