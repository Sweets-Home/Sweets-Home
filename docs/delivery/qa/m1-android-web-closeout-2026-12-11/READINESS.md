# Initial preflight snapshot (historical)

This file preserves the initial observation, not current readiness. Later actual executions and blockers are in RESULTS.md, ACCEPTANCE-MATRIX.md, FINAL-VERDICT.md and the working CURRENT-STATE.md. Main CI48739575223 subsequently completed SUCCESS; the phone reconnected and completed the bounded native cases. No initial BLOCKED is silently relabeled as an execution.

Baseline: main7ff4c9bb. iPhone/VoiceOver deferred by the founder; all other mandatory exits remain open until executed and accepted.

- PR152 merge: observed merged at7ff4c9bb; current-main CI has one successful run48738808489 and an additional run48739575223 in progress at initial observation. No whole acceptance PASS inferred.
- Phone: first `adb devices -l` started its daemon and returned an empty list. Native execution BLOCKED pending USB reconnect/unlock. No app data/settings were cleared or changed.
- Original app services: no listeners observed on3000/3200/8081/8083/3301 at preflight. No private configuration was read or original service started/stopped.
- Local test database: fresh explicitly owned PostGIS16-3.4 container on loopback56321, separate from other projects and the retained older stopped A09 container. Its ownership label is this admitted run. Marker-owned child databases will be retained; no sweep, reseed or deletion of existing data.
- Human tester names, second-machine availability and current phone readiness requested from the founder. No manual acceptance is assumed from agreement to help.
