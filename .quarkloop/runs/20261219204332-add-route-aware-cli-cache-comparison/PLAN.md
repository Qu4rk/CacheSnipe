# Route-aware CLI comparison

## Origin and goal
The approved CacheSnipe 2.0 plan requests `cachesnipe compare --group-by model` and session/provider comparisons. After the reviewed stats/export CLI at fa48392, add a read-only `compare` command grouped by provider or exact provider/model/variant. This is one reporting slice; doctor, why, verify, benchmark, safe reset, mixed-order evidence import, CI, README and release remain required later.

## Non-goals
Do not call model APIs, estimate causal improvement or borrow prices between providers. Do not mutate statistics or silently allocate legacy aggregate-only usage to a route. Do not add destructive operations or unrelated commands.

## Repository evidence and baseline
The CLI reads a sanitized stored aggregate snapshot, flags unavailable fields and partial accounting, and notes that snapshots can lag. Session aggregates can include a legacy baseline that is not represented in `segments`; a segment is a route/variant span and carries per-field coverage. A session's top-level provider/model is the latest route, not proof all usage used that route. Base fa48392 passed 198 tests, typecheck, both wire checks and an offline pack/install smoke. Node v26 was used; Node 22.13 remains unverified. The approved accounting run documents mixed-order V2 uncertainty and a past unexplained constructor failure on an invalid changing-tree run.

## Invariants and risks
Do not double count segments and session totals. An unknown residual cannot be invented as zero or assigned to the latest route. Groups never combine different providers under a common model ID. Partial/unavailable fields must not produce a precise hit rate; missing or inconsistent totals must remain visible as unallocated/partial. Avoid numeric overflow. Local session IDs, paths and prompt content must not appear in compare output. Snapshot reads remain read-only and stale snapshot caveats remain visible. Whole-session time filtering uses updatedAt; unknown dates are disclosed.

## Design
Reuse the CLI snapshot reader and strict sanitized route/metric definitions. Group observed segments by exact route+variant for `--group-by model`, or provider for `--group-by provider`. Compute explicit unallocated residual per field only when both the session total and all relevant segments have complete comparable coverage and the segment sum does not exceed the session total; otherwise mark that field unavailable/partial. Sessions with no segments remain unallocated, not assigned to their latest route. Include an unallocated group when any residual is positive or unknown. Aggregate per-field status conservatively and show an observed cached-input share only when both cached-read and miss-input are complete and denominator positive; otherwise say unavailable. Include source and range caveats. Support optional `--last Nd`, same semantics as stats. Reject invalid groups/options and arithmetic overflow without echoing content. Existing JSON export and stats remain unchanged.

## Testing seams
Public executable tests with hand-calculated synthetic multi-provider/model-switch sessions, exact duplicate/switch and legacy-only cases, mixed/unknown coverage, oversized counters, invalid grouping, missing snapshot, time filtering and directory metadata unchanged. Validate that grouped observed segments plus known unallocated residual exactly match independent fixture totals, and unknown residual is not shown as zero. Verify no prompt/path leak in compare output. No network calls.

## Acceptance criteria
- AC-01 REQUIRED: `compare --group-by model|provider` produces exact route-aware sums for complete segments, including switches and variants, and preserves distinct provider routes.
- AC-02 REQUIRED: legacy or incomplete residual is clearly unallocated, and missing/partial coverage never produces a falsely precise rate or numeric zero. No duplicate counting or borrowed prices.
- AC-03 REQUIRED: snapshot freshness and whole-session range limitations are explicit; invalid, overflowing or corrupt input fails clearly without changing files or disclosing prompt/path contents.
- AC-04 REQUIRED: installed CLI from a staged clean source package executes compare; existing stats/export and installer behaviors stay passing.
- AC-05 REQUIRED: focused comparisons, full npm test, typecheck, V1/V2 wire checks, staged offline package smoke, diff check and independent two-axis Quarkloop review pass.

## Implementation steps
1. Add failing public CLI fixtures with independent sums for multiple routes, legacy residual, partial coverage and exact range.
2. Add conservative grouping and residual logic, explicit comparison output and help/docs; preserve existing CLI and privacy validation.
3. Run full verification matrix and independent review before commit. Treat accounting or snapshot-model inaccuracies as concrete issues, not assumptions.

## Verification matrix
Mandatory `npm test`, `npm run typecheck`, `npm run wirecheck`, `npm run wirecheck:v2`, `git diff --check`, focused CLI tests and staged offline package/installer smoke (existing package test). Use only synthetic temporary data. No live provider or paid request.

## Open decisions
None blocking. Grouping by model means provider/model/variant identity to preserve route semantics; named model alone may represent different providers and prices.
