# Independent review 1 — CHANGES REQUESTED

Contract revision 2; base and HEAD 4bec795e785706e01bd2afae98954f724979817b; product delta uncommitted, including untracked files. Fresh independent checks: npm test 142/142; typecheck pass; V1 wirecheck 40/40; V2 wirecheck pass; git diff --check pass; installed V2 host check passes against two loopback requests. Full installed V1 loopback check was not independently completed. The review did not establish every-line coverage of this large uncommitted delta; approval remains unavailable.

## Code-review / Standards

CR-STD-01 [REQUIRED]: src/opencode-v2.ts:119–121 and :132 leave durable step_start unbound when a failed step has no usage or a route is filtered. Later findStepStart requires one unbound start, so a later valid end after restart remains ambiguous. Reproduce: start 10, empty failure, start 20, restart, end 21.

CR-STD-02 [NOT VERIFIED risk]: src/store.ts:308–316 calls writeDerived after catching a ledger failure; writeDerived/list/refreshUsage can themselves throw from BEGIN IMMEDIATE on prolonged lock. A 12-second lock probe did not establish this scenario because the lock cleared within combined waits. Verify under deterministic injected or sufficiently prolonged lock and ensure no unhandled timer exception.

CR-STD-03 [REQUIRED]: src/opencode-v2.ts:41–47,78 recovers all pending events from the shared statistics directory without the originating workspace. If session metadata is absent, the first workspace instance to recover an event can create its session record under the wrong directory, causing misattribution and incorrect prefix state.

CR-STD-04 [ADVISORY]: src/usage-ledger.ts combines migrations, usage, reconciliation, V2 matching, retention and compaction in a large class. The concern is review and change locality; no independent maintainability blocker established.

## Code-review / Spec

CR-SPEC-01 [REQUIRED, AC-02]: src/opencode-v2.ts:133–163 logs and drops an unmatched step end when rememberStepEnd fails; it does not enqueue or replay the event after storage recovers. A transient SQLite error therefore loses known usage unless the host happens to resend it.

CR-SPEC-02 [REQUIRED, AC-02/design]: src/store.ts:358–383 writes aggregate, summary and graph outside the ledger serialization. One process can scan old data, pause, then overwrite another process's newer report after its final flush. The shared derived files can remain stale indefinitely. Verify with a deterministic multi-process barrier.

CR-SPEC-03 [REQUIRED, AC-03]: src/store.ts healSession removes zero-looking history points and decreases turns on read. Legacy records lack field-presence evidence, so a zero-looking point is not proof of a phantom request. Subsequent flush persists the truncation, contrary to preserving old records. Preserve unless independent evidence supports repair.

## Quarkloop adjudication

CR-STD-01 -> REV-04. CR-STD-02 -> risk gate NOT VERIFIED; reproduce or disprove in fix. CR-STD-03 -> REV-05. CR-STD-04 -> advisory. CR-SPEC-01 -> REV-01. CR-SPEC-02 -> REV-02. CR-SPEC-03 -> REV-03.

REV-01 [REQUIRED, AC-02] Retain and retry unmatched V2 ends after transient persistence failures; do not depend on host replay. Regress through the public adapter without resending the end.

REV-02 [REQUIRED, AC-02] Serialize shared derived report generation with updates, or otherwise ensure older writers cannot overwrite newer aggregate/summary/graph results. Prove using a deterministic cross-process race.

REV-03 [REQUIRED, AC-03] Stop automatically truncating historic turns/history based only on zero-looking fields; preserve original data without verified evidence.

REV-04 [REQUIRED, AC-01] Resolve or explicitly close durable starts for empty failures and deliberately filtered routes so they cannot indefinitely block a subsequent uniquely attributable step after restart.

REV-05 [REQUIRED, AC-02/AC-04] Retain and respect workspace identity for V2 recovery; do not create a recovered session in an unrelated plugin instance's directory.

REV-06 [REQUIRED, regression] commands/cache-reset.md archives/removes only sessions/*.json and derived files, while src/store.ts:344–348 reconstructs deleted sessions from usage.sqlite. Thus a reset does not clear historical counters; old records reappear and the archive omits the ledger. Implement a safe, consistent reset/archive strategy including the ledger and active writers, or make the command explicitly unavailable until that is possible. Test the public command behavior.

## Acceptance and risk gates

AC-01 FAIL (REV-04); AC-02 FAIL (REV-01, REV-02, REV-05); AC-03 FAIL (REV-03); AC-04 FAIL (REV-05); AC-05 NOT VERIFIED (independent review found required defects; full installed V1 loopback and every-line review not complete). SQLite/file crash atomicity and the extended-lock timer exception are also not verified. Existing tests are useful regression detectors but do not cover the required races above. Review is bounded to concrete defects and does not approve the wider initiative or publication.

# Independent review 2 — CHANGES REQUESTED

Revision 2; fixed point is the prior reviewed uncommitted product delta, exact hunk comparison unavailable because no checkpoint commit exists. Scoped review used changed-file fingerprints and current code. Fresh independent checks: 150/150 tests, typecheck, V1 wirecheck 40/40, V2 wirecheck and git diff --check pass. Real V1 host and full crash-atomicity remain unverified. The previous defects have targeted fixes but two concrete fix-introduced defects remain.

## Code-review / Standards, round 2

CR2-STD-01: REV-04/05/06 and the injected lock failure have targeted regression coverage and no new blocking defect established on those changed paths. Empty/filtered starts are closed, recovery filters by workspace, writeDerived catches errors and retries, and reset is explicitly unavailable and non-destructive. Old pending rows with unknown workspace remain for inspection. Fully safe reset remains part of the broader initiative.

## Code-review / Spec, round 2

CR2-SPEC-01 [REQUIRED, AC-04, FIX_DELTA]: src/opencode-v2.ts:245–248 queues only step events while a failed step is awaiting retry. Compaction and idle bypass that queue. An independently run temporary fixture with start m1, end m1 failing once, compaction, start m2, end m2 and then drain produced two turns in one segment rather than a boundary. Queue all ordering-relevant events behind failed earlier events and verify the boundary through the public adapter.

REV-01, REV-02, REV-03 appear addressed for the original scenarios: unmatched transient failures are queued, derived scans/writes are locked, and automatic legacy healing was removed. Their fixes are not sufficient for the new races below.

## Adjudication, round 2

CR2-SPEC-01 -> REV-07. CR2-STD-01 -> original REV-04, REV-05 and REV-06 closed for this milestone; safe reset remains outstanding for the whole project. Original REV-01, REV-02 and REV-03 closed only for their original scenarios. The previous lock escape risk has a passing injected failure/retry test, but long real filesystem/SQLite stalls and crash atomicity remain not fully verified.

REV-07 [REQUIRED, AC-04, FIX_DELTA]: Retry ordering does not include compaction and idle. A compaction after a failed end may be applied at the wrong turn and permanently mis-segment provider accounting. Preserve event order across all relevant event kinds; test a transient failed end followed by compaction and next request without host replay.

REV-08 [REQUIRED, AC-02/AC-03, FIX_DELTA]: src/store.ts:251,266–267 uses ledger() without creation and writes session JSON without the global SQLite lock if no ledger existed at that instant. Another process can create the ledger, commit newer session metadata and flush, after which the first unlocked writer overwrites that newer JSON. Subsequent reads prefer the stale JSON over ledger metadata, risking lost prompt/chain state and breaking the shared serialization invariant. Ensure all session writes that can race with ledger/report creation are serialized from first use; add deterministic two-process first-use interleaving and verify metadata and reports converge.

## Acceptance and risk gates, round 2

AC-01 provisionally passed original REV-04 scenario; AC-02 FAIL (REV-08); AC-03 FAIL (REV-08); AC-04 FAIL (REV-07); AC-05 NOT VERIFIED pending clean review and real V1 host proof. Original tests are useful but missed retry ordering and first-use serialization. Full product/release remains outside this milestone.

# Independent review 3 — CHANGES REQUESTED

Revision 2; base and HEAD 4bec795e785706e01bd2afae98954f724979817b; all product work remains uncommitted. This scoped re-review covers changed files since review: scripts/report-race.test.mjs, scripts/v2-restart.test.mjs, src/opencode-v2.ts and src/store.ts. Exact hunk-level comparison to the previous uncommitted fixed point is unavailable. Independent release checks: npm test 152/152, typecheck, V1 wirecheck 40/40, V2 wirecheck and git diff --check pass. Real installed V1 host remains not verified; prior round also did not establish every-line coverage of the whole uncommitted initial delta.

## Code-review / Standards, round 3

REV-08 first-write lock fix is present at src/store.ts:251–267. Focused independent run `node --test scripts/report-race.test.mjs scripts/v2-restart.test.mjs` passes 19/19. REV-07 has a remaining FIFO race (not covered by the regression, which queues all events before draining): at src/opencode-v2.ts:110–115, retryPending removes the older batch, sets drainingRetries, then awaits serial processing. Any newly arriving stream event is appended to the now-empty retryQueue at 245. If the currently retried event fails, its failure handler appends it at 155 or 215–216 behind that newer event; splice at 120 only puts the remaining old batch behind the failed event, leaving the new event ahead. Example A failed step, B old compaction, C newly received step: retry queue becomes C,A,B on repeated A failure, allowing C to overtake A and B. The race can occur while awaiting prior async work or the serial promise; preserve failed batch at the front of events received during drain. Severity: required reliability fix for REV-07. Tests cover only fail-once and no arrivals during retry.

## Code-review / Spec, round 3

REV-07 ordering fix now queues all stream events behind a retry and its boundary regression passes by inspection. REV-08 remains open: src/store.ts:251–268 now serializes first writes, but its `mergeSessions(stats, disk)` prefers stale `stats` for promptHash, chain, frozenDate/blocks etc (`mergeSessions` starts `...a`). Independently reproduced with two stores: both load session s at promptHash/chain `old`; store A changes them to `new` and flushes; stale store B flushes afterward; persisted JSON returns `{promptHash:'old',chain:['old']}`. The lock orders the overwrite but does not preserve newer metadata. This directly violates REV-08's metadata convergence requirement and AC-03.

## Adjudication and findings

Standards FIFO finding -> REV-07 remains OPEN [REQUIRED, AC-04]. Preserve FIFO when an older retry fails again while newer events arrive; add a deterministic public-adapter interleaving exercising repeated failure plus new arrival and check ordering/boundary. The existing regression covers a single transient failure but misses this case.

Spec stale metadata finding -> REV-08 remains OPEN [REQUIRED, AC-02/AC-03]. Both processes loaded the original state; B made no local prompt changes before flushing its stale snapshot. A's newer promptHash and chain must survive B's flush. Add a deterministic two-store regression that verifies this and distinguish unchanged stale fields from actual subsequent local changes. Locking and the new first-write test do not on their own establish metadata convergence.

AC-01 remains provisionally passing for prior tested scenarios; AC-02 FAIL (REV-08), AC-03 FAIL (REV-08), AC-04 FAIL (REV-07); AC-05 NOT VERIFIED pending clean independent review and full original-delta review coverage. Concurrency checks are useful and deterministic for their targeted scenarios but do not cover the two failures described above. Real V1 host smoke remains unverified; host unavailability must be reported precisely rather than assumed passing. Full crash atomicity is not established.

# Independent review 4 — CHANGES REQUESTED

Revision 2; base and HEAD 4bec795e785706e01bd2afae98954f724979817b; all product work remains uncommitted. Scoped files since prior review: scripts/v2-restart.test.mjs, src/opencode-v2.ts, src/plugin.ts, src/store.ts, src/telemetry.ts, test/store.test.ts. Exact hunk comparison is unavailable without an uncommitted checkpoint. Fresh independent checks: npm test 156/156, typecheck, V1 wirecheck 40/40, V2 wirecheck, and git diff --check passed. Independent focused 22/22 tests passed. Installed V1 host and full original-delta every-line review remain not verified; this scoped review does not cure the latter gap.

## Code-review / Standards, round 4

Prior FIFO race appears addressed by retryingEvent + unshift (src/opencode-v2.ts:90,105–107,115–125), with a dedicated asynchronous interleaving regression. External retry marker now propagates telemetry failures (src/opencode-v2.ts:27–28; src/telemetry.ts:307–310,327–328). One remaining concurrency concern requiring fix: shutdown does not join an in-flight retry. At src/opencode-v2.ts:110–111 retryPending returns immediately when drainingRetries is true; cleanup at :257–268 invokes/awaits that no-op and closes hooks and stepLedger while the existing retry may still be suspended in await serial/processEvent (e.g., await emit at :232 or :236). When it resumes it may touch closed ledger, enqueue a retry after shutdown/timer cleanup, or lose the event. Need await active drain promise, stop future timer scheduling during disposal, and regression pausing an emit during retry while cleanup starts. Scope: reliability of new queue fix, not validated with runtime repro yet. Focused independent test rerun: report-race + v2-restart 22/22 passed, including repeated failure, compaction write failure, and asynchronous event arrival. None waits for an already-running retry while invoking cleanup.

## Code-review / Spec, round 4

Current REV-08 baseline comparison addresses prior unchanged-stale-copy reproduction; external-retry propagation in telemetry plus V2 ordered queue addresses the compaction-write scenario, and there are targeted tests. Remaining recovery gap (code-traced): src/opencode-v2.ts:41–64 recoverPending catches each delivery/ledger error and only logs; its only invocations are initial setup and a matching session.step.started. A previously retained end with known route whose delivery fails transiently at startup is never retried while the process runs absent a new matching start, despite the transient fault clearing. The swallowed error lets setup subscribe and process later compaction/new steps, so eventual recovery can be recorded after the compaction and misplace after_turn. Reproduce by retaining an end, restarting with one injected recordUsage failure during recoverPending, then streaming compaction and later step; assert retained usage recovers and precedes boundary after fault clears. No runtime reproduction performed by axis reviewer.

Additional REV-08 edge case: baseline fix applies only if persistedBaselines.get(id) exists (src/store.ts:261–269), populated only on successful read/flush. If two plugin instances both observe a new session before any file exists, both create records with no baseline; after first writer flushes, second writer still takes stale metadata unconditionally from ...a in mergeSessions. This is first-session concurrency REV-08 sought to cover; test/store.test.ts:399 starts with an existing file and misses it. Axis reviewer code-traced this case.

## Adjudication and findings

REV-07 remains OPEN [REQUIRED, AC-01/02/04, FIX_DELTA/OBSCURED]: existing FIFO and compaction regression cases are resolved, but failed recovery of a retained event is only logged and later events may pass it. Ensure recoverable retained delivery retries after transient failure and respects subsequent event boundaries; test restart with an injected failure and later compaction/step without host replay.

REV-08 remains OPEN [REQUIRED, AC-02/03]: independently reproduced first-session overwrite with two tempContext stores activating the same session before a file exists. A sets promptHash='new' and chain=['new'] and flushes; B makes no field changes and flushes; JSON becomes promptHash='' and chain=[] rather than A's values. Establish a baseline for concurrently created in-memory records and distinguish actual local edits; add a public two-store first-session regression.

REV-09 [REQUIRED, AC-02, FIX_DELTA]: cleanup does not wait for an already active retry drain. The async path permits hooks and SQLite to close before the active retry resumes, risking lost events or work scheduled after shutdown. Join active drain and handle shutdown scheduling; add a controlled pending-emit/shutdown regression. This finding is based on the direct async control flow, not an independent executed reproduction.

AC-01/02/04 FAIL (REV-07 and REV-09); AC-03 FAIL (REV-08); AC-05 NOT VERIFIED pending clean review and original-delta coverage. Full real V1 host smoke and file/SQLite crash atomicity remain unverified. The regression tests cover previous concrete scenarios but do not cover these remaining interleavings.

# Independent review 5 — CHANGES REQUESTED

Revision 2; base and HEAD 4bec795e785706e01bd2afae98954f724979817b; all product work uncommitted. Scoped files since last review: scripts/v2-restart.test.mjs, src/opencode-v2.ts, src/store.ts, test/store.test.ts; exact prior uncommitted hunk comparison is unavailable. Fresh independently executed npm test (159 tests), typecheck, V1 wirecheck 40/40, V2 wirecheck and diff check passed. V1 real host smoke and complete initial-delta every-line review remain NOT VERIFIED; this scoped review does not establish those gates.

## Code-review / Standards, round 5

Independent scoped Standards pass: joining activeDrain before disposing hooks/ledger and suppressing timers during disposal addresses the previously reported shutdown race. The gated async regression exercises disposal while delivery waits. New baseline captured at first put and the two-store test exercise previously observed stale defaults. No further blocking standards finding established in this scoped pass. A parallel Standards agent was requested but its report had not arrived at handoff; this pass is recorded separately from Spec. Original initial-delta every-line coverage has not been independently completed and is not assumed.

## Code-review / Spec, round 5

First-observation baseline is now captured in put() before subsequent edits (src/store.ts:222–225), with new test; recoveryNeeded now gates streamed events and shutdown joins active drain, addressing prior reported cases. One remaining ordering gap: recoverPending() iterates all retained ends, catches per-item failure and continues (src/opencode-v2.ts:45–64), then throws only after the loop. If retained ends A then B are both matchable and A's delivery fails transiently, B is committed first; retry commits A afterward, assigning turns/history in reverse sequence even though stream events are blocked. Independently reproduced: seeded retained A sequence 11 and B sequence 21, injected one recordDetailed failure, started and cleaned up empty V2 stream. completedHistory yielded B turn 1, A turn 2. Query sorts sequence at src/usage-ledger.ts:573–578; turn assigned by commit order. Stop recovery on first failed deliver or otherwise preserve ordering; test two retained ends and a transient first failure.

## Adjudication and gates

REV-07 OPEN [REQUIRED, AC-01/02/04]: retained recoveries may be committed in reverse durable order when an early item fails. The new single-retained-end regression does not cover multiple retained ends. Preserve ordering across all recoverable retained events and add a deterministic no-replay test with two items and failure of the first.

REV-08 RESOLVED for the reported first-session scenario: a snapshot baseline now exists before local mutation; first-session and existing-session stale writers plus subsequent local edit are tested. REV-09 RESOLVED for reported in-flight retry scenario: cleanup joins the active drain before closing resources, with a gated asynchronous regression.

AC-01, AC-02 and AC-04 FAIL due to REV-07; AC-03 provisionally PASS for affected stale-writer path; AC-05 NOT VERIFIED because initial every-line review has not been established. Full crash atomicity and real V1 host are not verified. Automated green results do not supersede the retained-event ordering reproduction.

# Independent review 6 — CHANGES REQUESTED (verification incomplete)

Revision 2; base and HEAD 4bec795e785706e01bd2afae98954f724979817b; product work uncommitted. Scoped changed files since review: src/opencode-v2.ts and scripts/v2-restart.test.mjs; exact prior uncommitted hunks unavailable. Fresh independent npm test 160/160, typecheck, V1 wirecheck 40/40, V2 wirecheck and diff check passed. Independently reran `python3 /tmp/cachesnipe-host-smoke.py v1`: exit 0, SMOKE_OK, cacheRead 4500, turns 1 against synthetic local loopback using isolated temporary configuration. This is a temporary harness, not a checked-in repeatable fixture or live-provider test; preinstall emitted an optional install-script warning and host emitted duplicate-skill warnings. Builder previously reported real V2 v2.6.3 loopback passing. The initial review explicitly did not establish every-line coverage of the entire uncommitted product delta; this scoped review does not cure that gate. SQLite/file crash atomicity also remains unverified.

## Code-review / Standards, round 6

src/opencode-v2.ts:42–63 immediately rethrows a failed retained-event recovery, preventing later retained entries from overtaking it; unmatchedStepEnds explicitly orders by sequence (src/usage-ledger.ts:573–578). New regression asserts completed history A then B after injected first write failure. Retry barrier and active drain join remain present. No further concrete blocker found in this bounded re-review. Prior focused 24/24 run preceded newest regression; independent full suite now includes it.

## Code-review / Spec, round 6

src/opencode-v2.ts:58–61 now immediately rethrows on delivery failure, so the confirmed A/B recovery reversal is fixed; scripts/v2-restart.test.mjs covers that case. No new confirmed finding in scoped fix. Residual code-traced edge for assessment: unmatched A without safe route is skipped, allowing later recoverable B to commit first; when evidence for A arrives later, A may receive a later turn. This also may affect compaction boundary placement, but is a distinct late-evidence case and neither reproduction nor contract conclusion established.

## Adjudication and gates

REV-07 RESOLVED for reproduced retained A/B transient failure: ordered query, immediate throw, retry barrier and passing independent numeric history fixture. REV-08 and REV-09 remain resolved for their previously scoped scenarios. Spec late-evidence observation remains NOT VERIFIED, not a new blocking finding without demonstrated behavior and contract impact. Existing regression is meaningful: it injects first delivery failure and asserts exact event/turn ordering, not merely totals.

AC-01 through AC-04 provisionally PASS for previously tested scenarios, subject to the unverified late-evidence observation and original-delta review. AC-05 NOT VERIFIED: Quarkloop requires initial every-line review of human-written product changes, and no record establishes coverage for the full large uncommitted delta, including untracked files. No approval by assumption. The installed V1 synthetic smoke now passes with the limits above; real provider behavior is not established. No product edits made by reviewer.

# Independent review 7 — CHANGES REQUESTED

Revision 2; base and HEAD 4bec795e785706e01bd2afae98954f724979817b; all product work remains uncommitted. This supplemental initial-delta review addresses the every-line coverage gap noted in prior rounds. Independent Standards and Spec reviewers each report reading every changed human-written hunk in commands/cache-reset.md, package.json, scripts/verify.mjs, scripts/wire-check.mjs, src/{compaction,freeze,guard,models,opencode-v2,plugin,registry,render,store,telemetry,testkit,types}.ts and test/{freeze,guard,store,telemetry}.test.ts; and the full untracked src/usage-ledger.ts, scripts/{hostcheck-v2.py,reconcile.mjs,reconcile.test.mjs,report-race.test.mjs,reset-command.test.mjs,v2-restart.test.mjs}, test/usage-ledger.test.ts. Generated dist and coordination files excluded. Exact previous uncommitted hunk comparisons remain unavailable. Every-line source coverage does not establish all runtime interleavings or crash atomicity.

Independent fresh checks from round 6, on the same product snapshot: npm test 160/160, typecheck, V1 wirecheck 40/40, V2 wirecheck and diff check passed. V1 synthetic loopback independently passed using temporary /tmp harness and isolated config, SMOKE_OK, cacheRead 4500 and turns 1, with optional npm install-script and host duplicate-skill warnings. This is not live-provider verification. Builder reported installed V2 host loopback success. No product code edited by reviewer.

## Code-review / Standards, full original delta

Every changed product hunk and untracked product/test file listed above reviewed. One required blocker independently reproduced: V1 telemetry retry bypasses event ordering. Using createEventHandler + tempContext, inject a first recordUsage failure, send A, compaction c1, B, then await hook.drain() and flush. Observed history [[B,1],[A,2]] and one segment [1..2], rather than A, compaction boundary, B. src/telemetry.ts:174–185,197–211,295–312 queues a failure privately while accepting later events, so subsequent compaction/usage overtakes it. No other concrete standards blocker substantiated in this pass. Complete source coverage does not prove every runtime interleaving or crash atomicity.

## Code-review / Spec, full original delta

Every changed product hunk and untracked product/test file listed above reviewed. Late-evidence reproducible AC-04 issue: preseed unmatched end A (session ses_order, message a, sequence 11, input20/output2/cacheRead80) with no route and retained end B (message b, sequence 21, same counters, known opencode/hy4-flash-free route). Initial V2 recovery skips A and commits B; stream matching A start (sequence 10, same route). After shutdown completedHistory yields B turn 1, A turn 2 despite A's earlier durable sequence. src/opencode-v2.ts:44–49,56 and src/usage-ledger.ts:385–387 assign turn by commit order. Route-switch and compaction boundary positions can therefore be wrong. Independently reproduced in an isolated temp directory. No other confirmed Spec finding from full pass.

## Quarkloop adjudication and gates

Standards finding -> REV-10 [REQUIRED, AC-02/04, LATE_ORIGINAL_DELTA]: V1 private telemetry retries permit later ordering-relevant events to overtake a failed write. Preserve arrival order for usage and compactions through transient failure and shutdown; test public V1 hook with failed A, compaction, B and exact history/boundary after recovery.

Spec finding -> REV-11 [REQUIRED, AC-01/04, LATE_ORIGINAL_DELTA]: V2 late exact-route evidence restores an earlier durable event after a later event and misorders turns. Preserve or honestly represent durable chronological ordering and associated segment boundaries when route evidence arrives late; test unmatched A, later matched B, then A start, with exact history and boundary assertions. The precise mechanism must avoid blocking unrelated work indefinitely or inventing route evidence.

REV-07, REV-08, REV-09 remain resolved for their prior reproduction cases. Every-line original-delta coverage is now established through the two independent axis reports listed above; it is not a claim of exhaustive behavioral proof. AC-01 FAIL (REV-11), AC-02 FAIL (REV-10), AC-03 provisionally PASS for tested migration and stale-write scenarios, AC-04 FAIL (REV-10/11), AC-05 FAIL pending fixes and fresh review. Full cross-file crash atomicity remains NOT VERIFIED. The two late findings show earlier review coverage was incomplete; the frozen requirements remain valid.

# Independent review 8 — CHANGES REQUESTED

Revision 2; base and HEAD 4bec795e785706e01bd2afae98954f724979817b; product delta uncommitted. Scoped files changed since last review: scripts/reconcile.mjs, scripts/reconcile.test.mjs, scripts/v2-restart.test.mjs, src/opencode-v2.ts, src/render.ts, src/telemetry.ts, src/usage-ledger.ts, test/telemetry.test.ts. Exact prior uncommitted hunk comparison unavailable. Independent npm test 166/166, typecheck, V1 wirecheck 40/40, V2 wirecheck and diff check passed; independent focused axis run passed 68/68. A disposable synthetic version-13 database migration retained a known usage record and accepted deferred compaction after upgrade to v14. Builder reported fresh synthetic V1 and V2 installed-host loopbacks; neither was independently rerun this round. Full source-delta coverage was established in review 7.

## Code-review / Standards, round 8

REQUIRED filter/recovery bug: a late start whose route is excluded by provider filters leaves its retained end permanently unresolved and makes accepted usage falsely partial. src/opencode-v2.ts:59–63 finds the start but merely continues when !acceptsRoute, never closes the start or forgets the retained end. Independently reproduced with providers=['inferway']: receive unmatched end e11, then durable start s10 on openrouter, then accepted inferway start/end. Final ledger has accepted 1 turn but unmatchedStepCount=1 forever; retention protects it and reports remain partial. This differs from covered filtered-order fixture, which sees the start before end and removes it via :218–221. Resolve filtered retained ends durably and test late evidence/restart with filters.

REV-10 FIFO/shutdown logic appears to address earlier specific reproduction, based on control-flow inspection and dedicated tests. Schema v14 creates deferred_v2_compaction transactionally, guards future versions, includes deferred entries in pruning/partial reporting, and inspection selects only IDs/sequence (not directory or prompt); privacy test covers that output. Recovery sorts deferred compactions and retained ends by durable sequence and test covers restart. Independent focused built dist telemetry, V2 restart and reconciliation run: 68/68 passed, but does not cover filtered late-start case. Limitations: no independent real host run this round, no end-to-end migration from every legacy version, no cross-file crash-atomicity proof; output privacy reviewed only on inspected fields.

## Code-review / Spec, round 8

Confirmed filtered-late-route issue with isolated V2 fixture: providers=['inferway'], stream unmatched end seq11 then matching opencode/hy4 start seq10. After cleanup SQLite reports {pending:1, turns:0}; intentionally filtered event remains permanently visible as partial. Code location src/opencode-v2.ts:62–63. The existing in-order filtered fixture does not exercise this late evidence path.

## Adjudication and gates

Both axis findings -> REV-12 [REQUIRED, AC-01/04, FIX_DELTA]: once exact matching evidence establishes a retained end belongs to an intentionally filtered route, the row is left pending forever, producing inaccurate partial reporting and retention protection. Safely retire the end and bind/close its start without manufacturing usage or compromising other sessions; prove late-start with an excluded provider followed by an accepted event, restart and accurate reports. Include failure/retry coverage for atomic retirement where appropriate.

REV-10 RESOLVED for previously reproduced V1 failed A/compaction/B path, with public fixture and shutdown handling. REV-11 RESOLVED for the previously reproduced accepted late A/B path, including test of a deferred compaction across restart; neither verdict closes REV-12. AC-01 and AC-04 FAIL due to REV-12; AC-02 and AC-03 provisionally PASS for reviewed scenarios; AC-05 FAIL pending correction and fresh review. V14 privacy and a synthetic v13 upgrade checked as above; all legacy versions, actual crash atomicity across SQLite and external files, and live provider behavior remain NOT VERIFIED. No product edits made by reviewer.

# Independent review 9 — CHANGES REQUESTED

Revision 2; base and HEAD 4bec795e785706e01bd2afae98954f724979817b; product work uncommitted. Scoped changed files since review: src/opencode-v2.ts, src/usage-ledger.ts and scripts/v2-restart.test.mjs. Exact hunk comparison unavailable without a prior checkpoint. Fresh independent npm test 169/169, typecheck, V1 wirecheck 40/40, V2 wirecheck and diff check passed. Standards axis independently ran focused V2 suite 28/28. Installed-host smoke checks were builder-reported for preceding fix pass, not independently rerun now. Original full source coverage was recorded in review 7.

## Code-review / Standards, round 9

REQUIRED fix-introduced bug, independently reproduced: retireFilteredStep closes/deletes SQLite rows but src/opencode-v2.ts:63–66 leaves the matching requests map entry added at :175–181. After filtered late start s10/end e11, a later accepted live step for the same assistant message adds s20; waiting.length becomes 2 and e21 is treated unmatched. With later events lacking optional durable sequence (supported live path), recovery cannot look up start and accepted usage remains partial. Executed plugin.setup fixture with providers=['inferway'], durable unmatched e11 then filtered s10, followed by accepted s20/e21 without durable seq: totals turns=0, unmatched=1 (e21); expected turns=1. Existing regression uses durable seq for all later events, allowing SQLite recovery to mask stale in-memory start. Remove only the matched start from requests after successful retirement; add no-sequence same-message live regression. Transaction uses BEGIN IMMEDIATE, guarded close and rollback; targeted retirement retry tests are otherwise sensible. Real host delivery shape for missing optional sequence not independently verified.

## Code-review / Spec, round 9

Reviewed HANDOFF, src/opencode-v2.ts:42–80, src/usage-ledger.ts:500–535 and scripts/v2-restart.test.mjs:511–556. REV-12 addresses the reproduced late-filter issue: exact matched retirement and start closure are transactional, failure is propagated to existing ordered retry, and report refresh is requested. Tests cover late evidence + restart, injected retry, and rollback. No new concrete Spec finding in this bounded fix. Spec axis did not independently rerun suite or host checks. File/SQLite crash atomicity remains unverified.

## Adjudication and gates

Standards finding -> REV-13 [REQUIRED, AC-01/02, FIX_DELTA]: successful retirement fails to remove the corresponding in-memory request. The independently reproduced same-message, no-durable-sequence accepted step is retained as ambiguous indefinitely. Remove only that specific matched request after successful retirement, preserving unrelated requests; verify late filtered end/start followed by a same-message accepted start/end without sequence, including retry/restart and exact accounting. Preserve SQLite transactional guarantees and avoid counting filtered usage.

REV-12 RESOLVED for its initial SQLite/report reproduction, but new REV-13 blocks the same workflow. AC-01 and AC-02 FAIL due to REV-13; AC-03 and AC-04 provisionally PASS for prior tested scenarios; AC-05 FAIL pending fix and fresh independent review. The three retirement tests are meaningful for late evidence, injection and rollback, but miss the real live path without durable sequence. Live provider behavior and file/SQLite crash atomicity remain unverified. No product edits by reviewer.

# Independent review 10 — CHANGES REQUESTED

Revision 2; base and HEAD 4bec795e785706e01bd2afae98954f724979817b; product work uncommitted. Scoped changed files since review: src/opencode-v2.ts and scripts/v2-restart.test.mjs. Exact hunk comparison unavailable without prior uncommitted checkpoint. Fresh independent npm test 171/171, typecheck, V1 wirecheck 40/40, V2 wirecheck and diff check passed. Standards focused V2 suite passed 30/30. Installed-host probes were not independently rerun this round. Source-delta coverage was recorded in review 7.

## Code-review / Standards, round 10

forgetRequest (src/opencode-v2.ts:27–33) removes only the stable matching start and preserves other outstanding starts. Filtered path invokes it only after transactional retirement; accepted path only after deliver and durable hasUsage. New regressions cover late filtered and accepted ends followed by unsequenced same-message usage. No additional concrete blocker identified in this scoped inspection. Overlapping-start behavior is structurally preserved by ID filtering; no independent overlap-with-filter-retirement interleaving or real host probe this round. Focused V2 suite 30/30 passed.

## Code-review / Spec, round 10

Confirmed scoped ordering gap with unsequenced events: src/opencode-v2.ts stores a missing durable seq as -1; recoverPending sorts -1 before earlier retained sequenced event. Independently reproduced stream A end seq11 (start absent), B start and B end with no durable seq, then A start seq10; both accepted, same session, separate message IDs. After cleanup ledger.completedHistory returned B turn 1, A turn 2, pending=0. B was processed while older unresolved A was supposed to block that session. This can misplace route/compaction boundaries and falsely mark reporting complete. Retain ordering uncertainty or block rather than treating -1 as preceding known seq.

## Adjudication and gates

Spec -> REV-14 [REQUIRED, AC-01/04, OBSCURED by preceding fix]: absent sequence sorts before known earlier pending events, permitting B to overtake A with no warning. Preserve known arrival order or explicitly retain uncertainty rather than claim an invented chronology; add public adapter fixture with unresolved A, unsequenced B, then A late start, verifying exact ordering or explicit partial state and route/compaction boundaries. Avoid blocking unrelated sessions and retain records across restart.

REV-13 RESOLVED for both filtered and accepted late-start stale-entry reproductions; exact ID filtering preserves unrelated in-memory candidates by inspection. AC-01/04 FAIL due to REV-14; AC-02/03 provisionally PASS for previously tested cases; AC-05 FAIL pending correction and fresh review. Tests demonstrate post-recovery unsequenced events but not unsequenced events while an earlier unresolved event is pending. Real host missing-sequence behavior and SQLite/file crash atomicity remain unverified. No product code edits by reviewer.

# Independent review 11 — CHANGES REQUESTED

Revision 2; base and HEAD 4bec795e785706e01bd2afae98954f724979817b; product delta uncommitted. Scoped changed files since review: scripts/v2-restart.test.mjs, src/opencode-v2.ts, src/render.ts. Exact uncommitted hunk comparison unavailable. Independent npm test failed 1/173 at scripts/reconcile.test.mjs:90 with 'No unresolved legacy observation for checkpoint'; focused rerun passed. Independent typecheck, V1 wirecheck 40/40, V2 wirecheck and diff check passed. The test failure led to an independently reproduced product defect below. Focused V2 axis run 32/32 passed but misses both new V2 cases. Full source coverage recorded review 7. Installed hosts not independently rerun this round.

## Code-review / Standards, round 11

Two REQUIRED independently reproduced issues: (1) unsequenced compaction creates a global in-memory retry barrier that drops later unrelated-session work at shutdown. With session A unmatched sequenced end, A compaction lacking durable seq, then normal sequenced start/end for session B, cleanup yields A unmatched=1 and B turns=0/input=0 rather than B turn=1. src/opencode-v2.ts throws for missing sequence and global retry queue holds all later stream events. (2) mixed-order group blocks retirement of an exactly identified excluded route, trapping accepted work and regressing REV-12. providers=['inferway']; A unmatched sequenced end, accepted B unsequenced start/end, then A's exact sequenced start from excluded openrouter. Guard blocks group before route inspection, leaving unmatched [[B,-1,inferway],[A,11,'']] and accepted turns=0 indefinitely. A can be retired without deciding relative accounting order; no manual V2 reconciliation exists. The mixed-sequence guard otherwise prevents the tested reversed-history scenario and retains both across restart. Focused V2 restart suite 32/32 lacks both cases. No real host or crash-atomicity verification this round.

## Code-review / Spec, round 11

Examined HANDOFF, recovery grouping/guard in src/opencode-v2.ts:48–102, report wording and public V2 tests. Guard addresses the reproduced mixed missing-sequence reversal by retaining both records, preserves cross-session progress in the covered fixture, and surfaces partial state; no new confirmed Spec finding in scoped changes. Mixed-order retained sessions can remain partial indefinitely because no V2 ordering-evidence import exists, a substantive limitation. Spec axis did not independently execute suite or crash/host checks.

## Adjudication and gates

Standards (1) -> REV-15 [REQUIRED, AC-02/04, FIX_DELTA]: an unsequenced compaction with earlier unresolved events throws into a global in-memory retry queue; unrelated sessions are blocked and queued work can be lost at shutdown. Preserve the compaction and ordering uncertainty durably per session and permit independent sessions to progress; test restart and shutdown with A unresolved/compaction then B usage.

Standards (2) -> REV-16 [REQUIRED, AC-01/04, FIX_DELTA]: mixed-order guard prevents an exactly identified excluded event from being retired. Resolve filtered events without guessing chronology, preserve accepted usage and other candidates, and test the reproduced case across restart.

REV-17 [REQUIRED, AC-03, LATE_ORIGINAL_DELTA]: independently confirmed stale migration cutoff in src/registry.ts:134–163 and src/store.ts:163–171,219–225,275–281. Registry session.stats and store inMemory diverge when put merges into a clone; flush updates only the clone's updatedAt. Controlled 50ms pause before flushing a legacy baseline produced disk cutoff 8326, registry cutoff 8272, and request time 8316. Although request predates persisted cutoff, unresolved=0 and totals rose from input 10/cacheRead 100/turns 1 to input 30/cacheRead 300/turns 2. The failed full-suite checkpoint test is consistent with this race; focused rerun passed. Ensure migration cutoff and totals use the authoritative persisted baseline and quarantine pre-cutover observations; add deterministic delayed flush regression, not just a larger timing margin.

REV-14 RESOLVED for originally reproduced mixed sequenced/unsequenced step pair insofar as both are retained and reported partial; indefinite unresolved state remains a limitation, not complete reconciliation. AC-01 FAIL REV-16; AC-02 FAIL REV-15; AC-03 FAIL REV-17; AC-04 FAIL REV-15/16; AC-05 FAIL due to full-suite failure and outstanding defects. SQLite/file crash atomicity and live provider behavior remain unverified. No product edits by reviewer.

# Independent review 12 — CHANGES REQUESTED

Revision 2; base and HEAD 4bec795e785706e01bd2afae98954f724979817b; product delta uncommitted. Scoped changed files: scripts/v2-restart.test.mjs, src/opencode-v2.ts, src/usage-ledger.ts, test/telemetry.test.ts. Exact prior uncommitted hunk comparison unavailable. Fresh independent npm test 176/176, typecheck, V1 wirecheck 40/40, V2 wirecheck and diff check passed. Focused Standards V2 suite 34/34 passed. Builder reports fresh installed V1/V2 synthetic host loopbacks; not independently rerun this round. Initial full source-delta coverage documented review 7.

## Code-review / Standards, round 12

REQUIRED REV-17 fix-introduced data loss, independently reproduced at ledger API: src/usage-ledger.ts:271–286 replaces supplied in-memory legacy baseline solely because persisted metadata has newer updatedAt, even if local unflushed counters are larger. Fixture: persisted snapshot updatedAt=200 input=10/cacheRead=100/turns=1, supplied legacy baseline cutoff=100 input=20/cacheRead=200/turns=2, then post-cutoff usage input=1/cacheRead=1. recordDetailed returns input=11/cacheRead=101/turns=2, dropping the supplied local 10/100/one turn. A newer snapshot need not demonstrate inclusion of other unflushed values. Preserve conflicting snapshots or mark uncertainty rather than selecting solely by timestamp. Metadata validation also silently ignores snapshots missing any numeric counter and does not check sessionID; reachability through supported historical schemas is not established. Focused V2 restart suite passes 34/34, including new compaction isolation and mixed-filter cases.

## Code-review / Spec, round 12

REV-15 stores unsequenced compaction as -1; mixed-event guard confines blocking to its session. REV-16 removes known filtered ends before ambiguity grouping transactionally. No additional confirmed defect from code review of these deltas. REV-17 newer-cutoff fixture appears addressed for matching persisted state, but independently reproduced larger-unflushed-baseline loss is presently an API-level synthetic edge: metadata cutoff 200 input10/cacheRead100/turns1, supplied baseline cutoff100 input20/cacheRead200/turns2 yields the smaller totals after a pre-cutover observation. Normal host reachability is unverified: ordinary usage initializes session_baseline before updating usage counters. No host or full suite rerun by Spec axis.

## Adjudication and gates

Standards and Spec baseline finding -> REV-18 [REQUIRED, AC-03, FIX_DELTA]: public ledger initialization accepts a valid nonzero baseline, then silently discards some of its totals when a newer metadata snapshot contains smaller counters. Both axes independently reproduced data loss; normal plugin-host provenance of divergent unflushed totals is not established and must not be claimed. Migration is a required risk gate, and this accepted input conflict cannot safely be treated as resolved solely by timestamp. Preserve both inputs or surface an explicit incomplete/conflict state; do not invent attribution. Add deterministic larger-local/smaller-persisted regression plus original stale-cutoff test and unrelated session checks. Snapshot missing-field/identity concerns are NOT VERIFIED, not separate findings.

REV-15 RESOLVED for independently reproduced unsequenced compaction isolation path; REV-16 RESOLVED for the exact excluded-route mixed-order trap; REV-17 RESOLVED for stale cutoff with matching persisted counters, but new REV-18 blocks baseline integrity. AC-01/02/04 provisionally PASS for reviewed scenarios; AC-03 FAIL REV-18; AC-05 FAIL pending fresh fix and independent review. Mixed-order sessions can remain partial indefinitely without V2 ordering-evidence import. Full SQLite/file crash atomicity and live provider behavior remain unverified. No product edits by reviewer.

# Independent review 13 — CHANGES REQUESTED

Revision 2; base and HEAD 4bec795e785706e01bd2afae98954f724979817b; product delta uncommitted. Scoped files: scripts/reconcile.mjs, scripts/reconcile.test.mjs, src/render.ts, src/usage-ledger.ts, test/telemetry.test.ts, test/usage-ledger.test.ts. Exact prior uncommitted hunks unavailable. Independent npm test 178/178, typecheck, V1 wirecheck 40/40, V2 wirecheck and diff check passed; Standards focused ledger/reconciliation 25/25 passed. Installed-host checks not rerun this round. Full original source coverage documented review 7.

## Code-review / Standards, round 13

REV-18 preserves both candidates transactionally in schema v15 and flags session partial; baseline selection validates stored session identity and numeric fields; withSnapshot includes conflict in unresolved count; pruneSession protects conflict; reconcile inspect exposes an allowlist of numeric fields. Later cutoff + supplied baseline is provisional, not necessarily a verified lower bound when candidates cross; it is defensible only while clearly partial and both candidates retained. No supported resolution of baseline conflicts exists, so permanent partial state is a material limitation and cannot be represented as fully reconciled. No other concrete blocker found in bounded source review; migration from all prior real-world schema versions, invalid historical metadata reachability, and cross-file crash atomicity not independently verified. Focused suite 25/25 passed.

## Code-review / Spec, round 13

Separate reviewer-session Spec pass: AC-03 requires structured inspection/export and validated, explicitly requested evidence-based recovery without altering unrelated records. Inspection exposes both candidates, but checkpoint import only resolves individual unresolved_legacy_usage rows and does not resolve legacy_baseline_conflict. Consequently independently sourced evidence cannot clear this newly introduced conflict through a supported operation; even after individual checkpoints are imported, reports remain incomplete indefinitely. Spec subagent was requested but remained pending initialization, so this separate pass was performed in reviewer session rather than claiming a completed independent agent report.

## Adjudication and gates

REV-18 RESOLVED for preservation and visibility of both candidates; REV-19 [REQUIRED, AC-03, FIX_DELTA] remains: provide a supported explicit validated evidence-based baseline-conflict resolution that atomically records provenance, updates totals consistently, preserves unrelated sessions, supports idempotent retry and rejects conflicting or invalid evidence without mutation. Verify reporting/retention before and after resolution and restart. The exact operator interface is an implementation choice. Without it AC-03 recovery is incomplete.

AC-01/02/04 provisionally PASS for reviewed cases; AC-03 FAIL REV-19; AC-05 FAIL pending fix and fresh review. Mixed V2 ordering also has no operator evidence-import operation and may remain partial indefinitely; this is a wider-project limitation. Privacy inspection is sanitized for baseline candidate fields; full SQLite/file crash atomicity and live provider behavior remain unverified. No product edits by reviewer.

# Independent review 14 — CHANGES REQUESTED

Revision 2; base and HEAD 4bec795e785706e01bd2afae98954f724979817b; uncommitted product delta. Scoped files: scripts/reconcile.mjs, scripts/reconcile.test.mjs, src/usage-ledger.ts, test/usage-ledger.test.ts. Exact prior uncommitted hunk comparison unavailable. Fresh independent npm test 183/183, typecheck, V1 wirecheck 40/40, V2 wirecheck and diff check passed. Host probes builder-reported; not independently rerun this round. Full initial source review documented in review 7.

## Code-review / Standards, round 14

Resolving a baseline to fewer turns adjusts SQLite usage turn_index but StatsStore.applyUsage retains historical JSON-only points and merges by turn. Independently reproduced: persisted JSON history turns 1,2,3, provisional baseline turns=3, one post-cutover ledger event, then resolution to turns=1. Fresh store read returned turns=2, history=[[1,legacy],[2,new],[3,legacy]] after conflict cleared. Stale turn 3 remains in reporting. Preserve/reconcile legacy history with evidence or retain explicit incompleteness, and add real session JSON regression.

## Code-review / Spec, round 14

Independently reproduced history loss: legacy JSON contains historical point turn 2 with later timestamp; provisional baseline turns=2, durable post-cutover event turn 3; resolve verified baseline turns=1 (same cutoff) and refresh. mergeHistory deduplicates solely by turn and keeps later legacy point at turn 2, hiding durable post-cutover point from reports although ledger.completedHistory retains it. If legacy timestamp is earlier the opposite point is lost. Repeated refresh cannot repair this. Exact normal-host provenance of a historical point beyond selected baseline is uncertain; the resolution API accepts the condition, and AC-03 requires preserving old records.

## Adjudication and gates

Both reports -> REV-20 [REQUIRED, AC-03/04, FIX_DELTA]: baseline turn-count changes conflict with historical JSON-only history and lead to disappearance or contradictory points after conflict clears. Reject unsafe turn changes absent explicit matching historical evidence, or preserve and explicitly represent ambiguity without truncation; test both timestamp orders, report refresh, restart, checkpoint and compaction interactions. No invented historical attribution.

REV-19 remains OPEN for its full required outcome: transaction and evidence import exist, but conflict resolution can corrupt history. AC-03/04 FAIL REV-20; AC-01/02 provisionally PASS for tested scenarios; AC-05 FAIL pending correction and fresh review. Schema v16, broader migration paths and SQLite/file crash atomicity not exhaustively verified. No product edits by reviewer.

# Independent review 15 — CHANGES REQUESTED

Revision 2; base and HEAD 4bec795e785706e01bd2afae98954f724979817b; uncommitted product delta. Scoped files: scripts/reconcile.test.mjs, src/usage-ledger.ts, test/usage-ledger.test.ts. Exact prior uncommitted hunks unavailable. Fresh independent npm test 185/185, typecheck, V1 wirecheck 40/40, V2 wirecheck and diff check passed. Real host smoke not independently rerun. Original source-delta review recorded in round 7.

## Code-review / Standards, round 15

Guard checks matching SQLite metadata identity, valid history array and JSON-only turn bounds before turn-index/baseline mutation inside BEGIN IMMEDIATE; rejected corrections roll back and preserve conflict. Incompatible history has no supported evidence import, so correction remains partial indefinitely. Guard reads SQLite metadata only; store writes JSON before metadata transaction commits, so crash/rollback can leave newer JSON history than checked snapshot. Cross-file crash atomicity remains unverified; guard cannot establish integrity in that state. No real host tests this round.

## Code-review / Spec, round 15

Guard addresses prior collision when SQLite session_metadata matches JSON. Residual crash-consistency issue: session JSON is renamed before metadata transaction commits; process death between those steps can leave newer JSON history and older metadata. resolveLegacyBaseline validates only SQLite snapshot and may approve a shift despite a conflicting JSON-only point solely in newer file; subsequent refresh reads JSON and mergeHistory can drop one point. Concrete simulated state: metadata.history=[], live JSON contains JSON-only turn 2, provisional baseline turns2, resolved turns1, post-cutover event shifts turn3 to turn2. Exact crash window was code-traced, not independently executed. No historical-evidence import means verified incompatible legacy cases remain indefinitely partial; AC-03 requires evidence-based recovery. No other confirmed scoped finding.

## Adjudication and gates

REV-20 remains OPEN [REQUIRED, AC-03/04, FIX_DELTA]: SQLite-only snapshot guard may approve a correction against stale metadata while live session JSON contains incompatible history after the documented file/SQLite crash window. Under shared lock validate both sources or preserve explicit uncertainty; regression should simulate divergence and show no loss through refresh/restart. Crash window is code-traced, not claimed independently reproduced.

REV-21 [REQUIRED, AC-03, FIX_DELTA]: incompatible history causes irreversible supported-operation rejection; no historical evidence import can resolve it. Provide validated, explicit, evidence-backed recovery preserving original historical records and audit, with atomic rollback/idempotence and unrelated session protection. Do not manufacture attribution. REV-19 remains OPEN for full evidence-based recovery. AC-03/04 FAIL REV-20/21; AC-01/02 provisionally PASS; AC-05 FAIL pending correction and independent review. Mixed V2 ordering evidence import remains outstanding. Live provider behavior and full cross-file crash atomicity remain unverified. No product edits by reviewer.

# Independent review 16 — CHANGES REQUESTED

Revision 2; base and HEAD 4bec795e785706e01bd2afae98954f724979817b; uncommitted product delta. Scoped files: scripts/reconcile.mjs, scripts/reconcile.test.mjs, src/store.ts, src/usage-ledger.ts, test/usage-ledger.test.ts. Exact previous uncommitted hunk comparison unavailable. Fresh independent npm test 189/189, typecheck, V1 wirecheck 40/40, V2 wirecheck and diff check passed. Installed synthetic host probes builder-reported, not independently rerun this round. Initial full source coverage recorded in review 7.

## Code-review / Standards, round 16

Both live JSON and SQLite snapshots checked under ledger lock; explicit replacement validated, archived and committed with resolution, identical retries compare baseline/history/evidence, and store refresh reapplies verified history after merging stale active state. Inspection projects history to numeric fields; original histories retained raw in SQLite for audit, so arbitrary fields in preexisting history remain stored but are not returned by sanitized inspect. No independently substantiated new blocker in bounded pass. Real-host, all migration paths and cross-file crash atomicity not independently run; V2 mixed-order evidence import remains outstanding.

## Code-review / Spec, round 16

Guard checks both committed metadata and live JSON under SQLite lock; explicit replacement stored transactionally, inspect sanitizes archived points, retries compare both evidence inputs, selected history reapplied after stale merges. Independently reproduced two-store stale-active loss: active B reads session and adds an unflushed JSON-only turn-2 point; A initializes conflict and resolves with explicit replacement history points:[]; B flushes after resolution. Session JSON contains only shifted authoritative new turn 2, while archived original_json contains empty ledger and session points; B's unflushed point disappears from both JSON and audit. Normal-host reachability of newly added ID-less point is unverified: normal registry history additions have message IDs, so such a point would ordinarily be loaded from legacy disk and absent from persisted sources only after prior concurrent change/crash or another transition.

## Adjudication and gates

Spec -> REV-22 [REQUIRED, AC-03, FIX_DELTA]: verified-history replacement overwrites unarchived JSON-only history held by another active StatsStore. The supported two-store interleaving loses a supplied point and clears conflict; normal host provenance remains unverified. Preserve original active-state evidence or surface conflict durably rather than silently discard; test two stores, resolution, stale flush, audit, restart, and unaffected sessions. Do not guess attribution. REV-20/21 remain OPEN for full preservation/recovery until corrected. AC-03 FAIL REV-22; AC-01/02/04 provisionally PASS for tested paths; AC-05 FAIL pending fix and independent review. V2 mixed-order evidence import remains unavailable; live-provider behavior and full cross-file crash atomicity unverified. No product edits by reviewer.

# Independent review 17 — CHANGES REQUESTED

Revision 2; base and HEAD 4bec795e785706e01bd2afae98954f724979817b; product work uncommitted. Scoped files: scripts/reconcile.mjs, scripts/reconcile.test.mjs, src/store.ts, src/usage-ledger.ts, test/usage-ledger.test.ts. Exact prior uncommitted hunks unavailable. Independent npm test 190/190, typecheck, V1 wirecheck 40/40, V2 wirecheck and diff check passed. Builder reported an earlier intermittent full-suite `UsageLedger is not a constructor`; focused and subsequent full runs passed but cause is not established. Builder reports installed host loopbacks; not independently rerun now. Full original-delta review recorded round 7.

## Code-review / Standards, round 17

No additional concrete blocker substantiated in bounded pass. Capture occurs before turn-key disk merge in flush and during snapshot application; audit filters known historical/audited points and retains unresolved rows, with partial flags and retention protection. resolveLateHistory snapshots current sources and revises under BEGIN IMMEDIATE, archives prior/late evidence, and old imports do not clear subsequent late rows. Inspect sanitizes numeric history points; raw originals remain in SQLite intentionally. Normal-host origin of newly created ID-less points and cross-file crash atomicity remain unverified. Earlier transient constructor failure remains unexplained.

## Code-review / Spec, round 17

Confirmed derived-report capture gap: src/store.ts:348–352 calls mergeSessions(session, live) before refreshUsage(combined), so a same-turn merge can discard an unflushed live legacy point before archiveUnexpectedLegacyHistory sees it. Independently reproduced two-store synthetic setup: choose another session as stale store.lastActive, append unflushed JSON-only turn2 at=1 to s, resolve baseline with history replacement [], then call staleStore.writeDerived() without flushing s. Aggregate shows authoritative new turn2 with accountingUnresolved=0; ledger late count=0, while live s.history still contains unarchived differing point. Report claims complete despite known in-memory late history; crash before flush can lose point. Normal-host provenance of a newly created ID-less point remains unverified. Capture live history before merge for every session under report lock.

## Adjudication and gates

Spec -> REV-23 [REQUIRED, AC-03, FIX_DELTA]: derived reports merge before capture and can suppress a same-turn unflushed historical point and its partial warning. Capture/retain original live evidence before any turn-key merge, ensure unresolved status/report convergence and test two stores, another lastActive session, both timestamp orders and restart. REV-22 remains OPEN for full capture path until fixed. AC-03 FAIL REV-23; AC-01/02/04 provisionally PASS for tested scenarios; AC-05 FAIL pending fix, fresh review and investigation of earlier unexplained constructor failure. V2 mixed-sequence evidence import, normal-host provenance, live-provider behavior and full SQLite/file crash atomicity remain unverified. No product edits by reviewer.

# Independent review 18 — CHANGES REQUESTED

Revision 2; base and HEAD 4bec795e785706e01bd2afae98954f724979817b; product work uncommitted. Scoped files: src/store.ts, scripts/reconcile.test.mjs; exact prior uncommitted hunks unavailable. Independent npm test 191/191, typecheck, V1 wirecheck 40/40, V2 wirecheck and diff check passed. Focused Standards reconciliation suite 19/19 passed. Synthetic hosts builder-reported; earlier intermittent module-constructor test failure remains unexplained. Full initial-delta review documented round 7.

## Code-review / Standards, round 18

REQUIRED fix-introduced rollback risk: writeDerived holds SQLite transaction while refreshUsage(live) archives unexpected live history and then replaces live.history with verified/ledger history. If any later aggregate/summary/graph write fails, withGlobalSnapshot rolls back the archive, but live object mutation is not rolled back. The next retry no longer sees the lost unflushed point. Same hazard exists in flush: archive before applyUsage, which replaces history before writeAtomic/metadata/COMMIT; later failure rolls back SQLite while leaving memory cleared. Code-traced, not independently runtime reproduced. Test injected report and session-write failure with a point present only in live memory.

## Code-review / Spec, round 18

Reviewed writeDerived, applyUsage/snapshot locking, late-history revision/retention and new tests. Premerge refresh now archives live points under global transaction before merge, addressing prior timestamp-sensitive case; both timestamp orders and different lastActive covered. No new confirmed Spec finding in scoped delta. Full tests/host checks not independently rerun by Spec axis; intermittent module-constructor failure and general SQLite/file crash atomicity remain unverified.

## Adjudication and gates

Standards -> REV-24 [REQUIRED, AC-02/03, FIX_DELTA]: rollback of SQLite after in-place mutation of live session state can lose the only unflushed historical evidence. Preserve original state until commit or restore on rollback; test report publication and session flush failure, retry, persisted late conflict/partial status and restart. REV-23 addressed for successful report publication; REV-22 remains OPEN for failure paths. AC-02/03 FAIL REV-24; AC-01/04 provisionally PASS; AC-05 FAIL pending fix and review. Earlier `UsageLedger is not a constructor` was reported transiently by builder and remains unexplained. Live-provider behavior and full cross-file crash atomicity unverified. No product edits by reviewer.

# Independent review 19 — CHANGES REQUESTED (verification incomplete)

Revision 2; base and HEAD 4bec795e785706e01bd2afae98954f724979817b; uncommitted product delta. Scoped files: src/store.ts, scripts/reconcile.test.mjs. Exact prior uncommitted hunk comparison unavailable. Independent npm test 191/191, typecheck, V1 wirecheck 40/40, V2 wirecheck and diff check passed. Builder reports V1/V2 synthetic host loopbacks; not independently rerun this round. Initial full source-delta review documented round 7.

## Code-review / Standards, round 19

Reported rollback hazard addressed for reviewed paths: flush clones live stats and Object.assigns into existing object only after withSnapshot returns; derived reports clone live/current before refresh inside global transaction. Public fixture injects aggregate rename and session rename failures, verifies rolled-back late archive and preserved original live point, then retries. Top-level object identity preserved on success. No additional concrete blocker found. Commit-time failure and Bun structuredClone behavior not independently injected/tested by this axis; cross-file atomicity remains a limitation.

## Code-review / Spec, round 19

Cloned drafts preserve existing top-level session object until SQLite transaction commits; report copies avoid losing unflushed history on rollback; fixtures exercise rename failures. No new confirmed scoped issue. Independently injected a post-file-write/pre-commit error by throwing inside original withSnapshot transaction after callback. With derived publication suppressed, flush returned false, live stale history remained length 1 and SQLite late-history count remained 0 after rollback, although disk already contained replacement authoritative history. Restoring and retrying flush succeeded and late-history count became 1. The in-process retry preserves the point; a crash during file/ledger divergence before retry can lose sole unflushed evidence. This is a real crash-window limitation, not proof of cross-file atomicity.

## Adjudication and gates

REV-24 RESOLVED for report/session rename failures and injected pre-commit rollback while process remains alive. REV-22/23 RESOLVED for reviewed successful and retry cases, subject to crash-window limitation. AC-01 through AC-04 provisionally PASS for tested paths. AC-05 NOT VERIFIED: builder previously reported intermittent full-suite `UsageLedger is not a constructor`; multiple passing reruns do not establish cause or whether change introduced it. Quarkloop approval requires no unexplained new failures; investigate and document reproducible cause/baseline before approval. Bun structuredClone compatibility is supported by builder-reported host smoke, not independently rerun. Mixed-sequence V2 evidence import, live-provider behavior and full SQLite/file crash atomicity remain outstanding. No product edits by reviewer.

# Independent review 20 — APPROVED (accounting milestone)

Revision 2; base and HEAD 4bec795e785706e01bd2afae98954f724979817b; product work uncommitted, including untracked files. Helper check-git reports no product file changes since round 19. No immutable checkpoint commit exists for independent byte-level comparison; helper fingerprints and current worktree form the review fixed point. Fresh independent typecheck and diff check passed. Independent round 19 current-tree npm test 191/191, V1 wirecheck 40/40 and V2 wirecheck passed; subsequent three sequential fixed-tree full runs each passed 191/191, plus focused fixture passed (builder evidence). Installed V1 synthetic loopback was independently exercised in round 6; builder reports V1/V2 synthetic loopbacks in later cycle. Full original human-written delta independently covered by both axes in round 7.

## Code-review / Standards, round 20

Verification-only pass: helper reports no product changes since round 19, although no immutable round-19 checkpoint exists. Earlier clone-then-commit review and rename rollback fixture cover tested cases; pre-commit injection in round 19 showed in-process retry retains the point. Fixed-tree suite and wire/type/host evidence is adequate for exercised paths, not proof of full SQLite/file crash atomicity or live-provider behavior. Earlier intermittent `UsageLedger is not a constructor` remains unexplained; editing during that run is observed but not proven causal. No new product finding.

## Code-review / Spec, round 20

Verification-only pass: AC-01–04 remain satisfied for reviewed scenarios, with mixed-sequence V2 events potentially indefinitely partial due to no ordering-evidence import. Handoff records three sequential fixed-tree full runs 191/191 and an independent round-19 fixed-tree 191/191, plus round-19 wire/type/diff and synthetic host checks. Earlier constructor error remains unexplained; an edit occurred during that run but causation is not established. Injected post-write/pre-commit rollback showed running-process retry succeeds while disk/SQLite crash atomicity remains unverified. No new scoped Spec finding.

## Adjudication and gates

No new required findings; REV-24 and earlier required findings resolved for their reviewed reproduction paths. AC-01–04 PASS for frozen contract with explicitly partial unmatched/ambiguous data. AC-05 PASS for fixed-tree proof: the failing run overlapped a test-file edit and is not valid fixed-tree failure evidence; no causal explanation is claimed, and the error remains a reliability risk. Three consecutive isolated fixed-tree passes and independent round-19 pass support current-tree verification. Independent round-19 commit-equivalent rollback injection showed live evidence survives and retries in-process; a crash after JSON publication and before retry remains a documented cross-file atomicity limitation. Missing V2 ordering-evidence import can leave affected sessions partial indefinitely and is outstanding broader work. Live-provider behavior and complete crash atomicity not established. APPROVED is limited to this accounting contract, not a full-project, release or publication approval. No product edits by reviewer.
