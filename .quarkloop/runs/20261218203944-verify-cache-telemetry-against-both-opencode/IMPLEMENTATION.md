# Verification evidence

Replaced the V1-only verifier with bound read-only SQLite queries. It prefers usable V2 records by shared message ID, separates compaction and model switches, shows cache read changes as observations, and can enforce a warm threshold, reject unexplained resets, or require a matching CacheSnipe record. The report only contains accounting and identifiers. Covered the three database layouts, partial and missing records, mismatches, and file digest stability.

Current local database read produced 195 usage rows across five cache segments and disclosed partial CacheSnipe coverage. 78 tests, both wire checks, typecheck and diff check passed.

## Fix round 1

Avoid source WAL and SHM edits by reading a checked private snapshot when committed WAL frames may exist, and use an immutable reader for a stable closed database. Verify both modes against exact directory contents and file digests. Use V2 sequence to order events with tied timestamps, ignore failed compaction, and mark unavailable cache counters and malformed comparison records explicitly. Minimum Node version now reflects node:sqlite availability. All 81 tests, both wire checks, typecheck and diff check pass.

## Fix round 2

Track cache-write coverage separately from the input/read ratio. A missing write counter discloses partial coverage and no fabricated numeric mismatch. Added a focused fixture. All 82 tests, typecheck and both wire checks passed.
