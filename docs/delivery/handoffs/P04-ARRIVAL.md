# P04-ARRIVAL · Web payout date evidence

## Done

Rami, CX-4, P1 Plan 04 item 8. Atlas bound `/root/arrival` under `arrival16-01a25dc5`, epoch 1, at `ef1d8a3fbdaf6f544c3e8a1b13a5a248e26c1457`. The requested model was inherited with xhigh reasoning. Runtime confirmation was unavailable.

The maker statement and Finance review now distinguish an unavailable estimated bank arrival from an unavailable actual arrival in English and Arabic. Both retain the existing unconfirmed warning. Cutoff, payout schedule, provider reports and bank evidence remain separate. Only presentation and its tests changed in the web app.

## Tests run (commands and results)

Windows, Node 26.15.0. Used an isolated source archive of `b6a54b3d56a082b9580188ae055cb72448248dcf` with local workspace junctions. Copied the changed tests first, then both components. Commands ran in the archive's apps/web directory.

```powershell
node ../../node_modules/vitest/vitest.mjs run --no-cache --maxWorkers=1 src/components/finance-money src/components/order-money
node ../../node_modules/typescript/bin/tsc --noEmit --incremental false -p tsconfig.json
```

Before the UI change, Vitest reported 4 failed and 118 passed. Both views in both languages were missing the expected arrival label. Afterward all 122 tests across three files passed. TypeScript exited 0 with no diagnostics. The source checkout passed `git diff --check`.

## Contract

No endpoint or schema changes. The sandbox payout schema requires null for both `expectedBankArrivalAt` and `actualBankArrivalAt`.

## Requests to other lanes

Atlas should record the integrated exit evidence. Independent QA must verify the final head and base, including both locales.

## Known gaps

The sandbox cannot supply populated bank dates. If that changes, render each date only from the corresponding verified field. The focused tests exercise component rendering. They cannot establish receipt of real funds.

## Next ticket can start

Yes for independent review. No activation or financial authority is granted.
