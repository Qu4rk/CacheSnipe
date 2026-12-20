# Independent review 1 — CHANGES REQUESTED

Revision 1; base and HEAD b8e0af2992d73311cb973ee2f6618694f1d8494f; product delta uncommitted including untracked CLI tests. Initial independent axes reviewed docs/CLI.md, scripts/cachesnipe.mjs, scripts/cli.test.mjs and scripts/cli-verify.test.mjs, plus delegated scripts/verify.mjs. Fresh independent full npm test, typecheck, V1 wirecheck 40/40, V2 wirecheck and diff check passed on the initial tree. Parent then modified verifier and test fixtures during this review; reviewer inspected final modifications and independently ran focused CLI suite 14/14. A fresh full suite on that final tree has not been run. No reviewer product edits.

## Code-review / Standards

Initial verifier falsely reported `matched` and exit 0 under --require-match for numeric matches with accountingUnresolved=1 and partial coverage; independently reproduced using public CLI and temporary V1 SQLite. Existing verifier ignored accountingUnresolved, unmatchedSteps, conflictingSteps and coverage. Parent added a fix during review; explicit partial and unresolved states are now considered. Initial staged package smoke only checked verify --help and lacked synthetic database execution; parent added installed-binary synthetic fixture during review. No independently completed final-tree full suite.

## Code-review / Spec

Plan requires CLI subprocesses against synthetic SQLite fixtures including installed package. Initial CLI test covered only help/invalid arguments and package smoke only help; parent added public success/mismatch/missing/partial and installed synthetic DB tests during review. Reviewer inspected latest test changes and focused suite passed. No independent complete final-tree review by this axis after parent edits.

## Adjudication and gates

REV-01 [REQUIRED, AC-01, OBSCURED]: final verifier fix treats absent coverage as acceptable (`plugin.coverage?.[field] !== undefined`), allowing legacy or incomplete numeric snapshots with unknown input/cache field coverage to report `matched` and satisfy --require-match. This silently asserts a complete comparison without evidence. Treat missing, invalid, partial or unavailable relevant coverage and unresolved/conflicting/unmatched counts conservatively as partial; include explicit complete-coverage success, missing-coverage legacy and partial cases through public CLI and installed binary. Parent accepted this direction during review. Initial explicit partial false-match is addressed for the tested state; revised guard requires further independent review.

REV-02 [REQUIRED, AC-03]: latest verifier and tests changed while reviewer ownership was held; full test/typecheck/wire/diff proof on final tree is not established. Run required full ladder after fixes and hand off stable tree for both axes. Initial packaged synthetic verification gap was addressed by parent-added fixture, reviewed and focused 14/14 passed.

AC-01 FAIL REV-01; AC-02 provisionally PASS for focused installed synthetic binary fixture; AC-03 FAIL REV-02. Live provider calls were not made. Node 22.13 minimum and network dependency acquisition remain unverified.

# Independent review 2 — CHANGES REQUESTED

Revision 1; base and HEAD b8e0af2992d73311cb973ee2f6618694f1d8494f; product work uncommitted including untracked CLI fixture. Files changed since review: scripts/cli-verify.test.mjs, scripts/verify.mjs, scripts/verify.test.mjs; exact prior uncommitted hunks unavailable. Fresh independent npm test 207/207, typecheck, V1 wirecheck 40/40, V2 wirecheck and diff check passed, including packaged synthetic database smoke. Initial full source review recorded round 1.

## Code-review / Standards, round 2

Independently reproduced malformed unresolved-state bypass: scripts/verify.mjs guard treats a flag only if `typeof n === 'number' && n > 0`. A matching snapshot with complete coverage but accountingUnresolved='1' returns comparison matched and --require-match exit 0. Negative numbers and objects similarly bypass. Validate supplied flags as nonnegative safe integers and mark partial/unreadable on invalid; missing fields may follow documented legacy policy. Missing/partial relevant coverage now correctly produces partial. Public and packaged fixtures cover normal status and delegation.

## Code-review / Spec, round 2

Synthetic DB and actual installed verify now address prior package-test gap; absent coverage correctly makes comparison partial. Independently reproduced accountingUnresolved='1' with otherwise matching counters and complete coverage returning matched; malformed conflictingSteps/unmatchedSteps similarly ignored. Handoff explicitly required invalid flags conservative. Corrupt/external snapshots are the reproducible context; no claim normal producer emits them.

## Adjudication and gates

Both reports -> REV-01 remains OPEN [REQUIRED, AC-01]: missing coverage is now handled but invalid unresolved-state flags can produce a false complete match. Reject invalid supplied flags or mark partial; preserve legitimate legacy absence policy and test each flag for malformed/negative values with matching complete totals through public CLI. REV-02 RESOLVED: stable final-tree full ladder and packaged synthetic verification passed. AC-01 FAIL REV-01; AC-02 PASS packaged synthetic fixture; AC-03 FAIL pending correction and fresh review. No live provider calls, Node 22.13 minimum and clean network dependency acquisition unverified. No product edits by reviewer.

# Independent review 3 — APPROVED (verify CLI milestone)

Revision 1; base and HEAD b8e0af2992d73311cb973ee2f6618694f1d8494f; product delta uncommitted. Scoped changed files since review: scripts/cli-verify.test.mjs and scripts/verify.mjs; exact prior uncommitted hunk comparison unavailable without checkpoint. Independent npm test 207/207, typecheck, V1 wirecheck 40/40, V2 wirecheck and diff check passed including packaged synthetic DB smoke. Standards focused verifier tests 9/9 passed. Original-delta source coverage recorded review 1.

## Code-review / Standards, round 3

Every supplied unresolved flag other than safe integer zero is treated partial, including string, negative, null and booleans; missing fields retain legacy behavior. Public regression checks invalid values for accountingUnresolved; shared predicate covers conflictingSteps and unmatchedSteps, though durable direct fixtures for those two are absent. Focused verifier suite 9/9 passed. No further concrete scoped defect.

## Code-review / Spec, round 3

The invalid/nonzero guard fixes the prior false match, while absent flags retain documented treatment. Independent disposable public CLI synthetic DB tests for each of conflictingSteps and unmatchedSteps with '1', -1, null and false returned exit 1 and JSON comparison partial (8/8). Durable fixture directly exercises accountingUnresolved; all three use the same guard. No new scoped defect.

## Adjudication and gates

REV-01 RESOLVED: missing/partial coverage and malformed/nonzero supplied flags no longer yield complete match. REV-02 remains resolved for stable full ladder and installed synthetic DB verification. AC-01–03 PASS for reviewed contract and available environment. Node 22.13 minimum and clean network dependency acquisition remain unverified; no live provider calls. Approval is limited to CLI verify slice, not full project or release. No product edits by reviewer.
