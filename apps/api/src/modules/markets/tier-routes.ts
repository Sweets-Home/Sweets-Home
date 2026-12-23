import { z } from 'zod';
import { created, query } from '../../http/command';
import type { RouteModule } from '../../routes';
import { requireOwnMaker } from '../catalog/makers';
import { staffCommand } from '../operations/scoped-command';
import { listTierPolicies, makerTierPolicy, policyAuthority, publishTierPolicy, TIER_SCOPES } from './tier-policy';

const scopeFields = {
  scope: z.enum(TIER_SCOPES),
  scopeId: z.string().trim().min(1).max(100),
};
// A local area is addressed by market ID, whose letter case must not create a second scope.
const normalized = <T extends { scope: string; scopeId: string }>(v: T): T => (v.scope === 'local_area' ? { ...v, scopeId: v.scopeId.toLowerCase() } : v);
const count = z.int().min(1).max(1_000_000);
const publishSchema = z.strictObject({
  ...scopeFields,
  thresholds: z.tuple([count, count]).refine(([first, second]) => first < second),
  effectiveAt: z.iso.datetime({ offset: true }).optional(),
  immediateException: z.boolean().default(false),
  expectedVersion: z.int().min(0),
  reason: z.string().trim().min(1).max(500),
}).transform(normalized);
const listSchema = z.strictObject(scopeFields).transform(normalized);

export const tierPolicyRoutes: RouteModule = (app, deps) => {
  app.post('/v1/ops/tier-policies', staffCommand(deps, 'tier_policy.publish', publishSchema,
    (tx, personId, { body }, mode) => policyAuthority(tx, personId, body.scope, body.scopeId, deps.clock, mode === 'initial'),
    async (tx, authorize, { body }) => created(await publishTierPolicy(tx, authorize, {
      ...body, effectiveAt: body.effectiveAt === undefined ? undefined : new Date(body.effectiveAt),
    }))));

  app.get('/v1/ops/tier-policies', query(deps, async ({ tx, actor }, { query: q }) => {
    const { scope, scopeId } = listSchema.parse(q);
    return listTierPolicies(tx, actor, scope, scopeId, deps.clock);
  }));

  app.get('/v1/maker/tier-policy', query(deps, async ({ tx, actor, now }) =>
    makerTierPolicy(tx, await requireOwnMaker(tx, actor), now)));
};
