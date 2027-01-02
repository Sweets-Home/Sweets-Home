# P06-17B · Mobile subscription review

**Distribution blocked.** [Plan 06 D7 and task 17](../../../superpowers/plans/2026-12-26-06-subscriptions-and-growth.md#p06-17--mobile-maker-experience-and-store-review-matrix) put initial management and payment on the web. This evidence grants no mobile permissions. Food ordering and checkout remain separate.

| Evidence date (New York) | Prepared by | Human reviewer | Human review date | Plan 07 sign-off |
| --- | --- | --- | --- | --- |
| 2027-01-01 | Noor (AI) | Pending | Pending | Pending |

## Scope

All rows use the [Expo configuration](../../../../apps/mobile/app.json) and [sandbox seed](../../../../apps/api/src/sandbox/seed.ts) at `9f8e9ed9b69c27985549ca86e86949ead64e258e`. US and GB identify intended markets for review only. Maryland is active in the sandbox and London is preparing. Market, locale and currency do not establish a user's storefront. The build, actual distribution channel and applicable programs remain unverified.

| Case | Sandbox market | Expo version | Target channel | Storefront | Program | Enrollment | Policy |
| --- | --- | --- | --- | --- | --- | --- | --- |
| iOS US | US-MD-PILOT | 0.0.0 | App Store | Unverified | Unverified | Unverified | [Apple][apple] |
| iOS GB | GB-LDN-SANDBOX | 0.0.0 | App Store | Unverified | Unverified | Unverified | [Apple][apple] |
| Android US | US-MD-PILOT | 0.0.0 | Google Play | Unverified | Unverified | Unverified | [Google][play] |
| Android GB | GB-LDN-SANDBOX | 0.0.0 | Google Play | Unverified | Unverified | Unverified | [Google][play] |

Noor checked these public references on the evidence date. Human reviewers still need to assess each flow and storefront.

- [Apple App Review Guidelines][apple] §§3.1.1, 3.1.1(a), 3.1.2 and 3.1.3 cover purchases, external links, subscriptions and other methods. Check StoreKit entitlements separately from §3.1.3(e) for physical goods.
- [Google Play Payments][play] §§2–4, 6, 8 and 9 cover billing, physical goods, prompts, pricing and programs for alternative billing and external links. Also check [Subscriptions](https://support.google.com/googleplay/android-developer/answer/9900533?hl=en) for offers and cancellation.

[apple]: https://developer.apple.com/app-store/review/guidelines/
[play]: https://support.google.com/googleplay/android-developer/answer/9858738?hl=en

## Action matrix

**Blocked** means hide the action and reject entry through navigation, notifications and deep links. This includes promotional comparisons, embedded checkout, one-time consent and recurring consent. The final column covers unknown regions, mismatched storefronts, unverified builds and unsupported channels. Unlisted subscription actions are blocked too.

| Subscription action | iOS US | iOS GB | Android US | Android GB | All others |
| --- | --- | --- | --- | --- | --- |
| Show status | Blocked | Blocked | Blocked | Blocked | Blocked |
| Show earned benefits | Blocked | Blocked | Blocked | Blocked | Blocked |
| Show prices | Blocked | Blocked | Blocked | Blocked | Blocked |
| Show terms | Blocked | Blocked | Blocked | Blocked | Blocked |
| Show invoice or statement | Blocked | Blocked | Blocked | Blocked | Blocked |
| Enroll | Blocked | Blocked | Blocked | Blocked | Blocked |
| Manage renewal | Blocked | Blocked | Blocked | Blocked | Blocked |
| Reactivate | Blocked | Blocked | Blocked | Blocked | Blocked |
| Prompt to visit web | Blocked | Blocked | Blocked | Blocked | Blocked |
| Open an external link | Blocked | Blocked | Blocked | Blocked | Blocked |
| Take payment | Blocked | Blocked | Blocked | Blocked | Blocked |
| Change funding | Blocked | Blocked | Blocked | Blocked | Blocked |
| Collect earnings consent | Blocked | Blocked | Blocked | Blocked | Blocked |
| Deduct earnings | Blocked | Blocked | Blocked | Blocked | Blocked |

## Plan 07 before distribution

1. Record the signed build, version, channel and confirmed storefront per case. Verify program eligibility, enrollment and any entitlement against dated evidence.
2. Have named legal and distribution reviewers check the then-current terms for each action, including consent and cancellation. Record the policy sections, review date, decision and rationale per case. Obtain separate Finance review for deductions.
3. Verify the exact candidate on installed devices in English and Arabic, including navigation, notification and link entry, accessibility, account changes and unaffected food checkout. Attach Android and iOS results separately. Obtain dated Plan 07 sign-off before distribution. Keep unresolved actions blocked and repeat review when scope or terms change.
