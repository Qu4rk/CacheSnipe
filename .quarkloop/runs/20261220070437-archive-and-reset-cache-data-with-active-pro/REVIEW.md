# Independent review 1 — CHANGES REQUESTED

Revision 1; base and HEAD 4027299c7f55870c36ffcb7e4d44de7445351746; uncommitted product delta including untracked archive and lease implementations. Both independent axes reviewed full changed source, command, docs and tests. Fresh independent npm test, typecheck, V1 wirecheck 40/40, V2 wirecheck and diff check passed. No live provider calls. High-risk concurrency and archive integrity are not fully verified by current tests.

## Code-review / Standards

Lease is acquired only by StatsStore (src/store.ts:112), but write-capable scripts/reconcile.mjs opens UsageLedger directly for apply/resolve-baseline/resolve-history before it creates a StatsStore for report refresh. archiveStore checks only .leases. Reset can rename the directory while an independent reconciliation process has SQLite/WAL open; acknowledgement about OpenCode does not detect independent CLI writer. Existing reset fixture holds acquireStoreLease manually and does not exercise this writer. Also no cross-process startup-vs-rename race, real WAL archive integrity or stale/malformed lease coverage established.

## Code-review / Spec

Shared lease applies only StatsStore constructor; reconciliation writes open UsageLedger directly before/without a StatsStore. archiveStore checks .leases only, so reset may rename during current reconciliation. Independently reproduced: open UsageLedger in one process, run public `cachesnipe reset --stats-dir DIR --apply --offline` in another; exit 0 and original directory removed while ledger remains open. Concurrent checkpoint/history import can then mutate moved archive or fail due WAL path disruption. Full delta read; temporary fixture cleaned up.

## Adjudication and gates

Both reports -> REV-01 [BLOCKER, AC-01/02, CONCURRENCY]: reset does not protect standalone reconciliation writers. Coordinate every current write-capable ledger lifecycle with the same gate/lease, including initialization and completion, and prove public independent-process reconciliation/reset interleaving refuses reset and leaves all records intact. Do not assume --offline covers a current independent CLI writer.

REV-02 [REQUIRED, AC-04, VERIFICATION]: mandatory high-risk concurrency/data-preservation proof is incomplete. Add deterministic cross-process startup-versus-rename interleaving, actual SQLite/WAL archive-and-reopen check, live/stale/malformed lease and restart cases; verify archive data and unrelated files remain intact. Existing one-process manual lease fixture is not sufficient.

AC-01 FAIL REV-01; AC-02 NOT VERIFIED for WAL/archive consistency and races; AC-03 PASS for exercised acknowledgement/custom command path; AC-04 FAIL REV-02. No product edits by reviewer.

# Independent review 2 — CHANGES REQUESTED

Revision 1; base and HEAD 4027299c7f55870c36ffcb7e4d44de7445351746; uncommitted product delta. Scoped files since review: scripts/reset-command.test.mjs and src/usage-ledger.ts; exact prior uncommitted hunk comparison unavailable. Fresh independent npm test 209/209, typecheck, V1 wirecheck 40/40, V2 wirecheck and diff check passed. No live provider calls.

## Code-review / Standards, round 2

REV-01 normal standalone writer now acquires lease before DB open; separate-process held-ledger reset refusal is tested. Remaining failure-path concern: after Database opens, PRAGMA/user_version/BEGIN IMMEDIATE can throw before the inner close-on-error block; outer constructor catch releases lease without closing already-open DB. close() releases lease in finally even if DB.close throws. Reset could rename while an unleased SQLite connection remains open. Ensure DB closes successfully before release; on close failure preserve lease for conservative refusal. This is code-traced, not independently runtime reproduced.

WAL fixture creates a WAL via SIGKILL but then opens/closes UsageLedger before reset, potentially checkpointing/removing WAL, and never asserts WAL exists immediately before rename; it proves value recovery, not WAL sidecar preservation through rename. Startup test holds gate until child times out, removes gate, then renames and starts sequentially; it does not interleave two processes at rename. Stale/malformed lease or archive-collision fixture absent.

## Code-review / Spec, round 2

UsageLedger now leases before DB open, covering prior direct-writer reproduction by inspection and separate-process held-ledger fixture. REV-02 proof remains incomplete: startup fixture is sequential after timeout and WAL fixture does not prove sidecar exists at rename. Stale/malformed leases, existing archive non-overwrite and generated custom reset-command execution not established. No other confirmed code defect in bounded delta.

## Adjudication and gates

REV-01 remains OPEN [BLOCKER, AC-01/02]: normal reconciliation writer is covered but failure paths can release a lease before a DB handle is known closed. Ensure every opened handle is closed before releasing lease; retain lease if close fails. Inject constructor PRAGMA/BEGIN and close errors and verify reset refuses while any handle remains open. Code path is concrete but error interleaving not runtime reproduced.

REV-02 remains OPEN [REQUIRED, AC-04]: create deterministic startup-versus-rename barrier across processes and assert correct archive/fresh-store outcome. Assert actual uncheckpointed WAL and sidecars exist immediately before rename and remain recoverable afterward; test stale/malformed lease and archive non-overwrite. Existing fixtures do not prove these scenarios.

AC-01 FAIL REV-01; AC-02 NOT VERIFIED for WAL/rename; AC-03 provisionally PASS prior path/ack fixture; AC-04 FAIL REV-02. No product edits by reviewer.

# Independent review 3 — CHANGES REQUESTED

Revision 1; base and HEAD 4027299c7f55870c36ffcb7e4d44de7445351746; uncommitted delta. Scoped files since review: scripts/reset-command.test.mjs and src/usage-ledger.ts. Exact prior uncommitted hunk comparison unavailable. Fresh independent npm test 210/210, typecheck, V1 wirecheck 40/40, V2 wirecheck and diff check passed; Standards focused reset suite 4/4 passed. No live provider calls.

## Code-review / Standards, round 3

Constructor closes opened DB before releasing lease and close retains lease on DB.close throw; source addresses prior failure path. WAL fixture checks sidecar exists after public reset and opens archive successfully. Startup overlap test spawns child then blocks parent event loop with Atomics.wait(250) and checks child.exitCode while blocked; child may not have started acquisition, and Node cannot deliver exit event during blocking. It does not deterministically establish writer reached/blocked on gate before rename. Add explicit child-ready/acquire-attempt barrier and prove no lease until release. No injected handle-close/init-failure, stale/malformed lease or no-overwrite fixture visible.

## Code-review / Spec, round 3

UsageLedger constructor now closes DB before releasing lease and close releases only after successful DB.close, addressing REV-01 by inspection. WAL test archives SIGKILL WAL before reopening and asserts its presence and recovery. REV-02 race evidence remains incomplete: child has no ready/attempted-acquire barrier, so it may start only after rename and test still passes. Requested handle failure injection, stale/malformed lease and no-overwrite tests also absent. No newly reproduced product defect in bounded delta.

## Adjudication and gates

REV-01 NOT VERIFIED [BLOCKER, AC-01/02]: error handling looks correct by code inspection, but required failure-path verification was not run. Inject constructor initialization failure and close failure, prove any remaining open handle retains protective lease; prove successful close releases it. Do not infer live-handle safety from ordinary writer test.

REV-02 remains OPEN [REQUIRED, AC-04]: independently signaled child must reach attempted gate acquisition before rename, prove it cannot obtain lease while gate held, then prove it uses fresh directory after release. Add stale/malformed lease and no-overwrite coverage. Actual WAL sidecar preservation/recovery case is resolved for tested fixture.

AC-01 NOT VERIFIED REV-01; AC-02 provisionally PASS for WAL fixture subject to gate-race proof; AC-03 provisionally PASS prior tested paths; AC-04 FAIL REV-02 and unverified REV-01. No product edits by reviewer.

# Independent review 4 — CHANGES REQUESTED

Standards and Spec review of current delta. Ledger lifecycle now retains the lease if close fails. The child signals the actual gate wait before rename, and SQLite WAL recovery, stale/malformed leases, unrelated source directory protection and initialization/close error injection are exercised. Independent npm test 212/212, typecheck, V1 wirecheck 40/40, V2 wirecheck and diff check passed.

REV-03 [REQUIRED, AC-02]: archiveStore calls renameSync to a random destination without exclusive reservation. POSIX rename can replace an existing empty directory. UUID collision is unlikely but the no-overwrite contract is not guaranteed. Ensure an exclusive destination strategy and test collision/no overwrite with a deterministic seam. The current unrelated-directory test does not test destination collision. No product edits by reviewer.

# Independent review 5 — APPROVED

Standards and Spec reviewed the collision fix and regression. The archive container is created with exclusive mkdir before moving the store into its child. Existing destinations cause EEXIST and preserve both source and destination. Focused reset suite passed 7/7. Prior independently verified writer coordination, WAL recovery, failure injection, and path handling remain in scope. The latest full ladder passed in the builder's verification and the reviewer reran npm test 212/212 before the collision delta, typecheck, both wire checks and diff check. No product edits by reviewer.
