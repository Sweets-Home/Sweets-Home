# CTO19 · Owned checkout and browser rehearsal

Kareem independently ran the owned API and browser checkout rehearsal on 3 December 2026. Lina independently traced the A01 web maker-name defect, held the first published correction, and retested the accepted fix and the remaining A07 browser forks on the now-integrated tree. A01 and A07 remain open for whole-case acceptance. [A01 case record](evidence/A01.md) · [A07 case record](evidence/A07.md)

## Current integrated retest · PR #103

| Evidence | Exact revision |
| --- | --- |
| Reviewed head | `8f9b167c44ef097d5102f98cd3d89d386eea8dda` |
| Reviewed base | `44216a7f58bc8fbfe81a773ccdf01f521c2c1ee3` |
| Expected-head merge, observed independently on both PR and main | `721f2d8dd847928dffc08996525a40e5d6c4788d` |
| Synthetic PR checkout | `4e77f05b1cf14c39f8c86935e74bbc6c8358e4d2` |
| Common accepted, synthetic and integrated tree | `923f78da51e1a8770f3c50ce329998d5cf1a2357` |

The synthetic and actual merge commits each have ordered parents `44216a7f58bc8fbfe81a773ccdf01f521c2c1ee3` and `8f9b167c44ef097d5102f98cd3d89d386eea8dda`. The corrected result preserved the four admitted postimages and all 528 unrelated blobs and modes, including both PDFs. The only changes were the web discovery client, purchase component, receipt maker-name tests and their handoff. The resolver remains a read-only guest catalog lookup scoped by client and selected market, separate from the authenticated private receipt read. The label/rendering diff has no rule 6 effect. Named-human authorizations and `needs-human-signoff` scope for earlier PRs #101 and #102 apply to those exact synthetic QA/CI changes. [Source handoff](../handoffs/W8-A01-NAMES.md) · [Independent review](https://github.com/Sweets-Home/Sweets-Home/pull/103#pullrequestreview-6170378478) · [Integrated merge](https://github.com/Sweets-Home/Sweets-Home/commit/721f2d8dd847928dffc08996525a40e5d6c4788d)

The first source reservation for the names correction ended at a scope checkpoint before edits. The second source `5b2c38f5f5e81649aafd17fd31ec8238fc5d44ea` extended naming to pending rows. Its published head `70a5f7b6` was held after the real receipt detail showed A's ID while processing and both IDs after completion. The third source `644a2e5dc005a92662cdcf37eae19d115aab5c4c` reused the scoped resolver for all real receipt rows. Substituting the prior candidate's component independently failed the five new regressions and kept all 20 prior focused checks green. The corrected source passed 25 focused, 198 web and 213 contract tests, 16 plan scenarios, and route generation and TypeScript checks. The author-side webpack build passed with 18 prerendered routes after Turbopack could not use the snapshot's external dependency symlinks. Hosted CI ran the normal Turbopack build successfully. [Held browser review](https://github.com/Sweets-Home/Sweets-Home/pull/103#pullrequestreview-6170038338) · [Accepted browser review](https://github.com/Sweets-Home/Sweets-Home/pull/103#pullrequestreview-6170378478)

### Hosted checks for the corrected pair

Both actual PG16.4/PostGIS jobs passed all 21 steps. The branch push checked out the exact source head and the PR run checked out the synthetic merge above. Both ran 468 API tests including 141 checkout tests, 198 web, 213 contracts, 101 domain, 32 i18n, 118 mobile, 15 bootstrap, 40 dispatch, six kernel and 15 foundation tests. Typechecks, the normal 18-route web build, overlap, 57 helper checks with zero failures or skips, strict typecheck of six helper inputs, and the actual A01 CLI command `node --import tsx docs/qa/a01-live-recovery.mts` (14/14) passed. The registry audit reported zero vulnerabilities. The documented older matcher embedded in upstream tooling bundles remains. [Exact-head push](https://github.com/Sweets-Home/Sweets-Home/actions/runs/47110412478/job/144267376798) · [Synthetic-merge PR job](https://github.com/Sweets-Home/Sweets-Home/actions/runs/47110417272/job/144267391995) · [Recorded registry-audit limitation](../handoffs/CTO19.md#known-gaps)

### A01 · Maker names through processing and completion

The independent owned run used PG16.16/PostGIS and desktop Chromium 158. A real Maker B stock-row holder was confirmed through `pg_blocking_pids`. The original HTTP 202 arrived in 2,076 ms. Fresh Buyer One storage was empty across local storage, session storage and IndexedDB. My orders and private detail both displayed **Maker A Sweets (sandbox)** and **Maker B Bakery (sandbox)** while B was processing and uncharged. After the 30-second canonical clock advance and one drain, the same open detail completed with both names. Refresh and the list retained them. An independent empty-storage profile that started after completion found the same two names in both views. The exercised rows never displayed a maker UUID.

Buyer Two's private detail was 404 with zero guest enrichment. Normal guest requests carried neither bearer nor cookies. Guest-only 401 and 403 and an Arabic transport abort preserved authenticated private 200, the signed-in session, localized unknown-maker wording and zero resends. Final totals were one checkout, one claim, one checkout POST, two held orders and zero charges, payment attempts or journals. This resolves the held web label finding for the exercised flows. [Independent retest](https://github.com/Sweets-Home/Sweets-Home/pull/103#pullrequestreview-6170378478)

### A07 · Changed terms and fresh-profile tabs

| Observed desktop fork | Result |
| --- | --- |
| Real republish after baseline review | Maker A added peanut to the Brownie tray at the same 2,120 minor-unit price. The fresh preview and change UI disclosed the addition. |
| Fresh assent after card change and maker removal | A distinct server-issued fake card and then removal of Maker B each invalidated the visible prompt and actions, with zero checkout POSTs, claims or orders before fresh consent. Final A-only review submitted its displayed card, offer and digest once. HTTP 201 left one claim and one held order with zero charges. |
| Fresh tabs, Web Locks on and off | In two independent empty profiles both tabs opened before cart initialization, shared the same IndexedDB cart/version and obtained distinct genuine offers with equal material digests. Both clicks reached the barrier before the two POSTs went through. In each run two successful responses pointed to one intent, with one checkout, one claim, one held order, one hold and zero charges, attempts or journals. Both results were visible. The older tab reopened the same private receipt from My orders with HTTP 200 and no further POST. |

The previous change-prompt run had stopped before the maker update because it assumed the stored cart line included allergens. It supplied no change-prompt verdict and the earlier work had not run the simultaneous fresh-profile tabs. The qualified actual republish and two barrier runs close those machine-evidence gaps. [Integrated-tree supplementary QA](https://github.com/Sweets-Home/Sweets-Home/pull/103#pullrequestreview-6170431675)

### Attribution and cleanup

Independent Lina's scratch harness invoked `node --import tsx` with `apps/web/e2e/lina-pr103-a01.mts` and `apps/web/e2e/lina-pr103-a07.mts` in separate case runs, using the normal API and Next.js runtime and owned PostgreSQL. The A01, A07-CHANGES, A07-TABS-LOCKS and A07-TABS-NOLOCKS case logs each record exit 0. First attempts in the A01 and changed-terms cases used overly broad Playwright selectors. Their logs are retained alongside successful reruns. The selected environment evidence is identified by `QA-W8-A01-NAMES-V3.md` (SHA-256 `f6599e2429a862946b99f573e2831aa83a5aba220ad93eb883933433b6a08608`) and its `SHA256SUMS`. The before/after source manifest for all 532 blob identities and modes is unchanged, with SHA-256 `c8a124e47f90fa1cd65377f35d762ffab5d2dd38650ef259af8212b4f3fb0028`. Six synthetic databases were retained. Owned PG, browsers, API and Next.js exited. PostgreSQL status 3, no PID and a refused port confirmed shutdown. Only the generated Next.js cache was removed after shutdown. [Independent integrated-tree account](https://github.com/Sweets-Home/Sweets-Home/pull/103#pullrequestreview-6170431675)

## Build, environment and attribution · earlier rehearsals

- The local runtime was checked against integrated commit `9f6c5e5b9dd4a6880b9024d30660224a549ebde8`, tree `bc6d45a2d74208478b865f1435dd7cbeb4905ff0`. Kareem verified the blob identities and modes of 284 selected runtime, QA and policy paths against GitHub before and after the runs. SHA-256 of his `expected-blobs.tsv` manifest is `5ef6b863cb56ea1f74b7b6ef4cc15d47a4f76cdab322882d041bb5a8dabe8b36`. The W6 runner reported `sourceRevision=local-unpublished`. The independent manifest and verification tie the selected source to the integrated revision. [Integrated source](https://github.com/Sweets-Home/Sweets-Home/commit/9f6c5e5b9dd4a6880b9024d30660224a549ebde8)
- Kareem used an existing read-only PostgreSQL 16.16/PostGIS 3.7.0 binary bundle to create a fresh owned cluster on a new loopback port. Each run used a separate synthetic database, the fake payment provider and `KEEP_TEST_DB=1`. The browser runs used the real Next.js UI and Fastify API with Chromium 158.0.8127.0 and Playwright 1.62.1. W6 also used axe 4.14.1 and the real worker.
- Kareem closed his browser, Next.js and API processes and stopped his own postmaster after checking its PID, data path and ownership marker. SQL and the stop record confirmed the synthetic databases were retained, with automatic sweeping disabled. His explicit clean surrender is recorded at `be5c412f4ca2996cd54c2a7b31a5eb8dafecd8b7`. [QA closeout commit](https://github.com/Sweets-Home/Sweets-Home/commit/be5c412f4ca2996cd54c2a7b31a5eb8dafecd8b7)
- The later documentation base `44216a7f58bc8fbfe81a773ccdf01f521c2c1ee3`, tree `50a842d24178abe20f6aefb5308024e9b09e39f6`, adds only the hosted CI workflow change and its handoff to the tested runtime revision. [Revision comparison](https://github.com/Sweets-Home/Sweets-Home/compare/9f6c5e5b9dd4a6880b9024d30660224a549ebde8...44216a7f58bc8fbfe81a773ccdf01f521c2c1ee3)

## A01 · Owned API recovery

The unchanged `node --import tsx docs/qa/a01-live-recovery.mts` ran on `sah_test_f06e36de8d7d` and exited 0 with **14/14** checks. The driver used the real API and fresh owned PostgreSQL database.

| Observed check | Result |
| --- | --- |
| Lose the reply after durable registration | The wire returned HTTP 201 and the submitting client observed a network error. An independent session found the complete receipt by history and ID. The original client recovered it with one POST total and one stored checkout. Buyer Two got HTTP 404 for the intent. |
| Expire sign-in before registration | The injected 401 left zero matching checkouts and lookup returned 404. After sign-in the same request went over the wire once and left one checkout. Changing contents under the same ID returned 409 without another checkout. |
| Competing intents, intentional repeat and shared tabs | Two distinct posted IDs converged on one new checkout and the winning intent. The explicitly linked repeat created one additional checkout. Two tabs sharing storage posted twice under one ID and left one checkout and one order. |
| Delayed maker and controlled API restart | HTTP 202 `processing` arrived at 2,009 ms. An independent session saw Maker A admitted and Maker B pending. After the API stopped and restarted, the backstop completed the same checkout with two orders and two admission rows. |
| Retained SQL for the whole run | Seven complete checkouts and 11 orders across the fixtures. Payment attempts, monetary operations and journals were all zero. |

The count of seven checkouts belongs to the complete suite. The restart fork retained one checkout. Physical in-flight force-close, real device sign-in expiry and the full cross-device/OPS acceptance sequence remain open. [A01 expectations](expectations.md#a01--recoverable-single-purchase)

## Hosted PostgreSQL CI

PR #102 added the same A01 command after the existing overlap step in the hosted PostgreSQL 16.4/PostGIS job. Both actual jobs reached the new step and exited 0 with **14/14** checks, separately from Kareem's local runtime. The PR job checked out synthetic merge `44f74e776eb8f979f5261d6440493888fbf827a0` from head `135277ab6f58c173bd33feafe4a6c00f81644b2e` and base `9f6c5e5b9dd4a6880b9024d30660224a549ebde8`. Its tree matched the integrated push tree `50a842d24178abe20f6aefb5308024e9b09e39f6`. The two hosted results reported 202 at 2,012 and 2,013 ms and each verified one checkout, two orders and two admission rows after restart. [PR job](https://github.com/Sweets-Home/Sweets-Home/actions/runs/47096966261/job/144220398415) · [Push job](https://github.com/Sweets-Home/Sweets-Home/actions/runs/47096944175/job/144220320447)

Retained checks passed, including 468 API tests with 141 checkout tests, 118 mobile tests, 173 web tests, 213 contract tests, 101 domain tests, 32 i18n tests, 15 bootstrap tests, 40 dispatch tests, six kernel tests and 15 foundation tests. Audit reported zero vulnerabilities. Typechecks, the web build and overlap passed. The appended helper regressions reported 57 tests with zero skips. The strict QA helper typecheck passed for six files. These hosted jobs ran backend recovery and the existing web checks. The W6 browser proof below came from Kareem's local run. [CI handoff](../handoffs/Q3-A01-CI.md) · [Independent CI review](https://github.com/Sweets-Home/Sweets-Home/pull/102#pullrequestreview-6169031663) · [Scoped human approval](https://github.com/Sweets-Home/Sweets-Home/pull/102#pullrequestreview-6168925325)

## W6 · Existing browser journeys

The unchanged `npm run e2e -w @sah/web` invoked `node --import tsx e2e/journeys.mts` and exited 0 with **3/3** journeys on `sah_test_b6704c1743a4`. The W6 report `f8a783cc-8c17-45e4-a0dc-41622505d73a` was recorded at `2026-12-03T11:34:08.333Z`. A separate W6 app build label was not captured in the reviewed artifacts. Amounts are USD cents.

| Journey | Observed result |
| --- | --- |
| EN/AR pickup and earnings | The same server order appeared in both locales. A fake capture of 2,120 and payable of 1,680 were observed. Axe found zero serious violations in the exercised views. |
| Two-maker checkout | Maker A's Date maamoul captured 1,908. Maker B declined with zero payment attempts for B. |
| Maker cancellation | The maker canceled through the UI and a single full refund of 1,590 settled. |

Retained SQL for W6 showed three `capture` journals, one `refund_settled` journal and one `maker_cancel_reversal` journal. The 1,908 two-maker capture belongs to the Date maamoul journey. The 3,710 Brownie/Ghorayeba estimate belongs to the separate A07 probe below. [W6 handoff](../handoffs/W6.md)

## A07 · Targeted browser probe

Kareem's targeted browser/API probe `target-probe-recovery-browser.mts` exited 0 on `sah_test_951af612b082`. The recorded build was `w6-c209b96b-bdc0-4995-a892-e252c7f266f3` with a fixed clock of `2026-12-07T15:00:06.812Z` (10:00:06.812 in Maryland, America/New_York). The exact launcher command was not captured in the reviewed artifacts.

| Observed check | Result |
| --- | --- |
| Pickup changes before the first review | Browser reload restored the same Brownie/Ghorayeba basket. The authenticated A07 helper changed A's pickup from Perry Hall, MD to Nottingham, MD after the item was added. First review showed both localities for A. B stayed in Nottingham with the same terms digest. Maker estimates were 2,120 and 1,590, and the basket summary displayed a combined estimate of 3,710. |
| Review before assent | Zero checkout POSTs and zero checkout, order, payment or journal rows before assent. |
| Both makers change locality after the preview | One browser checkout POST returned HTTP 409. The retained database showed one complete intent with two rejected portions and zero seller orders, payment attempts or journals. Buyer Two received HTTP 404 for the original intent. |
| Return to basket and recover | **Continue browsing** reopened the same editable basket. Deliberate **Recover earlier request** reopened the original intent. IndexedDB retained the original receipt with no pending attempt. Removing A left only B, and zero additional checkout POSTs were sent. |

This records the web observations for F-A07-02 first review and F-A07-03 navigation after rejection. The physical pickup review remains open. [A07 expectations](expectations.md#a07--two-maker-checkout-and-fresh-consent)

## Follow-up · Fresh browser history and consent

Lina independently ran two fresh Chromium 158.0.8127.0 probes on integrated `44216a7f58bc8fbfe81a773ccdf01f521c2c1ee3` with owned synthetic databases and fake payments. She verified 277 runtime, QA and policy files before and after. SHA-256 of `source.after.tsv` is `505774d472494952ce0151dfc84f80248cc3ac343e61488123c94a7594d788bf`. Both fixtures began at `2026-12-07T15:00:00.000Z` (10:00 in Maryland, America/New_York). Lina attested that each run used `bash run-owned.sh` from its separate owned scratch directory. The launchers invoked `node --import tsx apps/web/e2e/lina-remainder.mts A07` and `node --import tsx apps/web/e2e/lina-remainder-r2.mts A01` in clean environments. Both probe processes exited 0. The logs independently record the build, database, browser and results.

### A01 · Still-processing history and maker-name hold

On `sah_test_bc15d5693e1f`, build `lina-a01-0ec536a9-f7f5-40dc-abea-a07b73e5106a`, PostgreSQL confirmed Maker B's admission waiting on the held stock row. The original POST returned 202 in 2,121 ms. A fresh Buyer One profile began with empty local storage, session storage and IndexedDB. My orders and the receipt detail each returned 200 for the same intent with zero additional POSTs. Maker A was submitted. Maker B was **Still being placed** and **Not charged**. Buyer Two received 404 for that same intent.

**P1 hold.** Both Buyer One history views displayed Maker B's internal UUID instead of **Maker B Bakery (sandbox)**, the name that the public catalog returned for the same maker. Recovery found the correct intent. The maker-name presentation failed on that revision and required a new retest.

After the inline attempt timed out, Lina released the stock lock, advanced the injected clock by 30 seconds and drained one worker job. The original receipt completed with one total checkout POST, two held orders and two one-unit holds, one of each per maker. Fake charges, payment attempts and journals remained zero.

### A07 · Stale preview and genuine card change

On `sah_test_e1532278168a`, build `lina-a07-51855e3d-9086-4541-853e-40eff97f6022`, the browser received the delayed, unmodified two-maker preview after removing B advanced the durable cart from version 3 to 4. It discarded the stale response. No checkout POST or checkout row appeared. Actual test-card setup issued distinct references via the fake provider. Switching cards cleared the open review without a POST.

Fresh assent sent only A's current reviewed offer and the new card, bound to cart version 4. The one POST returned 201. The on-wire card matched the stored card, and the offer and digest matched the consumed offer. Retained rows showed one checkout, one seller order and one hold, with zero charges, payment attempts or journals. In additional fresh contexts, real card changes cleared the duplicate warning and the lookup-outage prompt without another POST. At that checkpoint the change-specific prompt and simultaneous fresh-profile tabs still required browser QA. The device consent matrix remains open.

### Probe exit and cleanup

The first A01 browser attempt stopped at a locator that did not account for Unicode currency formatting. The corrected probe exited 0. Its outer shell returned 1 on an immediate PID check after PostgreSQL reported shutdown. A separate ownership and shutdown check confirmed that the postmaster had stopped. Browser, API and Next.js processes were closed and all three fixture databases were retained. Lina cleanly surrendered after confirming cleanup at state commit `7cc2390895865f7fa06245b0f5f17424dcbfb656`. Evidence used here is limited to the scoped observations from her `A01.log`, `A07.log`, `source.after.tsv` and `postmaster-stop-confirmation.log`. [QA closeout](https://github.com/Sweets-Home/Sweets-Home/commit/7cc2390895865f7fa06245b0f5f17424dcbfb656)

### A01 · PR #103 live retest held

Lina retested proposed head `70a5f7b68ea5f3bff6671a902c54a6e182ee233b` against base `44216a7f58bc8fbfe81a773ccdf01f521c2c1ee3` on a fresh Chromium 158.0.8127.0 profile and owned PostgreSQL 16. The run database was `sah_test_a4fc13c6bddb`, with build `lina-a01-c4d9fd95-9939-4dba-b3d0-3ea9747c4f32` and fixture clock `2026-12-07T15:00:00.000Z`. She verified 532 tracked blobs before and after. The manifest SHA-256 is `6bb457d42e5034c83fad1c328a43014ca43b5906e48bb1d6ae42db1b32b60dd3` and the confirmed run's `A01.log` SHA-256 is `2551310879fcbbc09277a5cb35ddda3c93a4f14b0b31af4f391a44c9c4e82bec`.

The stock-lock run returned 202 in 2,202 ms. While processing, both history views showed B's public name and receipt detail still showed A's internal UUID. When the original request completed, My orders showed both public names and receipt detail showed both internal UUIDs. The fixture retained one checkout POST, one claim, two held orders and two holds, with zero charges. Buyer Two again received 404. Injected public discovery 401, 403 and network faults left the private history and detail responses at 200 and the buyer signed in. All four synthetic databases were retained and both owned clusters shut down. [Independent hold](https://github.com/Sweets-Home/Sweets-Home/pull/103#pullrequestreview-6170038338)

The P1 issue remained open on this revision. Both hosted CI runs passed for the reviewed pair. Independent QA held the proposed revision because detail still regressed from the public name to an internal ID during the transition to completion. The A07 change-specific prompt and fresh-profile tabs were still unverified. The change-prompt harness stopped before its maker update because it expected an allergen field on the stored cart line. [Branch CI](https://github.com/Sweets-Home/Sweets-Home/actions/runs/47106395721) · [PR CI](https://github.com/Sweets-Home/Sweets-Home/actions/runs/47106419068)

A revised correction was submitted at head `8f9b167c44ef097d5102f98cd3d89d386eea8dda` against the same base. That exact head subsequently passed independent review and the live transition retest recorded above. [PR #103](https://github.com/Sweets-Home/Sweets-Home/pull/103)

## Source integrations

| PR | Reviewed head / base | Outcome |
| --- | --- | --- |
| [#99 · Saved versus current pickup](https://github.com/Sweets-Home/Sweets-Home/pull/99#pullrequestreview-6168248051) | `9beaeeecd7103c9f99494c9d0644287323148a2b` / `5c16db5e47137e0544f29ef017d65626e2fb6f93` | Merged `fb3460a6b085c60ac83f2092d80fdbc24fe3502a` after independent QA. |
| [#100 · CTO19 evidence and transport boundary](https://github.com/Sweets-Home/Sweets-Home/pull/100#pullrequestreview-6168561625) | `0e4042ab6f888015de0f3c86d975cce901d39b30` / `fb3460a6b085c60ac83f2092d80fdbc24fe3502a` | Merged `e08c4beaa46c6de418b35d2a2a0a35bb8fa64dcf` after independent QA. |
| [#101 · Private loopback helpers](https://github.com/Sweets-Home/Sweets-Home/pull/101#pullrequestreview-6168702685) | `520707211ad1edf5847b9584a8a771a3cf015377` / `e08c4beaa46c6de418b35d2a2a0a35bb8fa64dcf` | Merged `9f6c5e5b9dd4a6880b9024d30660224a549ebde8` after independent QA and [scoped human approval](https://github.com/Sweets-Home/Sweets-Home/pull/101#pullrequestreview-6168627244). |
| [#102 · Hosted rehearsal step](https://github.com/Sweets-Home/Sweets-Home/pull/102#pullrequestreview-6169031663) | `135277ab6f58c173bd33feafe4a6c00f81644b2e` / `9f6c5e5b9dd4a6880b9024d30660224a549ebde8` | Merged `44216a7f58bc8fbfe81a773ccdf01f521c2c1ee3` after independent QA, hosted CI and scoped human approval. |
| [#103 · Web receipt maker names](https://github.com/Sweets-Home/Sweets-Home/pull/103#pullrequestreview-6170378478) | `8f9b167c44ef097d5102f98cd3d89d386eea8dda` / `44216a7f58bc8fbfe81a773ccdf01f521c2c1ee3` | Merged `721f2d8dd847928dffc08996525a40e5d6c4788d` after independent real browser QA and both exact-pair hosted jobs. |

The former owner ref for draft PR #98 remains denied and the draft is preserved. The independent runtime used the integrated private helper revision. [Preserved draft](https://github.com/Sweets-Home/Sweets-Home/pull/98)

## Remaining acceptance gates

- A01 still needs controlled in-flight mobile force-close, device sign-in expiry, physical phone/web claim and repeat flows, and the unobserved OPS and pending-maker forks. The contributor's force-close timing remains **Partial**. [A01 case](evidence/A01.md)
- A07 still needs the M2-FIX2 integrated mobile retest, physical pickup/review comparison and the outstanding device, material-change and revision consent forks. The EN/AR browser journey and axe observations leave manual Arabic web wording, named bilingual approval, TalkBack on the newer controls, and iOS/VoiceOver open. [A07 case](evidence/A07.md) · [Device checklist](../../qa/p1-device-checklist.md)
- Authentic Stripe TEST evidence under F5/W7/M4 and the founder's day-30 rehearsal remain pending. These runs use the fake provider. Full case and milestone sign-off remain with independent QA and the named owners of the manual gates. [Roadmap acceptance register](../../superpowers/plans/2026-11-19-00-roadmap.md#acceptance-register-a01a12-the-definition-of-done)

The local source record uses allowlisted observations from `a01.owned.log`, `w6.log`, the W6 `results.json`, `owned-db-checks.log`, `target-recovery-browser.log`, `target-recovery-browser-db-checks.log` and `server-recovery-browser-stop.log`. These report and log names identify Kareem's original records. Credentials, session values, pickup codes and raw database rows are omitted.
