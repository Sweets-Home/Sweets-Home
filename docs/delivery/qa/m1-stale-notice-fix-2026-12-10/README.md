# Saved original stale-draft notice fix

**Candidate regression result: PASS. Full milestone acceptance remains pending.** This record fixes the missing notice discovered by the corrected PR #141 original-draft audit; it does not supersede the historical acceptance matrix or claim a native-phone run.

Base: main `11f46be570f2fcf77d5401664f914b9b05f71faa`. Tested product source: `0a78afa03ad69786ed692b75003e9a9337df534a` in the isolated C: worktree, Windows/PowerShell, Node24.21, locked dependencies. The later evidence-only commit has byte-identical apps/packages blobs. Only ResultPage's display predicate changes; all existing checkout/acknowledgement/repeat/payment behavior and both language catalogs remain unchanged.

The [new six-case component test](../../../../apps/web/src/components/stale-notice.test.tsx) uses the production BasketProvider/controller/client against a transactional memory fixture. A second controller completes while the first retains its original review. It verifies one total POST, the original saved receipt, unchanged basket, localized status notice, and no incorrect generic notice for fresh or claimed-device outcomes. This is component coverage; real IndexedDB is exercised separately by the browser case.

| Check | Actual result | Evidence |
| --- | --- | --- |
| Test first, before source change | FAIL as expected: EN/AR notice missing, 2 failed/4 passed | [Excerpt](red.txt) |
| Focused checkout regressions | PASS,50/50 in5 suites | [Output](green.txt) |
| Full web suite | PASS,247/247 in19 suites | [Output](full-web.txt) |
| Web typecheck | PASS,exit0 | [Output](typecheck.txt) |
| Production build | PASS,exit0 | [Output](build.txt) |
| Original stale draft, Chromium159.0.8154.6, secure loopback, Web Locks available | PASS; one total POST, zero additional, two original previews, same order, notice visible | [Results](browser-stale-original/2026-12-10T11-06-54-770Z/results.json), [Screenshot](browser-stale-original/2026-12-10T11-06-54-770Z/chromium-with-locks/b-earlier-result-no-post.png) |
| Original stale draft, Firefox118.0.1, secure loopback, Web Locks unavailable | PASS; same invariants, real IndexedDB, no API-property injection | [Results](browser-stale-original/2026-12-10T11-06-54-770Z/results.json), [Screenshot](browser-stale-original/2026-12-10T11-06-54-770Z/firefox-without-locks/b-earlier-result-no-post.png) |
| Current-main integrated/native/full D22 acceptance | PENDING; separate integration and QA required | Historical matrix unchanged |

The [repeatable runner](browser-stale-original.mts) is the exact failing PR #141 runner with only imports adjusted for this new directory. No assertion or original-draft step changed. Both cases use new marker-owned fake-provider databases and synthetic personas. Original existing sandbox, orders, stock, private configuration, device settings and Stripe TEST configuration are untouched. Zero provider network calls or payment attempts occur. Harness cleanup returned successfully; both owned fixture databases are retained under KEEP_TEST_DB=1. All six browser screenshots were reviewed as controlled synthetic content with no credentials, personal data or secret payment fields. The logs remain intact, including a transient Firefox favicon JSON/500 development-server error unrelated to the successful assertions.

Exact references: Chromium database `sah_test_0e3c81006275`, build `w6-7f733234-bbe9-4a07-bc6a-ce16cee893fd`, intent `d0c315b4-de3f-8248-a850-e4346ce76716`, order `5677e0f5-432e-4c8d-9e52-3a8fee627253`; Firefox database `sah_test_f9e515d234a9`, build `w6-ae304059-1ae5-4059-af5a-6c1205f95534`, intent `bf53601e-d3a2-89ef-89e4-8be925f7a7c6`, order `3ba16d7e-ac11-46a8-ad67-44ae35ac6954`. Each has stock on_hand2/held1/available1 and zero payment attempts. No payment references exist for these unaccepted held orders.

Repeat from this checkout in PowerShell, with its locked dependencies and the existing local PostgreSQL maintenance harness available (no .env loading):

```powershell
$env:PLAYWRIGHT_MODULE='C:/Users/abdul/AppData/Local/Temp/ocp-ms-browser-tools/node_modules/playwright/index.mjs'
$env:AXE_CORE_PATH='C:/Users/abdul/AppData/Local/Temp/ocp-ms-browser-tools/node_modules/axe-core/axe.min.js'
$env:FIREFOX_PLAYWRIGHT_MODULE='C:/Users/abdul/AppData/Local/Temp/ocp-m1-legacy-browser-tools/node_modules/playwright/index.mjs'
$env:FIREFOX_BIN='C:/Users/abdul/AppData/Local/Temp/ocp-m1-legacy-browser-tools/browsers/firefox-1425/firefox/firefox.exe'
node --import tsx docs/delivery/qa/m1-stale-notice-fix-2026-12-10/browser-stale-original.mts
$LASTEXITCODE
```

The secure loopback legacy Firefox profile is created fresh for this test only; it is not a general browsing profile. The helper asserts clean tracked apps/packages against HEAD before generating evidence. New runs allocate their own databases and timestamped evidence directories; never adopt or overwrite an earlier run. The new-folder MANIFEST.sha256 uses canonical Git-index blobs, excluding itself, so Windows CRLF does not change accepted evidence identity. Independent exact-head/base review and required CI are recorded on the PR, not inferred from this author-written record.

Console evidence has trailing spaces and redundant terminal blank lines normalized; execution results and assertions are unchanged. The red record is explicitly an excerpt.
