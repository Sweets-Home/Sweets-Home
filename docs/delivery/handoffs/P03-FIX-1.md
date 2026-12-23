# P03-FIX-1 · Plan 03 fixes before launch

Lane CX-2. Built by a Claude session at Ahmed Salah's direction, on branch `cx2/P03-FIX-1-launch-fixes` from `origin/main` `b095fd00`, with `main` `7fd82112` merged in (P03-06 and Plan 05 work up to P05-19; no conflicts). Reservation `kareem-p03-fix-1-mxzfh4c7`. The author does not accept this work; it needs independent review.

**Label `needs-human-signoff`** (rule 6), for Abdulrahman Ibrahim. Migration 035 rewrites stored data, and it cannot be undone.

## Done

### 1. Old inquiry receipts (`035_inquiry_receipts.sql`, `orders/inquiries.ts`)

- Every `inquiry.create` receipt that is not already in today's form is cut down to `{"inquiryId": …}`, and its digest becomes the word `retired`. The allergy notes and the digest that could be used to test guesses are then gone from `commands`.
- One `UPDATE`. It names no note, prints nothing and copies nothing. Running it again changes nothing, and it does nothing on an empty database. `commands` has no triggers, so none was turned off or weakened.
- **A retry of such an old request is refused** with 409 `idempotency_key_reused`. No request can produce the digest `retired`. It never opens a second inquiry by itself and shows nothing of the first. The inquiry itself is untouched and both people still read it as usual.
- This covers all old receipts, including those without an allergy note, because their other text can mention one too.
- A damaged receipt with no inquiry id is cleaned as well, and is refused in the same way.
- The code that recognised the old form is removed from `inquiries.ts`.

### 2. A log of every maker read of a shared allergy preference (`catalog/allergy-sharing.ts`)

- Each successful read, by inquiry or by order, adds one row to `audit_events`: action `allergy_share.read`, the maker's person id, the share id, the preference version, the market and the time. Never the content.
- The row is written in the same transaction as the read. If it cannot be written, the answer is an error and the maker sees nothing.
- Refused reads add no row, because nothing was read. No new table was needed.
- **The log covers shared lists only.** A maker who reads an allergy note typed into an inquiry, or the copy in a quote, is not logged. Ahmed Salah decided on 2026-12-23 not to log those (passed on by the coordinator; awaiting Abdulrahman Ibrahim's confirmation).

### 3. The customer's share list (`catalog/allergy-sharing.ts`)

- Each conversation is read once, however many shares it has, and the time also grows in step with the number of conversations. Times are under Tests run.
- Shares a maker can still read come first, and **all of them are listed**. Ended ones follow, newest first, while the list is under 100. "Can still read" uses the real end of access, so a share that was never revoked but has run out does not count as live.
- Fields and end dates are identical. The rule for when access ends is still written once, and the maker's read uses it too.

### 4. The quote list (`orders/quotes.ts`)

- `GET /inquiries/:id/quotes` keeps its shape. Only the current version has its `lines`; older versions have `lines: null` and keep every other field, so totals and wording can still be compared.
- `null`, not an empty list, so no screen can show an older quote as having no allergens.
- New: `GET /inquiries/:id/quotes/:quoteId` returns one version in full, to the same two people.
- `changes` still says when the lines moved. The database now sends the API one version's lines, not twenty.

### 5. Allergen names (`catalog/allergy-sharing.ts`, `catalog/routes.ts`, `orders/quotes.ts`)

- Names on listings, variants and a customer's saved preferences are stored in composed letters (NFC) with single plain spaces.
- A name with nothing visible in it is refused. So is one with a NUL character, which used to be a server error.
- Disclosures now merge names that look the same, including names stored before this change. Quotes already did; both now use one function.
- Quote descriptions with nothing visible were already refused; that is tested again here.
- The 40-character limit applies to the stored spelling, which can be longer than what was typed. Whatever is stored is accepted when it is sent back. A name too long in its stored spelling is refused, never cut.
- No name is dropped or shortened. Digests of stored quotes and disclosures are computed from the stored text and do not change.
- `messages.ts` was in the ticket's paths but needed no change.

### 6. Compared with P03-06 (order changes), after merging it

P03-06 does not use the shared rules of point 5. `orders/amendments.ts` has private copies of `VISIBLE`, `plainName` and `combined`, and its own `foodName` check. That file is outside this ticket, so it was not edited.

- **Merging and the stored spelling agree.** The two `combined` functions gave the same answer on 200,000 random pairs of lists (accents, odd spaces, letter case, Hebrew and Arabic marks, hidden characters).
- **The check on what a maker types differs.** P03-06 has the same check as quotes, and is stricter than listings in most cases:

| Typed name | Listings, variants, preferences | P03-06 and quotes |
|---|---|---|
| Longest name | 40 characters | 80 characters |
| The limit is measured on | the cleaned, stored spelling | the typed text, before cleaning |
| Tab, new line or line separator between words | becomes one space | refused (422) |
| Hidden or direction character inside visible text | accepted | refused (422) |
| Letter case | kept | lower case |
| Contact details in a name | not screened | refused (422) |

- **What follows from the second row:** some Hebrew-style presentation letters get longer when cleaned, so P03-06 and quotes can store a name of more than 80 characters (80 typed became 240), and would refuse that same name if it were sent back. A name typed with many spaces or separate accents can be refused although its clean spelling fits. No warning is lost either way.
- **Nothing in P03-06 relies on what this ticket changed.** It reads the quote's wording from `quote_versions` itself, not from the quote list; its receipts are its own, not `inquiry.create`; and its tests accept a quote by the id returned when it was sent. The merged Plan 05 work, web and mobile use neither the quote list nor inquiry receipts.

## Tests run

Local PostgreSQL 16 with PostGIS on this PC, one file at a time, synthetic data, `@sah/*` linked to this branch's own packages. The full API suite was not run; CI runs it.

**After merging `main`.** The files below ran on merge `00582d2e` (`main` `0051573f`), except `launch-fixes` and the last typecheck, which ran on merge `33a7a798` (`main` `7fd82112`). `apps/api`, `packages` and the lock file are identical in the two merges; the second brought web and mobile changes only.

| File | Result | Time | Free memory before |
|---|---|---|---|
| `plan03/launch-fixes.test.ts`, first run (`00582d2e`) | **1 failed**, 14 passed | 1,716 s | 765 MB |
| `plan03/launch-fixes.test.ts`, second run (`33a7a798`) | 15 passed | 50 s | 1,155 MB |
| `plan03/quotes.test.ts` | 51 passed | 25 s | 1,044 MB |
| `plan03/amendments.test.ts` (P03-06) | 88 passed | 56 s | 1,120 MB |
| `plan03/upgrade.test.ts` | 23 passed | 61 s | 1,040 MB |
| `contracts.test.ts` | 15 passed | 67 s | 1,261 MB |
| `npm run typecheck` (repository root), on both merges | exit 0 | | |

The first `launch-fixes` failure was the migration test, "Test timed out in 180000ms" after 1,659 s. The Windows event log shows the PC asleep from 09:19:06 to 09:46:37 (27.5 minutes), during that test. No check failed, and the same API code passed in the second run.

**After the first review** (Lina and Nabil, both ACCEPT at `92856554`, with small points). Runs at commit `8f6e07fc`, the last one that changes code:

| File | Result | Time | Free memory before |
|---|---|---|---|
| `plan03/launch-fixes.test.ts` | 15 passed | 199 s | 810 MB |
| `plan03/discovery.test.ts` | 43 passed | 412 s | 825 MB |
| `catalog.test.ts` | 24 passed | 186 s | 904 MB |
| `plan03/upgrade.test.ts` | 23 passed | 200 s | 771 MB |
| `npm run typecheck` (repository root, all workspaces) | exit 0 | | |

`quotes`, `messages` and `contracts` were not run again: `quotes.ts`, `messages.ts` and the response shapes did not change.

- **Red first:** `2 failed | 13 passed (15)`. The share list failed with `expected 6526 to be less than 440` (milliseconds), and a stored name sent back failed with `expected 422 to be 200`. The tests for a share ending at this exact instant and for an odd receipt that already names its inquiry passed at once, because the code already followed those rules; each was then seen failing under a deliberate fault.
- **Deliberate faults:** 16 more, one at a time, each reverted, all caught. Odd receipt (2), share list (10: the exact instant, order, limit, meaning of live, silences, other customers, shares on orders), names (4: limit before cleaning, name cut, invisible name, stored as typed).

Share list, best of three for the first two rows, same synthetic data:

| Case | P03-05 | `92856554` | Now |
|---|---|---|---|
| 300 conversations, one share each | 12 ms | 77 ms | 21 ms |
| 3,000 conversations, one share each | 82 ms | 6,526 ms | 141 ms |
| One conversation of 20,000 messages, 26 shares | 835 ms | 57 ms | 50 ms |

The P03-05 figures are for its query without the limit of 100, and vary with load and with the plan PostgreSQL picks (the last row took 5,495 ms in an earlier run). The other two columns are from runs of the test file before and after the fix.

**The first version.** Final runs at commit `4c92a73f`, one file at a time, from `apps/api` with `npx vitest run test/<file>`:

| File | Result | Time | Free memory before |
|---|---|---|---|
| `plan03/launch-fixes.test.ts` | 12 passed | 114 s | 1,553 MB |
| `plan03/quotes.test.ts` | 51 passed | 47 s | 1,603 MB |
| `plan03/messages.test.ts` | 1,008 passed | 328 s | 1,601 MB |
| `plan03/discovery.test.ts` | 43 passed | 364 s | 1,106 MB |
| `plan03/upgrade.test.ts` | 23 passed | 187 s | 833 MB |
| `contracts.test.ts`, first run | **1 failed**, 14 passed | 189 s | 763 MB |
| `contracts.test.ts`, second run, same code | 15 passed | 156 s | 723 MB |
| `catalog.test.ts` (extra, because its routes changed) | 24 passed | 176 s | 1,455 MB |
| `npm run typecheck` (repository root, all workspaces) | exit 0 | | |

The first `contracts` failure was `L6: parse sandbox clock and job-drain responses`, "Test timed out in 30000ms" (30.4 s). No assertion failed. The same test took 7.5 s in the second run with no code change, so it looks like a slow moment on this PC; the exact cause was not found. CI should confirm it.

**Red first** (`launch-fixes`, before any product change): `11 failed | 1 passed (12)`. The one that passed compares end dates with the list as shipped, so it pins behaviour that must not change; a newer ended share was then added to it, so that it also checks the order.

```
AssertionError: expected [] to include '035_inquiry_receipts.sql'                                   (2 cases)
AssertionError: expected [] to deeply equal [ { …(10) }, { …(10) }, { …(10) } ]                     no read was logged
AssertionError: expected 200 to be 500                                                              read allowed with the log down
AssertionError: expected 'a6cdef9b-…' to be '183b0dc0-…'                                            a live share was hidden by the limit
AssertionError: expected 5497 to be less than 1325                                                  milliseconds
AssertionError: expected [ 20, 20, 20, 20, … ] to deeply equal [ 20, null, null, null, … ]          (quote list, 2 cases)
AssertionError: expected { …(3) } to match object { state: 'declared', …(1) }                       look-alikes listed twice
AssertionError: … "status":"draft" …: expected 201 to be 422                                        an invisible name was stored
```

**Before and after**, on the same synthetic data in the same run:

| Case | Before | After |
|---|---|---|
| Share list, 26 shares on one conversation of 20,000 messages | 5,495 ms | 133 ms |
| Quote list, 20 versions of 20 lines at their longest | 6,195,881 bytes | 359,518 bytes |

The "before" quote figure is the measured size of the list before the change (it was 6,195,881 bytes in the red run). The 7.6 MB in the review was not reproduced; text outside plain English letters takes more bytes.

**The migration test** builds a database at 034 with old, new and damaged receipts and unrelated commands, two of them shaped like an old receipt. After the upgrade only the three intended rows differ, and only in `response` and `body_digest`; every row of every other table is the same.

**Deliberate faults:** 26, one at a time, each reverted. 25 were caught at the first try. The one missed counted a silence of exactly 30 days as shorter than 30 days; the end-date test now has a share that shows the difference, and catches it.

- Migration (4): digest kept, response kept, other commands touched, today's receipts touched.
- Read log (4): not written, failure ignored, content logged, refused reads logged.
- Share list (7): live not first, limit applied to live shares, "live" meaning only "not revoked", silences of other conversations used, last silence used instead of the next, the 30-day limit, the conversation read once per share.
- Quote list (5): all lines sent, `[]` in place of `null`, a line change not named, a quote read through another inquiry, no check of who is asking.
- Names (6): no NFC, odd spaces kept, invisible names accepted, stored as typed, disclosure not merged, a warning dropped.

**Existing tests edited**, all in `quotes.test.ts`, because old receipts no longer replay:

1. "leaves no way to guess an erased note…": a plain digest used to replay. It is now refused for the right note, a wrong one and none.
2. "rebuilds a replayed inquiry…": the part that replayed a receipt in the old form is removed. The migration test covers those receipts.
3. One comment about where the lines of older versions are.

No existing check was edited for the `lines: null` change: every one that reads lines reads the current version.

## Contract

Prefix `/v1`. For CX-4:

**`GET /inquiries/:inquiryId/quotes`**: `lines` is now an array **or null**. It is an array on the version equal to `currentVersion`, also when that one has expired, and null on the others. Nothing else changed.

```
← 200 {"currentVersion":2,"serverNow":"…","quotes":[
   {"quoteId":"Q2","version":2,"state":"current","lines":[{…}],"changes":["lines"],…},
   {"quoteId":"Q1","version":1,"state":"replaced","lines":null,"changes":[],…}]}
```

**`GET /inquiries/:inquiryId/quotes/:quoteId`** (new; either party): `quote` is the same object as in the list, with its lines.

```
← 200 {"currentVersion":2,"serverNow":"…","quote":{"quoteId":"Q1","version":1,"state":"replaced","lines":[{…}],…}}
← 401 unauthenticated · 404 inquiry_not_found (anyone else) · 404 quote_not_found (no such quote on this inquiry)
```

**`GET /allergy-shares`**: same fields. Live shares come first, and there can be more than 100 when more than 100 are live.

**`POST /inquiries`**: a retry of a request answered before P03-05 gets 409 `idempotency_key_reused`.

**Listings, variants and allergy preferences**: an allergen name with nothing visible is 422 (`invalid_request`, or `invalid_allergy_preferences`). Names come back in their cleaned spelling, which can differ from what was typed.

## Requests to other lanes

- **CX-4:** the two quote shapes above. Where `lines` is null, show "open to see the lines", never "no allergens", and read that version from the new address.
- **CX-1 / whoever runs the upgrade**, in this order:
  1. Stop every API server from before P03-05 (`3ada4784`). One that is still running keeps writing receipts in the old form, with the allergy note in them.
  2. Run migration 035.
  3. Count the receipts that hold anything but the inquiry's id. It must be 0:

     ```sql
     SELECT count(*) FROM commands
     WHERE verb = 'inquiry.create' AND response <> jsonb_build_object('inquiryId', response->'inquiryId');
     ```

     If it is not, an old server is still running or ran after the migration. Stop it, run the `UPDATE` from the migration again (it is safe to repeat) and count again.
  4. After that, run `VACUUM (FULL) commands` once in a quiet moment. PostgreSQL keeps the old copy of a changed row on disk until it is vacuumed; no query can read it. Backups made before the upgrade still hold the notes until they expire.

## Known gaps

- A retry of an old request is refused even when it is honest (accepted by Ahmed Salah, 2026-12-23, awaiting Abdulrahman Ibrahim's confirmation). The customer's first inquiry still exists; if they send a new request, that is a second inquiry of their own making.
- Names already stored keep their old spelling in the listing itself. Disclosures and new quotes show the clean one.
- Look-alike letters from different alphabets are not merged. A listing name with a hidden character inside visible text (`mil<zero-width space>k`) is accepted and listed separately, so a warning can appear twice but is never lost. Quotes already refuse such names.
- A retried `PUT /allergy-preferences` first sent before this change, whose names had unusual spelling, gets 409 instead of its receipt. Nothing is lost.
- An old-form receipt without an allergy note, written after the migration by an old server, answers a retry with 422 instead of 409. It shows nothing of the inquiry. The upgrade steps above prevent it.
- A listing stored before this change, with a name of up to 40 characters that is longer in its clean spelling (some Hebrew and similar presentation letters), must have that name typed shorter when its allergens are next saved.
- A maker who reloads the page adds a log row each time. Nobody can see these rows in the product yet, and they have no retention period.

**Open, not in this ticket:**

- One shared rule for allergen names typed into listings, quotes and order changes, with the limit on the cleaned spelling (Done, point 6).
- An expired quote still blocks the maker's hours for that date (`inventory/slots.ts`).
- The duplicate-basket guard in `orders/registration.ts`.
- One later allergy-privacy ticket. Ahmed Salah decided these on 2026-12-23, awaiting Abdulrahman Ibrahim's confirmation:
  - Erasing also clears allergy notes in inquiries and quotes, once any active order and its complaint period are over.
  - A restricted maker reads allergy information only for orders still being fulfilled.
  - Only a few authorized staff see the read log, for a privacy or safety case, and it is kept 12 months (to be checked with a privacy adviser). `audit_events` refuses every delete today.
- Hidden and direction characters in listing allergen names: left for the same ticket after the review (not a founder decision).
- A key of its own for hashing health data, in place of `DEV_TOKEN_SECRET` (platform).

## Next ticket can start (yes or no, and why)

Yes, once this is independently reviewed, signed off and merged. Nothing waits on it, and it touches none of the files P03-06 owns. Another ticket that adds a migration must use 036 or later.
