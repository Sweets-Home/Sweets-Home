# O1C — Logical basket contents digest

## Done

- Added `basketContentsDigest` to `@sah/domain` for the bounded [Plan 01 Task 8 R4-A6](../../superpowers/plans/2026-11-19-01-server-core-ready-pickup.md#task-8-checkout-preview-durable-buyer-intents-five-minute-buffer-and-free-cancellation-t06-a01-a07-a09) prerequisite recorded by Atlas. Two offers for the same maker, stable listing and quantity yield the same logical digest after a price or allergen republication.
- The helper sums quantity per exact `(makerId, listingId)` pair, sorts by maker ID then listing ID in UTF-16 code-unit order, and hashes the UTF-8 JSON of the `[makerId, listingId, quantity]` tuples. The result is 64 lowercase SHA-256 hex characters. JSON preserves boundaries between delimiter-bearing identifiers. The input can be read-only and the helper leaves it intact.
- IDs must be nonempty strings. Each quantity must be a positive safe integer and each pair's total must remain a safe integer. The helper throws `RangeError` for these validation failures. Like `basketDigest`, a basket with no lines hashes the canonical `[]`. Checkout validates that a purchase contains eligible lines.
- The legacy version-based `basketDigest` and `basketFingerprint` implementations and their tests are byte-identical to the base. The new helper uses the existing `@noble/hashes` dependency, comparison and UTF-8 fallback. The existing package entry point exports the new function and input type.

## Tests run (commands and results)

Node 24.22.3, npm 11.19.1 and the existing locked dependencies.

```text
$ npm ci --offline --no-audit
added 189 packages
[exit 0]
$ npm test -w @sah/domain -- --maxWorkers=1 --reporter=dot test/contents-digest.test.ts
Test Files  1 failed (1)
     Tests  25 failed (25)
[exit 1 before implementation, basketContentsDigest was not exported]
$ npm test -w @sah/domain -- --maxWorkers=1 --reporter=dot
Test Files  7 passed (7)
     Tests  85 passed (85)
[exit 0, 60 retained and 25 new]
$ npm test -w @sah/domain -- --maxWorkers=1 --reporter=dot --exclude test/contents-digest.test.ts
Test Files  6 passed (6)
     Tests  60 passed (60)
[exit 0]
$ npm run typecheck
[exit 0, API, web, contracts, domain and i18n]
$ git diff --check
[exit 0]
```

The new tests cover seller and line reordering, repeated seller groups, split quantities, the price/allergen republication, maker/listing/quantity changes, malformed IDs, empty input, invalid quantities, per-pair overflow and Unicode with and without `TextEncoder`. The fixed UTF-8 vector was independently calculated with Python `json.dumps` and `hashlib.sha256`.

The browser-target smoke test used the locked `esbuild` build and the public package entry point. Both VM contexts matched the fixed vector without a global `crypto`.

```sh
node --input-type=module <<'NODE'
import assert from 'node:assert/strict';
import { runInNewContext } from 'node:vm';
import { build } from 'esbuild';

const bundle = await build({
  entryPoints: ['packages/domain/src/index.ts'],
  bundle: true,
  platform: 'browser',
  format: 'iife',
  globalName: 'domain',
  write: false,
});
const basket = [
  { makerId: 'مطبخ', lines: [{ listingId: 'طبق-🍩', quantity: 3 }] },
  { makerId: 'maker-a', lines: [{ listingId: 'é:|/%"', quantity: 5 }] },
  { makerId: 'Maker-Z', lines: [
    { listingId: 'sku2', quantity: 2 }, { listingId: 'sku10', quantity: 1 },
  ] },
];
const expected = 'ad2ff028389e8677a441c8f6467093d70cfc5f155ff9f8cc2ef79f5393f6a868';
const program = bundle.outputFiles[0].text + '\ndomain.basketContentsDigest(basket);';
assert.equal(runInNewContext(program, { basket, TextEncoder }), expected);
assert.equal(runInNewContext(program, { basket }), expected);
console.log('Browser-target bundle matched the fixed UTF-8 vector with and without TextEncoder in VM contexts without crypto.');
NODE
```

## Contract (endpoints, sample requests and responses, or none)

Domain-only export. Checkout owns purchase identity, authorization and consent.

```ts
export declare function basketContentsDigest(sellers: readonly BasketContentsSeller[]): string;

export interface BasketContentsSeller {
  readonly makerId: string;
  readonly lines: readonly { readonly listingId: string; readonly quantity: number }[];
}
```

## Requests to other lanes

- **O4 / CX-2** should derive the stable listing inputs from owned immutable offers. Scope serialization to the authenticated buyer and market and retain `basketDigest` for recent lookup and version-sensitive comparison. Checkout chooses the claim family from server-verified inputs and evaluates material terms separately.
- **W8 / CX-4** should derive the expected logical digest from offers the buyer actually reviewed. Keep the version-sensitive and consent checks specified for the checkout flow.
- **Atlas and independent QA** should publish and review the three authorized source paths against current `main`, then verify required CI on the actual GitHub revision. The local source snapshot corresponds to actual main `8bae9631f26a8fe8975eddaa270b0a529e15b82f`.

## Known gaps

The browser-target test ran in an isolated VM. Device behavior, real checkout serialization, typed conflict responses and integrated acceptance remain covered by downstream O4/W8 work. Exact GitHub revision CI and independent QA are pending. A01–A12 remain Pending. The tests used synthetic inputs and did not touch a database, provider or production system.

## Next ticket can start (yes or no, and why)

**No for O4 yet.** O4 requires accepted O1C and O3 integration, satisfactory required checks and its own admission.
