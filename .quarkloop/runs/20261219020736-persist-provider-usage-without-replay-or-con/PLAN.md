# Provider accounting and honest legacy migration — revision 2

## Origin and goal

Implement the accounting milestone in the two approved CacheSnipe 2.0 plans: accurate, durable cross-process usage for DeepSeek, OpenCode-hosted, Inferway and OpenRouter routes, with honest handling of incomplete legacy evidence. The initiative still includes the CLI, benchmark, GitHub refresh and release; this revision does not remove those goals. Revision 1 is preserved in PLAN.rev1.md.

## Non-goals

Do not manufacture historical message attribution, infer provider-billed cache data from an absent host field, alter prompts for unverified providers, or publish as part of this accounting milestone.

## Repository evidence and baseline

Base 4bec795 had 82 passing tests but process-local usageSeen and JSON maxima lost concurrent distinct observations and double-counted replays. Current uncommitted work introduces a versioned SQLite ledger, coverage, segments and V1/V2 adapter. Node and Bun SQLite APIs differ: the installed V1 host uses Bun 1.3.14; an isolated real-host synthetic ledger probe passed. Latest current-tree checks were 118 tests, 40 V1 wire checks and simulated V2 wire check passing. Actual installed V2 host needs a fresh isolated check. Inspect the full working diff and untracked product files before review.

## Invariants and risks

An old aggregate-only snapshot contains no message IDs. Two histories can yield the same baseline and same observed pre-cutover message, while in one the message was already included and in the other it completed afterward. No algorithm can distinguish those inputs without evidence; treating all as replay silently loses legitimate usage, while treating all as new double-counts. Preserve every uncertain observation durably, keep historical totals, label any derived totals as incomplete, and let users inspect/export the uncertainty and apply explicit, independently sourced cutover evidence. Never infer cutover counters from a current database snapshot alone. For V2, preserve unmatched durable events and do not guess a route. OpenCode may normalize provider usage before delivery; call values host-reported.

## Design

Continue the SQLite ledger with transactional message/step maxima and stable identities; serialize shared reporting writes against ledger updates. Recover completed usage and reportable metadata across restarts. Store route, model, variant and compaction boundaries; track host-field presence independently from numeric values. Preserve old JSON as an immutable aggregate baseline plus new observations. For uncertain legacy records expose a read-only structured inspection/export command, and a deliberately explicit checkpoint-import operation that validates shape, identity, aggregate bounds and provenance supplied by the operator. Applying an unverified checkpoint is never automatic. Reconciliation must be atomic, repeatable, and report errors without altering other sessions. Preserve unresolved records on storage failures. Do not print prompt bodies, keys or model content.

## Testing seams

Exercise the public telemetry hook, real separate processes sharing a temporary stats directory, the command interface on temporary fixtures, schema upgrades, V1/V2 wire adapters and both installed host runtimes when available. Use exact independent numeric fixtures. Test late pre-cutover completion and replay as indistinguishable cases, duplicate checkpoint import, invalid evidence, failed writes, restarts and untouched historical data.

## Acceptance criteria

- AC-01 REQUIRED: duplicate, incremental and out-of-order V1 observations and duplicate V2 step events converge across restart without double count or lost known increments; unmatched V2 steps are durably retained and visibly identified, with exact-route recovery when evidence permits.
- AC-02 REQUIRED: processes handling identical and distinct IDs against a shared directory converge without lost records; failed writes remain retryable, and retries do not duplicate counters. Any inability to persist during an ongoing storage outage is explicit rather than reported as success.
- AC-03 REQUIRED: old JSON totals and prompt state remain readable, proven pre-cutover replays do not increase totals and proven post-cutover events count once. Ambiguous identities and late pre-cutover completions remain durable, visible and explicitly incomplete rather than silently discarded or double-counted. Structured inspection/export and a validated, explicitly requested checkpoint import must support evidence-based recovery without changing unrelated records. A restart and migration cannot truncate old records.
- AC-04 REQUIRED: route/model/variant switches and compactions preserve per-request accounting and segment boundaries for direct DeepSeek, hosted DeepSeek, Muse Spark, HY4 Flash, Inferway Qwen and OpenRouter GLM. Host-missing counters are unavailable or partial, not numeric zero claims. Unsupported prompt changes remain off.
- AC-05 REQUIRED: deterministic temporary-directory regression fixtures, full suite, typecheck, both wire checks and diff check pass; independent review covers concurrency and migration. Exercise both installed host versions with isolated synthetic requests where available, and report precisely if a host check cannot be performed.

## Vertical implementation steps

1. Review the existing migration, atomicity, history merge, V2 recovery and runtime-compatibility changes; fix concrete data loss and false claims before adding commands.
2. Add structured inspection and explicit checkpoint import on the actual ledger, retaining evidence identifiers and rejecting malformed, duplicate-conflicting or out-of-bounds inputs atomically; preserve unrelated sessions. Include zero-delta/late completion and replay fixtures.
3. Verify multi-provider segment/coverage and durable V2 event behavior across independent processes and restart; exercise both OpenCode hosts with isolated local-only synthetic fixtures when available.
4. Perform author self-review and the verification ladder. Hand off to independent Quarkloop Standards and Spec reviewers, then address required findings. Continue later initiative slices only after the accounting milestone is stable.

## Verification matrix

Mandatory: npm run typecheck; npm test; npm run wirecheck; npm run wirecheck:v2; git diff --check; command migration and rollback fixtures; independent standards/spec and concurrency/migration review. Include an isolated real-host smoke check where the executable supports it; a timeout is not a pass and must be reported. No paid model requests or private prompt data in fixtures.

## Open decisions

None blocking. Exact attribution without independent evidence is information-theoretically unavailable; the visible incomplete state and explicit checkpoint import preserve information without asking the user to accept fabricated totals. The broader user-facing project scope remains unchanged.
