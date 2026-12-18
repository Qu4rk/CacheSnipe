#!/usr/bin/env node
/**
 * Experimental, billable DeepSeek repeat-request check. It sends retained
 * strict-mode prompt blocks twice and reports provider reuse on the repeat.
 * Run with --dry-run to inspect the chosen route, or --send to make the requests.
 * Options: --session ID, --stats-dir PATH, --settle MILLISECONDS.
 */
import { readFileSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import catalog from "../src/deepseek-models.json" with { type: "json" };

const AUTH_PATH = join(homedir(), ".local", "share", "opencode", "auth.json");
const DEFAULT_STATS = join(homedir(), ".local", "share", "opencode", "deepseek-cache");
const DEFAULT_BASE = "https://api.deepseek.com";

function parseArgs(argv) {
  const opts = { session: undefined, model: undefined, statsDir: DEFAULT_STATS, settle: 4000, dryRun: false, send: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    const next = () => {
      const value = argv[i + 1];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      i += 1;
      return value;
    };
    if (arg === "--session" || arg === "-s") opts.session = next();
    else if (arg === "--model" || arg === "-m") opts.model = next();
    else if (arg === "--stats-dir") opts.statsDir = next();
    else if (arg === "--settle") opts.settle = Number(next());
    else if (arg === "--send") opts.send = true;
    else if (arg === "--dry-run") opts.dryRun = true;
    else if (arg === "--help" || arg === "-h") opts.help = true;
    else throw new Error(`unknown flag: ${arg}`);
  }
  if (!Number.isFinite(opts.settle) || opts.settle < 0 || opts.settle > 60_000) throw new Error("--settle must be 0–60000 ms");
  if (!opts.help && !opts.session) {
    const latest = latestSession(opts.statsDir);
    if (!latest) throw new Error(`no sessions in ${opts.statsDir}/sessions — send one real turn first`);
    opts.session = latest;
  }
  return opts;
}

function loadKey() {
  if (process.env.DEEPSEEK_API_KEY) return process.env.DEEPSEEK_API_KEY;
  try {
    const auth = JSON.parse(readFileSync(AUTH_PATH, "utf8"));
    const entry = auth?.deepseek;
    const key = typeof entry === "string" ? entry : entry?.key;
    if (typeof key === "string" && key.length > 0) return key;
  } catch { /* fall through */ }
  throw new Error(`no DeepSeek credential (set DEEPSEEK_API_KEY or add "deepseek" to ${AUTH_PATH})`);
}

function loadSession(statsDir, sessionID) {
  if (!/^[a-zA-Z0-9_-]+$/.test(sessionID)) throw new Error("Invalid session ID");
  const file = join(statsDir, "sessions", `${sessionID}.json`);
  return JSON.parse(readFileSync(file, "utf8"));
}

/** Most-recently-updated session id, so the agent can warm without knowing ids. */
export function latestSession(statsDir) {
  let dir;
  try {
    dir = readdirSync(join(statsDir, "sessions")).filter((name) => name.endsWith(".json"));
  } catch {
    return undefined;
  }
  let best;
  let bestMtime = -1;
  for (const name of dir) {
    try {
      const mtime = statSync(join(statsDir, "sessions", name)).mtimeMs;
      if (mtime > bestMtime) {
        bestMtime = mtime;
        best = name.slice(0, -".json".length);
      }
    } catch { /* skip unreadable entries */ }
  }
  return best;
}

function buildPrefix(session) {
  const blocks = session?.frozenBlocks ?? {};
  const order = ["env", "skills", "mcp", "references"];
  const parts = [];
  for (const name of order) {
    if (typeof blocks[name] === "string" && blocks[name].length > 0) parts.push(blocks[name]);
  }
  const prefix = parts.join("\n----\n");
  return prefix.length > 0 ? prefix : undefined;
}

async function callOnce({ key, model, messages }) {
  const response = await fetch(`${DEFAULT_BASE}/chat/completions`, {
    method: "POST",
    redirect: "error",
    headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
    body: JSON.stringify({ model, messages, temperature: 0, max_tokens: 8, stream: false, thinking: { type: "disabled" } }),
    signal: AbortSignal.timeout(120000),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`DeepSeek returned HTTP ${response.status}`);
  const body = JSON.parse(text);
  const usage = body.usage ?? {};
  const hit = usage.prompt_cache_hit_tokens ?? usage.prompt_tokens_details?.cached_tokens ?? 0;
  const miss = usage.prompt_cache_miss_tokens ?? (usage.prompt_tokens ?? 0) - hit;
  return { hit, miss, promptTokens: usage.prompt_tokens ?? hit + miss };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(readFileSync(new URL(import.meta.url), "utf8").split("*/")[0].replace(/^\/\*\*?/, ""));
    return;
  }
  const session = loadSession(opts.statsDir, opts.session);
  if (session.providerID !== "deepseek") throw new Error("Warm-up requires a direct DeepSeek session");
  const canonical = (id) => Object.hasOwn(catalog.aliases, id) ? catalog.aliases[id] : id;
  const model = canonical(session.modelID);
  if (!Object.hasOwn(catalog.models, model)) throw new Error("The recorded DeepSeek model is unsupported");
  if (opts.model !== undefined && canonical(opts.model) !== model) throw new Error("--model must match the session model");
  const prefix = buildPrefix(session);
  if (!prefix) {
    console.error(`no retained strict-mode blocks for session ${opts.session}`);
    process.exitCode = 1;
    return;
  }
  const messages = [
    { role: "system", content: prefix },
    { role: "user", content: "CacheSnipe warmup ping. Reply with exactly: warm" },
  ];
  if (!opts.send || opts.dryRun) {
    console.log(`dry-run: would send 2 billable pings for ${opts.session} using ${model} (system ${prefix.length} chars). Use --send to run.`);
    return;
  }
  const key = loadKey();
  console.log(`warmup ${opts.session} model=${model} system=${prefix.length} chars`);
  const first = await callOnce({ key, model, messages });
  console.log(`  ping1 prompt=${first.promptTokens} hit=${first.hit} miss=${first.miss}`);
  await sleep(opts.settle);
  const second = await callOnce({ key, model, messages });
  console.log(`  ping2 prompt=${second.promptTokens} hit=${second.hit} miss=${second.miss}`);
  const ratio = second.promptTokens > 0 ? ((second.hit / second.promptTokens) * 100).toFixed(1) : "n/a";
  console.log(`  repeat ping: ${ratio === "n/a" ? ratio : ratio + "%"} cached input. Reuse on the next OpenCode request remains unverified.`);
}

main().catch((error) => {
  console.error(`warmup failed: ${error instanceof Error ? error.message : String(error)}`);
  process.exitCode = 1;
});
