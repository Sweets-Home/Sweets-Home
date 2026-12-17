# P04-STRIPECOLD · Cold Stripe interaction tests

## Done

Noor, CL-1, P1, `/root/runfix16` on `codex/P04-STRIPECOLD` from `9e052661e6c3d3ab91c80b18b1983a7fb5eaf4ab`. Atlas bound `stripecold16-01a25dc5` at `01bed5d833cdf79efd5231f7490459895fd8eef8`. Requested inherited model with xhigh reasoning for payment test reliability. Runtime settings unconfirmed.

The first OrderDetail render reads React Native's lazy ScrollView export. Resolve it once in test suite setup, as in P04-COLD. This leaves runtime, SDK mocks, interaction sequence, hooks, assertions and the five-second timeout unchanged. No warmup render or network call was added.

## Tests run (commands and results)

The coordinator's cold mobile run failed the RequiresAction case at 5000 ms (330/331 passed). Its source and this base had identical mobile and package files. In an isolated archive before the change, a timing probe immediately inside the parameterized test measured the ScrollView getter using Date.now and counted new require.cache entries. The first read took 8042 ms and loaded 102 modules, beginning with the preset's ScrollView mock. The second took 0 ms with no new modules. The same case timed out (63/64 passed). The probe stayed outside the repository.

Windows, Node 24.22.1. From apps/mobile with local package links in a disposable checkout, run the following for both the diagnostic and corrected suites.

```powershell
$env:NODE_OPTIONS='--max-old-space-size=1024'
$env:EXPO_OFFLINE='1'
$env:EXPO_NO_TELEMETRY='1'
$env:EXPO_NO_DOTENV='1'
node ../../node_modules/jest/bin/jest.js --runInBand --no-cache --verbose --runTestsByPath __tests__/stripe.test.tsx
```

Corrected suite without instrumentation passed 64/64 in 20.737 seconds, exit 0. Root `git diff --check` passed.

## Contract

None. Only the Jest suite changes.

## Requests to other lanes

Atlas to coordinate the full cold suite, independent QA and CI on the current base.

## Known gaps

This focused mock run does not exercise a device, real Stripe account or bank. Other cold test files can have independent lazy imports.

## Next ticket can start

Yes for full-suite validation and independent review.
