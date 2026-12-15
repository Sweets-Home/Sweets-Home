import { STAFF_ROLES } from '@sah/domain';
import { z } from 'zod';
import { isSandboxEnvironment } from '../../config';
import { issueDevToken } from '../../http/auth';
import { command, created, ok, query } from '../../http/command';
import { err } from '../../platform/errors';
import { listNotifications } from '../../platform/notifications';
import type { RouteModule } from '../../routes';
import { SANDBOX_IDS } from '../../sandbox/seed';
import { governanceRoutes } from './governance/routes';
import { grantRole, revokeGrant } from './grants';

const uuid = z.uuid().transform((id) => id.toLowerCase());
const PERSONAS: readonly string[] = Object.values(SANDBOX_IDS.people);
const PERSON_COLUMNS = 'display_name AS "displayName", preferred_language AS "preferredLanguage"';
const grantSchema = z.strictObject({
  personId: uuid,
  role: z.enum(STAFF_ROLES),
  marketId: uuid.nullable(),
  expiresAt: z.iso.datetime({ offset: true }).nullable(),
});
const reasonSchema = z.strictObject({ reason: z.string().trim().min(1).max(500) });

export const identityRoutes: RouteModule = (app, deps) => {
  if (isSandboxEnvironment(deps.config.APP_ENV)) {
    if (deps.config.PAYMENT_PROVIDER === 'fake') governanceRoutes(app, deps);
    app.post('/v1/dev/sessions', async (req, reply) => {
      const { personId } = z.strictObject({ personId: uuid }).parse(req.body);
      if (!PERSONAS.includes(personId)) throw err.notFound('persona_not_found');
      const exists = await deps.pool.query('SELECT 1 FROM persons WHERE id = $1', [personId]);
      if (!exists.rowCount) throw err.notFound('persona_not_found');
      const token = await issueDevToken(deps.config.DEV_TOKEN_SECRET, personId, deps.clock.now());
      return reply.header('cache-control', 'no-store').send({ personId, token });
    });

    app.get('/v1/dev/personas', async () => {
      const { rows } = await deps.pool.query(
        `SELECT id, ${PERSON_COLUMNS} FROM persons WHERE id = ANY($1::uuid[]) ORDER BY display_name, id`,
        [PERSONAS],
      );
      return { personas: rows };
    });
  }

  app.get('/v1/me', query(deps, async ({ tx, actor }) => {
    const { rows: [person] } = await tx.query(`SELECT ${PERSON_COLUMNS} FROM persons WHERE id = $1`, [actor.personId]);
    if (!person) throw err.unauthenticated();
    return {
      personId: actor.personId,
      ...person,
      grants: actor.grants.map(({ role, marketId, expiresAt }) => ({ role, marketId, expiresAt })),
    };
  }));

  app.get('/v1/me/notifications', query(deps, async ({ tx, actor }) => ({
    notifications: await listNotifications(tx, actor.personId),
  })));

  app.post('/v1/ops/grants', command(deps, 'grant.create', grantSchema, async ({ tx, actor, now }, { body }) => {
    const expiresAt = body.expiresAt === null ? null : new Date(body.expiresAt);
    const grantId = await grantRole(tx, actor, { ...body, expiresAt, now, clock: deps.clock });
    return created({ grantId });
  }));

  app.post('/v1/ops/grants/:grantId/revoke', command(deps, 'grant.revoke', reasonSchema,
    async ({ tx, actor, now }, { params, body }) => {
      const grantId = uuid.parse(params.grantId);
      await revokeGrant(tx, actor, { grantId, reason: body.reason, now, clock: deps.clock });
      return ok({ grantId, revoked: true });
    }));
};
