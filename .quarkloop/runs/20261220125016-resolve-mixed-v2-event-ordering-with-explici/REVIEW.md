# Review ledger

No review rounds yet.
# Independent review — CHANGES REQUESTED

Standards and Spec review found that importV2Order checks sequences in pending events and previous evidence, but omits known step_start sequences. A pending event can claim the same sequence as an existing different step start, violating the ordering contract. Reject conflicts against durable known starts and cover rollback with a regression. Completed usage records do not store a sequence, so check available authoritative sources without inferring one.

Independent npm test 218/218 passed. No product edits by reviewer.

# Independent review 2 — APPROVED

Known step-start sequence collisions are rejected in the same transaction as pending and prior evidence conflicts. The regression exercises a collision after an earlier update in the batch, followed by successful import and replay. Restart fixture exercises recovery. Independent npm test 218/218, typecheck, V1 wirecheck 40/40, V2 wirecheck and diff check passed. No live model calls or product edits.
