# CI-AUDIT-GLOB · Fix the npm audit failure blocking CI

Lane CL-1, contributed by Ahmed Salah at the founder's request, with CTO permission for these CX-1-owned files. Shared admission: reservation `ahmed-cifix-mxe58t6p`, branch `cl1/CI-AUDIT-GLOB-override`, exclusive paths `package.json`, `package-lock.json` and this handoff. Priority P0 (failing build).

## Done

- **Defect.** Every CI run failed at `npm audit --audit-level=moderate` (first seen on PR #106) with 22 moderate findings from one advisory, [GHSA-c6wh-w8c3-cv3g](https://github.com/advisories/GHSA-c6wh-w8c3-cv3g) (`glob` ≤ 14.0.5).
- **Source.** Only one vulnerable copy was left: `@sah/mobile` → `@react-native/jest-preset@0.88.1` → `babel-jest@29.7.0` → `babel-plugin-istanbul@6.1.1` → `test-exclude@6.0.0` → `glob@7.2.3`. Every other `glob` was already 14.0.6 through the existing root override.
- **Fix.** One root override, `"babel-plugin-istanbul@<7.0.0": "8.0.0"`. The rest of the Jest 30 tree already uses 8.0.0. It depends on `test-exclude@7.0.2`, whose `glob@^10` falls inside the existing `"glob@>=9.0.0 <=14.0.5": "14.0.6"` override. The lockfile was regenerated from scratch (with `node_modules` moved aside), then installed with `npm ci`.
- **No upstream escape yet:** `@react-native/jest-preset@0.88.2` (latest) still requires `babel-jest@^29`.

### Two earlier attempts (rule 8) and the founder-approved third

1. Override `"test-exclude@<7.0.0": "7.0.2"` with an incremental lockfile edit. npm removed the hoisted `test-exclude` but didn't place 7.0.2. The audit was clean only because the package was **missing** (`Cannot find module 'test-exclude'`). Reverted.
2. Override `"babel-plugin-istanbul@<7.0.0": "8.0.0"`, also with an incremental edit. Same failure mode (`Cannot find module 'babel-plugin-istanbul'`). Reverted, and the work stopped under rule 8.
3. With the founder's explicit go-ahead: the same override as attempt 2, with the **whole lockfile regenerated** from the registry. This resolved correctly.

### Lockfile drift from the regeneration

1,327 → 1,352 entries. 145 packages changed version: 112 patch, 30 minor, 3 major.
- **Majors:** the intended removal of the old `glob@7` and `minimatch@3` copies, plus an extra `@noble/hashes@2.5.0`. That one comes only through jsdom's `@exodus/bytes`; `packages/contracts` and `packages/domain` stay on 1.4.0.
- **Notable minors:**
  - Metro 0.87 → 0.88, through `@expo/metro` 58.1.0;
  - `noxcturnal` 0.1.14 → 0.2.2, Expo's own MIT package (`github.com/expo/noxcturnal`), already a dependency of `@expo/metro-config`;
  - `fast-json-stringify` 7.3.11 → 7.4.1, `jose` 6.2.18 → 6.3.0, `tinyexec` 1.4.0 → 1.5.1;
  - Expo 58.1.0 → 58.1.1 and other Expo patches.
- **Patches:** mostly Babel 7.29.x → 7.29.17.

## Tests run (commands and results)

```sh
npm ci                                            # added 1216 packages
npm audit --audit-level=moderate                  # found 0 vulnerabilities (exit 0)
node -e "require(<hoisted babel-plugin-istanbul>)"   # babel-plugin-istanbul 8.0.0 -> test-exclude 7.0.2, loads
npm run typecheck                                 # exit 0
npx -w @sah/mobile jest --runInBand               # 15 suites, 118 passed
npx -w @sah/mobile jest --runInBand --coverage    # 15 suites, 118 passed (statements 85.44%, lines 90.95%)
npx -w @sah/contracts vitest run                  # 11 files, 213 passed
npm test -w @sah/web                              # 17 files, 198 passed
cd apps/api && vitest run (local PostgreSQL 16.16) # see below
```

API suite on Windows 11 with local PostgreSQL 16.16: **450 passed, 18 failed (468)**. All 18 failures are Windows-only and independent of this change:
- 14 in `test/payments/stripe-test-proof.test.ts`, refused with `local_state`. `src/modules/payments/stripe-test-proof.ts:249` requires `(stat.mode & 0o077) === 0`, and Node on Windows reports 0o666 for every file;
- 3 in `test/platform/lifecycle-r4.test.ts` (F-A11-03);
- 1 restore-boot test in `test/resilience.test.ts` (F-A11-01, `--import` with a drive path).

Linux CI runs the full suite.

`npm ls` marks the overridden `babel-plugin-istanbul`, `glob` and `minimatch` versions as "invalid" against their dependents' ranges. That's expected for npm overrides; the existing `glob` and `minimatch` overrides showed the same before this change.

## Contract

None.

## Requests to other lanes

- **CX-1:** review the regenerated lockfile and the new override. Remove the override once `@react-native/jest-preset` moves to `babel-jest` 30.
- **CX-4 / CL-1:** ~~a quick Expo dev-server check on a device after merge, because of the Metro 0.88 minor bump.~~ Done on 8 December 2026; see [CI-AUDIT-GLOB-B](CI-AUDIT-GLOB-B.md).
- **Atlas (board):** P0 CI blocker; PR #106 and the other open PRs need a CI re-run after this merges.

## Known gaps

- ~~No on-device Expo bundle run with Metro 0.88.~~ Closed by [CI-AUDIT-GLOB-B](CI-AUDIT-GLOB-B.md).

## Next ticket can start (yes/no and why)

**Yes.** Once merged, CI's audit step passes, so other PRs can re-run CI.
