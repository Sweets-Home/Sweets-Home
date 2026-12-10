/** No .env loading. All mutations belong to fresh repository marker-owned fake databases. */
import { execFileSync } from 'node:child_process';
export const source = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
execFileSync('git', ['diff', '--exit-code', 'HEAD', '--', 'apps', 'packages'], { stdio: 'ignore' });
for (const key of Object.keys(process.env)) if (key.includes('STRIPE')) delete process.env[key];
Object.assign(process.env, {
  APP_ENV: 'sandbox', PAYMENT_PROVIDER: 'fake', RESTORE_FENCE: '0', KEEP_TEST_DB: '1',
  DATABASE_URL_TEST_ADMIN: 'postgres://sah:sah_local_only@127.0.0.1:5432/postgres',
  DATABASE_URL: 'postgres://sah:sah_local_only@127.0.0.1:5432/postgres',
  DEV_TOKEN_SECRET: 'qa-completion-synthetic-dev-secret-0123456789',
  HANDOFF_CODE_SECRET: 'qa-completion-synthetic-handoff-secret-0123456789',
  BUILD_ID: `completion-${source.slice(0, 8)}`,
});
