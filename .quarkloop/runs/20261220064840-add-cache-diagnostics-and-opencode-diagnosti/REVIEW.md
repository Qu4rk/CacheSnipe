# Independent review 1 — CHANGES REQUESTED

Revision 1; base and HEAD 0eddb97cc626b2c25c99084d290e0679406392a8; uncommitted product delta, including untracked files. Both independent axes reviewed changed hunks and new commands, diagnostics implementation/tests and documentation. Fresh independent npm test 205/205, typecheck, V1 wirecheck 40/40, V2 wirecheck and diff check passed. No live provider calls; package and installer checks run as part of suite.

## Code-review / Standards

Doctor only inspects config.plugin at scripts/diagnostics.mjs:18 and warns registration missing for OpenCode V2 configs using `plugins: [{package: ...}]`; checked-in scripts/hostcheck-v2.py uses this supported form. Independently executed valid temporary V2 `{plugins:[{package:'cachesnipe'}]}` and observed 'registration not recognized'. Also installed /cache-doctor passes only --stats-dir and ignores installer-selected custom config directory, diagnosing default configuration instead. Add V2 registered package and file-path fixtures and custom-path command integration.

## Code-review / Spec

Doctor ignores V2 registration because it reads only config.plugin, while supported V2 host configuration uses plugins objects; valid V2 package fixture returns 'registration not recognized' (AC-01). Installer-selected --config-dir is not rendered into /cache-doctor; command invokes doctor with stats directory only, so it diagnoses a different location from the one the installer wrote (AC-01/04). Full changed delta and untracked diagnostic scripts, commands and tests reviewed.

## Adjudication and gates

Both axes -> REV-01 [REQUIRED, AC-01]: recognize supported V2 plugin registration, including package and installed file URL forms, without printing configuration values or secrets. Verify executable doctor on JSON/JSONC and V1/V2 fixtures.

Both axes -> REV-02 [REQUIRED, AC-01/04]: render the installer-selected config directory into installed /cache-doctor using safe path encoding. Execute the generated command with a custom path and ensure it checks that location without mutating config or leaking content.

AC-01 FAIL REV-01/02; AC-02/03 PASS for exercised diagnostic cases; AC-04 FAIL REV-02; AC-05 FAIL pending corrections and fresh review. Existing tests cover V1 JSONC parsing and token replacement but not V2 registration or actual custom-config command execution. No product edits by reviewer.

# Independent review 2 — APPROVED (diagnostics milestone)

Revision 1; base and HEAD 0eddb97cc626b2c25c99084d290e0679406392a8; uncommitted product delta, including untracked files. Scoped files since review: commands/cache-doctor.md, scripts/diagnostics.mjs, scripts/diagnostics.test.mjs, scripts/install.mjs, scripts/install.test.mjs. Exact prior uncommitted hunks unavailable without checkpoint. Parent added the requested test-only regressions during this review; both axes and reviewer inspected the resulting latest tests and independently executed focused suite 5/5. Reviewer reran latest-tree npm test 205/205, typecheck, V1 wirecheck 40/40, V2 wirecheck and diff check. Initial full changed-delta coverage recorded review 1.

## Code-review / Standards, round 2

Doctor now inspects both plugin and plugins and extracts object package. Installed doctor receives encoded config-dir via existing shellPath. Updated diagnostics tests cover V2 package in JSONC and local file URI in JSON; installer test executes generated doctor with metacharacters in custom config path and checks recognition. Independent focused tests 5/5 passed. No further concrete scoped blocker; Standards did not independently run full suite or installed V2 host.

## Code-review / Spec, round 2

Source addresses both reported defects. Updated tests execute rendered doctor with quote/backtick/command-substitution custom config path, confirm registration and no injection; V2 package is checked in JSONC and local file URL in JSON. Independent focused diagnostics/installer suite 5/5 passed. Prior coverage concern resolved; no new scoped finding.

## Adjudication and gates

REV-01 RESOLVED: both config forms recognized. REV-02 RESOLVED: installed command targets selected config path safely. Reviewer additionally executed a disposable local-file V2 config in both JSON and JSONC and installed command with metacharacter-bearing config and stats paths: exit 0, both registrations recognized, no injection or printed secret. AC-01–05 PASS for tested contract. Package acquisition and live provider behavior were not tested; no live model requests made. Approval covers diagnostics slice only, not full project or release. No product edits by reviewer.
