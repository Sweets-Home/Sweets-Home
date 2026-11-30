import { afterAll, inject } from 'vitest';
import { closeTestPool } from './db';

// Every test file in this run talks to the run's own database, never to a shared one.
const testDb = inject('testDb');
process.env.DATABASE_URL = testDb.url;
process.env.DATABASE_URL_TEST = testDb.url;
process.env.TEST_RUN_ID = testDb.runId;
process.env.TEST_OWNER_TOKEN = testDb.ownerToken;

afterAll(async () => {
  await closeTestPool();
});
