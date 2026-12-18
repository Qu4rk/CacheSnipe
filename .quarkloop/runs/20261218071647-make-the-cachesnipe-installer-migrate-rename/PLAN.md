# Make the CacheSnipe installer migrate renamed paths safely

## Origin and goal

The Astra CacheSnipe 2.0 plan and its GitHub follow-up require moving stale Cache-Hitter plugin references, carrying custom stats paths through to commands, and making installer dry runs read-only. This slice makes installation reviewable and reversible before the host adapters are changed.

## Repository evidence and baseline

At 7b55469, npm test passed 62 tests. install.sh can create directories or install dependencies during a dry run. It copies commands before asking whether to apply changes and only prints a hint for a custom stats path. scripts/patch-config.mjs matches one exact spec, can duplicate a moved plugin, and overwrites the user's small model and compaction configuration. Existing OpenCode configs on this machine refer to the old folder and both request strict replay.

## Design and risks

Keep the JSONC textual patcher. Have the installer recognize the exact new file URL and explicitly supplied old URLs, including the previous sibling directory. Preserve unrelated values and existing plugin options. Use explicit flags for switching mode and stats directory. Preserve standalone patcher behavior for callers using the existing preset and make installer registration leave application model settings alone by default. Generate command templates from the same effective stats directory per installation. Use private, uniquely named backups and atomic replacement. Check all configurations and command templates before writing. Dry-run and declined install leave application files and dependencies untouched. Report structural changes without printing unrelated config text.

## Acceptance

- AC-01 REQUIRED: A temporary two-config install replaces a stale Cache-Hitter URL, preserves foreign plugins/options/settings and comments, and converges on rerun.
- AC-02 REQUIRED: A custom stats path with spaces and shell metacharacters survives in the plugin option and command execution, with no shell interpolation of the path.
- AC-03 REQUIRED: Dry-run with no installed dependencies and missing command directory leaves the test tree byte-for-byte unchanged. Declining also leaves config and commands unchanged.
- AC-04 REQUIRED: Invalid or ambiguous config fails before application files change, and changed private files have private backups.
- AC-05 REQUIRED: npm test, npm run typecheck, npm run wirecheck, and git diff --check pass.

## Execution order

Use shell and Node fixture tests with isolated config directories. First demonstrate the dry-run and rename regressions. Implement JSONC plugin migration and install preparation. Run the public script tests before writing to the user's config. Verify the V1/V2 adapter separately before applying the migration on this machine. Release all reviewed slices together.

## Initiative follow-up

After this slice, add V2 alongside V1, replay-safe multi-model accounting, DeepSeek prices and prefix diagnostics, CLI and bounded free comparison, then the Beautify GitHub README refresh, GitHub main push and v2.0.0-rc.1 release notes. Both original user plans remain authoritative for the full release.
