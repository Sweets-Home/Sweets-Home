/** Isolated fake-only QA. Never loads private .env or reuses the existing sandbox. */
import { execFileSync } from 'node:child_process';
// Evidence-only commits may follow the assessed product build without changing its identity.
export const source = '7ff4c9bb187c514ef131e6b14253b9234816982e';
execFileSync('git', ['diff', '--exit-code', source, 'HEAD', '--', 'apps', 'packages', 'package.json', 'package-lock.json', 'tsconfig.base.json'], { stdio: 'ignore' });
execFileSync('git', ['diff', '--exit-code', 'HEAD', '--', 'apps', 'packages'], { stdio: 'ignore' });
for (const key of Object.keys(process.env)) if (key.includes('STRIPE')) delete process.env[key];
Object.assign(process.env, {
  APP_ENV: 'sandbox', PAYMENT_PROVIDER: 'fake', RESTORE_FENCE: '0', KEEP_TEST_DB: '1',
  DATABASE_URL_TEST_ADMIN: 'postgres://sah:sah_local_only@127.0.0.1:56321/postgres',
  DATABASE_URL: 'postgres://sah:sah_local_only@127.0.0.1:56321/postgres',
  DEV_TOKEN_SECRET: 'qa-android-web-synthetic-session-0123456789',
  HANDOFF_CODE_SECRET: 'qa-android-web-synthetic-handoff-0123456789',
  BUILD_ID: `android-web-${source.slice(0, 8)}`,
});
