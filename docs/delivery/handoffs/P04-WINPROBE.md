# P04-WINPROBE · Windows restore probe imports

## Done

Zain, CX-1, `/root/guardcorr`, epoch 1, branch `codex/P04-WINPROBE` based on `fb76183a5c4cb873c742fe45f6dd49371c7ea565`. Atlas bound `winprobe15-01a25dc5-owner` at `ad026b9b859a627654b9cf0dd5fcecc51fa9e05c`. Requested `gpt-6.3-astra` with `xhigh` reasoning. Runtime confirmation was unavailable.

This P1 fix restores the local Windows resilience checks for Plan 04 verification and Plan 01 Task 17. Both Node subprocesses interpreted a Windows drive letter as a URL scheme. Their imports now retain the file URLs for the restore probe, worker dependencies and config. All 22 assertion lines, the provider import hook, timeouts and loopback checks are unchanged.

## Tests run (commands and results)

Windows, Node v26.15.0, from the repository root before and after the change.

```powershell
node --import tsx --test apps/api/test/platform/resilience.node.ts
```

```text
Before (exit 1)
✖ outbound probe counts and blocks fetch, HTTPS and raw TCP before a provider loads
✖ fenced dependency construction does not import the provider factory or adapter
Error [ERR_UNSUPPORTED_ESM_URL_SCHEME]: Only URLs with a scheme in: file, data, and node are supported by the default ESM loader. On Windows, absolute paths must be valid file:// URLs. Received protocol 'c:'
ℹ tests 6
ℹ pass 4
ℹ fail 2

After (exit 0)
ℹ tests 6
ℹ pass 6
ℹ fail 0
ℹ cancelled 0
ℹ skipped 0
ℹ todo 0
```

The same six tests passed from the API workspace, with zero failures or skips. The diff check exited 0.

```powershell
Push-Location apps/api
try { node --import tsx --test test/platform/resilience.node.ts } finally { Pop-Location }
git diff --check
```

## Contract

None. Only test import URLs changed.

## Requests to other lanes

Atlas to publish the local commit and obtain independent review against current main and the required CI results.

## Known gaps

The checks used synthetic fixtures on Windows. No database restore, live payment, cross-platform CI or integrated A11 acceptance was performed in this task.

## Next ticket can start

Yes for independent QA. Further integration depends on the review and CI results.
