# M1-CROSS13

## Done

[Evidence, exact builds, steps and limitations](../qa/m1-cross13/RESULTS.md). Samsung and Edge shared a real isolated backend with fake payments. Verified #166 on integrated main. Found a raw maker adjustment label in both languages.

## Tests run

Windows PowerShell from repository root. Local Edge and Playwright paths configured for dual. Use unique output labels on replay.

```powershell
node --import tsx docs/delivery/qa/m1-cross13/dual.mts paired dual
# 14 maker ready, exit 0
npm ci --offline --no-audit --no-fund --ignore-scripts
# added 1221 packages in 2m (new dependency directory after updating to #166)
node --import tsx docs/delivery/qa/m1-cross13/maker.mts receipts
# 20 check ready, exit 0
node --import tsx docs/delivery/qa/m1-cross13/restart.mts restarts
# queued PASS, prepared PASS, sent PASS, retry PASS, auth PASS, exit 0
node --import tsx docs/delivery/qa/m1-cross13/admission.mts delayed
# initial 10s expectation 1 !== 2, exit 1
node --import tsx docs/delivery/qa/m1-cross13/admission.mts backstop
# admission PASS, exit 0
node docs/delivery/qa/m1-cross13/verify.mjs
# PASS: paired, receipts, five API restarts, admission backstop
```

Initial dual run failed before listening (Fastify hook registered after injection). Moved hook before first injection. Formatted scripts after execution. Stopped owned servers and containers, retained fixtures, restored English chooser and removed our USB mappings.

## Contract

None.

## Requests to other lanes

CL-1 localize processing costs and fee corrections in MakerStatement. Independent review of evidence required.

## Known gaps

See results. No release or full A01–A12 approval.

## Next ticket can start

Yes for a separately admitted display fix. Phase 1 remains open.
