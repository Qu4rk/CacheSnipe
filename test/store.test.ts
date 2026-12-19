import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { estimateSavings, estimateUncached, fallbackPriceTable, loadPriceTable, parsePriceTable, savingsAt } from "../src/prices.js";
import { hitRateOf, cacheReadDrop, renderGraph, renderSummary, warmHitRate } from "../src/render.js";
import { mergeSessions, StatsStore, storePaths } from "../src/store.js";
import { createLogger } from "../src/log.js";
import { MAX_HISTORY_POINTS } from "../src/types.js";
import { tempContext } from "../src/testkit.js";
import type { SessionStats } from "../src/types.js";

function sampleStats(overrides: Partial<SessionStats> = {}): SessionStats {
  const now = Date.now();
  return {
    sessionID: "ses_sample",
    directory: "/tmp/project",
    providerID: "deepseek",
    modelID: "deepseek-v4-flash",
    frozenDate: "Wed Sep 16 2026",
    createdAt: now,
    updatedAt: now,
    turns: 3,
    coverage: { input: "complete", output: "complete", reasoning: "complete", cacheRead: "complete", cacheWrite: "complete", cost: "complete" },
    requests: 3,
    cacheRead: 27_000,
    cacheWrite: 0,
    missInput: 3_000,
    output: 500,
    reasoning: 100,
    cost: 0.01,
    prefixBreaks: 0,
    systemPromptBreaks: 0,
    rewinds: 1,
    compactions: 0,
    promptHash: "abcdef0123456789",
    blocks: { date: "1111111111111111", env: "2222222222222222", skills: "3333333333333333" },
    history: [
      { turn: 1, at: now, reportedMask: 63, cacheRead: 0, missInput: 1_000, output: 200, cost: 0.002, hitRate: 0 },
      { turn: 2, at: now, reportedMask: 63, cacheRead: 9_000, missInput: 1_000, output: 150, cost: 0.004, hitRate: 0.9 },
      { turn: 3, at: now, reportedMask: 63, cacheRead: 18_000, missInput: 1_000, output: 150, cost: 0.004, hitRate: 0.947 },
    ],
    milestones: [0.5, 0.8, 0.9],
    notes: ["turn 1 cold start (nothing to cache yet)"],
    chain: ["a", "b", "c"],
    ...overrides,
  };
}

test("write/read roundtrip and derived reports", () => {
  const ctx = tempContext();
  try {
    const stats = sampleStats();
    ctx.store.put(stats);
    ctx.store.markDirty(stats.sessionID);
    ctx.store.flush(stats.sessionID);
    ctx.store.writeDerived(stats);

    const paths = storePaths(ctx.dir);
    assert.ok(existsSync(paths.summary));
    assert.ok(existsSync(paths.graph));
    assert.ok(existsSync(paths.aggregate));
    assert.ok(existsSync(join(paths.sessions, "ses_sample.json")));

    const reopened = new StatsStore({ dir: ctx.dir, logger: ctx.logger, retentionDays: 30 }).read("ses_sample");
    assert.equal(reopened?.cacheRead, 27_000);
    assert.equal(reopened?.frozenDate, "Wed Sep 16 2026");

    const summary = readFileSync(paths.summary, "utf8");
    assert.ok(summary.includes("ses_sample"));
    assert.ok(summary.includes("est. read discount"));
    assert.ok(summary.includes("prefix breaks"));
    assert.ok(summary.includes("trend (last 3 turns)"));
    assert.ok(!summary.includes("WARNING: prune is not disabled"), "no warning when prune is unset");

    const graph = readFileSync(paths.graph, "utf8");
    assert.ok(graph.includes("turn     hit%"));
    assert.ok(graph.includes("legend"));
  } finally {
    ctx.cleanup();
  }
});

test("the rendered report names the session that was flushed, not a placeholder", () => {
  const ctx = tempContext();
  try {
    const paths = storePaths(ctx.dir);
    // Nothing observed yet: the placeholder is correct here.
    ctx.store.writeDerived();
    assert.ok(readFileSync(paths.summary, "utf8").includes("nothing observed yet"));

    const stats = sampleStats();
    ctx.store.put(stats);
    ctx.store.flush(stats.sessionID);

    // /cache-stats reads this file, so it has to carry the session's own numbers.
    const summary = readFileSync(paths.summary, "utf8");
    assert.ok(summary.includes("this session  ses_sample  deepseek/deepseek-v4-flash"), summary.slice(0, 200));
    assert.ok(!summary.includes("nothing observed yet"));
    assert.ok(summary.includes("cache read drops"));
    assert.ok(summary.includes("trend (last 3 turns)"));
    assert.ok(readFileSync(paths.graph, "utf8").includes("turn     hit%"), "the graph follows the same session");
  } finally {
    ctx.cleanup();
  }
});

test("targeted flush preserves other pending sessions (AC-01)", () => {
  const ctx = tempContext();
  try {
    const a = sampleStats({ sessionID: "ses_a", cacheRead: 9_000, missInput: 2_000, turns: 2 });
    const b = sampleStats({ sessionID: "ses_b", cacheRead: 27_000, missInput: 3_000, turns: 3 });
    ctx.store.put(a);
    ctx.store.put(b);
    ctx.store.markDirty("ses_a");
    ctx.store.markDirty("ses_b");

    ctx.store.flush("ses_a");
    ctx.store.flush();

    const paths = storePaths(ctx.dir);
    assert.ok(existsSync(join(paths.sessions, "ses_a.json")), "A persisted after targeted flush");
    assert.ok(existsSync(join(paths.sessions, "ses_b.json")), "B preserved after targeted flush + drain");
    const aOnDisk = JSON.parse(readFileSync(join(paths.sessions, "ses_a.json"), "utf8")) as SessionStats;
    const bOnDisk = JSON.parse(readFileSync(join(paths.sessions, "ses_b.json"), "utf8")) as SessionStats;
    assert.equal(aOnDisk.cacheRead, 9_000);
    assert.equal(aOnDisk.turns, 2);
    assert.equal(bOnDisk.cacheRead, 27_000);
    assert.equal(bOnDisk.turns, 3);
    assert.equal(bOnDisk.missInput, 3_000);
  } finally {
    ctx.cleanup();
  }
});

test("failed write stays pending for retry without duplication (AC-03)", () => {
  const ctx = tempContext();
  try {
    const paths = storePaths(ctx.dir);
    const original = sampleStats({ sessionID: "ses_retry", cacheRead: 12_000, missInput: 2_000, turns: 2 });
    const historyLen = original.history.length;
    ctx.store.put(original);
    ctx.store.markDirty(original.sessionID);

    // Break the sessions directory so atomic writes fail deterministically.
    rmSync(paths.sessions, { recursive: true, force: true });
    writeFileSync(paths.sessions, "blocking file");
    ctx.store.flush();
    assert.ok(!existsSync(join(paths.sessions, "ses_retry.json")), "failed write must not create a record");

    // Restore and retry via an explicit full flush (relies on the retained queue).
    rmSync(paths.sessions, { force: true });
    mkdirSync(paths.sessions, { recursive: true });
    ctx.store.flush();

    const retried = JSON.parse(readFileSync(join(paths.sessions, "ses_retry.json"), "utf8")) as SessionStats;
    assert.equal(retried.cacheRead, 12_000);
    assert.equal(retried.turns, 2);
    assert.equal(retried.history.length, historyLen, "retry must not duplicate history");
    const log = readFileSync(join(ctx.dir, "cachesnipe.log"), "utf8");
    assert.ok(log.includes("could not write session stats"), "failure must log a warning");
  } finally {
    ctx.cleanup();
  }
});

test("cache read drops are zero while reads grow", () => {
  const growing = [
    { turn: 1, at: 0, cacheRead: 0, missInput: 1_000, output: 0, cost: 0, hitRate: 0 },
    { turn: 2, at: 0, cacheRead: 1_000, missInput: 500, output: 0, cost: 0, hitRate: 0.66 },
    { turn: 3, at: 0, cacheRead: 4_000, missInput: 200, output: 0, cost: 0, hitRate: 0.95 },
  ];
  assert.equal(cacheReadDrop(growing), 0, "reads only grew, so no cached prefix was re-sent");
  assert.equal(cacheReadDrop(sampleStats().history), 0);
  assert.equal(cacheReadDrop([]), 0);

  // A cold reset: turn 3 reads less than turn 2 had cached.
  const reset = [...growing, { turn: 4, at: 0, cacheRead: 300, missInput: 6_000, output: 0, cost: 0, hitRate: 0.05 }];
  assert.equal(cacheReadDrop(reset), 3_700);
});

test("the summary warns when compaction.prune is not disabled", () => {
  const summary = renderSummary({
    current: sampleStats(),
    sessions: [sampleStats()],
    priceTable: loadPriceTable(),
    config: { prune: true, compactionModel: "deepseek/deepseek-v4-flash", compactionTemperature: 0, smallModel: "deepseek/deepseek-v4-flash" },
  });
  assert.ok(summary.includes("WARNING: prune is not disabled"));
  assert.ok(summary.includes("deepseek/deepseek-v4-flash @ temp 0"));
});

test("hit-rate math ignores the cold first turn", () => {
  const stats = sampleStats();
  assert.ok(Math.abs(hitRateOf(stats) - 0.9) < 1e-9);
  assert.ok(Math.abs(warmHitRate(stats.history) - 0.9310344827586207) < 1e-9);
  assert.equal(warmHitRate([]), 0);
});

test("concurrent writers converge: merging keeps the larger counters", () => {
  const left = sampleStats({ cacheRead: 100, turns: 2, prefixBreaks: 0 });
  const right = sampleStats({ cacheRead: 500, turns: 4, prefixBreaks: 1 });
  const merged = mergeSessions(left, right);
  assert.equal(merged.cacheRead, 500);
  assert.equal(merged.turns, 4);
  assert.equal(merged.prefixBreaks, 1);
});

test("retention cleanup removes only stale records", () => {
  const ctx = tempContext();
  try {
    // A genuinely old record is written straight to disk: `flush` refreshes
    // updatedAt, which is exactly what keeps live sessions off the chopping block.
    const old = sampleStats({ sessionID: "ses_old", updatedAt: Date.now() - 45 * 24 * 60 * 60 * 1000 });
    const recent = sampleStats({ sessionID: "ses_new" });
    writeFileSync(join(ctx.dir, "sessions", "ses_old.json"), JSON.stringify(old));
    ctx.store.put(recent);
    ctx.store.markDirty(recent.sessionID, 0);
    ctx.store.flush(recent.sessionID);
    assert.ok(existsSync(join(ctx.dir, "sessions", "ses_old.json")));
    const removed = ctx.store.cleanup();
    assert.equal(removed, 1);
    assert.ok(!existsSync(join(ctx.dir, "sessions", "ses_old.json")));
    assert.ok(existsSync(join(ctx.dir, "sessions", "ses_new.json")));
  } finally {
    ctx.cleanup();
  }
});

test("prices come from models.json and savings use the cache-read delta", () => {
  const table = parsePriceTable({
    deepseek: {
      models: {
        "deepseek-v4-flash": { cost: { input: 0.15, output: 0.6, cache_read: 0.003 } },
        "deepseek-v4-pro": { cost: { input: 0.435, output: 0.87, cache_read: 0.003625 } },
      },
    },
  });
  const flash = table.get("deepseek", "deepseek-v4-flash");
  assert.ok(flash);
  assert.equal(flash?.origin, "deepseek");
  assert.ok(Math.abs(estimateSavings(flash, 1_000_000) - 0.147) < 1e-9);
  assert.ok(
    Math.abs(
      estimateUncached(flash, { input: 0, output: 0, reasoning: 0, cacheRead: 1_000_000, cacheWrite: 0, cost: 0 }) - 0.15,
    ) < 1e-9,
  );
  assert.ok(Math.abs((table.get("deepseek", "deepseek-v4-pro")?.input ?? 0) - 0.66) < 1e-9);
});

test("the fallback table is used when models.json is unreadable", () => {
  const table = loadPriceTable("/nonexistent/models.json");
  assert.equal(table.origin, "fallback");
  assert.equal(fallbackPriceTable().get("deepseek", "deepseek-v4-flash")?.cacheRead, 0.003);
  assert.equal(fallbackPriceTable().get("deepseek", "deepseek-v4-pro")?.input, 0.66);
});

test("a corrupt session record is skipped instead of breaking the report", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-corrupt-"));
  try {
    const store = new StatsStore({ dir, logger: createLogger({ dir }), retentionDays: 30 });
    const paths = storePaths(dir);
    writeFileSync(join(paths.sessions, "ses_broken.json"), "{not json");
    store.put(sampleStats({ sessionID: "ses_ok" }));
    store.flush("ses_ok");
    const listed = store.list();
    assert.deepEqual(listed.map((session) => session.sessionID), ["ses_ok"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("graph rendering handles an empty history", () => {
  const graph = renderGraph({ current: sampleStats({ history: [], turns: 0 }), sessions: [], priceTable: loadPriceTable() });
  assert.ok(graph.includes("no turns recorded yet"));
  assert.ok(graph.includes("none yet"));
});

test("reading preserves legacy zero-looking points without evidence of a phantom turn", () => {
  const ctx = tempContext();
  try {
    const paths = storePaths(ctx.dir);
    const legacy = sampleStats({
      turns: 4,
      reasoning: 0,
      cacheWrite: 0,
      history: [
        ...sampleStats().history,
        { turn: 4, at: Date.now(), cacheRead: 0, missInput: 0, output: 0, cost: 0, hitRate: 0 },
      ],
    });
    writeFileSync(join(paths.sessions, "ses_sample.json"), `${JSON.stringify(legacy, null, 2)}\n`);

    const healed = ctx.store.read("ses_sample");
    assert.equal(healed?.turns, 4);
    assert.equal(healed?.history.length, 4);
    assert.ok(!healed?.notes.some((note: string) => note.includes("healed")));
    // The totals the provider reported are untouched.
    assert.equal(healed?.cacheRead, 27_000);

    const again = ctx.store.read("ses_sample");
    assert.equal(again?.turns, 4);
  } finally {
    ctx.cleanup();
  }
});

test("healing leaves a capped, consistent record alone", () => {
  const ctx = tempContext();
  try {
    const paths = storePaths(ctx.dir);
    const now = Date.now();
    const capped = sampleStats({
      turns: MAX_HISTORY_POINTS,
      history: Array.from({ length: MAX_HISTORY_POINTS }, (_, index) => ({
        turn: index + 1,
        at: now,
        cacheRead: 1_000,
        missInput: 100,
        output: 10,
        cost: 0.0001,
        hitRate: 0.9,
      })),
    });
    writeFileSync(join(paths.sessions, "ses_sample.json"), `${JSON.stringify(capped, null, 2)}\n`);

    const loaded = ctx.store.read("ses_sample");
    assert.equal(loaded?.turns, MAX_HISTORY_POINTS, "capped history is consistent: nothing to heal");
    assert.ok(!loaded?.notes.some((note: string) => note.includes("healed")));
  } finally {
    ctx.cleanup();
  }
});

test("cache discount uses exact provider pricing and published DeepSeek tariff bands", () => {
  const table = parsePriceTable({
    deepseek: { models: { "deepseek-v4-pro": { cost: { input: 0.435, output: 0.87, cache_read: 0.003625 } } } },
    opencode: { models: { "deepseek-flash": { cost: { input: 0, output: 0, cache_read: 0 } } } },
    custom: { models: { "deepseek-flash": { cost: { input: 2, output: 5 } } } },
  });
  const pro = table.get("deepseek", "deepseek-v4-pro");
  assert.ok(pro);
  assert.deepEqual(pro.peak, { input: 1.32, output: 3.96, cacheRead: 0.044 });
  assert.equal(pro.input, 0.66);
  assert.equal(pro.output, 1.98);
  assert.equal(pro.cacheRead, 0.022);
  assert.deepEqual(table.get("deepseek", "deepseek-v4-flash-vision-exp"), table.get("deepseek", "deepseek-flash"));
  assert.equal(table.get("router", "deepseek-flash"), undefined);
  assert.equal(table.get("custom", "deepseek-flash"), undefined);
  assert.equal(table.get("opencode", "deepseek-flash")?.input, 0);
  assert.deepEqual(savingsAt(pro, 1_000_000), [0.638, 1.276]);
  const peak = Date.parse("2026-12-18T01:00:00Z");
  assert.deepEqual(savingsAt(pro, 1_000_000, peak), [0.638, 1.276]);
  assert.deepEqual(savingsAt(pro, 1_000_000, peak, true), [0.638, 0.638]);
  assert.deepEqual(savingsAt(pro, 1_000_000, peak, false), [1.276, 1.276]);
  assert.deepEqual(savingsAt(pro, 1_000_000, Date.parse("2026-12-18T04:00:00Z")), [0.638, 0.638]);
  assert.deepEqual(savingsAt(pro, 1_000_000, Date.parse("2026-12-19T01:00:00Z")), [0.638, 0.638]);
});

test("the summary quotes each cached turn at its own route's price", () => {
  const at = Date.parse("2026-12-19T01:00:00Z");
  const stats = sampleStats({ providerID: "deepseek", modelID: "deepseek-flash", cacheRead: 2_000_000 });
  const makePoint = (turn: number, modelID: string) => ({
    turn, at, requestAt: at, route: { modelID, providerID: "deepseek" },
    cacheRead: 1_000_000, missInput: 0, output: 1, cost: 0, hitRate: 1,
  });
  stats.history = [makePoint(1, "deepseek-v4-pro"), makePoint(2, "deepseek-flash")];
  const summary = () => renderSummary({ current: stats, sessions: [stats], priceTable: fallbackPriceTable() });
  assert.match(summary(), /est\. read discount    \$0\.7850/);
  stats.history.shift();
  assert.match(summary(), /unavailable \(incomplete history\)/);
});

test("legacy records with partial history retain their turn counts", () => {
  const ctx = tempContext();
  try {
    const record = sampleStats({ turns: 27, history: [] });
    writeFileSync(join(ctx.dir, "sessions", "ses_sample.json"), JSON.stringify(record));
    assert.equal(ctx.store.read("ses_sample")?.turns, 27);
  } finally { ctx.cleanup(); }
});

test("legacy healing preserves a zero-looking point when omitted counters may contain usage", () => {
  const ctx = tempContext();
  try {
    const now = Date.now();
    const record = sampleStats({ turns: 1, reasoning: 20, cacheWrite: 0, history: [
      { turn: 1, at: now, cacheRead: 0, missInput: 0, output: 0, cost: 0, hitRate: 0 },
    ] });
    writeFileSync(join(ctx.dir, "sessions", "ses_sample.json"), JSON.stringify(record));
    const restored = ctx.store.read("ses_sample");
    assert.equal(restored?.turns, 1);
    assert.equal(restored?.history.length, 1);
    assert.equal(restored?.reasoning, 20);
  } finally { ctx.cleanup(); }
});

test("stale session snapshots preserve newer prompt state while later local edits survive", () => {
  const ctx = tempContext();
  const a = new StatsStore({ dir: ctx.dir, logger: ctx.logger });
  const b = new StatsStore({ dir: ctx.dir, logger: ctx.logger });
  try {
    ctx.store.put(sampleStats({ promptHash: "old", chain: ["old"] }));
    ctx.store.flushAll();
    const first = a.read("ses_sample")!;
    const stale = b.read("ses_sample")!;
    first.promptHash = "new"; first.chain = ["new"];
    a.put(first); a.flushAll();
    b.put(stale); b.flushAll();
    let disk = JSON.parse(readFileSync(join(ctx.dir, "sessions", "ses_sample.json"), "utf8"));
    assert.equal(disk.promptHash, "new");
    assert.deepEqual(disk.chain, ["new"]);
    const later = b.read("ses_sample")!;
    later.promptHash = "later"; later.chain = ["later"];
    b.put(later); b.flushAll();
    disk = JSON.parse(readFileSync(join(ctx.dir, "sessions", "ses_sample.json"), "utf8"));
    assert.equal(disk.promptHash, "later");
    assert.deepEqual(disk.chain, ["later"]);
  } finally { a.close(); b.close(); ctx.cleanup(); }
});

test("concurrent first-session snapshots preserve newer state and accept local edits", () => {
  const ctx = tempContext();
  const other = tempContext("other", ctx.dir);
  try {
    const a = ctx.registry.activate(ctx.registry.observe("ses_new"), { providerID: "deepseek", modelID: "deepseek-flash" });
    const b = other.registry.activate(other.registry.observe("ses_new"), { providerID: "deepseek", modelID: "deepseek-flash" });
    a.promptHash = "new"; a.chain = ["new"];
    ctx.store.put(a); ctx.store.flushAll();
    other.store.put(b); other.store.flushAll();
    let disk = JSON.parse(readFileSync(join(ctx.dir, "sessions", "ses_new.json"), "utf8"));
    assert.equal(disk.promptHash, "new"); assert.deepEqual(disk.chain, ["new"]);
    const current = other.store.read("ses_new")!;
    current.promptHash = "later"; current.chain = ["later"];
    other.store.put(current); other.store.flushAll();
    disk = JSON.parse(readFileSync(join(ctx.dir, "sessions", "ses_new.json"), "utf8"));
    assert.equal(disk.promptHash, "later"); assert.deepEqual(disk.chain, ["later"]);
  } finally { other.cleanup(); ctx.cleanup(); }
});
