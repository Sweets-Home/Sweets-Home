# M1-AUTO13 · Phase 1 engineering evidence

## Done

[Results and scope](../qa/m1-auto13/RESULTS.md) on main 979fe4617f44352d39d94da66112d930fad3afec. P1 QA only. 53 of 55 modes have passing executions, 44 synthetic screenshot files. Six prior reservations preserved. No production code, shared sandbox, payments configuration, phone settings or shared stock changes.

## Tests run

[Exact commands](../qa/m1-auto13/RESULTS.md#reproduction) and [per-case outcomes](../qa/m1-auto13/INDEX.md). Node 24.21.0 on Windows, Edge, PostgreSQL 16/PostGIS and fake provider. First, third, fourth, fifth and sixth batches exited 1 with recorded harness stops. Second, dates and seventh exited 0. The balances recheck found 43 balanced journals. All owned containers stopped and retained. ADB returned an empty device list. No native run.

## Contract

No API changes. Existing checkout, orders, staff, payment and reconciliation endpoints with synthetic data. The API returns ops_rejected for the affected maker. The staff reason is stored internally.

## Requests to other lanes

CX4 and Product should resolve the customer-safe wording for staff rejection. Do not expose internal notes. Independent QA to review this head against current main and reassess client applicability after #163. [Founder checklist](../qa/m1-auto13/FOUNDERS.md).

## Known gaps

Two browser checks stopped under the two-strike rule. Retain observations without claiming an app defect.

- Delayed reply and concurrent edit. Run edit with two tabs sharing a Buyer One basket. First Add timed out. A longer wait exposed a single-page context limitation. An explicit browser context allowed a real 201 but the second tab was a guest. Signing that tab in after review left the first without a clickable Place request. Session identity is tab-local. A subsequent authorized investigation should sign both tabs in before preparing the basket, inspect the ready state and only then hold the reply.
- Race a two-tray fixture with independent storage. Both trials produced two POST IDs but only one order. First expected repeat on the claimed receipt. Second continued browsing and added another tray. Neither reached Send a new request. A successful claimed receipt omits that button by design and the saved quantity after returning was not measured. Reconcile the losing basket before adding anything. The separate deliberate-repeat test passed. No claim about the same losing session.
- Full requirements and evidence limits remain in [Results](../qa/m1-auto13/RESULTS.md#remaining-work-and-evidence-limits). No financial or permission changes authorized here.

## Next ticket can start

Independent review can start after author surrender. No milestone closure. No substitution of browser evidence for the native, joint TEST, separate computer or human checks.
