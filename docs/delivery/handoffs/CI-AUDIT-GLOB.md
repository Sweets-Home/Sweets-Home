# CI-AUDIT-GLOB · npm audit failure (stopped after two strikes)

Lane CL-1, contributed by Ahmed Salah at the founder's request, with CTO permission. Shared admission: reservation `ahmed-cifix-mxe58t6p`, branch `cl1/CI-AUDIT-GLOB-override`, exclusive paths `package.json`, `package-lock.json` and this handoff. No change to `package.json` or `package-lock.json` is committed: both fixes tried left a broken install, so they were reverted (rule 8).

## Done

- **Defect.** Every CI run fails at `npm audit --audit-level=moderate` (first seen on PR #106) with 22 moderate findings from one advisory, [GHSA-c6wh-w8c3-cv3g](https://github.com/advisories/GHSA-c6wh-w8c3-cv3g) (`glob` ≤ 14.0.5).
- **Exact source.** Only one vulnerable copy remains: `node_modules/test-exclude/node_modules/glob@7.2.3`, through `@sah/mobile` → `@react-native/jest-preset@0.88.1` → `babel-jest@29.7.0` → `babel-plugin-istanbul@6.1.1` → `test-exclude@6.0.0` → `glob@7.2.3`. Every other `glob` is already 14.0.6, through the existing root override `"glob@>=9.0.0 <=14.0.5": "14.0.6"`.
- **Why the existing override misses it:** its range starts at 9.0.0. Widening it would hand `glob@14` to `test-exclude@6`, which calls `promisify(require('glob'))`. `glob@14` exports an object, not a function, so that throws on load.
- **No upstream escape yet.** `test-exclude@8.0.0` still uses `glob@^13`, which is in range. `babel-plugin-istanbul@7.0.1` still uses `test-exclude@^6`. `@react-native/jest-preset@0.88.2` (latest) still requires `babel-jest@^29`.

## Tests run (commands and results)

Attempt 1: root override `"test-exclude@<7.0.0": "7.0.2"`, then remove the hoisted `test-exclude` entries from the lockfile and `npm install`.

```text
npm install                 -> removed 11 packages
npm audit --audit-level=moderate -> found 0 vulnerabilities (exit 0)
require.resolve('test-exclude') from babel-plugin-istanbul@6.1.1 -> Cannot find module 'test-exclude'
```

Attempt 2: root override `"babel-plugin-istanbul@<7.0.0": "8.0.0"` (8.0.0 uses `test-exclude@^7.0.1`, whose `glob@^10` the existing override maps to 14.0.6), then remove the hoisted `babel-plugin-istanbul` and `test-exclude` entries and `npm install`.

```text
npm install                 -> removed 3 packages
npm audit --audit-level=moderate -> found 0 vulnerabilities (exit 0)
require.resolve('babel-plugin-istanbul/package.json') -> Cannot find module
```

In both attempts the clean audit came from the package being **missing**, not upgraded. After reverting both files and `npm install` (added 14 packages), the tree matches `main` again: hoisted `babel-plugin-istanbul@6.1.1` loads, and `test-exclude@6.0.0` / `glob@7.2.3` are back.

## Contract

None.

## Requests to other lanes

- **CX-1 (root manifests and lockfile):**
  - Suspected cause: with an existing lockfile, npm drops the overridden hoisted entries but doesn't place the override target there. Regenerating the lockfile from scratch with the override present (`rm package-lock.json && npm install`, or `npm install --package-lock-only` on a clean tree) is the likely route. CX-1 owns full lockfile regeneration.
  - Then verify: `npm audit --audit-level=moderate` exits 0; `require('babel-plugin-istanbul')` resolves from the hoisted copy; `npx -w @sah/mobile jest --runInBand` passes, including one run with `--coverage`, since `babel-plugin-istanbul` is only exercised for coverage.
  - Overrides to try: `"babel-plugin-istanbul@<7.0.0": "8.0.0"` (preferred, matching the rest of the Jest 30 tree), or `"test-exclude@<7.0.0": "7.0.2"`.
- **Atlas (board):** P0. Every PR's CI is blocked by this audit step until it's fixed; PR #106 is waiting on it.

## Known gaps

- Mobile tests weren't run against either attempt, because both installs were already broken.

## Next ticket can start (yes/no and why)

**No** for CI-dependent merges until CX-1 regenerates the lockfile with an override. Unrelated work can continue.
