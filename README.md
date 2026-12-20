<p align="center">
  <img src="assets/logo.png" alt="CacheSnipe logo" width="110">
</p>
<p align="center">
  <img src="assets/readme-hero.svg" alt="CacheSnipe: an OpenCode plugin for understanding and preserving prompt cache prefixes" width="100%">
</p>

# CacheSnipe

CacheSnipe is an OpenCode plugin and CLI for tracking prompt cache usage across model routes. It preserves live context by default, records host reported usage, and helps investigate changes in cache reads.

[Install](#install) · [Commands](#commands) · [How it works](#how-it-works) · [Limits](#limits) · [CLI reference](docs/CLI.md)

## Install

Requires Node.js 22.13 or newer and OpenCode.

```sh
git clone https://github.com/Qu4rk/CacheSnipe.git
cd CacheSnipe
./install.sh --dry-run
./install.sh --yes
```

Restart OpenCode, run a turn, then use `/cache-stats`. The installer backs up changed config files and installs commands in your OpenCode config directory. It preserves unrelated settings.

Use `--config-dir DIR` or `--stats-dir DIR` for custom locations. The default mode is safe. Use `--strict-freeze` only when you intend to replay saved prompt blocks. See [CLI reference](docs/CLI.md) for installation and diagnostics.

## Commands

| OpenCode command | Purpose |
| --- | --- |
| `/cache-stats` | Show recorded usage and cache reads |
| `/cache-graph` | Show the recorded trend |
| `/cache-doctor` | Check configuration and snapshot presence |
| `/cache-why` | Inspect recorded boundaries for a session |
| `/cache-models` | Show the direct DeepSeek price catalog |
| `/cache-compare` | Compare observed routes |
| `/cache-reset` | Preview an archive of the store |
| `/cache-warm` | Preview the optional warmup workflow |

The standalone CLI reads stored snapshots. From a built checkout, use:

```sh
node scripts/cachesnipe.mjs stats --last 7d
node scripts/cachesnipe.mjs compare --group-by model
node scripts/cachesnipe.mjs doctor
node scripts/cachesnipe.mjs verify --session SESSION_ID --require-match
node scripts/cachesnipe.mjs export --format json
```

The package also exposes the `cachesnipe` binary. See [CLI reference](docs/CLI.md) for packaging, archive and reconciliation instructions.

## How it works

OpenCode can change system blocks or rewrite earlier messages between turns. A changed prefix can reduce provider cache reuse. CacheSnipe observes prompt and message changes, tracks recorded boundaries and stores usage in a SQLite ledger. It separates usage by provider, model and variant. In safe mode it keeps current context intact. Strict mode can replay stored blocks on supported direct DeepSeek routes.

Provider caching is controlled by the provider. CacheSnipe cannot guarantee a hit or a particular saving. Missing counters and unresolved legacy events are reported as partial. Reports can lag active sessions.

## Evidence and limits

The existing dashboard captures show historical workloads from the project author. They were not a controlled experiment and do not establish CacheSnipe's incremental effect.

<details>
<summary>Historical dashboard captures</summary>

With CacheSnipe

<img src="assets/deepseek-cost-proof.png" alt="Historical DeepSeek dashboard with CacheSnipe" width="850">

Without CacheSnipe

<img src="assets/deepseek-cost-without-cache.png" alt="Historical DeepSeek dashboard without CacheSnipe" width="850">

</details>

Telemetry can observe other OpenCode provider routes when the host supplies counters. Prompt transformations are limited to supported DeepSeek routes. Hosted model prices and cache behavior depend on the provider. Strict mode may retain prompt text in the store. Protect the store and its archives accordingly.

The guarded benchmark compares three pairs of five turns on two free routes. It checks current catalog pricing before sending and requires OpenCode Console access. Earlier runs can warm later runs. Live results have not been established for this release.

## Development

```sh
npm ci
npm test
npm run typecheck
npm run wirecheck
npm run wirecheck:v2
```

CI runs the checks on Node 22 and 24. The wire checks use synthetic data. The optional live benchmark is available through `node scripts/cachesnipe.mjs benchmark --send`.

## License

MIT. See package metadata for licensing and project attribution.
