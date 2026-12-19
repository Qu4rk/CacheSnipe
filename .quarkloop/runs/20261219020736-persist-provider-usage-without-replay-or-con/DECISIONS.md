# Decisions

No durable decisions yet.

## Revision 2: legacy information boundary

Diagnosis: AC-03 implicitly required exact attribution from an old JSON aggregate that contains no message identity or per-message cutover counters. A replay already included in the aggregate and a late completion not included in it can produce identical inputs. Exact automatic attribution is impossible for that case without independent historical evidence. Preserve revision 1, keep all initiative goals, require durable visible uncertainty plus structured export and explicit validated evidence import. Known new events and independently proven replay/increments retain exact guarantees; do not claim ambiguous totals are complete.

## Builder ownership recovery

The builder lease expired during sustained local implementation and verification. The same active builder recovered its stale cooperative owner record before handing the unchanged work to review; no competing writer was observed.
