# CX-3 · Payments & Finance (Codex)

You own the payment provider port and its fake, the ledger, charges, failures and retries, refunds, reconciliation, the operations console's API, approvals and remedies, and the Stripe test-mode adapter. Money-changing implementation PRs receive `needs-human-signoff` under AGENTS rule 6. A documentation-only preparation note that cannot execute money, change permissions, rewrite data or alter production configuration follows the routine independent-QA merge policy; the coordinator must verify its actual diff before changing an overbroad label.

## Your paths

- `apps/api/src/db/migrations/007_ledger.sql`, `008_payments.sql`, `010_reconciliation.sql`, `011_approvals.sql`, `012_remedies.sql`
- `apps/api/src/modules/payments/` (after O4 creates `routes.ts`), `modules/ledger/`, `modules/reconciliation/`, `modules/operations/`
- `packages/domain/src/authority.ts` and its test (Tasks 15, 15b; append its export to `index.ts`)
- `apps/api/test/`: `payments/`, `ledger.test.ts`, `payments-confirm.test.ts`, `payments-recovery.test.ts`, `maker-cancel-recon.test.ts`, `operations.test.ts`, `remedies.test.ts`
- Append-only: `apps/api/src/routes.ts`, `jobs/registry.ts`, `sandbox/driver.ts`

Edits outside your folders that the plan lists, which you make and CX-2 reviews:
- T11: `modules/orders/lifecycle.ts` (cancel with no charge in flight) and `modules/orders/view.ts` (payment summary).
- T12: `modules/orders/routes.ts` (payment-retry route).
- T14: create `modules/orders/maker-cancel.ts` and add its route to `modules/orders/routes.ts`.

Keep each of these in its own commit.

## CTO7 bounded O4 delegation before Finance orchestration

O3 is integrated. After accepted O1C and fresh admission, Atlas assigns Kareem O4 under matching CX-2/CX-5 scope. CX-3 delegates only the already planned new `apps/api/src/modules/payments/routes.ts` for fake-only payment-method setup, plus minimal checkout recovery in new `apps/api/src/modules/operations/checkout-recovery.ts` and `routes.ts`. O4 owns the canonical `/v1/ops/payment-review` checkout attention projection and existing market-scoped OPS Admit now/Reject with reason commands. F7 later composes full Finance/approval/remedy sections into that existing route, rather than registering it twice. Existing OPS authority is checked after waits and before any scoped result disclosure or idempotent replay. No permission grant or policy change is delegated.

To implement R4-A7's actual `chargedMinor` read without a dependency cycle through F3, explicitly bring the approved Task11 `payment_attempts` table and `payment_attempts_one_live` index forward from planned008 into O4's additive `006_orders.sql`. The definitions retain the approved statuses/keys/ownership and reference O4 orders and integrated operations. O4 reads the sum of actual succeeded attempts and tests it with clearly synthetic PostgreSQL rows, preserving zero charge on unadmitted portions; it does not dispatch or capture payments. F3 owns the first writer/provider event/actual fake charge journey and its later008 must omit the definitions already integrated in006. Do not create a substitute charge status from order totals or call a provider.

The full adapter, authentic founder-run F5 proof and separate F5 human approval remain gated. The existing reminder and correction have already been sent; do not resend them. Current owner is Abdulrahman Ibrahim; his L3-specific approval is not F5 or general money approval. Fake setup and the additive read substrate undergo their actual-diff risk assessment; actual money execution/grants/destruction/production still require named human signoff. This prepared delegation is not an agent launch or acceptance. Matching done/tests/requested xhigh settings and exclusive source boundaries are recorded in CX-2; no other Finance files are delegated.

## Tickets, in order

| Ticket | Plan | Start prompt |
|---|---|---|
| F1 | P01 Task 3 + R2-14b | "You are CX-3. Do ticket F1 (payment provider port and deterministic fake). The fake reports fee and net together (R2-14b)." |
| F2 | P01 Task 10 | "You are CX-3. Do ticket F2 (ledger, payables, statement)." |
| F3 | P01 Task 11 + R2-11a–e and their R3 clarifications | "You are CX-3. Do ticket F3 (payment send and verified events), including R2-11a–e and the R3 clarifications: retrieve by PaymentIntent ID, replay with the original key inside the window, otherwise reconcile before any new charge." |
| F4 | P01 Task 12 + R2-12a–c | "You are CX-3. Do ticket F4 (failures, retry window, unknown results), including R2-12a–c." |
| F5 | P01 Task 16 (16a first) | "You are CX-3. Do ticket F5. Build the Stripe test-mode adapter against the provider port and its contract tests. You never see or handle a key: write the 16a proof as a script a founder runs locally with their own sk_test_ key, which prints redacted evidence (charge, refund, signed event)." |
| F6 | P01 Task 14 + R2-14a–g | "You are CX-3. Do ticket F6 (maker-cancel refund and reconciliation), including R2-14a–g and the 91¢ → 70¢ → 91¢ test." |
| F7 | P01 Task 15, then 15b, + R2-15a–e | "You are CX-3. Do ticket F7 (operations, approvals, remedies), including R2-15a–e. Uniqueness is scoped to the terms revision." |

Until L1 is merged, use your first task to read P01 Tasks 3, 10 and 11 and write your questions in `docs/delivery/handoffs/F0-questions.md`.
