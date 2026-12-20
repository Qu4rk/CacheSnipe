<p align="center">
  <img src="assets/logo.png" alt="CacheSnipe Logo" width="280" />
</p>

<h1 align="center">CacheSnipe</h1>

<p align="center">
  <strong>Track and preserve DeepSeek prompt cache prefixes in OpenCode.</strong>
</p>

<p align="center">
  <img src="https://img.shields.io/badge/OpenCode-Plugin-blueviolet?style=flat-square" alt="OpenCode Plugin" />
  <img src="https://img.shields.io/badge/DeepSeek-Official%20API-emerald?style=flat-square" alt="DeepSeek Official API" />
  <img src="https://img.shields.io/badge/Node-22+-brightgreen?style=flat-square" alt="Node 22+" />
  <img src="https://img.shields.io/badge/License-MIT-purple?style=flat-square" alt="MIT License" />
  <img src="https://github.com/Qu4rk/CacheSnipe/actions/workflows/ci.yml/badge.svg" alt="CI checks" />
</p>

---

## Real-World Proof

Here is what this looks like in my own daily workflow. This is a screenshot directly from my DeepSeek developer console after an intensive coding run using CacheSnipe with official DeepSeek API keys:

<p align="center">
  <img src="assets/deepseek-cost-proof.png" alt="DeepSeek Dashboard Proof: 70.3M tokens for $0.53 across 380 requests" width="850" />
</p>

```text
Tokens Processed:   70,319,701 tokens (70.3 Million)
Total API Requests: 380 requests
Total Billed Cost:  $0.53 USD
Blended Rate:       ~$0.0075 / 1M tokens
```

These are historical dashboard totals from my own workflow. They include more than input tokens and reflect the prices and model routes in use at the time. They show the billed outcome of that workload and do not isolate CacheSnipe's contribution.

### With and Without the Prefix Lock

Two of my own API keys over similar 30-day windows of the same agentic coding workload. One runs behind CacheSnipe, the other does not:

| | Tokens | Requests | Billed | Blended rate |
|---|---|---|---|---|
| Without CacheSnipe | 71,842,615 | 392 | $11.02 | ~$0.153 / 1M |
| With CacheSnipe | 77,880,048 | 438 | $0.64 | ~$0.0082 / 1M |

The observed blended rates differ by roughly 18x. These were separate workloads, so the comparison is illustrative. Model mix, output tokens, pricing and provider-side caching can all affect the result.

<p align="center">
  <img src="assets/deepseek-cost-without-cache.png" alt="DeepSeek Dashboard Without CacheSnipe: 71.8M tokens for $11.02 across 392 requests" width="850" />
</p>

These examples come from long multi-turn sessions on official DeepSeek keys. A session can start cold, and new input is billed at the provider's applicable rate. See [Limits and Compatibility](#limits-and-compatibility).

---

## Why I Built CacheSnipe

I do offload almost all of my building gruntwork to OpenCode (And I'm pretty sure most of you use cheaper models to do the same). If you have spent any serious time running multi-turn coding sessions with DeepSeek models, you know how fast input token costs can creep up once your context crosses 30,000 to 100,000 tokens.

DeepSeek offers discounted cache reads. The applicable rate depends on the model and current pricing. Use `/cache-models` or `cachesnipe models` to inspect the bundled direct DeepSeek catalog.

A change near the beginning of a prompt can reduce the reusable prefix. OpenCode can change system blocks or earlier messages between turns. CacheSnipe tracks those changes and, in strict mode, can replay saved blocks on supported direct DeepSeek routes. The default safe mode preserves the current live context. Provider caching remains best effort.

---

## Why OpenCode Can Break the Prefix (And How I Track It)

When I started digging into cache drops in OpenCode, I found several sources of prompt drift worth watching.

1. **Date and environment changes** can alter system text on a resumed session.
2. **Skill and MCP changes** can change the order or contents of available tools and instructions.
3. **Compaction and pruning** can rewrite earlier messages.
4. **App restarts** can rebuild environment blocks.

The original diagram illustrates how a changed prefix can affect later cache reuse. Its block sizes are illustrative. Actual cache boundaries and hit behavior depend on the provider.

<p align="center">
  <img src="assets/prefix-comparison.svg" alt="DeepSeek 128-Token Block Alignment Comparison" width="100%" />
</p>

### How CacheSnipe Solves This

CacheSnipe observes OpenCode's request lifecycle and records the usage reported by the host.

- **Prompt tracking** records block hashes and identifies changes to supported system blocks.
- **Prefix guard** distinguishes extensions, rewinds and changes in message history.
- **Safe mode** preserves live context. Opt-in strict mode can replay stored blocks for supported direct DeepSeek routes.
- **Usage accounting** stores cache reads, input, output and reported cost by provider, model and variant. Missing counters are labelled as partial.
- **Diagnostics** show route changes, compaction boundaries and recorded cache trends. Other provider routes can be observed when OpenCode supplies usage counters.
- **Warm-up** is an explicit, optional workflow that can send requests to the direct DeepSeek API.

The architecture diagram below illustrates the original hook pipeline. OpenCode V2 also uses its event stream for usage accounting.

<p align="center">
  <img src="assets/cache-flow.svg" alt="CacheSnipe Architecture and Hook Pipeline" width="100%" />
</p>

---

## Installation and Setup

### Prerequisites

- Node.js 22.13 or newer
- OpenCode Desktop or CLI
- A configured provider for the models you want to use

### Quick Install

```bash
git clone https://github.com/Qu4rk/CacheSnipe.git
cd CacheSnipe
./install.sh --dry-run
./install.sh --yes
```

Restart OpenCode, run a turn and enter `/cache-stats`. The installer backs up changed configuration files and preserves unrelated settings.

### Installer Flags

```bash
./install.sh --dry-run
./install.sh --yes
./install.sh --strict-freeze
./install.sh --no-commands
./install.sh --stats-dir /path/to/stats
```

Safe mode is the default. Strict freeze can replay saved prompt blocks and may hide newly added skills or tools until a new session. Review the installer preview before enabling it.

### Install via Your Agent

```text
Install CacheSnipe from https://github.com/Qu4rk/CacheSnipe.git.
Check that Node.js is at least 22.13, clone the repository or inspect the existing
checkout, and run ./install.sh --dry-run. Explain the proposed changes before
running ./install.sh --yes. Tell me to restart OpenCode and run /cache-stats.
```

For manual configuration, custom directories and packaging, see the [CLI reference](docs/CLI.md).

---

## Plugin Commands

CacheSnipe provides commands for use inside OpenCode.

| Command | Purpose |
| --- | --- |
| `/cache-stats` | Show session and aggregate usage |
| `/cache-graph` | Show the recorded cache trend |
| `/cache-why` | Inspect recorded segment boundaries |
| `/cache-models` | View the direct DeepSeek price catalog |
| `/cache-compare` | Compare observed model routes |
| `/cache-doctor` | Check configuration and snapshot presence |
| `/cache-reset` | Preview a guarded archive |
| `/cache-warm` | Preview the optional warm-up workflow |

### Reading the reports

The following is a historical example of the report style. Current reports also include coverage and route information.

```text
this session  ses_f55dc6a2  deepseek/deepseek-v4-pro-0813
  turns                 32 assistant messages / 32 requests
  hit rate (turns 2+)   96.1%   ████████████████████████░░
  prefix lost (turns 2+) 0 tok
  cache read            2,084,352 tok
  miss input            95,744 tok
  reported cost         $0.0297
```

A trend can help locate a change worth investigating.

```text
T01 [  0%] ░░░░░░░░░░░░░░░░░░░░ (cold start)
T02 [ 78%] ███████████████░░░░░
T03 [ 93%] ██████████████████░░
T04 [ 90%] ██████████████████░░
T05 [ 96%] ███████████████████░
```

Cache reads can fall for several reasons. Use `/cache-why` to inspect recorded boundaries and `/cache-compare` to compare routes. A drop alone cannot establish a cause.

---

## Automatic Setup for Your Own Agents

OpenCode loads plugins at the server level. Primary agents and subagents can contribute usage when their events are available to the plugin. Custom agents can use their normal OpenCode model settings.

For stable prefixes, keep custom system prompts and tool definitions consistent across turns. Strict prompt replay is limited to supported direct DeepSeek routes.

---

## Plugin Options Reference

Options can be supplied in the OpenCode plugin configuration. The default mode is `safe`.

| Option | Default | Description |
| --- | --- | --- |
| `mode` | `safe` | Choose `observe`, `safe` or `strict` |
| `strictFreeze` | `false` | Legacy opt-in for strict mode when `mode` is absent |
| `compactionPrompt` | `off` | Strict-mode compaction handling |
| `notifications` | `false` | Enable supported desktop notifications |
| `sessionTitle` | `false` | Include cache information in session titles |
| `warmup` | `false` | Enable strict-mode warm-up hints |
| `statsDir` | OpenCode data directory | Location of the cache statistics store |
| `retentionDays` | `30` | Retention setting for session telemetry |
| `providers`, `models` | `[]` | Additional telemetry matching rules |

See the [CLI reference](docs/CLI.md) for verification, reconciliation and archive commands.

---

## Limits and Compatibility

- **Provider behavior varies.** Cache availability, pricing and eviction are controlled by the provider. A stable prefix cannot guarantee a hit.
- **New content costs more.** New input and output are billed according to the provider's current rates.
- **Strict mode retains prompt text.** Protect the statistics directory and its archives. Strict replay can withhold mid-session changes.
- **Coverage matters.** Missing counters and unresolved events are reported as partial. Snapshots can lag active sessions.
- **Other routes are observable.** CacheSnipe can track host-reported usage on other providers. Prompt replay remains limited to supported direct DeepSeek routes.
- **Historical proof has limits.** The dashboard captures cover separate workloads. They do not establish a controlled causal comparison.

### Supported Configurations

| Area | Support |
| --- | --- |
| OpenCode | V1 hooks and V2 event stream |
| Models | Direct DeepSeek prompt handling, plus host-reported telemetry for other routes |
| Node | 22.13 or newer |

---

## Verification and Diagnostics

```bash
npm ci
npm run typecheck
npm test
npm run wirecheck
npm run wirecheck:v2
```

The wire checks use synthetic data. For a recorded session, use `cachesnipe verify --session ID --require-match` from an installed package. The optional live benchmark requires OpenCode Console access and checks free-route pricing before sending. Live savings for this release remain unverified.

---

## Provenance: From Pi to OpenCode

Credit where credit is due: CacheSnipe is my own flavour and an architectural port of [`pi-deepseek-cache`](https://github.com/rohaquinlop/pi-deepseek-cache) originally created by **rohaquinlop** for the **Pi agent harness**. A huge thank you to rohaquinlop for proving just how powerful prefix locking is for DeepSeek models and inspiring this work.

When I switched to OpenCode Desktop as my primary daily driver, I wanted the prompt-cache workflow I had seen in Pi. This port adapts the approach to OpenCode's hooks and event streams, with persistent usage accounting and support for resumed sessions.

---

## License and Acknowledgments

- **License**: MIT License.
- **Acknowledgments & Thanks**: Huge thanks to **rohaquinlop** for creating [`pi-deepseek-cache`](https://github.com/rohaquinlop/pi-deepseek-cache) for the Pi agent harness. The original architecture demonstrated the power of DeepSeek prompt caching and served as the foundation for this OpenCode port.
- **Port Author**: Built and maintained by **Elias Liasides** ([Qu4rk](https://github.com/Qu4rk)) for the OpenCode community.
