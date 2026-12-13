import { source } from '../m1-auto-1212/fixture.mts';
import { withOwnedSandboxDatabase } from '../../../../apps/api/src/sandbox/seed-cli';
import { seedWorld } from '../../../../apps/api/src/sandbox/seed';
import { withTx } from '../../../../apps/api/src/db/pool';
import { createSandbox } from '../../../../apps/api/src/sandbox/driver';
import { calendar } from './calendar.mts';
import { mkdirSync, writeFileSync } from 'node:fs';
import assert from 'node:assert/strict';
const label = process.argv[2];
assert(label && /^[a-z0-9-]+$/.test(label));
const path = new URL('./' + label + '/', import.meta.url);
mkdirSync(path);
for (const mode of process.argv.slice(3)) {
  assert(['spring', 'fall', 'december'].includes(mode));
  const row: any = { mode, source, at: new Date(), status: 'BLOCKED', stage: 'setup' };
  try {
    await withOwnedSandboxDatabase(async (pool, config, owner) => {
      row.db = owner.dbName;
      await withTx(pool, seedWorld);
      const sb = await createSandbox({ pool, config });
      try {
        await calendar({ sb, row });
      } finally {
        await sb.app.close();
      }
    });
    row.status = 'PASS';
  } catch (e: any) {
    row.error = [
      e.name,
      e.code,
      e.stack
        ?.split('\n')
        .find((l: string) => l.includes('calendar.mts:'))
        ?.split('calendar.mts:')
        .pop(),
    ];
    process.exitCode = 1;
  }
  writeFileSync(new URL(mode + '.json', path), JSON.stringify(row, null, 2) + '\n', { flag: 'wx' });
  console.log(mode, row.status, row.stage, row.error);
}
