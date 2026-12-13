# Handoff notice · December 12, 2026 ET

See also the [physical Android retest](ANDROID.md) for the inverse handoff and #162 fixes.

PASS on Windows Edge 158.0.4370.61. Two independent contexts used the real Next app on localhost:3200 with the isolated local API on port 33813, nfix-cf328da4. Web source e6db3825df03df5291e0808d3833a5a92a5cd2ec. Only synthetic run 7d8e341bb742 with fake payments. Neither browser displayed the pickup code.

1. The synthetic buyer purchase 6c95d63f-987d-8816-a293-ab10340650dd had one confirmed $21.20 Brownie tray and one declined Ghorayeba box. The earlier Android build used to set up this order does not count as a native fix retest.
2. On order 7b3c11d0-f9bf-43d5-a5b7-5a5bdd7f8f81 Maker A confirmed handoff first. [Waiting](7b3c11d0-f9bf-43d5-a5b7-5a5bdd7f8f81/waiting.png) appeared while the order was confirmed.
3. Buyer One confirmed in the second browser. Both showed Picked up without remounting or manually refreshing the maker page. [Maker after polling](7b3c11d0-f9bf-43d5-a5b7-5a5bdd7f8f81/completed.png) had neither the pending notice nor the confirmation button. Database readback showed completed/succeeded, one successful fake payment f534a478-f9e4-477b-9ee0-64188930353c for 2120 minor units and Brownie 0 on hand, 0 held. Declined order 03052571-8627-44d6-a168-1d23dff0615a remained uncharged. This verifies the web transition, without asserting settlement or real processor behavior.

Run from repository root with Playwright accessible, a fresh confirmed pickup for Buyer One and Maker A, and the matching local fake API. Use new identifiers for every run. The runner completes that dedicated order. Do not reuse an existing sandbox or any prior order.

```text
node docs/delivery/qa/m1-webwait/handoff.cjs 7b3c11d0-f9bf-43d5-a5b7-5a5bdd7f8f81 nfix-cf328da4
PASS 158.0.4370.61 7b3c11d0-f9bf-43d5-a5b7-5a5bdd7f8f81 maker waited, both picked up, no stale message or duplicate action
```
