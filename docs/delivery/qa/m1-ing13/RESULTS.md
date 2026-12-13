# Checkout ingredient heading · December 13, 2026

PASS for visual retest only. [Prior English](../m1-integrated13/native/terms.png) and [prior Arabic](../m1-integrated13/fresh/ar-before.png) showed a heading followed by empty space. The offer has no ingredient values. Only display that section when populated. No change to declared or possible allergen groups.

| Installed Android app | Product retains five ingredients | Review omits empty heading | Both screens |
|---|---|---|---|
| English | [PASS](native/en-product.png) | [PASS](native/en-review.png) | wheat, milk, egg declared and sesame possible |
| Arabic | [PASS](native/ar-product.png) | [PASS](native/ar-review.png) | Distinct RTL labels. Synthetic catalog content stays English. |

Samsung SM-S928U1 Android 17, 1440×3120, development shell of unknown binary revision, ADB native taps and status-masked captures. Source edc6a0226326c0c93f2380df94f789ad165ed596 based on merged #170. 0e28318 changed test setup only. #171 landed during verification and changed only documentation and QA artifacts. Compared apps, packages and lockfile from 58e2e14 to 08190ea. No runtime differences. [Tests and commands](../../handoffs/M1-ING13.md).

To repeat from a clean development checkout, use the existing offline mobile dev client, Docker with cached postgis/postgis:16-3.4 and installed dependencies. Run [server.mts](server.mts) via the handoff command. It creates an isolated retained database and uses fake payments. Use Metro with dotenv disabled, sandbox app mode and EXPO_PUBLIC_API_URL=http://localhost:33831. Forward device 33831 to that port and the dev client's Metro port to 8093 only when free. Verify the ingredient build banner before tapping.

Choose Buyer One, Discover, Brownie tray. Inspect the product and use a basket containing exactly one. The reused test profile already had one line, so the extra unit was removed. A transient server error then an earlier-request warning appeared with previous local state against a replacement fixture. This does not establish duplicate behavior on a stable database. Select the sandbox card, review, scroll and stop before placing. Expect $20 plus $1.20, two separate warnings and no blank section. Return to the menu and repeat in Arabic using the same basket. Restore English, switch persona, press Enter in the test server and remove only the added routes. Server reported zero seller orders.

Receipt behavior is covered by populated component inputs and unchanged call site. No fresh receipt or assistive technology claim. D03 stays PARTIAL under the [accepted matrix](../m1-integrated13/ACCEPTANCE-MATRIX.md).
