# M2-PERSIST — durable mobile checkout recovery

## Done

- Adds Expo58's bundled compatible AsyncStorage2.2.0 dependency and the root lock entries for that package and its two transitive packages. Every previous lock record is unchanged except the mobile workspace dependency entry; no package is removed.
- BasketProvider now uses the shared transactional AsyncStorage adapter by default. Independent adapter instances and app reloads read the same persisted cart, pending identity and stored result. The shared process-wide mutex is retained; no custom checkout protocol or payment retry is introduced.
- Partitions persisted records by fixture versus normalized real backend origin; the shared store then isolates buyer and market. Changing backend identity also fences late provider updates. No bearer/session token is saved; users sign in again before account-specific recovery.
- A pending request is committed before the network POST. Lost replies recover the original purchase by lookup through the existing controller. Storage errors and corrupted records fail closed rather than silently creating an empty replacement or a new purchase.
- Preserves Ahmed Salah's stable remember/rememberReceipt correction and all seven R3/R4 cases, now integrated on current main ac3f46ad through PR73. The persistence source was refreshed onto that exact base; it does not replace his work or duplicate his callback change.

## Tests run (commands and results)

- Test-first persistence suite failed for the missing mobile storage module before implementation. The new guarded recovered-receipt effect test then failed with3effectruns instead of1 before carrying the stable callback correction; it passes after it, without an unbounded/OOM test.
- `npm test -w @sah/mobile -- __tests__/persistence.test.tsx`: seven pass. Checks fresh-store cart restoration; actual default BasketProvider wiring; stable hydration effects; a genuinely committed fixture-backend reply lost after POST then recovered through a new store/controller without another POST; zero sends on failed persistence; backend/buyer/market isolation; corrupted-state refusal without overwrite. Persisted records exclude the auth token.
- `npm test -w @sah/mobile`: all81tests across13suites pass on current main's74plus these7, including all seven integrated PR73 cases.
- Mobile typecheck, staged diff check and `npm audit --audit-level=moderate` pass (audit0). Independent exact-pair review and full hosted CI remain required.
- Lock-record comparison proves only apps/mobile changed among existing records, no removals, and exactly AsyncStorage/is-plain-obj/merge-options were added.

## Contract

No API or shared contract change. Uses existing `asyncStorageCheckoutStore`, cart and checkout controller. Native storage is the platform persistence boundary; Jest uses the package's official mock to simulate fresh store/controller lifetimes. The backend lost-reply test uses the actual in-app fixture server through the shared HTTP client, not fabricated checkout receipts.

## Requests to other lanes

- Atlas/CX-1: record the explicit scoped root-lock delegation in the affected lane files before merging, or integrate the reviewed mobile dependency as the shared-file owner. The live reservation includes the root lock, but a reservation alone does not satisfy AGENTS rule 3's lane-file condition. This is an integration hold, not a claim of completed delegation.
- Atlas: integrate after independent exact-head/base QA and full current CI. The exact refreshed main ac3f46ad already includes PR73; preserve its callback fix and all seven R3/R4 tests. A later changed main requires refreshed acceptance.
- Founder/device QA: verify force-close/reopen while placing on the physical Android build, sign back in as the same persona and confirm the single request. Repeat with storage unavailable, TalkBack and iOS/VoiceOver as available. Unit simulation is not physical-device evidence.

## Known gaps

Shared-lock lane recording is still pending with Atlas/CX-1. No native phone kill/restart, iOS/VoiceOver, new-screen TalkBack, approved Arabic, Stripe or A01–A12 acceptance is claimed. Session restoration remains intentionally in-memory; the same buyer signs in again before loading protected history. Production and real payments remain disabled.

## Next ticket can start (yes or no, and why)

Independent persistence review can start. Formal integrated A01/device rehearsal follows accepted source integration. Live Stripe work remains founder-owned and blocked on actual F5 proof.
