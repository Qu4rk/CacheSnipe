# Verify cache telemetry against both OpenCode database layouts

Both user plans require an independent, read-only check for OpenCode V1 and V2. Baseline 1a91f0b passes 75 tests and both wire checks. The existing verifier reads V1 only and treats expected compaction and lower reads as definite failures. The actual local migration has over 18,000 messages copied with the same ID across tables, so concatenation would double count.

Use the Node SQLite read-only API with bound parameters. Prefer a successfully completed V2 record for duplicate IDs. Discover the newest eligible session from either schema. Read compaction and route switches as boundaries. Report numeric changes and unknown causes as observations. Only fail for missing usable data, explicit threshold failures, or a measurable discrepancy with comparable CacheSnipe coverage. Keep pretty and JSON output and directory selection. Write fixtures including both schemas, old-only and new-only, missing usage, expected compaction and model switching. Do not emit prompt text in the output.

AC-01 REQUIRED: Query V1, V2 and hybrid databases without edits or duplicate totals.
AC-02 REQUIRED: Known context boundaries separate comparisons and no unproven claims about provider internals are made.
AC-03 REQUIRED: Explicit minimum hit and accounting failures are distinguishable from missing/partial coverage.
AC-04 REQUIRED: Tests, typecheck, both wire checks and diff check pass.

Release work after this run includes durable event accounting, broader provider policies, CLI and benchmarks, README, GitHub publish.
