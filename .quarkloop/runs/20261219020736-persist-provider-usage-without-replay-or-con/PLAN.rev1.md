# Persist provider usage without replay or concurrent-writer loss

## Goal and baseline

The approved CacheSnipe 2.0 plans require usage across DeepSeek, OpenCode-hosted models and Inferway, durable deduplication and correct model segmentation. Current usageSeen is process-local, and mergeSessions takes per-field maxima. Duplicate replay after restart is double counted and separate writers lose distinct events. Baseline 4bec795 passes 82 tests, typecheck and both wire checks.

## Design

Introduce a local SQLite usage ledger in the configured stats directory. Store V1 cumulative usage keyed by session and assistant message ID, and V2 step usage keyed by durable event ID. Store route, variant, timestamp, completion and cumulative counters. Use WAL transactions for atomic upsert and cross-process serialization. Apply only monotonic cumulative increments to each V1 ID and count each V2 step once. Preserve existing JSON as legacy aggregate baseline with a cutover watermark; never replay historical events into that baseline as new counts. Record post-cutover events and rebuild derived aggregates from the persisted baseline plus distinct ledger records. Commit before reporting or acknowledging a usage update. On write failure, keep pending data retryable. Existing on-disk JSON must remain readable.

Track provider, model and variant per request. Count cache reads, cache writes and missing input only when the host reports them. Permit telemetry for supported OpenCode routes, Inferway and OpenRouter while keeping prompt transforms limited to specifically verified capabilities. Explicit unknown providers get telemetry without synthetic cache claims. Separate model and compaction segments. Do not attribute all routes to the last session model.

## Acceptance criteria

- AC-01 REQUIRED: duplicate, incremental and out-of-order V1 updates and duplicate V2 step events converge across restart, with no double count or lost final increment.
- AC-02 REQUIRED: two processes handling identical and distinct IDs against a shared stats directory converge without lost records. Failure and retry do not duplicate counters.
- AC-03 REQUIRED: old session JSON retains baseline totals and prompt state; pre-cutover replay is ignored while new events count once. A restart and migration cannot truncate old records.
- AC-04 REQUIRED: route/model/variant switches and compactions preserve per-request accounting and segmentation for DeepSeek, hosted DeepSeek, Muse Spark, HY4 Flash, Inferway Qwen and OpenRouter GLM. Unsupported prompt changes remain off.
- AC-05 REQUIRED: deterministic temporary-directory regression fixtures, full suite, typecheck, both wire checks and diff check pass. Independent review covers concurrency and migration.
