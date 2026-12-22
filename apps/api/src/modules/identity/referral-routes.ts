import type { FastifyReply, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { withTx } from '../../db/pool';
import { created, executeCommand, ok, query } from '../../http/command';
import { err } from '../../platform/errors';
import type { RouteModule } from '../../routes';
import { endLink, getLink, issueLink, limitResolves, listLinks, resolveReferral, shareUrl } from './referral-links';

const issueBody = z.strictObject({ purpose: z.literal('storefront') });
const endBody = z.strictObject({ reason: z.string().trim().min(1).max(500).regex(/^[^\u0000]*$/) });
const resolveBody = z.strictObject({
  linkToken: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
  contextId: z.string().regex(/^sah_ref_[a-f0-9]{64}$/).optional(),
});
const uuid = z.uuid().transform((id) => id.toLowerCase());

export const referralRoutes: RouteModule = (app, deps) => {
  const secret = deps.config.DEV_TOKEN_SECRET;
  const site = { secret, origin: deps.config.WEB_ORIGIN ?? 'http://localhost:3200' };

  // The stored command receipt holds only the link ID. The address is added to the response here, never to the database.
  const sendLink = async (reply: FastifyReply, result: { statusCode: number; body: unknown; replayed: boolean }) => {
    const { linkId } = result.body as { linkId: string };
    return reply.code(result.statusCode).header('idempotent-replayed', String(result.replayed)).header('cache-control', 'no-store')
      .send({ linkId, shareUrl: await shareUrl(deps.pool, site, await getLink(deps.pool, linkId)) });
  };

  app.post('/v1/maker/referral-links', async (req, reply) => sendLink(reply,
    await executeCommand(deps, req, 'referral_link.issue', issueBody, async ({ tx, actor, now }) => {
      const { linkId, created: isNew } = await issueLink(tx, secret, actor, now);
      return (isNew ? created : ok)({ linkId });
    })));

  const end = (replace: boolean) => (req: FastifyRequest) =>
    executeCommand(deps, req, replace ? 'referral_link.replace' : 'referral_link.revoke', endBody, async ({ tx, actor, now }, { params, body }) => {
      const linkId = await endLink(tx, secret, actor, { linkId: uuid.parse(params.linkId), reason: body.reason, replace, now });
      return replace ? created({ linkId }) : ok({ linkId, status: 'revoked' });
    });
  app.post('/v1/maker/referral-links/:linkId/replace', async (req, reply) => sendLink(reply, await end(true)(req)));
  app.post('/v1/maker/referral-links/:linkId/revoke', async (req, reply) => {
    const result = await end(false)(req);
    return reply.code(result.statusCode).header('idempotent-replayed', String(result.replayed)).send(result.body);
  });

  app.get('/v1/maker/referral-links', query(deps, async ({ tx, actor }) => {
    const links = [];
    for (const link of await listLinks(tx, actor)) {
      links.push({
        linkId: link.id, shareUrl: link.status === 'active' ? await shareUrl(tx, site, link) : null,
        purpose: link.purpose, status: link.status, issuedAt: link.issuedAt, revokedAt: link.revokedAt,
      });
    }
    return { links };
  }));

  // The token travels in the body so that it stays out of API addresses and their logs.
  app.post('/v1/referrals/resolve', { bodyLimit: 1024 }, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const body = resolveBody.parse(req.body);
    await limitResolves(deps.pool, secret, req.ip, deps.clock.now());
    const resolved = await withTx(deps.pool, (tx) => resolveReferral(tx, secret, { ...body, signedIn: req.personId !== null, now: deps.clock.now() }));
    if (!resolved) throw err.notFound('referral_link_invalid');
    return resolved;
  });
};
