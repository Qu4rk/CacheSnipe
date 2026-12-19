# Review ledger

No review rounds yet.

## Round 1

Standards found that a read-only SQLite connection can create WAL sidecars on a closed WAL-mode database (REV-01). V2 compaction must use durable sequence to distinguish same-millisecond events (REV-02). Malformed comparison counters must fail validation (REV-03). The required scope is bound to these concrete fixtures. AC-01 through AC-03 require fixes. AC-04 passes.

## Round 2

Standards confirmed all earlier reproductions resolved. Spec confirmed the same and found that a missing cache-write counter could still produce a false mismatch. Keep usable input/read coverage, but only compare cache writes when every compared row reported writes. AC-03 remains open. Other criteria pass.

## Round 3

Standards and Spec reviewed the bounded write-counter fix independently. They verified that missing write counts mark coverage partial, input/read rates remain usable, and actual numeric mismatches are still detected. All seven focused verifier fixtures passed. Reviewer reran the full suite (82 passed), strict typecheck, V1 wirecheck (40 passed), V2 wirecheck and diff check. REV-01 through REV-03 are resolved. AC-01 through AC-04 pass. APPROVED.
