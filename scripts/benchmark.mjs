#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { verifyDatabase } from "./verify.mjs";

export const FREE_MODELS = ["opencode/deepseek-v4.1-flash-free", "opencode/mimo-v2.6-flash-free"];
export function parseCatalog(text) {
  const rows = new Map();
  for (const match of text.matchAll(/^(opencode\/[a-z0-9.-]+)\r?\n(?=\{)/gm)) {
    try {
      const object = JSON.parse(text.slice(match.index + match[0].length).split(/\n(?=opencode\/)/)[0]);
      rows.set(match[1], object);
    } catch { /* An unrecognized catalog entry cannot be used. */ }
  }
  return rows;
}
export function assertFree(rows, models) {
  for (const model of models) {
    const row = rows.get(model), cost = row?.cost;
    if (!FREE_MODELS.includes(model) || row?.providerID !== "opencode" || row.id !== model.slice(9) ||
        row.api?.url !== "https://opencode.ai/inference/openai/v1" || row.status !== "active" ||
        ![cost?.input, cost?.output, cost?.cache?.read, cost?.cache?.write].every(v => v === 0))
      throw new Error(`Free pricing cannot be confirmed for ${model}`);
  }
}
export function consoleCredential() {
  if (process.env.OPENCODE_API_KEY) return process.env.OPENCODE_API_KEY;
  try {
    const auth = JSON.parse(readFileSync(join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode", "auth.json"), "utf8"));
    const entry = auth.opencode;
    return typeof entry?.key === "string" ? entry.key : undefined;
  } catch { return undefined; }
}
export function assertOfficialFree(catalog, models) {
  for (const model of models) {
    const cost = catalog?.opencode?.models?.[model.slice(9)]?.cost;
    if (![cost?.input, cost?.output, cost?.cache_read].every(v => v === 0))
      throw new Error(`Official catalog cannot confirm free pricing for ${model}`);
  }
}
export function runBenchmark(args, getOfficial = () => {
  const result = spawnSync(process.execPath, ["--input-type=module", "-e",
    'const r=await fetch("https://models.dev/api.json",{signal:AbortSignal.timeout(15000)}); if(!r.ok) process.exit(1); process.stdout.write(JSON.stringify(await r.json()));'],
    { encoding: "utf8", timeout: 20000, maxBuffer: 32*1024*1024 });
  if (result.error || result.status !== 0) throw new Error("Cannot refresh official model pricing");
  try { return JSON.parse(result.stdout); } catch { throw new Error("Invalid official model catalog"); }
}) {
  const { values } = parseArgs({ args, options: { send: { type: "boolean" }, binary: { type: "string" }, help: { type: "boolean" } } });
  if (values.help || !values.send) {
    console.log("cachesnipe benchmark [--binary opencode] [--send]\nPreview: 2 free routes, 3 matched pairs, 5 turns per arm, at most 60 host invocations. --send makes live requests.");
    return 0;
  }
  const credential = consoleCredential();
  if (!credential) throw new Error("OpenCode Console access is required for the free benchmark. Set OPENCODE_API_KEY or connect OpenCode Console first.");
  const binary = values.binary ?? "opencode";
  const root = mkdtempSync(join(tmpdir(), "cachesnipe-bench-"));
  const repo = fileURLToPath(new URL("../", import.meta.url));
  const env = { PATH: process.env.PATH, HOME: root, OPENCODE_API_KEY: credential, XDG_CONFIG_HOME: join(root,"config"), XDG_DATA_HOME: join(root,"data"),
    XDG_CACHE_HOME: join(root,"cache"), XDG_STATE_HOME: join(root,"state"), OPENCODE_DISABLE_AUTOUPDATE: "true",
    OPENCODE_DISABLE_DEFAULT_PLUGINS: "true", OPENCODE_TEST_DISABLE_MANAGED_POLICY: "true", OPENCODE_DISABLE_SHARE: "true" };
  const invoke = (argv, cwd = root) => {
    const result = spawnSync(binary, argv, { cwd, env, encoding: "utf8", timeout: 45000, maxBuffer: 8*1024*1024 });
    if (result.error || result.status !== 0) throw new Error("OpenCode invocation failed; benchmark stopped");
    return result.stdout;
  };
  try {
    assertOfficialFree(getOfficial(), FREE_MODELS);
    // Refresh the host catalog in isolated state before any model request.
    const catalog = parseCatalog(invoke(["--pure","models","opencode","--verbose","--refresh"]));
    assertFree(catalog, FREE_MODELS);
    const results = [];
    for (const model of FREE_MODELS) for (let pair = 0; pair < 3; pair++) {
      for (const enabled of pair % 2 ? [true,false] : [false,true]) {
        const arm = join(root, String(results.length));
        mkdirSync(arm);
        const config = { model, small_model: model, permission: { "*": "deny" }, ...(enabled ? { plugin: [[new URL("../", import.meta.url).href, { mode: "safe", statsDir: join(arm,"stats") }]] } : {}) };
        const configPath = join(arm,"opencode.json");
        writeFileSync(configPath, JSON.stringify(config));
        env.OPENCODE_CONFIG = configPath;
        let session, reads = 0, misses = 0, latency = 0;
        for (let turn = 0; turn < 5; turn++) {
          const prompt = `Synthetic cache benchmark pair ${pair + 1}. Turn ${turn + 1}. Reply with the number ${turn + 1} only. Reference data: ` +
            Array.from({length: 100}, (_, i) => `Item ${i}: alpha beta gamma delta.`).join(" ");
          const start = performance.now();
          const output = invoke(["run","--format","json","--model",model,...(session ? ["--session",session] : []),prompt], arm);
          latency += performance.now() - start;
          const events = output.split("\n").filter(Boolean).map(line => JSON.parse(line));
          const finish = events.filter(e => e.type === "step_finish");
          if (finish.length !== 1) throw new Error("Expected one completed step per turn");
          const event = finish[0];
          session = event.sessionID;
          const tokens = event.part?.tokens;
          if (!session || !Number.isSafeInteger(tokens?.input) || !Number.isSafeInteger(tokens?.cache?.read))
            throw new Error("Host cache counters unavailable");
          reads += tokens.cache.read; misses += tokens.input;
        }
        const report = verifyDatabase({ path: join(env.XDG_DATA_HOME, "opencode", "opencode.db"), sessionID: session, statsDir: join(arm, "stats") });
        if (report.totals.turns !== 5 || report.totals.cacheRead !== reads || report.totals.missInput !== misses)
          throw new Error("Host database usage differs from streamed counters");
        results.push({ model, pair: pair + 1, plugin: enabled, cacheRead: reads, missInput: misses, latencyMs: Math.round(latency) });
      }
    }
    console.log(JSON.stringify({ method: "Three matched pairs of five turns per route. Host reported usage; timing includes process startup. Provider caching can vary and earlier arms may warm later arms.", results }, null, 2));
    return 0;
  } finally { rmSync(root, { recursive: true, force: true }); }
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { process.exitCode = runBenchmark(process.argv.slice(2)); }
  catch (error) { console.error(error.message); process.exitCode = 1; }
}
