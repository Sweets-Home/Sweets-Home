# Contracts changelog

## 0.0.0 · 2026-11-30

- Published typed response schemas and the shared HTTP client for sign-in, discovery, listings, customer orders, maker queue and statements, and staff operations. Client writes include an idempotency key.
- Published the checkout preview, result and history shapes for the web basket and mobile customer journey. Purchase IDs bind the buyer, market, cart ID, version and generation. A revision also binds the parent intent, maker and accepted offer digest.
- Checkout submits include the canonical `basketDigest`. Recent-intent lookup uses `?digest=` and returns views with `basketDigest`. Prepublication examples using `draftId`, a string-only revision, `basketFingerprint` or `?fingerprint=` need the amended contract.
- Checkout result fixtures include a mixed result with maker B's updated allergen, a processing receipt with a known rejection, a cross-device conflict, and an admitted maker's charge alongside another maker's recovery. The recovery fixture also supplies fresh terms after an offer expires.
- Web and mobile result screens use the active receipt's `lookup`, preserve `claimedBy`, and display each admitted maker's `chargedMinor`. A `needs_attention` portion has zero charge. A deliberate repeat creates a new generation and sends `repeatOf` when linked to an earlier purchase.

- Checkout recovery validates and binds conflict details before caching them. Malformed responses preserve the original error for the caller and leave the draft retryable. Saved attempts snapshot revision terms and offer references so a resend uses the same request body and key.
- Receipt polling checks `checkoutReceipt(lookup, clientIntentId)` against the expected intent route before fetching. Terminal recovery requires an identified maker and no pending makers. Recovery fixtures preserve the registration rejection through attention and the fresh-offer response.

- Bind checkout results, rejections and follow-up receipts to the purchase and its observable material. A same-intent recovery lookup that confirms another basket or card records an `intent_body_changed` conflict for customer result screens.
- Keep an admitted maker's order and charge visible when a separate offer for that maker was rejected during registration. A later revision can still select a fresh offer for its own maker.

- After a lost checkout reply, the basket's recovery flow can poll the original intent when the first processing lookup omits its polling path. Explicit invalid paths still fail before a request is sent.
