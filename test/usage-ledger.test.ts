import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { spawn } from "node:child_process";
import { pathToFileURL } from "node:url";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { UsageLedger } from "../src/usage-ledger.js";
import type { Usage } from "../src/types.js";

test("ledger preserves distinct observations and ignores duplicate and delayed cumulative updates", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-ledger-"));
  const first = new UsageLedger(dir);
  const second = new UsageLedger(dir);
  try {
    const usage: Usage = {
      sessionID: "session", messageID: "a", providerID: "deepseek", modelID: "deepseek-flash",
      requestAt: 123, input: 100, output: 1, reasoning: 0, cacheRead: 900, cacheWrite: 0, cost: 0.001,
      completed: true, errored: false,
    };
    first.record(usage);
    second.record(usage);
    second.record({ ...usage, messageID: "b", cacheRead: 1900 });
    first.record({ ...usage, input: 200, cacheRead: 1200 });
    second.record(usage);
    assert.deepEqual(first.totals("session"), {
      turns: 2, input: 300, output: 2, reasoning: 0, cacheRead: 3100, cacheWrite: 0, cost: 0.002,
    });
    first.close();
    const reopened = new UsageLedger(dir);
    try {
      assert.equal(reopened.totals("session").cacheRead, 3100);
    } finally {
      reopened.close();
    }
  } finally {
    second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy baseline is committed once and old replays do not add usage", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-legacy-"));
  const first = new UsageLedger(dir);
  const second = new UsageLedger(dir);
  try {
    const baseline = { cutoff: 100, input: 10, output: 2, reasoning: 1, cacheRead: 100, cacheWrite: 0, cost: 0, turns: 1, history: [] };
    const replay: Usage = {
      sessionID: "legacy", messageID: "old", providerID: "deepseek", modelID: "deepseek-flash",
      requestAt: 90, input: 10, output: 2, reasoning: 1, cacheRead: 100, cacheWrite: 0, cost: 0,
      completed: true, errored: false,
    };
    assert.equal(first.record(replay, baseline).cacheRead, 100);
    assert.equal(second.record({ ...replay, messageID: "new", requestAt: 101, cacheRead: 200 }, baseline).cacheRead, 300);
    assert.equal(first.record(replay, baseline).turns, 2);
    assert.equal(second.record({ ...replay, messageID: "ambiguous", requestAt: undefined }, baseline).turns, 2);
    // A request can start before the old snapshot but finish afterward. Its
    // counters must remain recoverable even when attribution is uncertain.
    first.record({ ...replay, messageID: "late", cacheRead: 300 }, baseline);
    second.record({ ...replay, messageID: "late", cacheRead: 500 }, baseline);
    assert.deepEqual(first.unresolved("legacy").map((item) => [item.messageID, item.cacheRead]), [
      ["ambiguous", 100], ["late", 500], ["old", 100],
    ]);
  } finally {
    first.close();
    second.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("separate processes serialize duplicate and distinct usage", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-ledger-process-"));
  const ledgerUrl = pathToFileURL(join(import.meta.dirname, "../src/usage-ledger.js")).href;
  const program = `
    import { UsageLedger } from ${JSON.stringify(ledgerUrl)};
    const ledger = new UsageLedger(process.argv[1]);
    try {
      for (let i = 0; i < 30; i++) {
        ledger.record({ sessionID: "concurrent", messageID: "id-" + i, providerID: "deepseek",
          modelID: "deepseek-flash", requestAt: 200, input: 10, output: 1, reasoning: 0,
          cacheRead: 100, cacheWrite: 0, cost: 0, completed: true, errored: false });
      }
    } finally { ledger.close(); }
  `;
  const run = () => new Promise<void>((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", program, dir], { stdio: ["ignore", "ignore", "pipe"] });
    let errors = "";
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => { errors += chunk; });
    child.on("error", reject);
    child.on("exit", (code) => code === 0 ? resolve() : reject(new Error(errors)));
  });
  try {
    await Promise.all([run(), run(), run()]);
    const ledger = new UsageLedger(dir);
    try {
      const totals = ledger.totals("concurrent");
      assert.equal(totals.turns, 30);
      assert.equal(totals.cacheRead, 3000);
      assert.equal(totals.input, 300);
    } finally {
      ledger.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("verified legacy checkpoints recover late increments without recounting old usage", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-checkpoint-"));
  const ledger = new UsageLedger(dir);
  const baseline = { cutoff: 100, input: 10, output: 2, reasoning: 0, cacheRead: 100, cacheWrite: 0, cost: 0, turns: 1, history: [] };
  const request: Usage = { sessionID: "s", messageID: "late", providerID: "deepseek", modelID: "deepseek-flash",
    requestAt: 90, input: 20, output: 3, reasoning: 0, cacheRead: 400, cacheWrite: 0, cost: 0, completed: true, errored: false };
  try {
    ledger.record(request, baseline);
    ledger.resolveLegacy("s", "late", { input: 10, output: 2, reasoning: 0, cacheRead: 100, cacheWrite: 0, cost: 0 });
    assert.equal(ledger.unresolved("s").length, 0);
    assert.deepEqual(ledger.totals("s"), { input: 20, output: 3, reasoning: 0, cacheRead: 400, cacheWrite: 0, cost: 0, turns: 1 });
    ledger.record({ ...request, cacheRead: 500 });
    ledger.record(request);
    assert.equal(ledger.totals("s").cacheRead, 500);
    assert.equal(ledger.totals("s").turns, 1);
  } finally {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("ambiguous legacy observations remain quarantined across changed timestamps and failed reconciliation", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-ambiguous-"));
  const ledger = new UsageLedger(dir);
  const baseline = { cutoff: 100, input: 10, output: 0, reasoning: 0, cacheRead: 100, cacheWrite: 0, cost: 0, turns: 1, history: [] };
  const usage: Usage = { sessionID: "s", messageID: "late", providerID: "deepseek", modelID: "deepseek-flash",
    requestAt: 90, input: 20, output: 0, reasoning: 0, cacheRead: 200, cacheWrite: 0, cost: 0, completed: true, errored: false };
  try {
    ledger.record(usage, baseline);
    ledger.record({ ...usage, requestAt: 200, cacheRead: 300 });
    assert.equal(ledger.totals("s").cacheRead, 100);
    assert.equal(ledger.unresolved("s")[0]?.cacheRead, 300);
    assert.throws(() => ledger.resolveLegacy("s", "late", { input: 11, output: 0, reasoning: 0, cacheRead: 100, cacheWrite: 0, cost: 0 }), /exceed/);
    assert.equal(ledger.unresolved("s").length, 1);
    assert.equal(ledger.totals("s").cacheRead, 100);
  } finally {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("legacy baselines require a usable cutover and survive failed initialization", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-bad-baseline-"));
  const ledger = new UsageLedger(dir);
  const usage: Usage = { sessionID: "s", messageID: "m", providerID: "deepseek", modelID: "deepseek-flash",
    input: 10, output: 0, reasoning: 0, cacheRead: 100, cacheWrite: 0, cost: 0, completed: true, errored: false };
  try {
    assert.throws(() => ledger.record(usage, { cutoff: 0, input: 10, output: 0, reasoning: 0, cacheRead: 100, cacheWrite: 0, cost: 0, turns: 1 }), /cutover/);
    assert.equal(ledger.totals("s").cacheRead, 0);
    ledger.record(usage);
    assert.equal(ledger.totals("s").cacheRead, 100);
  } finally {
    ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("record details report durable message deltas and completion only once across writers", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-details-"));
  const first = new UsageLedger(dir);
  const second = new UsageLedger(dir);
  const usage: Usage = { sessionID: "s", messageID: "m", providerID: "deepseek", modelID: "deepseek-flash",
    input: 10, output: 0, reasoning: 0, cacheRead: 100, cacheWrite: 0, cost: 0, completed: false, errored: false };
  try {
    const initial = first.recordDetailed(usage);
    assert.equal(initial.newTurn, true);
    assert.equal(initial.delta.cacheRead, 100);
    assert.equal(initial.finalized, false);
    const complete = second.recordDetailed({ ...usage, cacheRead: 200, completed: true });
    assert.equal(complete.newTurn, false);
    assert.equal(complete.delta.cacheRead, 100);
    assert.equal(complete.finalized, true);
    const replay = first.recordDetailed({ ...usage, cacheRead: 150, completed: true });
    assert.equal(replay.newTurn, false);
    assert.equal(replay.delta.cacheRead, 0);
    assert.equal(replay.finalized, false);
    assert.equal(replay.totals.cacheRead, 200);
  } finally {
    first.close(); second.close(); rmSync(dir, { recursive: true, force: true });
  }
});

test("a completed empty placeholder finalizes when its delayed usage arrives", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-complete-"));
  const ledger = new UsageLedger(dir);
  const usage: Usage = { sessionID: "s", messageID: "m", providerID: "deepseek", modelID: "deepseek-flash",
    input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0, completed: true, errored: false };
  try {
    assert.equal(ledger.recordDetailed(usage).finalized, false);
    const delayed = ledger.recordDetailed({ ...usage, input: 10, completed: false });
    assert.equal(delayed.newTurn, true);
    assert.equal(delayed.finalized, true);
    assert.equal(ledger.recordDetailed({ ...usage, input: 10 }).finalized, false);
  } finally { ledger.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a future ledger schema is rejected without being modified", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-version-"));
  try {
    const db = new DatabaseSync(join(dir, "usage.sqlite"));
    db.exec("PRAGMA user_version = 999");
    db.close();
    assert.throws(() => new UsageLedger(dir), /Unsupported usage ledger version 999/);
    const reopened = new DatabaseSync(join(dir, "usage.sqlite"));
    try { assert.equal((reopened.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 999); }
    finally { reopened.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("version 1 ledgers retain usage and gain deterministic turn ordering", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-migrate-"));
  try {
    const db = new DatabaseSync(join(dir, "usage.sqlite"));
    db.exec(`
      CREATE TABLE session_baseline (session_id TEXT PRIMARY KEY, cutoff REAL NOT NULL, input REAL NOT NULL,
        output REAL NOT NULL, reasoning REAL NOT NULL, cache_read REAL NOT NULL, cache_write REAL NOT NULL,
        cost REAL NOT NULL, turns INTEGER NOT NULL) WITHOUT ROWID;
      CREATE TABLE usage (session_id TEXT NOT NULL, message_id TEXT NOT NULL, provider_id TEXT NOT NULL,
        model_id TEXT NOT NULL, request_at REAL, input REAL NOT NULL, output REAL NOT NULL, reasoning REAL NOT NULL,
        cache_read REAL NOT NULL, cache_write REAL NOT NULL, cost REAL NOT NULL, completed INTEGER NOT NULL,
        count_turn INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(session_id, message_id)) WITHOUT ROWID;
      INSERT INTO session_baseline VALUES ('s', 0, 0, 0, 0, 0, 0, 0, 0);
      INSERT INTO usage VALUES ('s', 'a', 'deepseek', 'deepseek-flash', 10, 1, 0, 0, 10, 0, 0, 1, 1);
      INSERT INTO usage VALUES ('s', 'b', 'deepseek', 'deepseek-flash', 20, 1, 0, 0, 20, 0, 0, 1, 1);
      PRAGMA user_version = 1;
    `);
    db.close();
    const ledger = new UsageLedger(dir);
    try {
      const result = ledger.recordDetailed({ sessionID: "s", messageID: "b", providerID: "deepseek", modelID: "deepseek-flash",
        requestAt: 20, input: 1, output: 0, reasoning: 0, cacheRead: 30, cacheWrite: 0, cost: 0, completed: true, errored: false });
      assert.equal(result.turnIndex, 2);
      assert.equal(result.totals.turns, 2);
      assert.equal(result.totals.cacheRead, 40);
      assert.equal(ledger.coverage("s").cacheRead, "unavailable", "old schema did not preserve field presence");
      ledger.record({ sessionID: "s", messageID: "b", providerID: "deepseek", modelID: "deepseek-flash", reportedMask: 63,
        requestAt: 20, input: 1, output: 0, reasoning: 0, cacheRead: 30, cacheWrite: 0, cost: 0, completed: true, errored: false });
      assert.equal(ledger.coverage("s").cacheRead, "partial");
    } finally { ledger.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("checkpoint batches are atomic, idempotent, and reject conflicting evidence", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-evidence-"));
  const ledger = new UsageLedger(dir);
  const baseline = { cutoff: 100, input: 30, output: 0, reasoning: 0, cacheRead: 300, cacheWrite: 0, cost: 0, turns: 2 };
  const usage: Usage = { sessionID: "s", messageID: "a", providerID: "deepseek", modelID: "deepseek-flash",
    requestAt: 90, input: 20, output: 0, reasoning: 0, cacheRead: 200, cacheWrite: 0, cost: 0, completed: true, errored: false };
  const included = { input: 10, output: 0, reasoning: 0, cacheRead: 100, cacheWrite: 0, cost: 0 };
  const a = { messageID: "a", included, evidence: "independent cutover export A" };
  const b = { messageID: "b", included, evidence: "independent cutover export B" };
  try {
    ledger.record(usage, baseline);
    ledger.record({ ...usage, messageID: "b" }, baseline);
    assert.throws(() => ledger.importLegacyCheckpoints("s", [a, { ...b, included: { ...included, cacheRead: 999 } }]), /exceed/);
    assert.equal(ledger.unresolved("s").length, 2);
    assert.equal(ledger.totals("s").cacheRead, 300);
    assert.deepEqual(ledger.importLegacyCheckpoints("s", [a, b]), { applied: 2, alreadyApplied: 0 });
    assert.equal(ledger.totals("s").cacheRead, 500);
    assert.deepEqual(ledger.importLegacyCheckpoints("s", [a, b]), { applied: 0, alreadyApplied: 2 });
    assert.throws(() => ledger.importLegacyCheckpoints("s", [{ ...a, evidence: "different evidence" }]), /conflict/i);
    assert.equal(ledger.totals("s").cacheRead, 500);
  } finally { ledger.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("retention never removes unresolved usage or the starts needed to reconcile it", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-retain-pending-"));
  const ledger = new UsageLedger(dir);
  const baseline = { cutoff: 100, input: 10, output: 0, reasoning: 0, cacheRead: 100, cacheWrite: 0, cost: 0, turns: 1, history: [] };
  const usage: Usage = { sessionID: "s", messageID: "m", providerID: "deepseek", modelID: "deepseek-flash", requestAt: 90,
    input: 20, output: 0, reasoning: 0, cacheRead: 200, cacheWrite: 0, cost: 0, completed: true, errored: false };
  try {
    ledger.recordDetailed(usage, baseline, JSON.stringify({ sessionID: "s" }));
    let removed = false;
    assert.equal(ledger.pruneSession("s", Date.now() + 1, () => { removed = true; }), false);
    assert.equal(removed, false);
    assert.equal(ledger.unresolved("s").length, 1);
    ledger.recordStepStart({ sessionID: "orphan", messageID: "msg", eventID: "start", sequence: 10, started: 1,
      providerID: "opencode", modelID: "hy4" });
    ledger.rememberStepEnd({ sessionID: "orphan", messageID: "msg", eventID: "end", sequence: 11, created: 2, usageJSON: "{}" });
    ledger.pruneOrphanSteps(Date.now());
    assert.equal(ledger.unmatchedStepCount(), 1);
    assert.ok(ledger.findStepStart("orphan", "msg", 11, "end"));
  } finally { ledger.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a durable V2 step identity is immutable even if a conflicting replay arrives", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-step-immutable-"));
  const ledger = new UsageLedger(dir);
  const usage: Usage = { sessionID: "s", messageID: "evt-1", providerID: "opencode", modelID: "hy4", kind: "step",
    input: 10, output: 1, reasoning: 0, cacheRead: 100, cacheWrite: 0, cost: 0, completed: true, errored: false };
  try {
    ledger.record(usage);
    ledger.record({ ...usage, cacheRead: 200 });
    assert.equal(ledger.totals("s").cacheRead, 100);
    assert.equal(ledger.totals("s").turns, 1);
  } finally { ledger.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("a durable step replay with a conflicting route is retained for investigation", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-step-route-"));
  const ledger = new UsageLedger(dir);
  const usage: Usage = { sessionID: "s", messageID: "evt", providerID: "opencode", modelID: "hy4", kind: "step",
    input: 10, output: 1, reasoning: 0, cacheRead: 100, cacheWrite: 0, cost: 0, completed: true, errored: false };
  try {
    ledger.record(usage);
    const replay = ledger.recordDetailed({ ...usage, providerID: "inferway", modelID: "qwen" });
    assert.equal(replay.conflict, true);
    assert.equal(ledger.conflictingStepCount("s"), 1);
    assert.equal(ledger.segments("s")[0]?.providerID, "opencode");
  } finally { ledger.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("conflicting copies of an unmatched V2 end never replace the original", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-pending-conflict-"));
  const ledger = new UsageLedger(dir);
  try {
    const first = { sessionID: "s", messageID: "m", eventID: "evt", sequence: 5, created: 100,
      usageJSON: JSON.stringify({ tokens: { input: 10, cache: { read: 80 } }, cost: 0 }) };
    assert.equal(ledger.rememberStepEnd(first).conflict, false);
    assert.equal(ledger.rememberStepEnd({ ...first, usageJSON: JSON.stringify({ tokens: { input: 10, cache: { read: 900 } }, cost: 0 }) }).conflict, true);
    assert.equal(JSON.parse(ledger.unmatchedStepEnds("s", "m")[0]!.usageJSON).tokens.cache.read, 80);
    assert.equal(ledger.conflictingStepCount("s"), 1);
  } finally { ledger.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("conflicting persisted and supplied legacy baselines remain visible and preserve both", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-baseline-conflict-"));
  const ledger = new UsageLedger(dir);
  try {
    const saved = { sessionID: "legacy", updatedAt: 200, missInput: 10, output: 0, reasoning: 0, cacheRead: 100, cacheWrite: 0, cost: 0, turns: 1, history: [] };
    ledger.withSnapshot("legacy", () => ledger.updateMetadata("legacy", JSON.stringify(saved)));
    const supplied = { cutoff: 100, input: 20, output: 0, reasoning: 0, cacheRead: 200, cacheWrite: 0, cost: 0, turns: 2 };
    const usage: Usage = { sessionID: "legacy", messageID: "new", providerID: "deepseek", modelID: "deepseek-flash",
      requestAt: 201, input: 1, output: 0, reasoning: 0, cacheRead: 1, cacheWrite: 0, cost: 0, completed: true, errored: false };
    ledger.recordDetailed(usage, supplied);
    assert.equal(ledger.totals("legacy").cacheRead, 201);
    ledger.withSnapshot("legacy", (_totals, unresolved) => assert.equal(unresolved, 1));
    assert.equal(ledger.totals("unrelated").turns, 0);
  } finally { ledger.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("baseline resolution shifts later turns and compaction boundaries without changing other sessions", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-resolve-turns-"));
  const ledger = new UsageLedger(dir);
  try {
    const saved = { sessionID: "s", updatedAt: 200, missInput: 10, output: 0, reasoning: 0, cacheRead: 100, cacheWrite: 0, cost: 0, turns: 1, history: [] };
    ledger.withSnapshot("s", () => ledger.updateMetadata("s", JSON.stringify(saved)));
    const supplied = { cutoff: 100, input: 20, output: 0, reasoning: 0, cacheRead: 200, cacheWrite: 0, cost: 0, turns: 2 };
    const usage: Usage = { sessionID: "s", messageID: "after", providerID: "deepseek", modelID: "deepseek-flash", requestAt: 201,
      input: 1, output: 0, reasoning: 0, cacheRead: 1, cacheWrite: 0, cost: 0, completed: true, errored: false };
    ledger.recordDetailed(usage, supplied);
    ledger.recordCompaction("s", "compact", true, 0, 0, JSON.stringify(saved));
    ledger.record({ ...usage, messageID: "after-compaction", requestAt: 202 });
    assert.deepEqual(ledger.completedHistory("s").map((point) => point.turn), [3, 4]);
    ledger.resolveLegacyBaseline("s", { cutoff: 200, input: 15, output: 0, reasoning: 0, cacheRead: 150, cacheWrite: 0, cost: 0, turns: 1 }, "verified export");
    assert.deepEqual(ledger.completedHistory("s").map((point) => point.turn), [2, 3]);
    assert.equal(ledger.segments("s")[1]?.boundary, "compaction");
    assert.equal(ledger.segments("s")[1]?.firstTurn, 3);
  } finally { ledger.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("baseline resolution rejects totals below imported checkpoint evidence without mutation", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-resolve-bounds-"));
  const ledger = new UsageLedger(dir);
  try {
    const saved = { sessionID: "s", updatedAt: 200, missInput: 10, output: 0, reasoning: 0, cacheRead: 100, cacheWrite: 0, cost: 0, turns: 1, history: [] };
    ledger.withSnapshot("s", () => ledger.updateMetadata("s", JSON.stringify(saved)));
    const supplied = { cutoff: 100, input: 20, output: 0, reasoning: 0, cacheRead: 200, cacheWrite: 0, cost: 0, turns: 2 };
    const usage: Usage = { sessionID: "s", messageID: "old", providerID: "deepseek", modelID: "deepseek-flash", requestAt: 190,
      input: 20, output: 0, reasoning: 0, cacheRead: 200, cacheWrite: 0, cost: 0, completed: true, errored: false };
    ledger.recordDetailed(usage, supplied);
    ledger.importLegacyCheckpoints("s", [{ messageID: "old", included: { input: 10, output: 0, reasoning: 0, cacheRead: 100, cacheWrite: 0, cost: 0 }, evidence: "message evidence" }]);
    assert.throws(() => ledger.resolveLegacyBaseline("s", { cutoff: 200, input: 9, output: 0, reasoning: 0, cacheRead: 99, cacheWrite: 0, cost: 0, turns: 1 }, "aggregate evidence"));
    assert.equal(ledger.totals("s").cacheRead, 300);
    ledger.withSnapshot("s", (_totals, unresolved) => assert.equal(unresolved, 1));
  } finally { ledger.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("schema v16 baseline resolution audit survives the current history migration", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-v16-migration-"));
  try {
    const db = new DatabaseSync(join(dir, "usage.sqlite"));
    db.exec(`CREATE TABLE legacy_baseline_resolution (session_id TEXT PRIMARY KEY, selected_json TEXT NOT NULL, evidence TEXT NOT NULL,
      supplied_json TEXT NOT NULL, persisted_json TEXT NOT NULL, resolved_at INTEGER NOT NULL) WITHOUT ROWID;
      INSERT INTO legacy_baseline_resolution VALUES ('s', '{}', 'archive', '{}', '{}', 1);
      PRAGMA user_version = 16;`);
    db.close();
    const ledger = new UsageLedger(dir);
    try { assert.equal(ledger.verifiedLegacyHistory("s"), undefined); }
    finally { ledger.close(); }
    const check = new DatabaseSync(join(dir, "usage.sqlite"), { readOnly: true });
    try {
      assert.equal((check.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 19);
      assert.equal((check.prepare("SELECT evidence FROM legacy_baseline_resolution WHERE session_id = 's'").get() as { evidence: string }).evidence, "archive");
    } finally { check.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
