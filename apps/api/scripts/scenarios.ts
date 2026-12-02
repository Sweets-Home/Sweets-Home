import { execFileSync } from 'node:child_process';
import { mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { acceptanceSummary, runScenarios } from '../src/sandbox/scenarios';
import { withOwnedSandboxDatabase } from '../src/sandbox/seed-cli';

const root = fileURLToPath(new URL('../../../', import.meta.url));

export async function runScenarioCommand(dir = join(root, 'evidence', 'runs')) {
  const startedAt = new Date();
  const { value: { checks, build }, dbName, retained } = await withOwnedSandboxDatabase(async (pool, config, owner) => ({
    checks: await runScenarios(pool, { config, owner }), build: config.BUILD_ID,
  }));
  let gitSha = 'unavailable';
  try {
    gitSha = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' }).trim();
  } catch { /* A source archive can lack Git metadata. */ }
  const evidence = {
    run: 'founder-scenarios', startedAt: startedAt.toISOString(), elapsedMs: Date.now() - +startedAt, gitSha, build,
    provider: 'fake', pass: checks.length === 9 && checks.every(({ pass }) => pass),
    checks, acceptance: acceptanceSummary(checks),
  };
  await mkdir(dir, { recursive: true });
  const file = join(dir, `${evidence.startedAt.replace(/[:.]/g, '-')}-scenarios.json`);
  await writeFile(file, JSON.stringify(evidence, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  return { evidence, file, dbName, retained };
}

async function main() {
  const { evidence, file, dbName, retained } = await runScenarioCommand();
  for (const check of evidence.checks) console.log(`${check.pass ? 'PASS' : 'FAIL'} ${check.id.padEnd(4)} ${check.title}`);
  for (const entry of evidence.acceptance) console.log(`${entry.status.toUpperCase()} ${entry.id} ${entry.otherEvidence}`);
  console.log(`Evidence written to ${file}`);
  if (retained) console.log(`Retained synthetic database ${dbName}`);
  process.exitCode = evidence.pass ? 0 : 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main().catch(() => {
    console.error('Scenario run failed before the evidence could be written. Check local PostgreSQL 16 and fake sandbox configuration.');
    process.exitCode = 1;
  });
}
