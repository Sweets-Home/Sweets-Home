import { createHash, createHmac, randomBytes, scrypt, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { withTx, type Queryable } from '../../db/pool';
import { requirePerson } from '../../http/command';
import { DomainError, err } from '../../platform/errors';
import type { RouteModule } from '../../routes';
import { attributeSignup, syntheticSignupProof } from './acquisition';
import { discardReferral } from './referral-links';

let deriving = 0;
const derive = (password: string, salt: string) => new Promise<Buffer>((resolve, reject) => {
  if (deriving >= 2) { reject(err.unavailable('account_busy')); return; }
  deriving++;
  scrypt(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (error, key) => {
    deriving--; if (error) reject(error); else resolve(key);
  });
});
export async function hashPassword(password: string) {
  const salt = randomBytes(16).toString('hex');
  return `scrypt1:${salt}:${(await derive(password, salt)).toString('hex')}`;
}
export async function verifyPassword(password: string, stored: string) {
  const match = /^scrypt1:([a-f0-9]{32}):([a-f0-9]{128})$/.exec(stored);
  if (!match) return false;
  return timingSafeEqual(await derive(password, match[1]), Buffer.from(match[2], 'hex'));
}
export const sessionHash = (token: string) => createHash('sha256').update(token).digest('hex');
export async function accountPerson(db: Queryable, token: string, now: Date) {
  if (!/^sah_session_[a-f0-9]{64}$/.test(token)) throw err.unauthenticated();
  const row = await db.query<{ personId: string }>(
    'SELECT person_id AS "personId" FROM customer_sessions WHERE token_hash=$1 AND revoked_at IS NULL AND expires_at > $2',
    [sessionHash(token), now],
  );
  if (!row.rows[0]) throw err.unauthenticated();
  return row.rows[0].personId;
}
const email = z.email().max(254).transform((value) => value.trim().toLowerCase());
const login = z.strictObject({
  email, password: z.string().min(1).max(128),
  referralContextId: z.string().regex(/^sah_ref_[a-f0-9]{64}$/).optional(),
});
const signup = login.extend({ password: z.string().min(12).max(128), displayName: z.string().trim().min(1).max(80).regex(/^[^\u0000-\u001f\u007f]+$/u), preferredLanguage: z.enum(['en', 'ar']).default('en') });

export const accountRoutes: RouteModule = (app, deps) => {
  // Both budgets are database-backed, including across API processes. Hash bucket identifiers.
  async function throttle(ip: string, address: string) {
    for (const identity of [`ip:${ip}`, `email:${address}`]) {
      const bucket = createHmac('sha256', deps.config.DEV_TOKEN_SECRET).update(identity).digest('hex');
      const now = deps.clock.now();
      const { rows } = await deps.pool.query<{ attempts: number }>(
        `INSERT INTO account_rate_limits(bucket,attempts,window_start) VALUES($1,1,$2)
         ON CONFLICT(bucket) DO UPDATE SET attempts=CASE WHEN account_rate_limits.window_start <= $2::timestamptz-interval '15 minutes' THEN 1 ELSE account_rate_limits.attempts+1 END,
         window_start=CASE WHEN account_rate_limits.window_start <= $2::timestamptz-interval '15 minutes' THEN $2 ELSE account_rate_limits.window_start END RETURNING attempts`, [bucket, now]);
      if (rows[0].attempts > (identity.startsWith('ip:') ? 30 : 10)) throw new DomainError('account_rate_limited', 429);
    }
  }
  async function newSession(db: Queryable, personId: string, displayName: string) {
    const token = `sah_session_${randomBytes(32).toString('hex')}`;
    const expiresAt = new Date(deps.clock.now().getTime() + 8 * 3600_000);
    await db.query('INSERT INTO customer_sessions(token_hash,person_id,expires_at) VALUES($1,$2,$3)', [sessionHash(token), personId, expiresAt]);
    return { personId, displayName, token, expiresAt: expiresAt.toISOString() };
  }
  app.post('/v1/auth/signup', { bodyLimit: 4096 }, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const body = signup.parse(req.body);
    await throttle(req.ip, body.email);
    const passwordHash = await hashPassword(body.password);
    const proof = syntheticSignupProof(deps, body.email);
    try {
      const session = await withTx(deps.pool, async (tx) => {
        const { rows: [person] } = await tx.query<{ id: string }>(
          'INSERT INTO persons(display_name,email,preferred_language) VALUES($1,$2,$3) RETURNING id', [body.displayName, body.email, body.preferredLanguage]);
        await tx.query('INSERT INTO customer_credentials(person_id,email_normalized,password_hash,created_at) VALUES($1,$2,$3,$4)', [person.id, body.email, passwordHash, deps.clock.now()]);
        await attributeSignup(tx, deps, person.id, proof, body.referralContextId, req.personId !== null);
        return newSession(tx, person.id, body.displayName);
      });
      return reply.code(201).send(session);
    } catch (error) {
      if ((error as { code?: string }).code === '23505') throw err.conflict('account_unavailable');
      throw error;
    }
  });
  app.post('/v1/auth/login', { bodyLimit: 4096 }, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    const body = login.parse(req.body);
    await throttle(req.ip, body.email);
    const { rows: [account] } = await deps.pool.query<{ personId: string; displayName: string; passwordHash: string }>(
      `SELECT c.person_id AS "personId",p.display_name AS "displayName",c.password_hash AS "passwordHash"
       FROM customer_credentials c JOIN persons p ON p.id=c.person_id WHERE c.email_normalized=$1`, [body.email]);
    // Do the same expensive derivation for a missing account; no password or token is logged.
    const valid = await verifyPassword(body.password, account?.passwordHash ?? `scrypt1:${'0'.repeat(32)}:${'0'.repeat(128)}`);
    if (!account || !valid) throw err.unauthenticated();
    return withTx(deps.pool, async (tx) => {
      if (body.referralContextId) await discardReferral(tx, body.referralContextId, deps.clock.now());
      return newSession(tx, account.personId, account.displayName);
    });
  });
  app.post('/v1/auth/logout', async (req, reply) => {
    requirePerson(req);
    const token = req.headers.authorization?.replace(/^Bearer /i, '') ?? '';
    await deps.pool.query('UPDATE customer_sessions SET revoked_at=$2 WHERE token_hash=$1 AND revoked_at IS NULL', [sessionHash(token), deps.clock.now()]);
    return reply.header('cache-control', 'no-store').send({ signedOut: true });
  });
};
