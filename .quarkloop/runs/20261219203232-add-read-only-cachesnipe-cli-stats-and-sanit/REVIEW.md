# Independent review 1 — CHANGES REQUESTED

Contract revision 1; base and HEAD e4868efe686317f9cff7680cbfbc6a194c43bb83. Product delta is uncommitted and includes untracked files. Both independent axes read every changed product hunk and the complete new CLI, tests and documentation: package.json, package-lock.json, scripts/install.mjs, scripts/cachesnipe.mjs, scripts/cli.test.mjs and docs/CLI.md. Fresh independent npm test 197/197 (including focused CLI and staged offline pack/install smoke), typecheck, V1 wirecheck 40/40, V2 wirecheck and git diff --check passed. Node v22.13 minimum was not independently exercised. The staged source smoke links preinstalled dev dependencies; it does not establish clean network acquisition of build dependencies. No live model requests were made.

## Code-review / Standards

The export identity allowlist at scripts/cachesnipe.mjs:10–14 permits absolute filesystem paths as providerID/modelID/variant (`/Users/alice/private` passes the regex), and sanitizeSession/segments copy those strings directly to default export and stats. Thus path values injected into route fields leak despite the no-path privacy guarantee. Independently confirmed sanitizeSession returns the path verbatim. Validate route identifiers against a supported route grammar including path-shaped absolute/traversal rejection and add malicious allowlisted-field tests while preserving ordinary slash-separated model IDs. Focused CLI suite 6/6 passed but privacy fixtures place secrets in dropped fields, not allowed identity values.

## Code-review / Spec

identity() allows arbitrary absolute and traversal-like paths as providerID/modelID/variant because `/`, `.`, letters etc pass regex. Snapshot `{sessionID:'s',modelID:'/Users/alice/private',providerID:'x'}` is accepted and JSON export prints the filesystem path verbatim (stats also prints it), conflicting with AC-02 no filesystem paths and AC-03 unsafe/corrupt input rejection. Same for segment route fields. Independently executed sanitizer confirmation. Prevent path-shaped absolute/traversal values while preserving legitimate namespaced routes.

## Adjudication and acceptance

Both axis reports -> REV-01 [REQUIRED, AC-02/03, PRIVACY]: reject path-shaped absolute and traversal identities in top-level and segment route values without echoing private data, while preserving legitimate namespaced model IDs. Add executable stats/export regressions using sensitive path values in each allowlisted route field and verify snapshot is unchanged.

AC-01 PASS for exercised fixtures; AC-02 FAIL REV-01; AC-03 FAIL REV-01; AC-04 PASS for staged offline pack/install smoke with documented dependency-acquisition limitation; AC-05 FAIL pending fix and fresh independent review. Existing privacy tests correctly cover omitted free-form fields but do not detect malicious content in allowed identity fields. No product edits by reviewer.

# Independent review 2 — APPROVED (read-only CLI milestone)

Revision 1; base and HEAD e4868efe686317f9cff7680cbfbc6a194c43bb83; product delta uncommitted including untracked files. Scoped files since review: scripts/cachesnipe.mjs and scripts/cli.test.mjs. Exact uncommitted hunk comparison unavailable without checkpoint. Fresh independent npm test 198/198, typecheck, V1 wirecheck 40/40, V2 wirecheck and git diff --check passed; suite includes staged offline pack/prepack/install smoke. Standards independently ran focused executable privacy fixture 1/1 (48 field/path/command combinations). Full initial-delta line review recorded round 1.

## Code-review / Standards, round 2

Route guard rejects the reproduced absolute Unix path and tested Windows/file/traversal variants without echoing values; top-level and segment identity fields share guard and namespaced IDs remain accepted. Executable regression covers both commands and read-only behavior. No additional concrete blocker in bounded review. Relative paths and arbitrary secret strings can be indistinguishable from legitimate model IDs, so universal secret/path detection is not established. Node 22.13 and clean dev-dependency acquisition not independently verified.

## Code-review / Spec, round 2

Previously reproduced absolute-path leak is addressed, including top-level and segment identities in both commands without echoing rejected values; legitimate namespace anthropic/claude-sonnet-4.5 passes. No new confirmed scoped finding. Relative strings may be both paths and valid model namespaces; the grammar cannot guarantee removal of arbitrary sensitive strings intentionally inserted into route fields. Spec axis did not independently run suite or Node 22.13/acquisition checks.

## Adjudication and gates

REV-01 RESOLVED for absolute and traversal path cases: common guard rejects values without echo, executable tests cover fields and both commands, and namespace compatibility is demonstrated. AC-01–05 PASS for reviewed contract and available test environment, including installed packaged binary. Package preparation uses staged source with preinstalled dev dependencies, so clean network acquisition is not proven; Node v22.13 minimum not independently exercised. Output identifiers cannot distinguish every path-like relative string or arbitrary secret from legitimate route IDs: do not promise universal detection. Approval covers the read-only CLI slice, not remaining CLI commands or full-project publication. No product edits by reviewer.
