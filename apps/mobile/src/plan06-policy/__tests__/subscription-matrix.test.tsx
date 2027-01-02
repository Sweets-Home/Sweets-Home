import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const read = (path: string) => readFileSync(resolve(__dirname, '../../../../..', path), 'utf8');

function matrix() {
  const source = read('docs/delivery/qa/p06-store/README.md');
  const blocks = source.split(/\r?\n\r?\n/).filter(block => block.startsWith('|'));
  const tables = blocks.map(block => {
    const [headers, separator, ...rows] = block.trim().split(/\r?\n/).map(line => {
      expect(line).toMatch(/^\|.*\|$/);
      return line.slice(1, -1).split('|').map(cell => cell.trim());
    });
    expect(separator).toEqual(headers.map(() => '---'));
    return [headers, ...rows];
  });
  expect(tables).toHaveLength(3);
  const [review, scope, actions] = tables;
  return { source, review, scope, actions };
}

it('separates the evidence review and official references from pending human approval', () => {
  const { review, source } = matrix();
  expect(review).toEqual([
    ['Evidence date (New York)', 'Prepared by', 'Human reviewer', 'Human review date', 'Plan 07 sign-off'],
    ['2027-01-01', 'Noor (AI)', 'Pending', 'Pending', 'Pending'],
  ]);
  const lines = source.split(/\r?\n/);
  expect(lines).toContain('[apple]: https://developer.apple.com/app-store/review/guidelines/');
  expect(lines).toContain('[play]: https://support.google.com/googleplay/android-developer/answer/9858738?hl=en');
  expect(source).toContain('[Subscriptions](https://support.google.com/googleplay/android-developer/answer/9900533?hl=en)');
});

it('covers both candidate channels for every seeded market at the configured Expo version', () => {
  const { scope } = matrix();
  const { expo } = JSON.parse(read('apps/mobile/app.json'));
  expect(expo.version).toMatch(/\S/);

  // Read only the seed INSERT. Never import the API or execute SQL in the mobile suite.
  const seed = read('apps/api/src/sandbox/seed.ts');
  const values = seed.match(/INSERT INTO markets \([^;]+?\)\s+VALUES\s+([^;]+?)\s+ON CONFLICT/)?.[1];
  const markets = values?.split(/\)\s*,\s*\(/).map(row => {
    const match = row.match(/\$\d+,\s*'([^']+)',\s*'[^']*',\s*'([A-Z]{2})',/);
    if (!match) throw new Error('Recheck the sandbox market seed format');
    return { code: match[1], country: match[2] };
  });
  if (!markets?.length) throw new Error('Missing sandbox markets');

  const channels = [['iOS', 'App Store', '[Apple][apple]'], ['Android', 'Google Play', '[Google][play]']];
  expect(scope).toEqual([
    ['Case', 'Sandbox market', 'Expo version', 'Target channel', 'Storefront', 'Program', 'Enrollment', 'Policy'],
    ...channels.flatMap(([platform, channel, policy]) => markets.map(({ code, country }) => [
      `${platform} ${country}`, code, expo.version, channel, 'Unverified', 'Unverified', 'Unverified', policy,
    ])),
  ]);
});

it('blocks every subscription action independently, including unknown or unsupported combinations', () => {
  const { scope, actions } = matrix();
  const cases = [...scope.slice(1).map(row => row[0]), 'All others'];
  expect(new Set(cases).size).toBe(cases.length);
  const required = [
    'Show status', 'Show earned benefits', 'Show prices', 'Show terms', 'Show invoice or statement',
    'Enroll', 'Manage renewal', 'Reactivate', 'Prompt to visit web', 'Open an external link',
    'Take payment', 'Change funding', 'Collect earnings consent', 'Deduct earnings',
  ];
  expect(actions).toEqual([
    ['Subscription action', ...cases],
    ...required.map(action => [action, ...cases.map(() => 'Blocked')]),
  ]);
});
