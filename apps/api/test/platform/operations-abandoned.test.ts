import { randomUUID } from 'node:crypto';
import { expect, it, onTestFinished } from 'vitest';
import { withTx } from '../../src/db/pool';
import { createOperation, getOperationFor, settleOperation } from '../../src/platform/operations';
import { api } from '../../src/sandbox/driver';
import { freshSandbox } from '../helpers/sandbox';

const kind = 'fixture.operation';
const terminalStatuses = ['succeeded', 'failed', 'abandoned'] as const;

async function createPendingOperation() {
  const { sb, ids } = await freshSandbox();
  onTestFinished(() => sb.app.close());
  const pool = sb.deps.pool;
  const ownerId = ids.people.buyer1;
  const operationId = await createOperation(pool, {
    kind, subjectId: ownerId, visibleTo: [ownerId], now: sb.clock.now(),
  });
  return { sb, pool, ownerId, otherId: ids.people.buyer2, operationId };
}

it('returns top-level abandoned to a visible person and conceals the operation from an unrelated person', async () => {
  const { sb, pool, ownerId, otherId, operationId } = await createPendingOperation();
  const url = `/v1/operations/${operationId}`;
  const pending = await api(sb, ownerId, 'GET', url);
  expect(pending.status).toBe(200);
  expect(pending.body).toMatchObject({ status: 'pending', result: null });

  sb.clock.advance(1_000);
  const now = sb.clock.now();
  const result = { reason: 'fixture_expired' };
  await withTx(pool, tx => settleOperation(tx, { operationId, status: 'abandoned', result, now }));

  const visible = await api(sb, ownerId, 'GET', url);
  expect(visible.status).toBe(200);
  expect(visible.body).toEqual({ id: operationId, kind, status: 'abandoned', result, updatedAt: now.toISOString() });

  const hidden = await api(sb, otherId, 'GET', url);
  const missing = await api(sb, otherId, 'GET', `/v1/operations/${randomUUID()}`);
  expect(hidden.status).toBe(404);
  expect(hidden.body).toMatchObject({ error: { code: 'operation_not_found' } });
  expect(missing.status).toBe(404);
  expect(hidden.body).toEqual(missing.body);
});

it.each(terminalStatuses)('keeps the original %s status, result and timestamp on every replay', async status => {
  const { sb, pool, ownerId, operationId } = await createPendingOperation();
  sb.clock.advance(1_000);
  const now = sb.clock.now();
  const result = { value: 'first' };
  await settleOperation(pool, { operationId, status, result, now });

  sb.clock.advance(1_000);
  for (const replayStatus of terminalStatuses) {
    await settleOperation(pool, { operationId, status: replayStatus, result: { value: 'later' }, now: sb.clock.now() });
  }

  expect(await getOperationFor(pool, operationId, ownerId)).toEqual({
    id: operationId, kind, status, result, updatedAt: now,
  });
});

it('rejects unknown statuses at the database constraint', async () => {
  const { pool, ownerId, operationId } = await createPendingOperation();

  await expect(pool.query('UPDATE operations SET status = $2 WHERE id = $1', [operationId, 'unknown']))
    .rejects.toMatchObject({ code: '23514', constraint: 'operations_status_check' });
  expect(await getOperationFor(pool, operationId, ownerId)).toMatchObject({ status: 'pending', result: null });
});
