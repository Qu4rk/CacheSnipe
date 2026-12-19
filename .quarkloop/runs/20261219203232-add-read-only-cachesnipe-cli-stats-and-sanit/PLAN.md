# Read-only CLI statistics and export

## Origin and goal
The approved Astra and GitHub 2.0 plans require a standalone CLI with statistics and JSON export. This first CLI slice delivers `cachesnipe stats --last 7d` and `cachesnipe export --format json`; subsequent slices still must deliver doctor, compare, why, verify, benchmark, OpenCode commands, safe reset/archive, mixed-order reconciliation, CI, README and the release. Accounting base e4868ef is independently approved with documented limitations.

## Non-goals
Do not send provider requests, change OpenCode configuration or mutate statistics. Do not infer provider-billed savings or claim a causal improvement. Do not include raw prompts, frozen content, filesystem paths, hashes or notes in the default JSON export.

## Repository evidence and baseline
`package.json` has no bin entry; `scripts/reconcile.mjs` and `scripts/verify.mjs` are existing Node CLI tools. `aggregate.json`, `summary.txt`, and per-session JSON are plugin-generated snapshots; SQLite usage is authoritative and snapshots may lag active sessions. `src/render.ts` already prints partial/unavailable states. Node >=22.13 is required by the project. Base checks on approved accounting tree: 191 tests, typecheck, both wire checks, and synthetic V1/V2 host probes passed; one earlier changing-tree constructor error remains unexplained. The real V1 harness is temporary. No CI workflows exist.

## Invariants and risks
The CLI must be read-only even when the stats directory or ledger is absent. Reading snapshot files must not create SQLite sidecars, write reports, expose prompt contents, or silently interpret missing metrics as zero. Session timestamps filter whole sessions by last update; a session crossing the threshold includes all recorded usage, not just usage within that period. Reports derived from stored snapshots must say they can lag and are not a live ledger query. Preserve partial and unavailable coverage; avoid aggregating percentages or costs in misleading ways. Unsafe input or corrupted files should fail clearly rather than print fabricated totals; identifiers in output must be path-safe.

## Design
Add a small Node entrypoint under scripts and a package `bin` entry. Read the existing aggregate snapshot without opening SQLite. If missing, print a clear no-snapshot message; do not initialize storage. For `stats`, support `--last Nd` and `--stats-dir`; render per-session route, updated time, turns, cache read/miss with explicit partial/unavailable coverage and include a freshness caveat. For `export --format json`, emit a versioned allowlisted document containing session ID, route/model/variant/segments, timestamps, counts, host-reported cost and coverage/unresolved state, but omit raw prompt/system content, directory, frozen blocks, hashes, notes and unknown properties. Preserve missing numeric/coverage fields as null/unavailable. Use strict validated session records; no changes to snapshots. Provide `--help`, useful nonzero failures for unknown commands/options, malformed duration, corrupted aggregate, or unsupported format. No generated benchmark or invented output.

## Testing seams
Run the executable via Node from isolated temporary directories. Fixtures contain distinct known complete, partial and unavailable sessions and injected secret-like content; expected output is hand-authored. Compare directory contents and file metadata before/after. Verify missing directory, corrupt JSON, malformed duration and unusual paths, `--last` threshold at exact boundary with controlled clock seam or deterministic fixture, export allowlist and JSON parseability, and `npm pack --dry-run` bin inclusion. Tests must detect leakage and silent numeric zero substitution.

## Acceptance criteria
- AC-01 REQUIRED: CLI `stats` and `stats --last Nd` show appropriate full sessions and route/counters with coverage and explicit stored-snapshot freshness; no unsupported savings claims.
- AC-02 REQUIRED: CLI JSON export preserves accurate observed numbers/partial states and excludes sensitive prompt, path, frozen state, hashes, notes and arbitrary unknown fields.
- AC-03 REQUIRED: Missing data is reported honestly; malformed/unsafe inputs and corrupted snapshots fail without modifying files; missing stats dir stays absent.
- AC-04 REQUIRED: package bin runs after a clean temporary install/pack using only declared package contents, with reproducible docs for these commands.
- AC-05 REQUIRED: focused CLI fixtures, full suite, typecheck, both wire checks, package smoke, git diff --check and independent Quarkloop review pass. No live model request in this slice.

## Implementation steps
1. Establish exact current snapshot shapes and installed-command conventions; write failing CLI tests for stats, export, privacy, filtering and read-only behavior.
2. Implement validated allowlist and snapshot reader, CLI entrypoint and bin packaging. Preserve partial/missing fields and explain session-based range semantics.
3. Document only shipped CLI commands in a small usage file or existing documentation, run the verification matrix and hand off for independent Standards and Spec review.

## Verification matrix
Mandatory: `npm run typecheck`, `npm test`, `npm run wirecheck`, `npm run wirecheck:v2`, `git diff --check`, targeted CLI tests and isolated `npm pack`/install smoke. Tests use temporary directories; no keys or network model calls. Clean package smoke must execute the installed binary, not only the source script. Independently review each changed line and privacy/read-only behavior.

## Open decisions
None blocking. CLI initially reads derived snapshots; freshness and whole-session range limitations must be visible. Full standalone diagnostic/benchmark scope remains outstanding and will be separate vertical runs.
