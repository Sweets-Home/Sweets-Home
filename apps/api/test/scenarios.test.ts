import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { runScenarioCommand } from '../scripts/scenarios';
import { acceptanceSummary } from '../src/sandbox/scenarios';

describe('founder scenarios on owned PostgreSQL', () => {
  it('writes all nine checks with genuine 100-buyer trials and no automatic acceptance', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'sah-scenario-evidence-'));
    try {
      const { evidence, file } = await runScenarioCommand(directory);
      const checks = evidence.checks;
      expect(checks.map(({ id }) => id)).toEqual(['S1', 'S2.1', 'S2.2', 'S2.3', 'S3', 'S4', 'S5', 'S6', 'S7']);
      expect(checks.filter(({ pass }) => !pass)).toEqual([]);
      for (const trial of checks.filter(({ id }) => id.startsWith('S2.'))) {
        expect(trial.details).toMatchObject({ buyers: 100, submitted: 100, settled: 100, heldOrders: 1, stockCommits: 1 });
      }
      expect(evidence.acceptance).toHaveLength(12);
      expect(evidence.acceptance.every(({ status }) => status === 'pending')).toBe(true);
      expect(acceptanceSummary([{ id: 'S3', title: 'fixture', pass: false, details: {} }]).find(({ id }) => id === 'A09')?.status).toBe('fail');
      const stored = await readFile(file, 'utf8');
      expect(JSON.parse(stored)).toEqual(evidence);
      expect(stored).not.toMatch(/ownerToken|providerObjectId|clientSecret|postgres:\/\//i);
      expect(evidence.pass).toBe(true);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, 180_000);
});
