# DEP1 patched transitive tools

## Done

Added version-scoped root npm overrides for `glob@>=9.0.0 <=14.0.5` to `14.0.6` and `minimatch@>=7.0.0 <=11.0.7` to `11.0.10`. These versions cover the registry advisories in the 20-moderate baseline. The lockfile resolves the legacy React Native Jest preset's `test-exclude@6` to its original `glob@7.2.3` and `minimatch@3.1.5`. The workspace still resolves Expo 58.1.0, React 19.3.0, React Native 0.88.1, Jest 30.5.2 and jest-expo 58.0.16. Revisit the overrides when the upstream consumers declare fixed dependencies. [Glob cancellation advisory](https://github.com/advisories/GHSA-3g3m-2fjr-6pw4) · [Glob ignore advisory](https://github.com/advisories/GHSA-qxr8-q827-836c) · [Minimatch matching advisory](https://github.com/advisories/GHSA-g3hv-75wg-m249) · [Minimatch escaping advisory](https://github.com/advisories/GHSA-c859-jr93-m5j4)

The new resolutions cross the original major-version requirements for Jest and Expo tooling. Node 24 satisfies the resolved package engines. Jest config, runtime and reporters use the retained CommonJS `glob.sync` API. Modern Istanbul `test-exclude` uses async `glob`, `glob.sync`, and the named `minimatch` function. Expo fingerprint uses `new Minimatch`, `.match()`, `.pattern`, and `.negate`. The installed consumer smoke exercised those matching and traversal paths.

CI runs `npm audit --audit-level=moderate` immediately after `npm ci`, including development dependencies. All existing checks remain in the workflow. npm uses the threshold for the exit status and still reports lower-severity findings. [npm audit reference](https://docs.npmjs.com/cli/v11/commands/npm-audit/)

## Tests run (commands and results)

Local Node 24.22.3 and npm 11.19.1.

- `npm audit --audit-level=moderate` exited 1 with 20 moderate findings on the original lockfile. On the patched lockfile it exited 0 with `found 0 vulnerabilities`.
- `npm update glob minimatch --package-lock-only` regenerated the targeted resolutions. Plain `npm install --package-lock-only` had retained the old resolutions. A subsequent `npm ci` installed 1,192 packages in a private worktree and `npm ls glob minimatch --all` confirmed the modern and legacy resolutions.
- `npm run typecheck` passed across API, mobile, web, contracts, domain and i18n.
- `npm test -w @sah/mobile -w @sah/web -w @sah/contracts -w @sah/domain -w @sah/i18n` passed 22 mobile, 102 web, 196 contracts, 85 domain and 30 i18n tests.
- `node --import tsx --test apps/api/test/platform/kernel.node.ts` passed 6 tests. `npm run test:foundation:unit -w @sah/api` passed 15 tests.
- `python3 -B tools/bootstrap-checks/test_bootstrap.py` passed 15 tests. `python3 -B -m unittest discover -s tools/dispatch-checks -p 'test_*.py' -v` passed 40 tests.
- `CI=1 EXPO_OFFLINE=1 npm exec --offline -w @sah/mobile -- expo install --check` exited 0 and reported dependencies up to date, with the CLI's offline validation notice.
- `CI=1 EXPO_OFFLINE=1 npm exec --offline -w @sah/mobile -- expo export --platform android --max-workers 2 --output-dir /tmp/dep1-expo-android-mx5kgrju` produced the Android Hermes bundle from 1,124 modules.
- An inline Node smoke resolved `glob` from Jest config and expanded a mobile project path using `glob.sync` with `windowsPathsNoEscape`. It resolved `test-exclude` from jest-expo and matched the same four mobile test files in its sync and async coverage paths. Expo `createFingerprintAsync` returned a fingerprint with 28 sources.

## Contract

No application contract changes.

## Requests to other lanes

Run the retained web production build, PostgreSQL 16/PostGIS API and overlap checks on the exact publication head. Have independent QA review the compatibility evidence and the embedded package residual below on that head and base.

## Known gaps

The audit result covers the installed registry dependency graph. Glob's default CommonJS and ESM exports ship prebuilt bundles. The CommonJS source maps for `glob@14.0.6` and `glob@15.0.0` contain identical embedded minimatch `escape.ts`, `unescape.ts`, and `index.ts` entries. These entries differ from the standalone patched `minimatch@11.0.8`, and the embedded `index.ts` still contains the global matcher cache. The root override resolves the standalone package to 11.0.10. It does not replace the bundled copy.

To reproduce the inspection, fetch the package tarballs using `npm pack glob@14.0.6 glob@15.0.0 minimatch@11.0.8`. Compare the `sourcesContent` entries ending in `minimatch/src/{escape,unescape,index}.ts` in each glob tarball's `package/dist/commonjs/index.min.js.map` with the corresponding standalone `package/dist/commonjs/{escape,unescape,index}.js.map` source content.

| Artifact | SHA-256 |
| --- | --- |
| `glob-14.0.6.tgz` | `25783530017d408140b709492053f419379b272ecd6ec36b09e23b65bc2e7467` |
| `glob@14.0.6` CommonJS `index.min.js.map` | `ff8eeb694c256b4736f8d6b8ffdb1d1b3c427c84f3ecc432e364a455434a8d45` |
| `glob@14.0.6` ESM `index.min.js.map` | `9fa641159363dcf734dc2c226599c94653c8ff433374f203f6f824be557e4f94` |
| `glob-15.0.0.tgz` | `61dfbc87602d1dfb1bfd165872cb8785ac4e495240d3d1a4c26d59f4e3231fb0` |
| `glob@15.0.0` CommonJS `index.min.js.map` | `e53e5f1266243e61acf5f294d39afb369271e1891277796f05d1edea07166a84` |
| `minimatch-11.0.8.tgz` | `1dc838a033c6105308d3d49c1881f9304b2b6821683dfe4815c37f8e19e7956a` |

Jest and modern Istanbul call the bundled glob traversal functions with local test and coverage configuration. Glob re-exports matcher escaping helpers and calls the embedded `escape` internally to prepare the ignore traversal root. The inspected Jest and Istanbul callers invoke traversal only. Expo fingerprint and Istanbul's direct minimatch calls resolve to the patched standalone package. The inspected dependency and call paths are confined to tooling. Public application runtime exposure has not been established. [Minimatch cache advisory](https://github.com/advisories/GHSA-hqmv-qgp3-jx75)

Hosted CI still needs to verify the production web build, PostgreSQL suite and overlap checks. The local Android export is a Metro smoke test. Native device acceptance requires separate evidence.

## Next ticket can start (yes or no, and why)

Yes for dependency-independent work. DEP1 integration requires the current-head/base independent review and retained CI gates.
