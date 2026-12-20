import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import plugin from "../dist/src/plugin.js";
import { UsageLedger } from "../dist/src/usage-ledger.js";

async function run(dir, records, extraOptions = {}, workspace = dir) {
  let done;
  const consumed = new Promise((resolve) => { done = resolve; });
  const cleanup = await plugin.setup({
    options: { statsDir: dir, mode: "safe", ...extraOptions }, location: { directory: workspace },
    session: { hook: async () => {} },
    event: { subscribe: async function* ({ signal }) {
      for (const record of records) yield { ...record, location: { directory: workspace }, durable: { seq: record.seq } };
      done();
      if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
    } },
  });
  await consumed;
  await cleanup();
}

const sessionID = "ses_v2_restart";
const model = { providerID: "opencode", id: "hy4-flash-free", variant: "fast" };
const baseTime = Date.now();
const start = (seq) => ({ id: `start-${seq}`, type: "session.step.started", created: baseTime + seq, seq,
  data: { sessionID, assistantMessageID: "message", model, started: baseTime + seq } });
const end = (seq) => ({ id: `end-${seq}`, type: "session.step.ended", created: baseTime + seq, seq,
  data: { sessionID, assistantMessageID: "message", tokens: { input: 20, output: 2, reasoning: 0, cache: { read: 80, write: 0 } }, cost: 0 } });

test("V2 safely restores a matching step start after a plugin restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-restart-"));
  try {
    await run(dir, [start(10)]);
    await run(dir, [end(11)]);
    const stats = JSON.parse(readFileSync(join(dir, "sessions", `${sessionID}.json`), "utf8"));
    assert.equal(stats.cacheRead, 80);
    assert.equal(stats.turns, 1);
    assert.equal(stats.segments[0].variant, "fast");
    await run(dir, [end(11)]);
    const replayed = JSON.parse(readFileSync(join(dir, "sessions", `${sessionID}.json`), "utf8"));
    assert.equal(replayed.cacheRead, 80);
    assert.equal(replayed.turns, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("V2 retains an unmatched end until its adjacent durable start is observed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-unmatched-"));
  try {
    await run(dir, [end(12)]);
    assert.match(readFileSync(join(dir, "summary.txt"), "utf8"), /1 V2 event\(s\) await processing, route or order evidence/);
    await run(dir, [start(11)]);
    const stats = JSON.parse(readFileSync(join(dir, "sessions", `${sessionID}.json`), "utf8"));
    assert.equal(stats.cacheRead, 80);
    assert.equal(stats.turns, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("V2 retries a durably retained end with its exact route after restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-retained-"));
  try {
    const ledger = new UsageLedger(dir);
    ledger.rememberStepEnd({ sessionID, messageID: "message", eventID: "end-persisted", sequence: 25,
      created: baseTime + 25, directory: dir, usageJSON: JSON.stringify({ tokens: { input: 20, output: 2, reasoning: 0, cache: { read: 80, write: 0 } }, cost: 0 }),
      request: { providerID: model.providerID, modelID: model.id, variant: model.variant, started: baseTime + 10 } });
    ledger.close();
    await run(dir, []);
    const stats = JSON.parse(readFileSync(join(dir, "sessions", `${sessionID}.json`), "utf8"));
    assert.equal(stats.cacheRead, 80);
    assert.equal(stats.segments[0].variant, "fast");
    assert.doesNotMatch(readFileSync(join(dir, "summary.txt"), "utf8"), /await processing, route or order evidence/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("V2 provider filters do not retain intentionally ignored steps as errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-filter-"));
  try {
    await run(dir, [start(10), end(11)], { providers: ["deepseek"] });
    const ledger = new UsageLedger(dir);
    try { assert.equal(ledger.unmatchedStepCount(), 0); }
    finally { ledger.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("V2 failed steps retain host-reported usage without counting empty failures", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-failed-"));
  try {
    const failed = { ...end(11), type: "session.step.failed", data: { ...end(11).data, error: { type: "ProviderError", message: "failed" } } };
    await run(dir, [start(10), failed]);
    const stats = JSON.parse(readFileSync(join(dir, "sessions", `${sessionID}.json`), "utf8"));
    assert.equal(stats.cacheRead, 80);
    assert.equal(stats.missInput, 20);
    assert.equal(stats.turns, 1);
    const empty = { id: "empty-end", type: "session.step.failed", created: baseTime + 21, seq: 21,
      data: { sessionID, assistantMessageID: "message", error: { type: "Aborted", message: "stopped" } } };
    await run(dir, [start(20), empty]);
    const unchanged = JSON.parse(readFileSync(join(dir, "sessions", `${sessionID}.json`), "utf8"));
    assert.equal(unchanged.turns, 1);
    assert.equal(unchanged.cacheRead, 80);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("overlapping starts for one assistant message are retained rather than attributed by guess", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-overlap-"));
  try {
    const first = start(10);
    const second = start(11);
    second.data = { ...second.data, model: { providerID: "inferway", id: "qwen" } };
    await run(dir, [first, second, end(12), end(13)]);
    const ledger = new UsageLedger(dir);
    try {
      assert.equal(ledger.totals(sessionID).turns, 0);
      assert.equal(ledger.unmatchedStepCount(), 2);
    } finally { ledger.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("V2 can recover a later step after earlier steps were already matched", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-multiple-"));
  try {
    await run(dir, [start(10), end(11), start(12)]);
    await run(dir, [end(13)]);
    const stats = JSON.parse(readFileSync(join(dir, "sessions", `${sessionID}.json`), "utf8"));
    assert.equal(stats.turns, 2);
    assert.equal(stats.cacheRead, 160);
    const ledger = new UsageLedger(dir);
    try { assert.equal(ledger.unmatchedStepCount(), 0); }
    finally { ledger.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("conflicting replays of a durable step remain visible without changing totals", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-conflict-"));
  try {
    const original = end(11);
    const altered = structuredClone(original);
    altered.data.tokens.cache.read = 999;
    await run(dir, [start(10), original, start(10), altered]);
    const stats = JSON.parse(readFileSync(join(dir, "sessions", `${sessionID}.json`), "utf8"));
    assert.equal(stats.cacheRead, 80);
    assert.equal(stats.turns, 1);
    assert.equal(stats.conflictingSteps, 1);
    const report = readFileSync(join(dir, "summary.txt"), "utf8");
    assert.match(report, /conflicting.*step/i);
    assert.match(report, /cache read\s+80 tok \(partial\)/);
    assert.match(report, /blended hit rate\s+unavailable/);
    const ledger = new UsageLedger(dir);
    try { assert.equal(ledger.pruneSession(sessionID, Date.now() + 1_000_000, () => {}), false); }
    finally { ledger.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("conflicting unmatched copies do not replace the original before route recovery", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-pending-conflict-"));
  try {
    const original = end(12);
    const altered = structuredClone(original);
    altered.data.tokens.cache.read = 900;
    await run(dir, [original, altered]);
    await run(dir, [start(11)]);
    const stats = JSON.parse(readFileSync(join(dir, "sessions", `${sessionID}.json`), "utf8"));
    assert.equal(stats.cacheRead, 80);
    assert.equal(stats.conflictingSteps, 1);
    assert.equal(stats.turns, 1);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an unmatched step makes its session and aggregate accounting explicitly partial", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-unmatched-report-"));
  try {
    await run(dir, [start(10), end(11), end(20)]);
    const summary = readFileSync(join(dir, "summary.txt"), "utf8");
    assert.match(summary, /1 V2 event\(s\) await processing/);
    assert.match(summary, /cache read\s+80 tok \(partial\)/);
    assert.match(summary, /blended hit rate\s+unavailable/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an empty failed step does not block recovery of the next step after restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-empty-start-"));
  try {
    const empty = { id: "empty", type: "session.step.failed", created: baseTime + 11, seq: 11,
      data: { sessionID, assistantMessageID: "message", error: { type: "Aborted", message: "stopped" } } };
    await run(dir, [start(10), empty, start(20)]);
    await run(dir, [end(21)]);
    const stats = JSON.parse(readFileSync(join(dir, "sessions", `${sessionID}.json`), "utf8"));
    assert.equal(stats.turns, 1);
    assert.equal(stats.cacheRead, 80);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an intentionally filtered step does not block later accepted recovery", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-filter-start-"));
  try {
    const accepted = start(20);
    accepted.data = { ...accepted.data, model: { providerID: "inferway", id: "qwen" } };
    await run(dir, [start(10), end(11), accepted], { providers: ["inferway"] });
    await run(dir, [end(21)], { providers: ["inferway"] });
    const stats = JSON.parse(readFileSync(join(dir, "sessions", `${sessionID}.json`), "utf8"));
    assert.equal(stats.providerID, "inferway");
    assert.equal(stats.turns, 1);
    assert.equal(stats.cacheRead, 80);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("pending V2 usage is recovered only by its originating workspace", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-workspace-"));
  try {
    const ledger = new UsageLedger(dir);
    ledger.rememberStepEnd({ sessionID, messageID: "message", eventID: "workspace-event", sequence: 20,
      created: baseTime + 20, directory: "/workspace-a", usageJSON: JSON.stringify({ tokens: { input: 20, output: 2, cache: { read: 80, write: 0 } }, cost: 0 }),
      request: { providerID: model.providerID, modelID: model.id, started: baseTime + 10 } });
    ledger.close();
    await run(dir, [], {}, "/workspace-b");
    const intermediate = new UsageLedger(dir);
    try { assert.equal(intermediate.unmatchedStepCount(), 1); }
    finally { intermediate.close(); }
    await run(dir, [], {}, "/workspace-a");
    const stats = JSON.parse(readFileSync(join(dir, "sessions", `${sessionID}.json`), "utf8"));
    assert.equal(stats.directory, "/workspace-a");
    assert.equal(stats.cacheRead, 80);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an unmatched end is retried after a transient ledger failure without host replay", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-retry-end-"));
  const original = UsageLedger.prototype.rememberStepEnd;
  let failures = 0;
  UsageLedger.prototype.rememberStepEnd = function (...args) {
    if (failures++ === 0) throw new Error("simulated transient ledger failure");
    return original.apply(this, args);
  };
  try {
    await run(dir, [end(12), start(11)]);
    const stats = JSON.parse(readFileSync(join(dir, "sessions", `${sessionID}.json`), "utf8"));
    assert.equal(stats.turns, 1);
    assert.equal(stats.cacheRead, 80);
    assert.ok(failures >= 2);
  } finally { UsageLedger.prototype.rememberStepEnd = original; rmSync(dir, { recursive: true, force: true }); }
});

test("a transient start write failure cannot leave a stale start that blocks later usage", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-retry-start-"));
  const original = UsageLedger.prototype.recordStepStart;
  let calls = 0;
  UsageLedger.prototype.recordStepStart = function (...args) {
    if (calls++ === 0) throw new Error("simulated transient start failure");
    return original.apply(this, args);
  };
  try {
    await run(dir, [start(10), end(11), start(20)]);
    await run(dir, [end(21)]);
    const stats = JSON.parse(readFileSync(join(dir, "sessions", `${sessionID}.json`), "utf8"));
    assert.equal(stats.turns, 2);
    assert.equal(stats.cacheRead, 160);
  } finally { UsageLedger.prototype.recordStepStart = original; rmSync(dir, { recursive: true, force: true }); }
});

test("a retried step stays before the following compaction and next step", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-retry-compaction-"));
  const original = UsageLedger.prototype.rememberStepEnd;
  let calls = 0;
  UsageLedger.prototype.rememberStepEnd = function (...args) {
    if (calls++ === 0) throw new Error("simulated transient end failure");
    return original.apply(this, args);
  };
  try {
    const compaction = { id: "compact-12", type: "session.compaction.ended", created: baseTime + 12, seq: 12, data: { sessionID } };
    await run(dir, [start(10), end(11), compaction, start(20), end(21)]);
    const stats = JSON.parse(readFileSync(join(dir, "sessions", `${sessionID}.json`), "utf8"));
    assert.equal(stats.turns, 2);
    assert.equal(stats.segments.length, 2);
    assert.equal(stats.segments[1].boundary, "compaction");
  } finally { UsageLedger.prototype.rememberStepEnd = original; rmSync(dir, { recursive: true, force: true }); }
});

test("new V2 events cannot overtake an older batch after repeated retry failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-retry-fifo-"));
  const original = UsageLedger.prototype.rememberStepEnd;
  const originalStart = UsageLedger.prototype.recordStepStart;
  const originalCompaction = UsageLedger.prototype.recordCompaction;
  const order = [];
  UsageLedger.prototype.recordStepStart = function (...args) { order.push(args[0].eventID); return originalStart.apply(this, args); };
  UsageLedger.prototype.recordCompaction = function (...args) { order.push(args[1]); return originalCompaction.apply(this, args); };
  let calls = 0, release;
  const arrival = new Promise((resolve) => { release = resolve; });
  UsageLedger.prototype.rememberStepEnd = function (...args) {
    if (++calls <= 2) {
      if (calls === 2) release();
      throw new Error("simulated repeated ledger failure");
    }
    return original.apply(this, args);
  };
  let cleanup;
  try {
    const compact = { id: "compact-12", type: "session.compaction.ended", created: baseTime + 12, seq: 12, data: { sessionID } };
    cleanup = await plugin.setup({
      options: { statsDir: dir, mode: "safe" }, location: { directory: dir }, session: { hook: async () => {} },
      event: { subscribe: async function* ({ signal }) {
        for (const record of [start(10), end(11), compact]) yield { ...record, location: { directory: dir }, durable: { seq: record.seq } };
        await arrival;
        for (const record of [start(20), end(21)]) yield { ...record, location: { directory: dir }, durable: { seq: record.seq } };
        if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      } },
    });
    await new Promise((resolve) => setTimeout(resolve, 1700));
    await cleanup(); cleanup = undefined;
    const stats = JSON.parse(readFileSync(join(dir, "sessions", `${sessionID}.json`), "utf8"));
    assert.ok(order.indexOf("compact-12") < order.indexOf("start-20"), JSON.stringify(order));
    assert.equal(stats.turns, 2);
    assert.equal(stats.segments.length, 2);
    assert.equal(stats.segments[1].boundary, "compaction");
  } finally { if (cleanup) await cleanup(); UsageLedger.prototype.rememberStepEnd = original; UsageLedger.prototype.recordStepStart = originalStart; UsageLedger.prototype.recordCompaction = originalCompaction; rmSync(dir, { recursive: true, force: true }); }
});

test("a transient compaction write failure stays ahead of the next step", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-retry-compaction-write-"));
  const original = UsageLedger.prototype.recordCompaction;
  let calls = 0;
  UsageLedger.prototype.recordCompaction = function (...args) {
    if (++calls === 1) throw new Error("simulated compaction ledger failure");
    return original.apply(this, args);
  };
  try {
    const compact = { id: "compact-12", type: "session.compaction.ended", created: baseTime + 12, seq: 12, data: { sessionID } };
    await run(dir, [start(10), end(11), compact, start(20), end(21)]);
    const stats = JSON.parse(readFileSync(join(dir, "sessions", `${sessionID}.json`), "utf8"));
    assert.equal(stats.turns, 2);
    assert.equal(stats.segments.length, 2);
    assert.equal(stats.segments[1].boundary, "compaction");
  } finally { UsageLedger.prototype.recordCompaction = original; rmSync(dir, { recursive: true, force: true }); }
});

test("a failure during an awaited retry remains ahead of new stream arrivals", async () => {
  const { createV2Setup } = await import("../dist/src/opencode-v2.js");
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-retry-interleave-"));
  const originalEnd = UsageLedger.prototype.rememberStepEnd;
  const originalStart = UsageLedger.prototype.recordStepStart;
  const order = [];
  let endCalls = 0, announce, rejectDelivery;
  const deliveryStarted = new Promise((resolve) => { announce = resolve; });
  const deliveryGate = new Promise((_, reject) => { rejectDelivery = reject; });
  UsageLedger.prototype.rememberStepEnd = function (...args) {
    if (++endCalls === 1) throw new Error("first failure");
    return originalEnd.apply(this, args);
  };
  UsageLedger.prototype.recordStepStart = function (...args) { order.push(args[0].eventID); return originalStart.apply(this, args); };
  let cleanup;
  try {
    let messages = 0;
    const setup = createV2Setup(async () => ({ event: async ({ event }) => {
      if (event.type === "message.updated" && ++messages === 1) { announce(); await deliveryGate; }
      if (event.type === "session.compacted") order.push("compact-12");
    } }), () => dir, () => true);
    const compact = { id: "compact-12", type: "session.compaction.ended", created: baseTime + 12, seq: 12, data: { sessionID } };
    cleanup = await setup({ options: {}, location: { directory: dir }, session: { hook: async () => {} },
      event: { subscribe: async function* ({ signal }) {
        for (const record of [start(10), end(11), compact]) yield { ...record, location: { directory: dir }, durable: { seq: record.seq } };
        await deliveryStarted;
        yield { ...start(20), location: { directory: dir }, durable: { seq: 20 } };
        rejectDelivery(new Error("second failure"));
        if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      } },
    });
    await new Promise((resolve) => setTimeout(resolve, 1700));
    await cleanup(); cleanup = undefined;
    assert.ok(order.indexOf("compact-12") >= 0, JSON.stringify(order));
    assert.ok(order.indexOf("compact-12") < order.indexOf("start-20"), JSON.stringify(order));
  } finally {
    if (cleanup) await cleanup();
    UsageLedger.prototype.rememberStepEnd = originalEnd; UsageLedger.prototype.recordStepStart = originalStart;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("retained usage retries before later compaction after a recovery failure", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-recovery-retry-"));
  const original = UsageLedger.prototype.recordDetailed;
  let calls = 0;
  try {
    const ledger = new UsageLedger(dir);
    ledger.rememberStepEnd({ sessionID, messageID: "message", eventID: "retained", sequence: 11,
      created: baseTime + 11, directory: dir, usageJSON: JSON.stringify({ tokens: { input: 20, output: 2, cache: { read: 80, write: 0 } }, cost: 0 }),
      request: { providerID: model.providerID, modelID: model.id, variant: model.variant, started: baseTime + 10 } });
    ledger.close();
    UsageLedger.prototype.recordDetailed = function (...args) {
      if (++calls === 1) throw new Error("simulated recovery failure");
      return original.apply(this, args);
    };
    const compact = { id: "compact-12", type: "session.compaction.ended", created: baseTime + 12, seq: 12, data: { sessionID } };
    await run(dir, [compact, start(20), end(21)]);
    const stats = JSON.parse(readFileSync(join(dir, "sessions", `${sessionID}.json`), "utf8"));
    assert.equal(stats.turns, 2); assert.equal(stats.cacheRead, 160);
    assert.equal(stats.segments.length, 2); assert.equal(stats.segments[1].boundary, "compaction");
  } finally { UsageLedger.prototype.recordDetailed = original; rmSync(dir, { recursive: true, force: true }); }
});

test("shutdown joins an active V2 retry before disposing its resources", async () => {
  const { createV2Setup } = await import("../dist/src/opencode-v2.js");
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-drain-shutdown-"));
  const original = UsageLedger.prototype.rememberStepEnd;
  let calls = 0, announce, release, disposed = false, finished = false;
  const entered = new Promise((resolve) => { announce = resolve; });
  const gate = new Promise((resolve) => { release = resolve; });
  UsageLedger.prototype.rememberStepEnd = function (...args) {
    if (++calls === 1) throw new Error("simulated transient failure");
    return original.apply(this, args);
  };
  try {
    const setup = createV2Setup(async () => ({
      event: async ({ event }) => { if (event.type === "message.updated") { announce(); await gate; } },
      dispose: async () => { disposed = true; },
    }), () => dir, () => true);
    const cleanup = await setup({ options: {}, location: { directory: dir }, session: { hook: async () => {} },
      event: { subscribe: async function* ({ signal }) {
        for (const record of [start(10), end(11)]) yield { ...record, location: { directory: dir }, durable: { seq: record.seq } };
        if (!signal.aborted) await new Promise((resolve) => signal.addEventListener("abort", resolve, { once: true }));
      } },
    });
    // The plugin intentionally unrefs its retry timer. Keep the test process
    // alive while waiting for that retry and fail promptly if it never runs.
    let deadline;
    try {
      await Promise.race([entered, new Promise((_, reject) => {
        deadline = setTimeout(() => reject(new Error("V2 retry did not start")), 5000);
      })]);
    } finally { clearTimeout(deadline); }
    const closing = cleanup().then(() => { finished = true; });
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(disposed, false); assert.equal(finished, false);
    release(); await closing;
    assert.equal(disposed, true); assert.equal(finished, true);
  } finally { release?.(); UsageLedger.prototype.rememberStepEnd = original; rmSync(dir, { recursive: true, force: true }); }
});

test("retained V2 events recover in sequence after an earlier delivery fails", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-retained-order-"));
  const original = UsageLedger.prototype.recordDetailed;
  let calls = 0;
  try {
    const ledger = new UsageLedger(dir);
    for (const [id, sequence] of [["A", 11], ["B", 21]]) {
      ledger.rememberStepEnd({ sessionID, messageID: "message", eventID: id, sequence,
        created: baseTime + sequence, directory: dir,
        usageJSON: JSON.stringify({ tokens: { input: 20, output: 2, cache: { read: 80, write: 0 } }, cost: 0 }),
        request: { providerID: model.providerID, modelID: model.id, started: baseTime + sequence - 1 } });
    }
    ledger.close();
    UsageLedger.prototype.recordDetailed = function (...args) {
      if (++calls === 1) throw new Error("temporary recovery failure");
      return original.apply(this, args);
    };
    await run(dir, []);
    const result = new UsageLedger(dir);
    try { assert.deepEqual(result.completedHistory(sessionID).map((point) => [point.messageID, point.turn]), [["A", 1], ["B", 2]]); }
    finally { result.close(); }
  } finally { UsageLedger.prototype.recordDetailed = original; rmSync(dir, { recursive: true, force: true }); }
});

test("late V2 route evidence preserves earlier event order and route boundaries", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-late-order-"));
  try {
    const ledger = new UsageLedger(dir);
    const usageJSON = JSON.stringify({ tokens: { input: 20, output: 2, cache: { read: 80, write: 0 } }, cost: 0 });
    ledger.rememberStepEnd({ sessionID, messageID: "message", eventID: "A", sequence: 11, created: baseTime + 11, directory: dir, usageJSON });
    ledger.rememberStepEnd({ sessionID, messageID: "other", eventID: "B", sequence: 21, created: baseTime + 21, directory: dir, usageJSON,
      request: { providerID: "inferway", modelID: "qwen", started: baseTime + 20 } });
    ledger.close();
    await run(dir, []);
    await run(dir, [start(10)]);
    const check = new UsageLedger(dir);
    try {
      assert.deepEqual(check.completedHistory(sessionID).map((point) => [point.messageID, point.turn]), [["A", 1], ["B", 2]]);
      const segments = check.segments(sessionID);
      assert.equal(segments.length, 2); assert.equal(segments[1].boundary, "route-switch");
    } finally { check.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("late V2 route evidence preserves an intervening compaction boundary", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-late-compaction-"));
  try {
    const earlier = { ...end(11), id: "A" };
    const compact = { id: "compact-12", type: "session.compaction.ended", created: baseTime + 12, seq: 12, data: { sessionID } };
    const laterStart = start(20); laterStart.data = { ...laterStart.data, assistantMessageID: "other" };
    const laterEnd = end(21); laterEnd.data = { ...laterEnd.data, assistantMessageID: "other" };
    await run(dir, [earlier, compact, laterStart, laterEnd]);
    await run(dir, [start(10)]);
    const ledger = new UsageLedger(dir);
    try {
      assert.deepEqual(ledger.completedHistory(sessionID).map((point) => point.messageID), ["A", "end-21"]);
      const segments = ledger.segments(sessionID);
      assert.equal(segments.length, 2); assert.equal(segments[1].boundary, "compaction");
    } finally { ledger.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a route-unknown V2 event does not block another session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-independent-"));
  try {
    const ledger = new UsageLedger(dir);
    const usageJSON = JSON.stringify({ tokens: { input: 20, output: 2, cache: { read: 80, write: 0 } }, cost: 0 });
    ledger.rememberStepEnd({ sessionID, messageID: "message", eventID: "A", sequence: 11, created: baseTime + 11, directory: dir, usageJSON });
    ledger.rememberStepEnd({ sessionID: "other_session", messageID: "other", eventID: "B", sequence: 21, created: baseTime + 21, directory: dir, usageJSON,
      request: { providerID: model.providerID, modelID: model.id, started: baseTime + 20 } });
    ledger.close();
    await run(dir, []);
    const check = new UsageLedger(dir);
    try {
      assert.equal(check.unmatchedStepCount(sessionID), 1);
      assert.deepEqual(check.completedHistory("other_session").map((point) => point.messageID), ["B"]);
    } finally { check.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a late excluded start retires its retained end and allows later accepted usage", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-late-filter-"));
  try {
    await run(dir, [end(11)], { providers: ["inferway"] });
    const accepted = start(20); accepted.data = { ...accepted.data, model: { providerID: "inferway", id: "qwen" } };
    await run(dir, [start(10), accepted, end(21)], { providers: ["inferway"] });
    await run(dir, [], { providers: ["inferway"] });
    const ledger = new UsageLedger(dir);
    try { assert.equal(ledger.unmatchedStepCount(sessionID), 0); assert.equal(ledger.totals(sessionID).turns, 1); }
    finally { ledger.close(); }
    assert.doesNotMatch(readFileSync(join(dir, "summary.txt"), "utf8"), /await processing, route or order evidence/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("a transient filtered-event retirement failure retries without losing the event", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-filter-retry-"));
  const original = UsageLedger.prototype.retireFilteredStep;
  let attempts = 0;
  UsageLedger.prototype.retireFilteredStep = function (...args) {
    if (++attempts === 1) throw new Error("temporary retirement failure");
    return original.apply(this, args);
  };
  try {
    await run(dir, [end(11), start(10)], { providers: ["inferway"] });
    const ledger = new UsageLedger(dir);
    try { assert.equal(ledger.unmatchedStepCount(sessionID), 0); assert.ok(attempts >= 2); }
    finally { ledger.close(); }
  } finally { UsageLedger.prototype.retireFilteredStep = original; rmSync(dir, { recursive: true, force: true }); }
});

test("filtered retirement rolls back when its matching start cannot be closed", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-filter-rollback-"));
  try {
    const ledger = new UsageLedger(dir);
    try {
      ledger.rememberStepEnd({ sessionID, messageID: "message", eventID: "end", sequence: 11, created: baseTime + 11,
        directory: dir, usageJSON: JSON.stringify({ tokens: { input: 20 }, cost: 0 }) });
      assert.throws(() => ledger.retireFilteredStep(sessionID, "message", "end", "missing-start", dir));
      assert.equal(ledger.unmatchedStepCount(sessionID), 1);
    } finally { ledger.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("retiring a late filtered event clears its in-memory start before an unsequenced accepted step", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-filter-memory-"));
  try {
    const accepted = start(20); accepted.seq = undefined; accepted.data = { ...accepted.data, model: { providerID: "inferway", id: "qwen" } };
    const acceptedEnd = end(21); acceptedEnd.seq = undefined;
    await run(dir, [end(11), start(10), accepted, acceptedEnd], { providers: ["inferway"] });
    const ledger = new UsageLedger(dir);
    try { assert.equal(ledger.unmatchedStepCount(sessionID), 0); assert.equal(ledger.totals(sessionID).turns, 1); }
    finally { ledger.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("recovering a late accepted event clears its in-memory start before an unsequenced step", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-recovery-memory-"));
  try {
    const nextStart = start(20); nextStart.seq = undefined;
    const nextEnd = end(21); nextEnd.seq = undefined;
    await run(dir, [end(11), start(10), nextStart, nextEnd]);
    const ledger = new UsageLedger(dir);
    try { assert.equal(ledger.unmatchedStepCount(sessionID), 0); assert.equal(ledger.totals(sessionID).turns, 2); }
    finally { ledger.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an unsequenced end cannot silently overtake an unresolved sequenced end", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-unknown-order-"));
  try {
    const laterStart = start(20); laterStart.seq = undefined; laterStart.data = { ...laterStart.data, assistantMessageID: "other" };
    const laterEnd = end(21); laterEnd.seq = undefined; laterEnd.data = { ...laterEnd.data, assistantMessageID: "other" };
    await run(dir, [end(11), laterStart, laterEnd, start(10)]);
    await run(dir, []);
    const ledger = new UsageLedger(dir);
    try {
      const history = ledger.completedHistory(sessionID).map((point) => point.messageID);
      assert.ok(history.length === 0 || JSON.stringify(history) === JSON.stringify(["end-11", "end-21"]), JSON.stringify(history));
      if (history.length === 0) assert.equal(ledger.unmatchedStepCount(sessionID), 2);
    } finally { ledger.close(); }
    const summary = readFileSync(join(dir, "summary.txt"), "utf8");
    if (!summary.includes("await processing, route or order evidence")) assert.match(summary, /cache read\s+160 tok/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("unresolved V2 ordering remains partial without blocking another session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-order-independent-"));
  try {
    const ledger = new UsageLedger(dir);
    const usageJSON = JSON.stringify({ tokens: { input: 20, output: 2, cache: { read: 80, write: 0 } }, cost: 0 });
    for (const [eventID, sequence] of [["A", 11], ["B", -1]]) {
      ledger.rememberStepEnd({ sessionID, messageID: eventID, eventID, sequence, created: baseTime + 11, directory: dir, usageJSON,
        request: { providerID: model.providerID, modelID: model.id, started: baseTime + 10 } });
    }
    ledger.rememberStepEnd({ sessionID: "other_session", messageID: "other", eventID: "C", sequence: 21, created: baseTime + 21,
      directory: dir, usageJSON, request: { providerID: model.providerID, modelID: model.id, started: baseTime + 20 } });
    ledger.close();
    await run(dir, []);
    const check = new UsageLedger(dir);
    try {
      assert.equal(check.unmatchedStepCount(sessionID), 2);
      assert.deepEqual(check.completedHistory("other_session").map((point) => point.messageID), ["C"]);
    } finally { check.close(); }
    assert.match(readFileSync(join(dir, "summary.txt"), "utf8"), /route or order evidence/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("an unsequenced compaction with unresolved usage does not block another session", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-unsequenced-compaction-"));
  try {
    const compact = { id: "compact-unknown", type: "session.compaction.ended", created: baseTime + 12, seq: undefined, data: { sessionID } };
    const otherStart = start(20); otherStart.data = { ...otherStart.data, sessionID: "other_session" };
    const otherEnd = end(21); otherEnd.data = { ...otherEnd.data, sessionID: "other_session" };
    await run(dir, [end(11), compact, otherStart, otherEnd]);
    await run(dir, []);
    const ledger = new UsageLedger(dir);
    try {
      assert.equal(ledger.unmatchedStepCount(sessionID), 2);
      assert.equal(ledger.totals("other_session").turns, 1);
      assert.equal(ledger.deferredCompactions(sessionID, dir)[0]?.sequence, -1);
    } finally { ledger.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("mixed ordering still retires a known filtered event and counts accepted unsequenced usage", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-mixed-filter-"));
  try {
    const next = start(20); next.seq = undefined; next.data = { ...next.data, assistantMessageID: "other", model: { providerID: "inferway", id: "qwen" } };
    const nextEnd = end(21); nextEnd.seq = undefined; nextEnd.data = { ...nextEnd.data, assistantMessageID: "other" };
    await run(dir, [end(11), next, nextEnd, start(10)], { providers: ["inferway"] });
    await run(dir, [], { providers: ["inferway"] });
    const ledger = new UsageLedger(dir);
    try { assert.equal(ledger.unmatchedStepCount(sessionID), 0); assert.equal(ledger.totals(sessionID).turns, 1); }
    finally { ledger.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("verified sequence evidence releases retained mixed events on restart", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v2-evidence-"));
  try {
    const ledger = new UsageLedger(dir);
    const usageJSON = JSON.stringify({ tokens: { input: 20, output: 2, cache: { read: 80, write: 0 } }, cost: 0 });
    ledger.rememberStepEnd({ sessionID, messageID: "message", eventID: "A", sequence: 11, created: baseTime + 11, directory: dir, usageJSON,
      request: { providerID: model.providerID, modelID: model.id, started: baseTime + 10 } });
    ledger.rememberDeferredCompaction(sessionID, "compact", -1, dir);
    ledger.importV2Order(sessionID, [{ eventID: "compact", sequence: 12 }], "verified host event log");
    ledger.close();
    await run(dir, []);
    const check = new UsageLedger(dir);
    try {
      assert.equal(check.unmatchedStepCount(sessionID), 0);
      assert.equal(check.totals(sessionID).turns, 1);
    } finally { check.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
