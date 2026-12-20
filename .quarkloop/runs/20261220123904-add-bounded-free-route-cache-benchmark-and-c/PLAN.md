# Bounded cache benchmark and CI
## Origin and goal
Provide a reproducible cache comparison experiment and automated release checks for CacheSnipe 2.0.
## Non-goals
No paid routes, personal prompts, or automatic provider fallback. Do not promise causal savings from uncontrolled observations.
## Repository evidence
OpenCode lists free DeepSeek and MiMo models. Official OpenCode docs list both as temporarily free. Existing verifier reads host SQLite usage. Existing probe can incur charges and is separate.
## Invariants
Default benchmark previews only. Explicit send requires exact allowlisted free routes with zero input/output/cache prices in current host catalog. Limit to two models, three pairs of five turns each and at most 60 invocations. Stop on failures; isolate temporary host state and use synthetic prompts. Compare matched baseline and plugin runs and record latency and host counters. Never retain credentials or prompts in reports.
## Design
Run isolated OpenCode CLI sessions with plugin enabled versus pure baseline, alternate order per pair, use verifier for SQLite usage. Fail closed when catalog, free pricing, or usage is unavailable. CI runs offline tests, typecheck and wire checks across supported Node versions.
## Testing seams
Mock host executable and SQLite fixtures prove bounds, isolation and failure handling. Live run only if documented free catalog and access permit.
## Acceptance criteria
- AC-01 REQUIRED: bounded preview and guarded free-only execution with no fallback.
- AC-02 REQUIRED: matched results include measured cache counts and latency with limitations.
- AC-03 REQUIRED: CI covers build, tests, types and wires.
- AC-04 REQUIRED: tests and checks pass, independent review.
## Steps
Implement benchmark guard and runner, fixtures, CI and docs. Verify before live run.
## Verification matrix
npm test, npm run typecheck, both wire checks and git diff --check.
## Open decisions
Live availability must be confirmed at execution time.
