import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import plugin from "../dist/src/plugin.js";

const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-"));
const hooks = new Map();
const model = { providerID: "deepseek", id: "deepseek-flash" };
const sessionID = "ses_v2_wire";
let streamSignal;
let consumed;
const started = Date.now();
const records = [
  { type: "session.step.started", data: { sessionID, assistantMessageID: "msg_a", model, started } },
  { type: "session.step.ended", data: {
    sessionID, assistantMessageID: "msg_a", tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 4500, write: 0 } }, cost: 0.001,
  } },
  { type: "session.step.started", data: { sessionID, assistantMessageID: "msg_a", model, started } },
  { type: "session.step.ended", data: {
    sessionID, assistantMessageID: "msg_a", tokens: { input: 20, output: 10, reasoning: 0, cache: { read: 4500, write: 0 } }, cost: 0.001,
  } },
  { type: "session.compaction.ended", data: { sessionID } },
  { type: "session.execution.succeeded", data: { sessionID } },
];

let cleanup;
let begin;
try {
  process.env.CACHESNIPE_DIAGNOSTIC_MS = "10";
  const stream = new Promise((resolve) => { consumed = resolve; });
  const enabled = new Promise((resolve) => { begin = resolve; });
  cleanup = await plugin.setup({
    options: { statsDir: dir, mode: "safe" },
    location: { directory: dir },
    session: { hook: async (name, cb) => { hooks.set(name, cb); } },
    event: {
      subscribe: async function* ({ signal }) {
        streamSignal = signal;
        await enabled;
        for (const [index, record] of records.entries()) {
          yield { ...record, id: `evt_${index}`, created: started + 1000, location: { directory: dir } };
        }
        consumed();
        if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      },
    },
  });
  assert.ok(hooks.has("context"));
  const original = [
    { type: "text", text: "<env>\n Today's date: Fri Dec 18 2026\n</env>", metadata: { source: "fake" } },
  ];
  const ctx = { sessionID, model, system: structuredClone(original), messages: [], tools: {}, options: {} };
  await hooks.get("context")(ctx);
  assert.deepEqual(ctx.system, original);
  begin();
  await stream;
  const stats = JSON.parse(readFileSync(join(dir, "sessions", `${sessionID}.json`), "utf8"));
  assert.equal(stats.modelID, model.id);
  assert.equal(stats.cacheRead, 9000);
  assert.equal(stats.missInput, 120);
  assert.equal(stats.compactions, 1);
  assert.equal(stats.turns, 2);
  await setTimeout(30);
  assert.doesNotMatch(readFileSync(join(dir, "cachesnipe.log"), "utf8"), /experimental hooks never fired/);
  await cleanup();
  cleanup = undefined;
  assert.ok(streamSignal.aborted);
  console.log("OpenCode V2 wire check passed");
} finally {
  begin?.();
  if (cleanup) await cleanup();
  rmSync(dir, { recursive: true, force: true });
}
