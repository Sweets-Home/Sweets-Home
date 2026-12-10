# F-M1-REFUND-01 · native pickup refund stops refreshing

**FAIL. Proposed priority P1; owner CL-1/mobile, separate source ticket required.** Reproduced on integrated `55082e7d821b072f5c73968198b3149f006b19a8`, Samsung SM-S928U1, Android17/API37, installed `com.anonymous.onlinecookportal`0.0.0/code1 with the exact-main Metro bundle, owned fake-provider DB `sah_test_baeafd14e514`. No source fix was attempted in this evidence-only task.

1. Buyer One submits a pickup order for one Brownie tray through the native app; Maker A accepts after the five-minute fixture buffer. One2120 capture, one1680 payable.
2. On Maker A's native order screen choose **Cancel this order**, **Put the item back in stock**, then **Cancel and start the customer refund**. The screen loads the canceled order while the refund is still due and displays **Cancellation requested / Refund queued**.
3. Drain the owned fake worker. Read the same order through the normal API: the only2120 refund is now **settled**. Leave the native screen open past several polling intervals.
4. Actual: the screen still says **The payment was charged. The refund has not fully settled.** and **Refund queued · $21.20**. Expected: it refreshes to the settled refund and final cancellation state without requiring the user to leave/reopen it.

Evidence: [initial cancellation screen](native/native-maker-cancel-completed.png), [later unchanged screen](native/native-maker-refund-settled.png), [settled API/statement observation](native/after-maker-cancel.json), [final normal money trail](native/final-native-audit.json). The filename `native-maker-refund-settled` records the server phase; its screenshot deliberately retains the failing stale UI and is **not** a UI PASS. API order `bd2583d6-13ba-401e-a57e-72202f23daec`; capture `pi_fake_0ff3f69f-9f60-4ac4-bc32-77d9a167ef6b_2`; refund `re_fake_0ff3f69f-9f60-4ac4-bc32-77d9a167ef6b_3`. Final stock restored1/0/1; refund settled once; payable reversed; fake processor cost91 remains.

Source evidence: `apps/mobile/src/screens/OrderDetail.tsx` lines115–121 computes `pendingDeliveryRefund` only for delivery. Its terminal-state effect stops polling a canceled **pickup** order even if a refund is due/processing. The read-only polling condition needs a separately admitted test-first correction for pending pickup refunds, while retaining persona/order/unmount isolation. Require a regression for due→processing→settled and a native retest at the fixed current head. This is a display-convergence defect; no duplicate refund or money-loss defect is inferred.

## Retained harness prerequisites

Browser attempts before the final run were test-setup failures, not accepted oversell/product defects: undefined fixture lookup, attempting a non-loopback origin rejected by the app's security boundary, copying a popup before card setup, and trying to review a basket before acknowledging its recovered receipt. The final runner uses two independently initialized tabs, actual UI card setup, a transport barrier for simultaneous UI handlers, and Continue browsing followed by re-adding the same item before the stale-tab warning. All failed reports/screens remain under `browser-duplicates/`; none was overwritten as green. The final timestamped run is authoritative for the bounded browser result.

The strict A09 pressure driver and Windows restore launcher retain their earlier stopped/unsupported status. This task did not make a third blind repair or weaken their assertions. [Existing reproductions](../../milestone-1-2026-12-10/GAPS.md).
