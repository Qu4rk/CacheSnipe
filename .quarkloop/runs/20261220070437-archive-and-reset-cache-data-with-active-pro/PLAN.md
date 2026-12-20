# Offline archive and reset
## Origin and goal
Restore safe /cache-reset with a complete archive of cache records and ledger.
## Non-goals
No deletion of archives or automatic termination of processes.
## Repository evidence
StatsStore writes JSON and SQLite WAL. Multiple plugin instances share a directory. Existing reset is disabled.
## Invariants
Refuse while current CacheSnipe instances hold leases. Require explicit offline acknowledgement for older versions. Serialize startup and rename with a filesystem gate. Preserve entire directory including SQLite sidecars; never overwrite archives. A crash may leave a gate requiring manual inspection.
## Design
Add shared process leases and a short filesystem gate to StatsStore lifecycle. Reset takes gate, checks live leases, then atomically renames directory to unique sibling archive. CLI previews by default and requires --apply --offline. Install command with selected stats path.
## Testing seams
Temporary directories and subprocesses exercise live refusal, stale leases, archive contents and restart.
## Acceptance criteria
AC-01 REQUIRED: no reset while a registered writer is active.
AC-02 REQUIRED: archive entire directory without overwriting; fresh store starts empty.
AC-03 REQUIRED: explicit offline acknowledgement and safe custom command paths.
AC-04 REQUIRED: full suite, typecheck, wire checks and independent review.
## Steps
Implement gate and lease, CLI archive and command, tests and docs, verify.
## Verification matrix
npm test, npm run typecheck, npm run wirecheck, npm run wirecheck:v2, git diff --check.
## Open decisions
None.
