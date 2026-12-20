# Review ledger

No review rounds yet.

# Independent review — APPROVED

Standards and Spec review covered the benchmark, CLI, CI and fixtures. The benchmark checks the live models.dev catalog with HTTP failure and timeout handling, then checks the isolated host catalog for exact allowlisted zero-cost routes. Synthetic host tests exercise the 60 calls and SQLite totals verification. The output describes cross-warming and startup latency limitations. No live model calls were made during review. The real host catalog and models.dev response listed both routes at zero during read-only inspection.

Independent latest-tree npm test 216/216, typecheck, V1 wirecheck 40/40, V2 wirecheck and diff check passed. CI configuration covers Node 22.13 and 24. Live benchmark remains dependent on OpenCode Console credentials.
