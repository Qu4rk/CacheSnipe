# Review ledger

No review rounds yet.

## Round 1

Standards independently found exact URL comparison misses percent-escaped legacy file paths (REV-01 REQUIRED), and trailing-comma stripping changes string values (REV-02 REQUIRED). Existing scanner weaknesses around JSONC comments affect the new installer path (REV-03 REQUIRED).

Spec independently found whole-tuple replacements discard comments in retained options and duplicate top-level plugin members are accepted (included in REV-03). Runtime handling of the new mode is an integration requirement for the next slice. The live installation has not been changed.

AC-01 FAIL, AC-02 PASS, AC-03 PASS, AC-04 FAIL, AC-05 PASS. CHANGES_REQUESTED. Retain the existing install contract and repair the JSONC and URL seams.

## Round 2

REV-01 and REV-02 resolved by exact reproductions. REV-03 remains open for an empty option object containing comments and unterminated block comments accepted as valid. Typecheck, all 68 tests and V1 wirecheck passed. AC-01 and AC-04 need the remaining parser corrections.

## Round 3

Standards verified single registration for raw legacy URLs containing spaces, fragment, query, or percent characters. Adjacent JSONC comments survived and reruns were byte-identical. Spec verified empty commented tuples and malformed comment rejection. REV-01 through REV-03 resolved. AC-01 through AC-05 PASS. All 69 tests, 40 wire checks, typecheck and diff check passed. The real install remains gated on separate adapter and runtime mode verification. Per-file replacements retain private backups.

APPROVED.
