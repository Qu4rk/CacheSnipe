import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { Hooks } from "@opencode-ai/plugin";
import { resolveOptions } from "../src/plugin.js";
import { warmHitRate } from "../src/render.js";
import { add, isZero, MILESTONES, reachedMilestone, readUsage, subtract } from "../src/telemetry.js";
import { createEventHandler } from "../src/telemetry.js";
import { assistantMessage, tempContext } from "../src/testkit.js";

type EventHook = NonNullable<Hooks["event"]>;
type EventInput = Parameters<EventHook>[0];

const SESSION = "ses_tel";

function statsOf(ctx: ReturnType<typeof tempContext>) {
  ctx.store.flushAll();
  return JSON.parse(readFileSync(join(ctx.dir, "sessions", `${SESSION}.json`), "utf8"));
}

test("readUsage accepts assistant accounting and rejects everything else", () => {
  const usage = readUsage(assistantMessage({ id: "a1", sessionID: SESSION, input: 10, cacheRead: 90, cost: 0.01 }));
  assert.ok(usage);
  assert.equal(usage?.cacheRead, 90);
  assert.equal(usage?.input, 10);
  assert.equal(usage?.completed, true);
  assert.equal(readUsage({ role: "user", id: "u1", sessionID: SESSION }), undefined);
  assert.equal(readUsage({ role: "assistant", id: "a1", sessionID: SESSION }), undefined);
  assert.equal(readUsage(null), undefined);
});

test("cumulative updates are converted to deltas", () => {
  const previous = { input: 100, output: 10, reasoning: 0, cacheRead: 1000, cacheWrite: 0, cost: 0.001 };
  const next = { input: 300, output: 40, reasoning: 5, cacheRead: 4000, cacheWrite: 0, cost: 0.004 };
  const delta = subtract(previous, next);
  assert.deepEqual(delta, { input: 200, output: 30, reasoning: 5, cacheRead: 3000, cacheWrite: 0, cost: 0.003 });
  assert.ok(isZero(subtract(next, next)));
  assert.deepEqual(add(delta, delta), {
    input: 400,
    output: 60,
    reasoning: 10,
    cacheRead: 6000,
    cacheWrite: 0,
    cost: 0.006,
  });
});

test("milestones announce the highest threshold crossed, once", () => {
  assert.equal(reachedMilestone(0.92, []), 0.9);
  assert.equal(reachedMilestone(0.92, [0.5, 0.8]), 0.9);
  assert.equal(reachedMilestone(0.92, [0.5, 0.8, 0.9]), undefined);
  assert.equal(reachedMilestone(0.4, []), undefined);
  assert.deepEqual(MILESTONES, [0.5, 0.8, 0.9, 0.95, 0.99]);
});

test("turn accounting: cold turn 1, cached turns 2+, duplicates ignored", async () => {
  const ctx = tempContext();
  try {
    const milestones: number[] = [];
    const hook = createEventHandler({
      registry: ctx.registry,
      logger: ctx.logger,
      options: resolveOptions({}),
      onMilestone: (_sessionID, _rate, milestone) => milestones.push(milestone),
    });
    const emit = async (info: unknown): Promise<void> => {
      await hook({ event: { type: "message.updated", properties: { info } } } as unknown as EventInput);
    };

    await emit(assistantMessage({ id: "a1", sessionID: SESSION, input: 1000, cacheRead: 0, cost: 0.0002 }));
    await emit(assistantMessage({ id: "a1", sessionID: SESSION, input: 1000, cacheRead: 0, cost: 0.0002 }));
    await emit(assistantMessage({ id: "a2", sessionID: SESSION, input: 1000, cacheRead: 9000, cost: 0.0004 }));
    await hook({ event: { type: "session.idle", properties: { sessionID: SESSION } } } as unknown as EventInput);

    const stats = statsOf(ctx);
    assert.equal(stats.turns, 2, "the repeated update for a1 must not count twice");
    assert.equal(stats.cacheRead, 9000);
    assert.equal(stats.missInput, 2000);
    assert.equal(stats.history.length, 2);
    assert.equal(stats.history[0].hitRate, 0, "turn 1 is cold");
    assert.ok(Math.abs(stats.history[1].hitRate - 0.9) < 1e-9, "turn 2 was 90% cache read")
    assert.ok(Math.abs(warmHitRate(stats.history) - 0.9) < 1e-9);
    assert.deepEqual(milestones, [0.9], "one announcement for the highest threshold crossed");
    assert.deepEqual(stats.milestones, [0.5, 0.8, 0.9]);
    assert.ok(stats.notes.some((note: string) => note.includes("cold start")));
  } finally {
    ctx.cleanup();
  }
});

test("session.idle for one session preserves another pending session (AC-02)", async () => {
  const ctx = tempContext();
  try {
    const hook = createEventHandler({ registry: ctx.registry, logger: ctx.logger, options: resolveOptions({}) });
    const emit = async (info: unknown): Promise<void> => {
      await hook({ event: { type: "message.updated", properties: { info } } } as unknown as EventInput);
    };
    const SES_A = "ses_idle_a";
    const SES_B = "ses_idle_b";
    await emit(assistantMessage({ id: "a1", sessionID: SES_A, input: 1000, cacheRead: 9000 }));
    await emit(assistantMessage({ id: "b1", sessionID: SES_B, input: 2000, cacheRead: 18000 }));
    await hook({ event: { type: "session.idle", properties: { sessionID: SES_A } } } as unknown as EventInput);
    // Drain remaining pending work explicitly (simulates the debounced flush).
    ctx.store.flush();

    const aFile = join(ctx.dir, "sessions", `${SES_A}.json`);
    const bFile = join(ctx.dir, "sessions", `${SES_B}.json`);
    assert.ok(existsSync(aFile), "idle session persisted");
    assert.ok(existsSync(bFile), "other pending session preserved after idle flush");
    const aStats = JSON.parse(readFileSync(aFile, "utf8"));
    const bStats = JSON.parse(readFileSync(bFile, "utf8"));
    assert.equal(aStats.cacheRead, 9000);
    assert.equal(bStats.cacheRead, 18000);
    assert.equal(bStats.missInput, 2000);
  } finally {
    ctx.cleanup();
  }
});

test("multi-step turns inside one assistant message add up without double counting", async () => {
  const ctx = tempContext();
  try {
    const hook = createEventHandler({ registry: ctx.registry, logger: ctx.logger, options: resolveOptions({}) });
    const emit = async (info: unknown): Promise<void> => {
      await hook({ event: { type: "message.updated", properties: { info } } } as unknown as EventInput);
    };
    // One assistant message, three streamed steps: numbers are cumulative.
    await emit(assistantMessage({ id: "a1", sessionID: SESSION, input: 100, cacheRead: 0, completed: false }));
    await emit(assistantMessage({ id: "a1", sessionID: SESSION, input: 250, cacheRead: 1500, completed: false }));
    await emit(assistantMessage({ id: "a1", sessionID: SESSION, input: 400, cacheRead: 3000 }));
    const stats = statsOf(ctx);
    assert.equal(stats.turns, 1);
    assert.equal(stats.missInput, 400);
    assert.equal(stats.cacheRead, 3000);
    assert.equal(stats.history.length, 1);
  } finally {
    ctx.cleanup();
  }
});

test("non-DeepSeek usage is recorded with its actual route", async () => {
  const ctx = tempContext();
  try {
    const hook = createEventHandler({ registry: ctx.registry, logger: ctx.logger, options: resolveOptions({}) });
    const foreign = assistantMessage({ id: "a1", sessionID: SESSION, input: 10, cacheRead: 90 });
    (foreign as Record<string, unknown>)["providerID"] = "openrouter";
    (foreign as Record<string, unknown>)["modelID"] = "z-ai/glm-5.3";
    await hook({ event: { type: "message.updated", properties: { info: foreign } } } as unknown as EventInput);
    const stats = statsOf(ctx);
    assert.equal(stats.providerID, "openrouter");
    assert.equal(stats.modelID, "z-ai/glm-5.3");
    assert.equal(stats.cacheRead, 90);
    assert.equal(stats.history[0]?.route?.providerID, "openrouter");
  } finally {
    ctx.cleanup();
  }
});

test("session.compacted marks the guard so the chain restart is not counted as a break", async () => {
  const ctx = tempContext();
  try {
    const hook = createEventHandler({ registry: ctx.registry, logger: ctx.logger, options: resolveOptions({}) });
    await hook({
      event: {
        type: "message.updated",
        properties: { info: assistantMessage({ id: "a1", sessionID: SESSION, input: 10, cacheRead: 90 }) },
      },
    } as unknown as EventInput);
    await hook({ event: { type: "session.compacted", properties: { sessionID: SESSION } } } as unknown as EventInput);
    const stats = statsOf(ctx);
    assert.equal(stats.compactions, 1);
    assert.equal(ctx.registry.peek(SESSION)?.pendingCompaction, true);
    assert.ok(stats.notes.some((note: string) => note.includes("compaction")));
  } finally {
    ctx.cleanup();
  }
});

test("an aborted assistant message is not counted as a turn", async () => {
  const ctx = tempContext();
  try {
    const hook = createEventHandler({ registry: ctx.registry, logger: ctx.logger, options: resolveOptions({}) });
    const emit = async (info: unknown): Promise<void> => {
      await hook({ event: { type: "message.updated", properties: { info } } } as unknown as EventInput);
    };
    await emit(assistantMessage({ id: "a1", sessionID: SESSION, input: 1000, cacheRead: 9000 }));
    // opencode records a stop/cancel as an assistant message with `error` set
    // and all-zero tokens (observed: error "Aborted", 0/0/0 tokens).
    await emit(assistantMessage({ id: "a2", sessionID: SESSION, input: 0, cacheRead: 0, error: { name: "AbortedError", data: { message: "Aborted" } } }));
    await emit(assistantMessage({ id: "a3", sessionID: SESSION, input: 1000, cacheRead: 18000 }));
    const stats = statsOf(ctx);
    assert.equal(stats.turns, 2, "the aborted placeholder must not count as a turn");
    assert.equal(stats.cacheRead, 27000);
    assert.equal(stats.missInput, 2000);
    assert.equal(stats.history.length, 2, "the aborted message added no history point");
    assert.ok(stats.history.every((point: { turn: number }) => point.turn !== 3));
  } finally {
    ctx.cleanup();
  }
});

test("aborted messages arrive in either shape: error string or object", () => {
  const stringShape = readUsage(assistantMessage({ id: "a1", sessionID: SESSION, input: 0, cacheRead: 0, error: "Aborted" }));
  const objectShape = readUsage(assistantMessage({ id: "a2", sessionID: SESSION, input: 0, cacheRead: 0, error: { name: "AbortedError" } }));
  const cleanShape = readUsage(assistantMessage({ id: "a3", sessionID: SESSION, input: 10, cacheRead: 90 }));
  assert.equal(stringShape?.errored, true);
  assert.equal(objectShape?.errored, true);
  assert.equal(cleanShape?.errored, false);
});

test("a zero-first-sighting placeholder counts as a turn only when usage arrives", async () => {
  const ctx = tempContext();
  try {
    const hook = createEventHandler({ registry: ctx.registry, logger: ctx.logger, options: resolveOptions({}) });
    const emit = async (info: unknown): Promise<void> => {
      await hook({ event: { type: "message.updated", properties: { info } } } as unknown as EventInput);
    };
    await emit(assistantMessage({ id: "a1", sessionID: SESSION, input: 1000, cacheRead: 9000 }));
    // Same shape as an aborted request but with no error field at all: a bare
    // zero placeholder must not count as a turn either.
    await emit(assistantMessage({ id: "a2", sessionID: SESSION, input: 0, cacheRead: 0 }));
    await emit(assistantMessage({ id: "a2", sessionID: SESSION, input: 1000, cacheRead: 18000 }));
    await emit(assistantMessage({ id: "a3", sessionID: SESSION, input: 1000, cacheRead: 27000 }));
    const stats = statsOf(ctx);
    assert.equal(stats.turns, 3, "a2 counted once, when its usage arrived");
    assert.equal(stats.history.length, 3);
    assert.deepEqual(
      stats.history.map((point: { turn: number }) => point.turn),
      [1, 2, 3],
      "turnIndex stays aligned with history points",
    );
  } finally {
    ctx.cleanup();
  }
});

test("completed usage replay after restart is counted once", async () => {
  const first = tempContext();
  try {
    const sessionID = "ses_restart_usage";
    const event = assistantMessage({ id: "message_once", sessionID, input: 100, cacheRead: 900 });
    const firstHook = createEventHandler({ registry: first.registry, logger: first.logger, options: resolveOptions({}) });
    await firstHook({ event: { type: "message.updated", properties: { info: event } } } as unknown as EventInput);
    first.store.flushAll();
    const second = tempContext("replay", first.dir);
    const secondHook = createEventHandler({ registry: second.registry, logger: second.logger, options: resolveOptions({}) });
    await secondHook({ event: { type: "message.updated", properties: { info: event } } } as unknown as EventInput);
    second.store.flushAll();
    const stored = JSON.parse(readFileSync(join(first.dir, "sessions", `${sessionID}.json`), "utf8"));
    assert.equal(stored.cacheRead, 900);
    assert.equal(stored.missInput, 100);
    assert.equal(stored.turns, 1);
  } finally {
    first.cleanup();
  }
});

test("independent stores preserve distinct updates to the same session", async () => {
  const first = tempContext();
  const second = tempContext("parallel", first.dir);
  try {
    const sessionID = "ses_parallel_usage";
    const firstHook = createEventHandler({ registry: first.registry, logger: first.logger, options: resolveOptions({}) });
    const secondHook = createEventHandler({ registry: second.registry, logger: second.logger, options: resolveOptions({}) });
    for (const [hook, id, read] of [[firstHook, "a", 900], [secondHook, "b", 1900]] as const) {
      const info = assistantMessage({ id, sessionID, input: 100, cacheRead: read });
      await hook({ event: { type: "message.updated", properties: { info } } } as unknown as EventInput);
    }
    first.store.flushAll();
    second.store.flushAll();
    const stored = JSON.parse(readFileSync(join(first.dir, "sessions", `${sessionID}.json`), "utf8"));
    assert.equal(stored.cacheRead, 2800);
    assert.equal(stored.missInput, 200);
    assert.equal(stored.turns, 2);
  } finally {
    first.cleanup();
  }
});

test("a transient ledger failure queues usage and retries without duplication", async () => {
  const ctx = tempContext();
  try {
    const original = ctx.store.recordUsage.bind(ctx.store);
    let attempts = 0;
    ctx.store.recordUsage = (...args) => {
      if (attempts++ === 0) throw new Error("simulated disk failure");
      return original(...args);
    };
    const hook = createEventHandler({ registry: ctx.registry, logger: ctx.logger, options: resolveOptions({}) });
    const info = assistantMessage({ id: "retry", sessionID: SESSION, input: 100, cacheRead: 900 });
    const event = { event: { type: "message.updated", properties: { info } } } as unknown as EventInput;
    await hook(event);
    await new Promise((resolve) => setTimeout(resolve, 650));
    await hook(event);
    const stats = statsOf(ctx);
    assert.equal(stats.cacheRead, 900);
    assert.equal(stats.turns, 1);
    assert.ok(attempts >= 2);
  } finally { ctx.cleanup(); }
});

test("legacy migration preserves aggregate and flags an in-flight historical observation", async () => {
  const ctx = tempContext();
  try {
    const session = ctx.registry.observe("legacy");
    const legacy = ctx.registry.activate(session, { providerID: "deepseek", modelID: "deepseek-flash" });
    Object.assign(legacy, { turns: 7, cacheRead: 900, missInput: 100, history: [] });
    ctx.store.put(legacy);
    ctx.store.flush("legacy");
    const oldFile = JSON.parse(readFileSync(join(ctx.dir, "sessions", "legacy.json"), "utf8"));
    const hook = createEventHandler({ registry: ctx.registry, logger: ctx.logger, options: resolveOptions({}) });
    const late = assistantMessage({ id: "old", sessionID: "legacy", input: 200, cacheRead: 1200 });
    late.time = { created: oldFile.updatedAt - 10, completed: oldFile.updatedAt + 10 };
    await hook({ event: { type: "message.updated", properties: { info: late } } } as unknown as EventInput);
    const next = assistantMessage({ id: "new", sessionID: "legacy", input: 30, cacheRead: 300 });
    next.time = { created: oldFile.updatedAt + 100, completed: oldFile.updatedAt + 110 };
    await hook({ event: { type: "message.updated", properties: { info: next } } } as unknown as EventInput);
    ctx.store.flushAll();
    const stored = JSON.parse(readFileSync(join(ctx.dir, "sessions", "legacy.json"), "utf8"));
    assert.equal(stored.cacheRead, 1200);
    assert.equal(stored.missInput, 130);
    assert.equal(stored.turns, 8);
    assert.equal(stored.accountingUnresolved, 1);
    assert.match(readFileSync(join(ctx.dir, "summary.txt"), "utf8"), /partial: 1 legacy item/);
  } finally { ctx.cleanup(); }
});

test("separate telemetry processes preserve distinct usage during concurrent flushes", async () => {
  const ctx = tempContext();
  const source = (name: string) => pathToFileURL(join(import.meta.dirname, "../src", name)).href;
  const program = `
    import { tempContext, assistantMessage } from ${JSON.stringify(source("testkit.js"))};
    import { createEventHandler } from ${JSON.stringify(source("telemetry.js"))};
    import { resolveOptions } from ${JSON.stringify(source("plugin.js"))};
    const ctx = tempContext("child", process.argv[1]);
    const hook = createEventHandler({ registry: ctx.registry, logger: ctx.logger, options: resolveOptions({}) });
    for (let i = 0; i < 8; i++) {
      const info = assistantMessage({ id: process.argv[2] + i, sessionID: "parallel", input: 10, cacheRead: 100 });
      await hook({ event: { type: "message.updated", properties: { info } } });
      ctx.store.flushAll();
    }
    ctx.cleanup();
  `;
  const run = (id: string) => new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", program, ctx.dir, id], { stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { stderr += chunk; });
    child.on("error", reject);
    child.on("exit", (code) => code === 0 ? resolve() : reject(new Error(stderr)));
  });
  try {
    await Promise.all([run("a"), run("b")]);
    const stored = JSON.parse(readFileSync(join(ctx.dir, "sessions", "parallel.json"), "utf8"));
    assert.equal(stored.cacheRead, 1600);
    assert.equal(stored.missInput, 160);
    assert.equal(stored.turns, 16);
    assert.equal(stored.history.length, 16);
    assert.equal(new Set(stored.history.map((point: { messageID: string }) => point.messageID)).size, 16);
  } finally { ctx.cleanup(); }
});

test("a committed first event remains reportable if the process exits before JSON flush", async () => {
  const ctx = tempContext();
  const source = (name: string) => pathToFileURL(join(import.meta.dirname, "../src", name)).href;
  const program = `
    import { tempContext, assistantMessage } from ${JSON.stringify(source("testkit.js"))};
    import { createEventHandler } from ${JSON.stringify(source("telemetry.js"))};
    import { resolveOptions } from ${JSON.stringify(source("plugin.js"))};
    const ctx = tempContext("child", process.argv[1]);
    const hook = createEventHandler({ registry: ctx.registry, logger: ctx.logger, options: resolveOptions({}) });
    const info = assistantMessage({ id: "m", sessionID: "crash", input: 10, cacheRead: 90 });
    await hook({ event: { type: "message.updated", properties: { info } } });
    process.exit(0);
  `;
  try {
    await new Promise<void>((resolve, reject) => {
      const child = spawn(process.execPath, ["--input-type=module", "-e", program, ctx.dir], { stdio: "ignore" });
      child.on("error", reject);
      child.on("exit", (code) => code === 0 ? resolve() : reject(new Error(`exit ${code}`)));
    });
    assert.equal(existsSync(join(ctx.dir, "sessions", "crash.json")), false);
    const restored = ctx.store.list().find((stats) => stats.sessionID === "crash");
    assert.equal(restored?.cacheRead, 90);
    assert.equal(restored?.missInput, 10);
    assert.equal(restored?.turns, 1);
    assert.equal(restored?.history.length, 1);
    assert.equal(restored?.history[0]?.cacheRead, 90);
  } finally { ctx.cleanup(); }
});

test("retention deletes ledger data with the session and protects newer ledger activity", async () => {
  const ctx = tempContext();
  try {
    const hook = createEventHandler({ registry: ctx.registry, logger: ctx.logger, options: resolveOptions({}) });
    const info = assistantMessage({ id: "m", sessionID: "retained", input: 10, cacheRead: 90 });
    await hook({ event: { type: "message.updated", properties: { info } } } as unknown as EventInput);
    ctx.store.flushAll();
    const file = join(ctx.dir, "sessions", "retained.json");
    const stats = JSON.parse(readFileSync(file, "utf8"));
    stats.updatedAt = Date.now() - 60 * 24 * 60 * 60 * 1000;
    const { writeFileSync } = await import("node:fs");
    writeFileSync(file, JSON.stringify(stats));
    assert.equal(ctx.store.cleanup(), 0, "a recent ledger event protects a stale JSON snapshot");
    assert.equal(ctx.store.cleanup(Date.now() + 60 * 24 * 60 * 60 * 1000), 1);
    assert.equal(ctx.store.list().some((item) => item.sessionID === "retained"), false);
  } finally { ctx.cleanup(); }
});

test("shutdown drains a retry before the ledger is closed", async () => {
  const ctx = tempContext();
  try {
    const original = ctx.store.recordUsage.bind(ctx.store);
    let failed = false;
    ctx.store.recordUsage = (...args) => {
      if (!failed) { failed = true; throw new Error("temporary"); }
      return original(...args);
    };
    const hook = createEventHandler({ registry: ctx.registry, logger: ctx.logger, options: resolveOptions({}) });
    const info = assistantMessage({ id: "drain", sessionID: SESSION, input: 10, cacheRead: 90 });
    await hook({ event: { type: "message.updated", properties: { info } } } as unknown as EventInput);
    assert.equal(await hook.drain(), 0);
    assert.equal(statsOf(ctx).cacheRead, 90);
  } finally { ctx.cleanup(); }
});

test("a resumed in-progress message keeps its full usage in the finalized history point", async () => {
  const first = tempContext();
  const second = tempContext("resume", first.dir);
  try {
    const hook1 = createEventHandler({ registry: first.registry, logger: first.logger, options: resolveOptions({}) });
    const hook2 = createEventHandler({ registry: second.registry, logger: second.logger, options: resolveOptions({}) });
    const partial = assistantMessage({ id: "stream", sessionID: SESSION, input: 50, cacheRead: 500, completed: false });
    await hook1({ event: { type: "message.updated", properties: { info: partial } } } as unknown as EventInput);
    first.store.flushAll();
    const finished = assistantMessage({ id: "stream", sessionID: SESSION, input: 100, cacheRead: 900 });
    await hook2({ event: { type: "message.updated", properties: { info: finished } } } as unknown as EventInput);
    second.store.flushAll();
    const stored = JSON.parse(readFileSync(join(first.dir, "sessions", `${SESSION}.json`), "utf8"));
    assert.equal(stored.cacheRead, 900);
    assert.equal(stored.turns, 1);
    assert.equal(stored.history[0]?.cacheRead, 900);
    assert.equal(stored.history[0]?.missInput, 100);
  } finally { second.cleanup(); first.cleanup(); }
});

test("interleaved assistant messages retain separate history and stable turn order", async () => {
  const ctx = tempContext();
  try {
    const hook = createEventHandler({ registry: ctx.registry, logger: ctx.logger, options: resolveOptions({}) });
    const emit = async (info: unknown) => hook({ event: { type: "message.updated", properties: { info } } } as unknown as EventInput);
    await emit(assistantMessage({ id: "a", sessionID: SESSION, input: 10, cacheRead: 100, completed: false }));
    await emit(assistantMessage({ id: "b", sessionID: SESSION, input: 20, cacheRead: 200, completed: false }));
    await emit(assistantMessage({ id: "b", sessionID: SESSION, input: 25, cacheRead: 250 }));
    await emit(assistantMessage({ id: "a", sessionID: SESSION, input: 15, cacheRead: 150 }));
    const stats = statsOf(ctx);
    assert.equal(stats.cacheRead, 400);
    assert.deepEqual(stats.history.map((point: { turn: number; cacheRead: number }) => [point.turn, point.cacheRead]), [[1, 150], [2, 250]]);
  } finally { ctx.cleanup(); }
});

test("late cumulative usage updates the existing history point without adding a turn", async () => {
  const ctx = tempContext();
  try {
    const hook = createEventHandler({ registry: ctx.registry, logger: ctx.logger, options: resolveOptions({}) });
    const emit = async (info: unknown) => hook({ event: { type: "message.updated", properties: { info } } } as unknown as EventInput);
    await emit(assistantMessage({ id: "a", sessionID: SESSION, input: 10, cacheRead: 100 }));
    await emit(assistantMessage({ id: "a", sessionID: SESSION, input: 20, cacheRead: 200 }));
    const stats = statsOf(ctx);
    assert.equal(stats.turns, 1);
    assert.equal(stats.history.length, 1);
    assert.equal(stats.history[0]?.cacheRead, 200);
  } finally { ctx.cleanup(); }
});

test("missing cache counters remain unavailable rather than becoming zero-hit claims", async () => {
  const ctx = tempContext();
  try {
    const hook = createEventHandler({ registry: ctx.registry, logger: ctx.logger, options: resolveOptions({}) });
    const info = assistantMessage({ id: "unknown", sessionID: SESSION, input: 100, cacheRead: 0 });
    info.providerID = "inferway";
    info.modelID = "qwen";
    info.tokens = { input: 100, output: 10 };
    delete info.cost;
    await hook({ event: { type: "message.updated", properties: { info } } } as unknown as EventInput);
    const stats = statsOf(ctx);
    assert.equal(stats.coverage.cacheRead, "unavailable");
    assert.equal(stats.coverage.input, "complete");
    assert.equal(stats.coverage.cost, "unavailable");
    assert.equal(stats.notes.some((note: string) => note.includes("cold start")), false);
    const summary = readFileSync(join(ctx.dir, "summary.txt"), "utf8");
    assert.match(summary, /cache read\s+unavailable/);
    assert.match(summary, /hit rate \(turns 2\+\)\s+unavailable/);
    assert.match(summary, /reported cost\s+unavailable/);
    assert.doesNotMatch(summary, /0\.0%/);
  } finally { ctx.cleanup(); }
});

test("a measured zero and a missing value yield partial coverage across messages", async () => {
  const ctx = tempContext();
  try {
    const hook = createEventHandler({ registry: ctx.registry, logger: ctx.logger, options: resolveOptions({}) });
    const known = assistantMessage({ id: "known", sessionID: SESSION, input: 100, cacheRead: 0 });
    const missing = assistantMessage({ id: "missing", sessionID: SESSION, input: 100, cacheRead: 0 });
    missing.tokens = { input: 100, output: 1 };
    for (const info of [known, missing]) await hook({ event: { type: "message.updated", properties: { info } } } as unknown as EventInput);
    const stats = statsOf(ctx);
    assert.equal(stats.coverage.cacheRead, "partial");
    assert.match(readFileSync(join(ctx.dir, "summary.txt"), "utf8"), /cache read\s+0 tok \(partial\)/);
  } finally { ctx.cleanup(); }
});

test("a later reported zero remains partial when an earlier usage update omitted it", async () => {
  const first = tempContext();
  const second = tempContext("coverage-restart", first.dir);
  try {
    const hook = createEventHandler({ registry: first.registry, logger: first.logger, options: resolveOptions({}) });
    const info = assistantMessage({ id: "m", sessionID: SESSION, input: 100, cacheRead: 0 });
    info.tokens = { input: 100, output: 10 };
    await hook({ event: { type: "message.updated", properties: { info } } } as unknown as EventInput);
    const updated = { ...info, tokens: { input: 100, output: 10, cache: { read: 0 } } };
    await hook({ event: { type: "message.updated", properties: { info: updated } } } as unknown as EventInput);
    first.store.flushAll();
    const restored = second.store.read(SESSION);
    assert.equal(restored?.turns, 1);
    assert.equal(restored?.missInput, 100);
    assert.equal(restored?.coverage?.cacheRead, "partial");
    assert.equal(restored?.coverage?.cacheWrite, "unavailable");
    assert.equal(restored?.history[0]?.hitRate, null);
  } finally { second.cleanup(); first.cleanup(); }
});

test("model and variant switches create separate ordered accounting segments", async () => {
  const ctx = tempContext();
  try {
    const hook = createEventHandler({ registry: ctx.registry, logger: ctx.logger, options: resolveOptions({}) });
    const routes = [
      ["opencode", "deepseek-v4.1-flash-free", "high", 100],
      ["opencode", "deepseek-v4.1-flash-free", "low", 200],
      ["inferway", "qwen-35b", "", 300],
      ["opencode", "deepseek-v4.1-flash-free", "high", 400],
    ] as const;
    for (const [index, [providerID, modelID, variant, cacheRead]] of routes.entries()) {
      const info = assistantMessage({ id: `m${index}`, sessionID: SESSION, input: 10, cacheRead });
      Object.assign(info, { providerID, modelID, ...(variant ? { variant } : {}) });
      await hook({ event: { type: "message.updated", properties: { info } } } as unknown as EventInput);
    }
    const stats = statsOf(ctx);
    assert.deepEqual(stats.segments.map((segment: { providerID: string; modelID: string; variant?: string; cacheRead: number }) =>
      [segment.providerID, segment.modelID, segment.variant ?? "", segment.cacheRead]), routes);
    assert.match(readFileSync(join(ctx.dir, "summary.txt"), "utf8"), /inferway\/qwen-35b/);
  } finally { ctx.cleanup(); }
});

test("compaction starts a new segment and a durable event replay is counted once", async () => {
  const first = tempContext();
  const second = tempContext("compaction-resume", first.dir);
  try {
    const hook1 = createEventHandler({ registry: first.registry, logger: first.logger, options: resolveOptions({}) });
    const hook2 = createEventHandler({ registry: second.registry, logger: second.logger, options: resolveOptions({}) });
    const emitUsage = (hook: EventHook, id: string) => hook({ event: { type: "message.updated", properties: { info: assistantMessage({ id, sessionID: SESSION, input: 10, cacheRead: 100 }) } } } as unknown as EventInput);
    const compact = { event: { type: "session.compacted", properties: { sessionID: SESSION, compactionID: "cmp-1" } } } as unknown as EventInput;
    await emitUsage(hook1, "before");
    await hook1(compact);
    await emitUsage(hook1, "after");
    first.store.flushAll();
    await emitUsage(hook2, "after");
    await hook2(compact);
    second.store.flushAll();
    const stats = JSON.parse(readFileSync(join(first.dir, "sessions", `${SESSION}.json`), "utf8"));
    assert.equal(stats.compactions, 1);
    assert.deepEqual(stats.segments.map((segment: { firstTurn: number; lastTurn: number; boundary?: string }) =>
      [segment.firstTurn, segment.lastTurn, segment.boundary ?? ""]), [[1, 1, ""], [2, 2, "compaction"]]);
    assert.match(readFileSync(join(first.dir, "summary.txt"), "utf8"), /hit rate \(turns 2\+\)\s+n\/a \(no comparable turns\)/);
    assert.match(readFileSync(join(first.dir, "graph.txt"), "utf8"), /-- compaction --/);
  } finally { second.cleanup(); first.cleanup(); }
});

test("hosted, Inferway and OpenRouter routes retain separate usage attribution", async () => {
  const ctx = tempContext();
  try {
    const hook = createEventHandler({ registry: ctx.registry, logger: ctx.logger, options: resolveOptions({}) });
    const routes = [["opencode", "muse-spark", 100], ["opencode", "hy4-flash-free", 200],
      ["inferway", "qwen-35b", 300], ["openrouter", "z-ai/glm-5.2", 400]] as const;
    for (const [index, [providerID, modelID, cacheRead]] of routes.entries()) {
      const info = assistantMessage({ id: `route-${index}`, sessionID: SESSION, input: 10, cacheRead });
      Object.assign(info, { providerID, modelID });
      await hook({ event: { type: "message.updated", properties: { info } } } as unknown as EventInput);
    }
    const stats = statsOf(ctx);
    assert.equal(stats.cacheRead, 1000);
    assert.deepEqual(stats.segments.map((s: { providerID: string; modelID: string; cacheRead: number }) =>
      [s.providerID, s.modelID, s.cacheRead]), routes);
    assert.deepEqual(stats.history.map((point: { route: { providerID: string; modelID: string } }) =>
      [point.route.providerID, point.route.modelID]), routes.map(([providerID, modelID]) => [providerID, modelID]));
  } finally { ctx.cleanup(); }
});

test("provider filters apply to telemetry case-insensitively", async () => {
  const ctx = tempContext();
  try {
    const hook = createEventHandler({ registry: ctx.registry, logger: ctx.logger, options: resolveOptions({ providers: ["InferWay"] }) });
    const allowed = assistantMessage({ id: "allowed", sessionID: SESSION, input: 10, cacheRead: 90 });
    Object.assign(allowed, { providerID: "inferway", modelID: "qwen" });
    const ignored = assistantMessage({ id: "ignored", sessionID: SESSION, input: 100, cacheRead: 900 });
    Object.assign(ignored, { providerID: "opencode", modelID: "hy4" });
    for (const info of [allowed, ignored]) await hook({ event: { type: "message.updated", properties: { info } } } as unknown as EventInput);
    const stats = statsOf(ctx);
    assert.equal(stats.turns, 1);
    assert.equal(stats.cacheRead, 90);
  } finally { ctx.cleanup(); }
});

test("a compaction is recorded even if no usage event has activated the session yet", async () => {
  const first = tempContext();
  const second = tempContext("compaction-only", first.dir);
  try {
    const compact = { event: { type: "session.compacted", properties: { sessionID: SESSION, compactionID: "early" } } } as unknown as EventInput;
    const hook1 = createEventHandler({ registry: first.registry, logger: first.logger, options: resolveOptions({}) });
    await hook1(compact);
    first.store.flushAll();
    const hook2 = createEventHandler({ registry: second.registry, logger: second.logger, options: resolveOptions({}) });
    await hook2(compact);
    second.store.flushAll();
    const stats = JSON.parse(readFileSync(join(first.dir, "sessions", `${SESSION}.json`), "utf8"));
    assert.equal(stats.compactions, 1);
    assert.equal(stats.pendingCompaction, true);
  } finally { second.cleanup(); first.cleanup(); }
});

test("unsafe session identities cannot escape the statistics directory", async () => {
  const ctx = tempContext();
  try {
    const hook = createEventHandler({ registry: ctx.registry, logger: ctx.logger, options: resolveOptions({}) });
    const info = assistantMessage({ id: "m", sessionID: "../escaped", input: 10, cacheRead: 90 });
    await hook({ event: { type: "message.updated", properties: { info } } } as unknown as EventInput);
    ctx.store.flushAll();
    assert.equal(existsSync(join(ctx.dir, "escaped.json")), false);
    assert.equal(ctx.store.list().length, 0);
  } finally { ctx.cleanup(); }
});

test("failed requests with host-reported usage remain accounted for", async () => {
  const ctx = tempContext();
  try {
    const hook = createEventHandler({ registry: ctx.registry, logger: ctx.logger, options: resolveOptions({}) });
    const info = assistantMessage({ id: "failed-billed", sessionID: SESSION, input: 25, cacheRead: 75, cost: 0.002,
      completed: false, error: { name: "ProviderError" } });
    await hook({ event: { type: "message.updated", properties: { info } } } as unknown as EventInput);
    const stats = statsOf(ctx);
    assert.equal(stats.turns, 1);
    assert.equal(stats.missInput, 25);
    assert.equal(stats.cacheRead, 75);
    assert.equal(stats.cost, 0.002);
    assert.equal(stats.history.length, 1);
  } finally { ctx.cleanup(); }
});

test("a missing field on a later cumulative update makes coverage partial", async () => {
  const ctx = tempContext();
  try {
    const hook = createEventHandler({ registry: ctx.registry, logger: ctx.logger, options: resolveOptions({}) });
    const first = assistantMessage({ id: "m", sessionID: SESSION, input: 10, cacheRead: 100, completed: false });
    const last = assistantMessage({ id: "m", sessionID: SESSION, input: 20, cacheRead: 0 });
    last.tokens = { input: 20, output: 1 };
    for (const info of [first, last]) await hook({ event: { type: "message.updated", properties: { info } } } as unknown as EventInput);
    const stats = statsOf(ctx);
    assert.equal(stats.cacheRead, 100);
    assert.equal(stats.coverage.cacheRead, "partial");
    assert.equal(stats.history[0].hitRate, null);
  } finally { ctx.cleanup(); }
});

test("V1 retries preserve usage and compaction order", async () => {
  const ctx = tempContext();
  try {
    const original = ctx.store.recordUsage.bind(ctx.store);
    let attempts = 0;
    ctx.store.recordUsage = (...args) => {
      if (attempts++ === 0) throw new Error("temporary failure");
      return original(...args);
    };
    const hook = createEventHandler({ registry: ctx.registry, logger: ctx.logger, options: resolveOptions({}) });
    const update = (id: string) => ({ event: { type: "message.updated", properties: { info: assistantMessage({ id, sessionID: SESSION, input: 20, cacheRead: 80 }) } } } as unknown as EventInput);
    await hook(update("A"));
    await hook({ event: { type: "session.compacted", properties: { sessionID: SESSION, compactionID: "c1" } } } as unknown as EventInput);
    await hook(update("B"));
    assert.equal(await hook.drain(), 0);
    const stats = statsOf(ctx);
    assert.deepEqual(stats.history.map((point: { messageID: string; turn: number }) => [point.messageID, point.turn]), [["A", 1], ["B", 2]]);
    assert.equal(stats.segments.length, 2);
    assert.equal(stats.segments[1].boundary, "compaction");
  } finally { ctx.cleanup(); }
});

test("concurrent V1 events finish before their hook promises resolve", async () => {
  const ctx = tempContext();
  try {
    const hook = createEventHandler({ registry: ctx.registry, logger: ctx.logger, options: resolveOptions({}) });
    const update = (id: string) => ({ event: { type: "message.updated", properties: { info: assistantMessage({ id, sessionID: SESSION, input: 20, cacheRead: 80 }) } } } as unknown as EventInput);
    await Promise.all([hook(update("A")), hook(update("B")), hook(update("C"))]);
    const stats = statsOf(ctx);
    assert.deepEqual(stats.history.map((point: { messageID: string }) => point.messageID), ["A", "B", "C"]);
    assert.equal(stats.cacheRead, 240);
  } finally { ctx.cleanup(); }
});

test("legacy cutover uses the latest persisted baseline when registry metadata is stale", async () => {
  const ctx = tempContext();
  try {
    const session = ctx.registry.observe(SESSION);
    const stats = ctx.registry.activate(session, { providerID: "deepseek", modelID: "deepseek-flash" });
    Object.assign(stats, { turns: 1, missInput: 10, cacheRead: 100 });
    ctx.store.put(stats);
    await new Promise((resolve) => setTimeout(resolve, 40));
    ctx.store.flush(SESSION);
    const persisted = JSON.parse(readFileSync(join(ctx.dir, "sessions", `${SESSION}.json`), "utf8"));
    const info = assistantMessage({ id: "late-cutover", sessionID: SESSION, input: 20, cacheRead: 200 });
    info.time = { created: persisted.updatedAt - 5, completed: persisted.updatedAt + 5 };
    const hook = createEventHandler({ registry: ctx.registry, logger: ctx.logger, options: resolveOptions({}) });
    await hook({ event: { type: "message.updated", properties: { info } } } as unknown as EventInput);
    const result = statsOf(ctx);
    assert.equal(result.accountingUnresolved, 1);
    assert.equal(result.turns, 1);
    assert.equal(result.cacheRead, 100);
  } finally { ctx.cleanup(); }
});
