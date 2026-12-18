# Implementation evidence

Added a dated direct DeepSeek catalog, exact route pricing, tariff ranges, and timestamp-aware discount estimates. Reported spend is independent of the gross cache read discount estimate. Read-count drops now have a descriptive label. The warm-up preview only accepts direct DeepSeek routes with retained strict-mode blocks and resolves documented Flash aliases. The live command requires --send and uses the official endpoint. Installer command templates explain the preview. No paid request was made.

Verified 74 tests, 40 V1 wire checks, V2 wire check and diff check. Typecheck passed. Test fixtures cover Pro pricing, Flash aliases, route isolation, uncertain peak schedules and holiday choice, and warm-up selection and privacy.

## Fix round 1

Record each turn's route. Price complete known histories by turn and disclose missing route or incomplete retained history. The regression checks the exact combined Pro and Flash discount. Removed unsupported cache geometry claims and credential fragments from the probe, and limited the probe's price estimates to its official endpoint. Updated warm-up hints for preview-first behavior. 75 tests, both wire checks, typecheck and diff check passed.
