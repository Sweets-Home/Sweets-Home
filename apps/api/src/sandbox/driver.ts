import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { isSandboxEnvironment, loadConfig, type Config } from '../config';
import type { Pool } from '../db/pool';
import { issueDevToken } from '../http/auth';
import { jobHandlers } from '../jobs/registry';
import { FakePaymentProvider } from '../modules/payments/fake-provider';
import { FakeClock } from '../platform/clock';
import { drainJobs } from '../platform/jobs';
import { buildServer } from '../server';
import type { AppDeps } from '../worker-deps';

export interface Sandbox { app: FastifyInstance; deps: AppDeps; clock: FakeClock; fake: FakePaymentProvider }
export interface ApiResponse<T = any> { status: number; body: T | undefined; headers: Record<string, unknown> }

export async function createSandbox(opts: { pool: Pool; config?: Config; clock?: FakeClock; fake?: FakePaymentProvider }): Promise<Sandbox> {
  const config = opts.config ?? loadConfig();
  if (!isSandboxEnvironment(config.APP_ENV) || config.PAYMENT_PROVIDER !== 'fake') {
    throw new Error('The sandbox driver requires a sandbox or test environment and the fake provider');
  }
  const clock = opts.clock ?? new FakeClock();
  const fake = opts.fake ?? new FakePaymentProvider({ now: () => clock.now() });
  const deps: AppDeps = { pool: opts.pool, clock, config, payments: fake };
  return { app: await buildServer(deps), deps, clock, fake };
}

export function tokenFor(sb: Sandbox, personId: string): Promise<string> {
  return issueDevToken(sb.deps.config.DEV_TOKEN_SECRET, personId, sb.clock.now());
}

export async function api<T = any>(
  sb: Sandbox, personId: string | null, method: 'GET' | 'POST' | 'PUT', url: string, body?: unknown, opts: { idempotencyKey?: string } = {},
): Promise<ApiResponse<T>> {
  const headers: Record<string, string> = {};
  if (personId) headers.authorization = `Bearer ${await tokenFor(sb, personId)}`;
  if (method !== 'GET') headers['idempotency-key'] = opts.idempotencyKey ?? randomUUID();
  const res = await sb.app.inject({ method, url, payload: body as Record<string, unknown> | undefined, headers });
  return { status: res.statusCode, body: res.body ? res.json<T>() : undefined, headers: res.headers };
}

/** Run every due job until none are left at the current fake time. */
export function drain(sb: Sandbox, opts: { fenced?: boolean } = {}): Promise<number> {
  return drainJobs(sb.deps, jobHandlers, opts);
}
