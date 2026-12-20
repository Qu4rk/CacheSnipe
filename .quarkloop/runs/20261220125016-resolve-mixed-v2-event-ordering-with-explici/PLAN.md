# Explicit V2 ordering evidence
## Origin and goal
Resolve mixed V2 pending events only with independently verified sequence evidence.
## Baseline and risks
The adapter keeps sessions with mixed missing sequences partial. The ledger preserves event IDs, timestamps, routes and pending events. Timestamp alone cannot establish order.
## Design
Add a reconciliation import mapping pending event IDs to verified host sequence numbers and a source description. Validate atomically against existing known sequences, reject conflicts and unknown events, retain evidence in SQLite. The existing adapter recovers on the next event. No automatic inference.
## Acceptance
AC-01 Require complete evidence for every unsequenced pending event in the session and preserve known ordering.
AC-02 Reject duplicates, unknown IDs and conflicting sequence claims without partial changes; retain evidence and make replay idempotent.
AC-03 CLI documents format and supports recovery across restart, with synthetic tests.
AC-04 Full test, typecheck, wires and diff pass with independent review.
## Steps
Implement ledger import, CLI and restart fixtures. Verify all gates.
## Verification
npm test, npm run typecheck, npm run wirecheck, npm run wirecheck:v2, git diff --check.
## Open decisions
None.
