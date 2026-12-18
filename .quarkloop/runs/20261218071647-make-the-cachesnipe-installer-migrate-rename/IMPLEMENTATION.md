# Installer implementation

Base 7b55469. Installation now prepares every config before building or writing, updates only the CacheSnipe plugin entry, carries selected stats directories to commands, and writes atomic files with private backups. Preview and decline run without dependencies. Legacy sibling paths and explicit previous entrypoints can be migrated in both config files. Ambiguous duplicates are rejected.

The new fixture tests initially failed at the unsupported installer config-directory seam. The suite now passes tests for a fresh preview/decline, two-file migration, a metacharacter-containing stats directory, idempotence, and invalid second config. Typecheck, full suite (65 tests), V1 wirecheck (40), and diff check passed. A real-config dry run identified six files and did not apply changes. Real migration follows V1/V2 compatibility.

## Fix round 1

Normalized file URL identity, recognized comment trivia during range edits, preserved strings containing comma/bracket pairs, rejected duplicate plugin keys, and suppressed excerpts from invalid configs. Option changes edit the original tuple so comments survive. Explicit modes also set the legacy strictFreeze option for compatibility. Three regression tests cover the reviewer findings. Tests 68/68 and V1 wirecheck 40/40 passed with typecheck and diff check.

## Fix round 2

Preserved empty commented option objects and comments immediately after primitive values. Prevented comments from joining invalid tokens and rejected unterminated block comments. Added exact legacy URL candidates for locations containing query or fragment characters. Tests 69/69, V1 wirecheck 40/40, typecheck and diff check pass.
