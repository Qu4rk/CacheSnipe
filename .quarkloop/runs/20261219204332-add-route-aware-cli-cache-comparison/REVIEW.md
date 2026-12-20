# Independent review 1 — CHANGES REQUESTED

Contract revision 1; base and HEAD fa48392525067bda43573f94b87e1679b4cdb9e0. Product delta is uncommitted. Both independent axes read all changed product hunks: docs/CLI.md, scripts/cachesnipe.mjs and scripts/cli.test.mjs. Fresh independent npm test 202/202, typecheck, V1 wirecheck 40/40, V2 wirecheck and git diff --check passed; suite includes focused CLI tests and staged offline package/installer smoke. The package staging uses preinstalled development dependencies and does not prove clean dependency acquisition; Node 22.13 was not exercised. No live model calls.

## Code-review / Standards

Independently reproduced that provider grouping conflates a legitimate provider named `unallocated` with reserved display label. Distinct internal map keys render identical rows, and share labeling branches on label text, so the provider row is also mislabeled as unallocated. Further, model grouping permits slash in both provider and model, so distinct keys `(p/a,b)` and `(p,a/b)` both render `p/a/b`. Per-field safe-integer sums, conservative residuals, incomplete percentages and range caveat appear sound for tested scenarios. Use distinct structured group kind and unambiguous displayed components; add executable collision tests.

## Code-review / Spec

Confirmed label collision: providerID='unallocated', segment cacheRead 80/input 10 and total cacheRead 100/input 20 yields two indistinguishable `unallocated` rows (80/10 and residual 20/10); provider row is labeled `unallocated cache share`. This violates AC-01/02 distinguishing provider routes and residual. Preserve group kind and render route labels unambiguously. Full product/docs/test delta reviewed, no product edits.

## Adjudication and gates

Both axis findings -> REV-01 [REQUIRED, AC-01/02]: distinct route groups and unallocated residual can render identical labels, including provider named `unallocated` and slash-containing provider/model pairs. Output must distinguish every accepted route identity from residual and from other accepted identities, and assign share labels based on actual group kind, not rendered text. Add public executable regressions for both collisions; preserve privacy and legitimate route names.

AC-01 FAIL REV-01; AC-02 FAIL REV-01; AC-03 PASS for exercised overflow, filtering and read-only/privacy fixtures; AC-04 PASS for staged installed binary with dependency-acquisition limitation; AC-05 FAIL pending fix and independent review. No product edits by reviewer.

# Independent review 2 — APPROVED (comparison milestone)

Revision 1; base and HEAD fa48392525067bda43573f94b87e1679b4cdb9e0; product delta uncommitted. Files changed since review: scripts/cachesnipe.mjs and scripts/cli.test.mjs; exact uncommitted hunk comparison unavailable without checkpoint. Fresh independent npm test 203/203, typecheck, V1 wirecheck 40/40, V2 wirecheck and diff check passed; suite includes staged offline installed-binary smoke. Standards focused executable collision fixture independently passed 1/1. Full original-delta coverage recorded round 1.

## Code-review / Standards, round 2

REV-01 addressed for both reproduced cases: group kind uses a separate boolean and reserved key; label distinguishes `provider=unallocated` from unallocated residual. Model labels separately show `provider=... model=... variant=...`; current identity grammar excludes spaces and equals so slash-bearing components remain unambiguous. Focused public executable regression passed 1/1 including rate-label distinction. No additional concrete issue in scoped fix. Node 22.13 not independently run.

## Code-review / Spec, round 2

The provider named unallocated is distinguishable from residual, slash-bearing route components are separated without ambiguous concatenation, and share label uses group kind. New executable regression covers both. No new scoped finding; Spec axis did not independently rerun suite.

## Adjudication and gates

REV-01 RESOLVED for both independently reproduced labeling collisions. AC-01–05 PASS for exercised frozen contract and current test environment. Freshness, whole-session filtering and unknown residual remain explicit. Offline staging links existing dev dependencies; clean dependency acquisition and minimum Node 22.13 remain unverified. Approval is limited to read-only comparison milestone, not full-project completion or release. No product edits by reviewer.
