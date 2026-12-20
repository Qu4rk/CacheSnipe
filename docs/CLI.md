# CacheSnipe CLI: statistics and export

From a checkout, install dependencies and build the package, then create a local tarball:

```sh
npm ci
npm pack
npm install --global ./cachesnipe-2.0.0-rc.1.tgz
cachesnipe stats --last 7d
cachesnipe compare --group-by model --last 7d
cachesnipe export --format json
```

The installer and plugin are included in the tarball. For the existing checkout-based installation workflow, continue to use `./install.sh`.

These commands read the plugin's stored `aggregate.json` snapshot. They do not open or update the usage ledger. A snapshot can lag while sessions are active or if report publication has failed; it is not a live billing statement. `--last 7d` selects **whole sessions** by their most recent update: a session that began earlier still includes all of its recorded usage. Sessions without a valid last-update time are excluded from that filter and counted in the CLI output.

Use `--stats-dir /absolute/path` when CacheSnipe writes its statistics to a custom directory. The JSON export contains an allowlist of route names, timestamps, host-reported counts/cost, coverage, unresolved-item counts and segments. It excludes prompt text, frozen blocks, local directories, hashes and free-form notes. Missing or unavailable metrics are `null`; partial data is labelled as such. Host-reported cache usage is not a controlled measurement of CacheSnipe's incremental benefit.

For unresolved legacy evidence, use the checkout's `npm run reconcile -- help`. A mixed-order V2 session may remain partial if its events lack sufficient ordering evidence.

`compare --group-by model` separates provider/model/variant routes; `--group-by provider` groups the observed segments by provider. The displayed cache share describes the available segments and is not proof that CacheSnipe caused an improvement. Usage absent from route segments, including older aggregate-only records, appears as **unallocated** rather than being assigned to the most recent model. An unknown residual remains unavailable; partial data never receives a precise cache-share percentage.

## Diagnostics

`cachesnipe doctor` checks the Node runtime, selected OpenCode config files and snapshot presence. Use `--config-dir DIR` and `--stats-dir DIR` for custom locations. Registration detection recognizes the installed package and current checkout paths. Other forms may need manual inspection.

`cachesnipe models` lists the bundled direct DeepSeek catalog and its verification date. Availability on a hosted route depends on the provider.

`cachesnipe why --session ID` reports recorded segment boundaries and changes. Segment totals can differ because the segments cover different numbers of turns. The command cannot establish a cause from a drop alone.

The installer adds `/cache-doctor`, `/cache-why`, `/cache-models` and `/cache-compare`.

## Database verification

`cachesnipe verify --session ID --require-match` compares recorded OpenCode usage with the stored CacheSnipe snapshot. Use `--db PATH` and `--stats-dir DIR` for custom locations. `--min-hit RATIO`, `--reject-cold-resets` and `--json` are available. Without a session ID the most recent completed usage is selected. A missing comparable record fails when `--require-match` is set.

## Archive and reset

Preview with `cachesnipe reset --stats-dir DIR`. Stop all OpenCode instances, then use `cachesnipe reset --stats-dir DIR --apply --offline` to move the complete store into the store directory of a unique sibling archive. New versions register active writers and refuse reset while they are running. The offline flag acknowledges that older versions cannot be detected. Archives can contain sensitive session data and should be protected accordingly. A lock left by a crashed process requires manual inspection before removal.

## Cache benchmark

`cachesnipe benchmark` previews the experiment. `cachesnipe benchmark --send` runs up to 60 OpenCode turns using synthetic prompts on two explicitly allowlisted free routes. The runner checks the host catalog for zero prices and stops on missing counters or errors. It creates temporary isolated state and requires access to the free routes. Free availability can change. Each route has three pairs of five turns, with the order alternating. Reported cache reads and latency describe the observed runs. Provider caching and startup time can affect the comparison. The experiment does not establish guaranteed savings.

The live runner requires OpenCode Console access via `OPENCODE_API_KEY` or the OpenCode auth store. It refreshes the public model catalog in temporary host state and passes only the Console credential to the child process. A missing credential stops the run before requests. The benchmark has not been validated against a live account in this environment.

Before sending, the runner fetches the official models.dev catalog over HTTPS and checks the selected routes for zero prices. It also checks the refreshed host catalog. It compares streamed token counts with the host SQLite database. Earlier arms may warm provider caches for later arms, so the observations have this limitation.

## Resolve V2 event order

Use `npm run reconcile -- resolve-order --file ORDER.json --stats-dir DIR` only with independently verified host sequence numbers. The file contains `{"version":1,"sessionID":"ses_id","events":[{"eventID":"event_id","sequence":123}],"evidence":"host trace reference"}`. Include every pending event whose sequence is missing. Conflicting IDs and sequences fail atomically. The next OpenCode event retries recovery using the recorded order.
