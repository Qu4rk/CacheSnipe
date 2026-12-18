# Preserve live context and support OpenCode V2 hooks

## Goal

The Astra and GitHub release plans require OpenCode V1/V2 compatibility and safe defaults before applying the renamed path fix. V1 1.18.30 and Desktop 2.5.1 are installed. Base 8e15e1b has the approved installer. Baseline 69 unit tests and 40 wire checks passed.

## Design

Introduce safe, observe, and strict modes. Safe and observe never freeze live dates, paths, or permissions, and keep only prompt fingerprints. Safe can normalize verified order-independent generated lists. Strict can retain/replay previously supported context as explicitly selected. Compatibility option strictFreeze maps to strict only when mode is absent. Default compaction prompt is off and must not run for unsupported sessions.

Add a typed V2 setup export using @opencode/plugin 2.5.1 alongside V1 server. Use context hook for request observation and step events for usage. Pass through event data only after mapping session, message, route, timestamps and cache fields. Abort and dispose on cleanup. Keep host request metadata and original part objects intact. Verify with synthetic host fixtures and isolated real binary. The V2 local loader requires a directory entrypoint, so determine and test the proper path/config format against the actual binaries before live migration.

## Acceptance

- AC-01 REQUIRED: V1/V2 safe and observe leave live dates, paths, instructions and unknown structures current and retain no new raw snapshots. Strict replay is explicit. Tests assert model-visible content and on-disk record.
- AC-02 REQUIRED: A V2 host fixture records completed usage and compaction and closes its subscription. V1 still builds and works.
- AC-03 REQUIRED: Isolated installations exercise both binaries and show real setup, including V2 directory registration. Apply local migration with backups only after validating both registrations and preserve other settings.
- AC-04 REQUIRED: Diff check, typecheck, full suite and both simulated host wire checks pass.

## Next milestones

Provider accounting, persisted event deduplication, verifier, pricing, CLI and benchmark, README and release remain in the full initiative.
