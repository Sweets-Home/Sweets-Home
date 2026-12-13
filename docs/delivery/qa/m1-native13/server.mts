import { source } from '../m1-auto-1212/fixture.mts';
import { access, mkdir, writeFile, readFile, readdir, rename } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { withOwnedSandboxDatabase } from '../../../../apps/api/src/sandbox/seed-cli';
import { withTx } from '../../../../apps/api/src/db/pool';
import { seedWorld } from '../../../../apps/api/src/sandbox/seed';
import { OffsetClock, demoStart } from '../../../../apps/api/src/sandbox/offset-clock';
import { createWorkerDeps } from '../../../../apps/api/src/worker-deps';
import { buildServer } from '../../../../apps/api/src/server';
import { assertRunIdentity } from '../../../../apps/api/src/ops/truncate';
import { drainJobs } from '../../../../apps/api/src/platform/jobs';
import { jobHandlers } from '../../../../apps/api/src/jobs/registry';
const directory = fileURLToPath(new URL('./native/', import.meta.url));
await mkdir(directory, { recursive: true });
const stopFile = process.argv[2];
if (!stopFile) throw new Error('Supply a unique, initially absent stop-file path');
try {
  await access(stopFile);
  throw new Error('Stop file already exists');
} catch (e) {
  if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
}
process.env.BUILD_ID = 'native13-' + source.slice(0, 8);
process.env.CORS_ORIGINS = 'http://127.0.0.1:33818';
const result = await withOwnedSandboxDatabase(async (pool, config, owner) => {
  await withTx(pool, seedWorld);
  const clock = new OffsetClock(new Date(demoStart));
  const deps = await createWorkerDeps(config, clock);
  if (deps.payments.name !== 'fake') throw new Error('Owned native fixtures require the fake provider');
  const controlDirectory = resolve(tmpdir(), `ocp-m1-native-control-${randomUUID()}`);
  await mkdir(controlDirectory);
  let armed = false;
  let release: (() => void) | undefined;
  const api = await buildServer(deps);
  const flag = async (name: string) =>
    access(resolve(controlDirectory, name)).then(
      () => true,
      () => false,
    );
  api.addHook('onRequest', async (req, reply) => {
    if (
      req.method === 'GET' &&
      req.url.split('?')[0] === '/v1/checkout-intents/recent' &&
      (await flag('outage'))
    ) {
      return reply.code(503).send({ error: { code: 'unavailable' } });
    }
    if (req.method === 'POST' && req.url === '/v1/checkouts' && (await flag('before401'))) {
      await rename(resolve(controlDirectory, 'before401'), resolve(controlDirectory, 'spent-before401'));
      return reply.code(401).send({ error: { code: 'unauthenticated' } });
    }
  });
  api.addHook('onSend', async (request, reply, payload) => {
    if (
      request.method === 'POST' &&
      request.url === '/v1/checkouts' &&
      reply.statusCode === 201 &&
      (await flag('after401'))
    ) {
      await rename(resolve(controlDirectory, 'after401'), resolve(controlDirectory, 'spent-after401'));
      reply.code(401);
      return JSON.stringify({ error: { code: 'unauthenticated' } });
    }
    if (
      armed &&
      request.method === 'POST' &&
      request.routeOptions.url === '/v1/checkouts' &&
      reply.statusCode < 300
    ) {
      armed = false;
      await assertRunIdentity(deps.pool, owner);
      const intent = (request.body as { clientIntentId?: unknown })?.clientIntentId;
      if (typeof intent !== 'string' || !/^[a-f0-9-]{36}$/.test(intent))
        throw new Error('Expected an owned synthetic intent');
      const held = new Promise<void>((done) => {
        release = done;
      });
      const committed = await deps.pool.query(
        'SELECT client_intent_id FROM checkout_sessions WHERE client_intent_id=$1',
        [intent],
      );
      if (committed.rowCount !== 1) throw new Error('Durable intent was not observed at response barrier');
      await writeFile(
        resolve(directory, `response-barrier-${intent}.json`),
        JSON.stringify(
          {
            source,
            dbName: owner.dbName,
            runId: owner.runId,
            clientIntentId: intent,
            httpStatus: reply.statusCode,
            observedAt: new Date().toISOString(),
            phase: 'durable checkout committed; native response still withheld',
          },
          null,
          2,
        ) + '\n',
        { flag: 'wx' },
      );
      await held;
      release = undefined;
    }
    return payload;
  });
  try {
    const apiUrl = await api.listen({ host: '127.0.0.1', port: 33817 });
    const record = {
      apiUrl,
      provider: 'fake',
      source,
      build: config.BUILD_ID,
      dbName: owner.dbName,
      runId: owner.runId,
      pid: process.pid,
      startedAt: new Date().toISOString(),
      preservedOriginalApiPort: 3000,
      controlDirectory,
    };
    await writeFile(resolve(directory, `session-${owner.runId}.json`), JSON.stringify(record, null, 2) + '\n', {
      flag: 'wx',
    });
    await writeFile(resolve(directory, 'active-session.json'), JSON.stringify(record, null, 2) + '\n');
    console.log(JSON.stringify(record));
    while (true) {
      try {
        await access(stopFile);
        break;
      } catch {
        /* Only this run's unique stop file. */
      }
      for (const name of (await readdir(controlDirectory))
        .filter((name) => /^\d{13}-[a-f0-9-]{36}\.json$/.test(name))
        .sort()) {
        const path = resolve(controlDirectory, name);
        let result: Record<string, unknown>;
        try {
          await assertRunIdentity(deps.pool, owner);
          const command = JSON.parse(await readFile(path, 'utf8'));
          if (command.kind === 'arm_checkout_response') {
            if (armed || release) throw new Error('A response barrier is already held');
            armed = true;
          } else if (command.kind === 'release_checkout_response') {
            armed = false;
            release?.();
          } else if (command.kind === 'advance') {
            if (
              !Number.isSafeInteger(command.milliseconds) ||
              command.milliseconds < 0 ||
              command.milliseconds > 86_400_000
            )
              throw new Error('Invalid owned fixture clock advance');
            clock.advance(command.milliseconds);
          } else if (command.kind === 'drain') {
            await drainJobs(deps, jobHandlers);
          } else throw new Error('Unsupported owned fixture command');
          result = {
            status: 'PASS',
            kind: command.kind,
            source,
            dbName: owner.dbName,
            runId: owner.runId,
            serverTime: clock.now().toISOString(),
          };
        } catch {
          result = { status: 'FAIL', reason: 'owned fixture command failed' };
        }
        await writeFile(resolve(controlDirectory, `result-${name}`), JSON.stringify(result));
        await rename(path, resolve(controlDirectory, `done-${name}`));
      }
      await new Promise((r) => setTimeout(r, 200));
    }
  } finally {
    release?.();
    await api.close();
    await deps.pool.end();
  }
  return { stoppedAt: new Date().toISOString() };
});
console.log(JSON.stringify({ ...result.value, retained: result.retained, dbName: result.dbName }));
