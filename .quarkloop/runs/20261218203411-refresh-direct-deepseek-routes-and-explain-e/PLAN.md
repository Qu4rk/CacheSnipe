# Refresh direct DeepSeek routes and explain estimated cache savings

The Astra plan and GitHub follow-up require current direct DeepSeek support, prices and explicit warm-up. Base 252ee6f passed 72 tests, V1/V2 wire checks, both host smokes and typecheck. Existing prices borrow a matching model from other providers, default missing prices to zero and use stale Pro rates. Both probe and warm-up hardcode old Flash.

Use one checked-in dated catalog for official IDs, legacy Flash aliases and both published tariffs. Scope it to the direct DeepSeek provider. Use exact catalog provider/model matching for external routes with a known read/input/output price. Report savings as estimates relative to all input charged at miss price and keep reported provider cost separate. Use definite off-peak hours when a current request time is available, use the peak rate only when weekday holiday status is confirmed, and retain a range when schedule or historical data is uncertain. Existing historical summaries can show an explicitly current-rate estimate. Cache read drops are observed quantities. Avoid claims of a guaranteed cold first turn or tokens re-sent.

The explicit warm-up accepts only direct DeepSeek sessions with retained blocks and resolves the recorded model and documented aliases. A repeat measures reuse on those two requests. Keep credentials inside the API call, preserve no-network dry runs and use explicit synthetic fixtures. Live paid warm-up is outside verification. Existing unrelated host model settings are retained.

AC-01 REQUIRED: Flash and Pro match the current DeepSeek pricing docs with both tariffs. Exact route isolation and unknown price behavior verified.
AC-02 REQUIRED: Summary distinguishes observed reads/drops, reported cost and current-rate estimated cache savings. Free and unknown routes have no fabricated savings.
AC-03 REQUIRED: Dry-run resolves a Pro or legacy Flash session, rejects a foreign route, and makes no requests.
AC-04 REQUIRED: Tests, typecheck, both wire checks and diff check pass.
