import type { FastifyInstance } from 'fastify';
import { SignJWT, jwtVerify } from 'jose';
import { z } from 'zod';
import { isSandboxEnvironment } from '../config';
import type { Deps } from '../platform/deps';
import { err } from '../platform/errors';
import { accountPerson } from '../modules/identity/accounts';

declare module 'fastify' {
  interface FastifyRequest { personId: string | null }
}

const ISSUER = 'sah-sandbox';
const AUDIENCE = 'sah-sandbox';
const TOKEN_TTL_SECONDS = 8 * 3600;
const keyFor = (secret: string) => new TextEncoder().encode(secret);
const subject = z.uuid().transform((id) => id.toLowerCase());

export async function issueDevToken(secret: string, personId: string, now: Date): Promise<string> {
  const iat = Math.floor(now.getTime() / 1000);
  return new SignJWT({}).setProtectedHeader({ alg: 'HS256' }).setIssuer(ISSUER).setAudience(AUDIENCE)
    .setSubject(subject.parse(personId)).setIssuedAt(iat).setExpirationTime(iat + TOKEN_TTL_SECONDS).sign(keyFor(secret));
}

export async function verifyDevToken(secret: string, token: string, now: Date): Promise<string> {
  const { payload } = await jwtVerify(token, keyFor(secret), {
    algorithms: ['HS256'],
    issuer: ISSUER,
    audience: AUDIENCE,
    requiredClaims: ['iat', 'exp', 'sub'],
    maxTokenAge: TOKEN_TTL_SECONDS,
    currentDate: now,
  });
  return subject.parse(payload.sub);
}

export function registerAuth(app: FastifyInstance, deps: Deps): void {
  app.decorateRequest('personId', null);
  app.addHook('onRequest', async (req) => {
    const header = req.headers.authorization;
    if (header === undefined) return;
    const token = /^Bearer ([^\s,]+)$/i.exec(header)?.[1];
    if (!token || !isSandboxEnvironment(deps.config.APP_ENV)) throw err.unauthenticated();
    try {
      req.personId = token.startsWith('sah_session_')
        ? await accountPerson(deps.pool, token, deps.clock.now())
        : await verifyDevToken(deps.config.DEV_TOKEN_SECRET, token, deps.clock.now());
    } catch {
      throw err.unauthenticated();
    }
  });
}
