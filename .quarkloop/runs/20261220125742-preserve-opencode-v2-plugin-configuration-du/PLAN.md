# V2 installer registration
## Goal
Patch existing V2 plugins arrays while preserving unrelated JSONC and V1 compatibility.
## Design
Select plugins when present, otherwise plugin. Reject ambiguous files with both keys. Reuse the text patcher with the selected key and V2 object package/options form. Preserve foreign entries and options.
## Acceptance
AC-01 V2 existing registration migrates in place with options and comments preserved.
AC-02 V1 behavior remains intact and ambiguous configs fail without writes.
AC-03 Installer and patcher tests and full verification pass.
## Verification
npm test, npm run typecheck, both wire checks, git diff --check.
