---
description: Archive CacheSnipe data
---

Preview the archive using the following command

!`"__CACHESNIPE_CLI__" reset --stats-dir "__STATS_DIR__"`

To apply, stop all OpenCode instances first, including older versions. Then run the same command with `--apply --offline` from a terminal. The directory is moved to a uniquely named sibling archive. Never delete the archive automatically.
