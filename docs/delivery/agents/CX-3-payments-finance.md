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
