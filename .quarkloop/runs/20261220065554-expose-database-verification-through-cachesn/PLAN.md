# Standalone verification
## Origin and goal
Expose existing read-only OpenCode database verification in the installed CLI.
## Non-goals
No provider calls or database writes.
## Repository evidence and baseline
b8e0af2 passed 205 tests and both wire checks. scripts/verify.mjs exports runVerify and verifies V1/V2 SQLite snapshots.
## Invariants
Preserve verification exit codes and all options, including JSON, missing records and thresholds. Honor XDG paths.
## Design and testing seams
Delegate CLI arguments to runVerify and exercise subprocesses against synthetic SQLite fixtures, including installed package.
## Acceptance criteria
AC-01 REQUIRED: cachesnipe verify exposes existing verification options and failure codes.
AC-02 REQUIRED: packaged binary works without checkout sources.
AC-03 REQUIRED: full test, typecheck, wire checks and diff check pass.
## Steps
Add CLI delegation, synthetic subprocess tests and docs, verify and review.
## Verification matrix
npm test, npm run typecheck, npm run wirecheck, npm run wirecheck:v2, git diff --check.
## Open decisions
None.
