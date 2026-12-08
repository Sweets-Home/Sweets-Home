# F5-PROOF · Founder-run Stripe Task 16a evidence

## Done

On 8 December 2026 (America/New_York), founder and named human engineering owner Abdulrahman Ibrahim supplied the proof command's complete allowlisted stdout JSON and tested Git revision `c60f5723031b1c1063e5a280f4c38cf8da0aa83c` in the trusted originating conversation. The result is attributed to that founder-run command. No agent obtained a key, contacted Stripe, collected the private journal or independently rechecked raw webhook bytes or the provider account.

The submitted result meets the Task 16a evidence checklist in [F5](F5.md): complete run, same-key replay, actual positive processing fee with balanced amount/fee/net, full succeeded refund and a verified signed success event. The founder-run proof prerequisite is satisfied by the supplied evidence; this does not complete the full F5 adapter, W7, M4, Q3 or any A01–A12 acceptance case.

Tested revision: `c60f5723031b1c1063e5a280f4c38cf8da0aa83c`.
Run UUID: `cbf29e67-6c1d-43c4-90e1-033900f10cf7`.

```json
{
  "status": "complete",
  "runId": "cbf29e67-6c1d-43c4-90e1-033900f10cf7",
  "paymentIntentId": "pi_3UkPr6RkQmk3osGZ0woF86hl",
  "chargeId": "ch_3UkPr6RkQmk3osGZ0480zRxn",
  "sameKeyReplay": true,
  "balance": {
    "transactionId": "txn_3UkPr6RkQmk3osGZ0SlW1w1N",
    "amountMinor": 2120,
    "currency": "usd",
    "feeMinor": 91,
    "netMinor": 2029
  },
  "refund": {
    "status": "succeeded",
    "id": "re_3UkPr6RkQmk3osGZ0pqODejf",
    "amountMinor": 2120,
    "currency": "usd"
  },
  "signedEvent": {
    "status": "verified",
    "id": "evt_3UkPr6RkQmk3osGZ0Igoy56E",
    "type": "payment_intent.succeeded"
  }
}
```

## Tests run (commands and results)

The founder reports executing the existing F5 start command on the tested revision above. Exact hidden local inputs, CLI session, private journal and raw provider/webhook data were not supplied or requested.

| Checklist | Submitted evidence / validation |
| --- | --- |
| Completion | `status: complete` and one run UUID |
| Same-key retry | `sameKeyReplay: true`; existing PaymentIntent and Charge IDs retained |
| Charge balance | USD 2,120 minor units = 91 fee + 2,029 net, using the reported balance transaction |
| Full refund | `succeeded`, USD 2,120 minor units, matching charge amount/currency |
| Signed event | `verified`, event type `payment_intent.succeeded` |
| Source provenance | Founder supplied full revision `c60f5723031b1c1063e5a280f4c38cf8da0aa83c`, matching inspected main when received |

Atlas checked integer arithmetic, matching currencies/full refund amount, required statuses, identifier types and the source revision. The 91-cent fee is this test transaction's reported fee, not a universal or live fee promise. The proof wrapper already binds run/object/account/event associations before reporting complete; the redacted summary does not independently expose all those associations, so no separate provider attestation is invented.

Documentation-only validation: preserve prior F5 handoff and board history, exact supplied JSON, three admitted documentation paths, correct links, and unchanged application/config/lock/CI blobs. Separate exact-head/current-base review remains required before integrating this record. No new provider/application/network test is claimed in this documentation task.

## Contract (endpoints, sample requests and responses, or none)

None changed. The submitted result is the existing founder proof command output.

## Requests to other lanes

- CX-3 / Maya: the authentic founder-run evidence prerequisite is now available. Next is the full test-only Stripe `PaymentProvider` adapter under Plan 01 Task 16 and its binding amendments, followed by separate qualified Platform/Finance QA and current required CI. Use fresh shared admission and explicit CX-1 delegation for factory/shared paths before editing; the old F5 proof-preparation token is released and cannot be reused.
- CX-1: coordinate payment-factory/config and any proven dependency/lock needs through a separately scoped assignment. Retain fake provider defaults and restore fencing. Do not enable live payments or obtain keys.
- CX-4 / CL-1: W7 and M4 become eligible only after the accepted full F5 adapter; do not infer API integration or client readiness from this proof alone.
- Q3: day-30 provider/client rehearsal and all physical/bilingual/accessibility/formal acceptance gates remain separate. No previous founder authorization is requested again; material new business or special-risk deviations retain their own approval requirements.

## Known gaps

Full F5 adapter/factory integration, W7, M4 and final Q3 evidence are unfinished. This is founder-supplied evidence checked against the checklist, not an agent-executed Stripe run or independent reconstruction from secret/raw materials. No actual provider account identity, signing secret, key, client secret or private journal is included. Test object IDs in the allowlisted summary are non-secret synthetic evidence. Production, real payments and automatic sweeping remain OFF. Principal integrated ticket count stays 30/34 until whole-ticket acceptance/integration is recorded.

## Next ticket can start (yes or no, and why)

Yes for freshly admitted F5 adapter implementation: the missing founder-run Task 16a evidence is supplied and this record contains the exact result and source. W7/M4 still wait for accepted F5 integration. This evidence record is not an agent launch or blanket source approval.
