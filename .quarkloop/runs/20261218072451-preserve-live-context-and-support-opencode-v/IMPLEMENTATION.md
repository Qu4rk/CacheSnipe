# Implementation evidence

The regression first failed because an explicit safe mode was ignored and the runtime rewrote current dates, paths and skills. Safe and observe now persist prompt fingerprints. Strict mode retains the opt-in replay. The V2 setup uses the 2.5.1 typed context and durable step events. It shares the V1 core and aborts its subscription on cleanup.

A single file URL pointing to the repository directory loads the package server export with V1 and V2. The installer recognizes old file-based URLs. Isolated Desktop 2.5.1 and CLI 1.18.30 each completed a loopback-only synthetic inference and recorded 4,500 cached tokens for one turn. V1 required preinstalling its own plugin dependency in the temporary config dir. No paid requests or local application configuration changes were made during the smoke.

Fresh checks passed: typecheck, 70 tests, 40 V1 wire checks, V2 wirecheck, diff check and real host smoke. Replay-safe cross-process usage, model-variant segmentation and broader provider adapters are later milestones. Transitive SDK dev dependencies cause npm installation warnings for optional native acceleration and upstream deprecations.

## Fix round 1

V2 no longer arms V1-only diagnostics. Completed V2 steps use the durable event ID, including when separate steps share an assistant message ID. Invalid explicit modes use safe defaults and strict compaction checks the latest request route instead of relying on historical usage. The V2 fixture releases its stream on test failure. All 72 tests, typecheck, both wire checks, diff check and both real loopback hosts passed.
