# Cache diagnostics

## Origin and goal
The CacheSnipe 2.0 plans require doctor, why and model diagnostics with OpenCode commands. This slice adds read-only diagnostics to the standalone CLI and installs the matching commands.

## Non-goals
No provider calls, prompt changes or configuration writes. Verification and benchmark remain separate slices.

## Repository evidence and baseline
The CLI reads sanitized aggregate snapshots. The installer renders command templates with encoded paths. JSONC parsing is available in patch-config.mjs. The comparison milestone passed 203 tests and both wire checks at 0eddb97.

## Invariants and risks
Never print config secrets or prompt text. Missing evidence stays unknown. A cache drop alone cannot establish its cause. Diagnose both JSON and JSONC without modifying either. Commands preserve the current OpenCode session.

## Design
Add doctor checks for Node, config parse and plugin registration, stats availability, and catalog age. Add models output from the bundled catalog with direct route pricing and date. Explain session history from sanitized snapshots with recorded boundaries where available, using the stored snapshot freshness caveat. Install commands through existing template rendering.

## Testing seams
Use temporary config and snapshot fixtures via the executable and installer dry-run and actual isolated installation.

## Acceptance criteria
- AC-01 REQUIRED: doctor reports missing, invalid and registered configs without exposing their contents.
- AC-02 REQUIRED: why reports observed cache changes and recorded boundaries with uncertainty and handles missing sessions.
- AC-03 REQUIRED: models reports direct catalog and verification date without claiming provider availability.
- AC-04 REQUIRED: installer installs cache-doctor, cache-why, cache-models, cache-compare with safe custom paths.
- AC-05 REQUIRED: full tests, typecheck, both wire checks and diff check pass.

## Steps
Implement CLI diagnostics and fixture tests, add command templates and installer tests, document behavior, run verification and independent review.

## Verification matrix
npm test; npm run typecheck; npm run wirecheck; npm run wirecheck:v2; git diff --check. Use synthetic data only.

## Open decisions
None.
