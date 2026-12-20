import test from "node:test";
import assert from "node:assert/strict";
import { parseCatalog, assertFree, assertOfficialFree, FREE_MODELS, runBenchmark } from "./benchmark.mjs";
test("benchmark accepts only explicitly free active allowlisted routes", () => {
  const rows = new Map(FREE_MODELS.map(model => [model, { id: model.slice(9), providerID: "opencode", status: "active",
    api: { url: "https://opencode.ai/inference/openai/v1" }, cost: { input: 0, output: 0, cache: { read: 0, write: 0 } } }]));
  assert.doesNotThrow(() => assertFree(rows, FREE_MODELS));
  rows.get(FREE_MODELS[0]).cost.input = 0.01;
  assert.throws(() => assertFree(rows, FREE_MODELS), /Free pricing/);
  assert.throws(() => assertFree(rows, ["opencode/other"]), /Free pricing/);
  assert.equal(parseCatalog("opencode/broken\n{bad").size, 0);
  assert.equal(runBenchmark([]), 0);
});

test("live benchmark refuses missing console credentials", () => {
  const before = { key: process.env.OPENCODE_API_KEY, data: process.env.XDG_DATA_HOME };
  try {
    delete process.env.OPENCODE_API_KEY;
    process.env.XDG_DATA_HOME = "/nonexistent-cachesnipe-test";
    assert.throws(() => runBenchmark(["--send"]), /Console access is required/);
  } finally {
    if (before.key === undefined) delete process.env.OPENCODE_API_KEY; else process.env.OPENCODE_API_KEY = before.key;
    if (before.data === undefined) delete process.env.XDG_DATA_HOME; else process.env.XDG_DATA_HOME = before.data;
  }
});

test("benchmark executes exactly matched synthetic arms and stops on missing counters", async (t) => {
  const { mkdtempSync, mkdirSync, writeFileSync, readFileSync, rmSync, chmodSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const root = mkdtempSync(join(tmpdir(), "cachesnipe-bench-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const rows = FREE_MODELS.map(model => model + "\n" + JSON.stringify({ id: model.slice(9), providerID: "opencode",
    status: "active", api: { url: "https://opencode.ai/inference/openai/v1" }, cost: { input: 0, output: 0, cache: { read: 0, write: 0 } } }, null, 2)).join("\n");
  const binary = join(root, "host");
  const log = join(root, "calls");
  writeFileSync(binary, `#!/usr/bin/env node
const fs=require("node:fs");
const {DatabaseSync}=require("node:sqlite"); const path=require("node:path");
if(process.argv.includes("models")) { console.log(${JSON.stringify(rows)}); process.exit(0); }
const cfg=JSON.parse(fs.readFileSync(process.env.OPENCODE_CONFIG,"utf8"));
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({plugin:!!cfg.plugin, model:cfg.model})+"\\n");
fs.mkdirSync(path.join(process.env.XDG_DATA_HOME,"opencode"),{recursive:true});
const sid="ses_"+path.basename(process.cwd());
const db=new DatabaseSync(path.join(process.env.XDG_DATA_HOME,"opencode","opencode.db"));
db.exec("CREATE TABLE IF NOT EXISTS message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT)");
const n=Number(fs.readFileSync(${JSON.stringify(log)},"utf8").trim().split("\\n").length);
db.prepare("INSERT INTO message VALUES (?, ?, ?, ?)").run(String(n),sid,n,JSON.stringify({role:"assistant",providerID:"opencode",modelID:cfg.model.split("/")[1],tokens:{input:10,output:1,cache:{read:90,write:0}},time:{completed:n}}));
db.close();
console.log(JSON.stringify({type:"step_finish", sessionID:sid, part:{tokens:{input:10,cache:{read:90}}}}));
`, { mode: 0o755 });
  chmodSync(binary, 0o755);
  const previous = { key: process.env.OPENCODE_API_KEY, cache: process.env.XDG_CACHE_HOME };
  process.env.OPENCODE_API_KEY = "synthetic";
  process.env.XDG_CACHE_HOME = root;
  try {
    const official = { opencode: { models: Object.fromEntries(FREE_MODELS.map(m => [m.slice(9), { cost: { input: 0, output: 0, cache_read: 0 } }])) } };
    assert.throws(() => assertOfficialFree({}, FREE_MODELS), /Official catalog/);
    assert.equal(runBenchmark(["--send", "--binary", binary], () => official), 0);
    const calls = readFileSync(log, "utf8").trim().split("\n").map(JSON.parse);
    assert.equal(calls.length, 60);
    assert.equal(calls.filter(c => c.plugin).length, 30);
    assert.equal(calls.filter(c => c.model === FREE_MODELS[0]).length, 30);
  } finally {
    if (previous.key === undefined) delete process.env.OPENCODE_API_KEY; else process.env.OPENCODE_API_KEY = previous.key;
    if (previous.cache === undefined) delete process.env.XDG_CACHE_HOME; else process.env.XDG_CACHE_HOME = previous.cache;
  }
});
