# Evidence reproduction and safe reuse

Tested source is main19eea628. Work requires fresh shared admission. Use Node24 and an isolated checkout of that source; installed dependencies must resolve this checkout's @sah workspaces. Never use the original sandbox's .env to initialize destructive fixtures. The wrappers use repository test maintenance defaults/configuration internally, force fake provider, generate transient synthetic session/handoff values, and never read/print private keys. Existing API3000/Stripe TEST is used only by read-sandbox.mts GETs after transient synthetic sign-in.

## Reuse without rerunning

- [current-main CI](automated/current-main-ci.json): canonical run48474699032/job148907292478, all 21 steps green, including clean install/audit/types/build,591 API,209 mobile,241 web,217 contracts,101 domain,32 i18n, overlap and owned A01 recovery14/14. These suites were not rerun locally because no source change justified it.
- [PROVENANCE.json](PROVENANCE.json): actual changed production paths since older runtime observations. Same fixed file bytes are useful code-path support; dependency closure changes stop automatic whole-case promotion.
- Prior first QA and P1 retest directories are imported byte-for-byte, with scoped attributes preserving original hashes. Their original failures, superseded captures and candidate-build limitations remain. The only added file in each imported directory is .gitattributes for byte-preserving publication. Do not edit old reports to claim current-main passes.

## New automated runs performed

From this checkout, `node --import tsx docs/delivery/qa/milestone-1-2026-12-10/run-missing.mts scenarios` produced the nine-check artifact. It uses a fresh marker-owned PG16 database, retained under KEEP_TEST_DB=1. The report contains supporting checks, not automatic A01–A12 acceptance. Standalone artifact generation was genuinely missing even though CI had tested scenario assertions.

The W6 and keyboard/tabs modes use the unmodified repository `withBrowserSandbox`: real Fastify, Next, Chromium and fake payment provider, with separate loopback ports and a new marker-owned database. Playwright/axe were installed into the disposable outside-repository tools directory using free packages; no app dependency/lock file, subscription, purchased tool or paid service was changed. Canonical Windows paths are required by the existing axe guard:

```powershell
$env:PLAYWRIGHT_MODULE = [System.IO.Path]::GetFullPath('C:/Users/abdul/AppData/Local/Temp/ocp-ms-browser-tools/node_modules/playwright/index.mjs')
$env:AXE_CORE_PATH = [System.IO.Path]::GetFullPath('C:/Users/abdul/AppData/Local/Temp/ocp-ms-browser-tools/node_modules/axe-core/axe.min.js')
node --import tsx docs/delivery/qa/milestone-1-2026-12-10/run-missing.mts w6
```

Modes `keyboard` and `tabs` supply bounded supplemental checks. Keyboard persona selection/Discover navigation passed, not all keyboard actions. The enabled-Web-Locks fresh-tab run passed with two distinct previews and one purchase/two held orders; the attempted disabled-feature run failed its actual feature-absence precondition and supplied no no-locks checkout result. No property injection was substituted. The selected Chromium flag did not remove the feature in the installed browser. Chromium documents that disable-blink-features uses the runtime feature names; do not invent a passing absence from a requested flag. [Chromium switch source](https://chromium.googlesource.com/chromium/src/+/HEAD/content/public/common/content_switches.cc).

To repeat supplemental runners, copy only the runner source files into a fresh same-depth evidence directory in a newly admitted checkout, not the accepted reports. Their fixed output paths are for one run directory; they are not safe to replay over accepted observations. W6 and scenarios allocate unique output subdirectories/timestamps. Preserve every initial failure and give a reason for any retry. The source SHA constants must be reconciled before testing a different revision.

Strict A09 reproduction: `python .../prepare.py` extracts the existing AppendixB driver, pinning only source/fake blob identities to main19eea628. The attempted run used the already-present postgis/postgis:16-3.4 image on isolated127.0.0.1:55441, trust-authenticated synthetic user, track_commit_timestamp=on. It creates/drops only marker-owned test databases. No existing service/environment was reconfigured. Initial readiness failed, then the required controlled-pressure assertion failed. Do not retry this approach again in this task or weaken it; a separately admitted G01 investigation is required. The owned container ocp-milestone1-a09-01a25dc5 is stopped and its unrelated source data was not touched.

`read-sandbox.mts` confirmed20known existing orders remain readable and discovery stock0/1/2 equals the prior final audit. It writes a new report with flagwx and never cancels, refunds, seeds or advances the existing sandbox. This is a scoped preservation readback, not a database-wide snapshot claim.

## Screenshots and artifacts

W6's successful raw arabic-order.png contains an isolated fixture pickup code. It is deliberately **not published**. The included arabic-order-redacted.png masks the body below the navigation to ensure no code is exported; use the typed result and journal assertions, not that masked image alone, for amounts. Original raw pixels are retained locally for controlled review. Other accepted screenshots contain synthetic labels; native imported captures retain the prior redaction and superseded-image notes.

The first keyboard attempt's noninteractive body/script text was omitted from its published sanitized trace; its raw hash is recorded and the raw failed trace is retained outside the PR. No live/private configuration was involved. `EVIDENCE-SHA256.json` describes only published files; omitted raw/cached artifacts are not silently claimed as checked-in evidence. Manifest integrity and credential-shape scanning are checks of artifacts, not product acceptance.

All newly started API/Next/browser processes and the owned test container were closed/stopped. Fresh owned databases were retained where the repository harness was configured to retain them; automatic sweeping remains off. The current-native startup was rejected before reverse/awake/navigation commands ran, so original device font1.0, awake0, locale, draft and empty USB reverse list were left unchanged. See DEVICE-ATTEMPT.md. No existing app service was restarted.
