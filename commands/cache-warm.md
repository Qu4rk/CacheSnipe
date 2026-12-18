---
description: Preview an experimental DeepSeek cache warm-up
---

Preview the two billable repeat requests for a direct DeepSeek session with
retained strict-mode blocks. Run the preview only after selecting the active
session ID. If no session ID is available, ask for it.

`node "__CACHESNIPE_REPO__/scripts/warmup.mjs" --session <id> --dry-run`

Report the selected model. The user can run the same command with `--send`
in a terminal to measure reuse on a repeat request. Keep the retained prompt
text and credentials private.
