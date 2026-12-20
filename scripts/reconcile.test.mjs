import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { UsageLedger } from "../dist/src/usage-ledger.js";
import { tempContext, assistantMessage } from "../dist/src/testkit.js";
import { createEventHandler } from "../dist/src/telemetry.js";
import { resolveOptions } from "../dist/src/plugin.js";

const command = new URL("./reconcile.mjs", import.meta.url).pathname;
const run = (...args) => spawnSync(process.execPath, [command, ...args], { encoding: "utf8" });
const usage = (sessionID, messageID, read) => ({ sessionID, messageID, providerID: "deepseek", modelID: "deepseek-flash", requestAt: 90,
  input: 10, output: 0, reasoning: 0, cacheRead: read, cacheWrite: 0, cost: 0, completed: true, errored: false });
const baseline = { cutoff: 100, input: 20, output: 0, reasoning: 0, cacheRead: 200, cacheWrite: 0, cost: 0, turns: 2 };
const included = { input: 10, output: 0, reasoning: 0, cacheRead: 100, cacheWrite: 0, cost: 0 };

test("inspection of an absent ledger is read-only and returns an empty document", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-inspect-empty-"));
  try {
    const result = run("inspect", "--stats-dir", dir);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout), { version: 1, sessions: [], resolvedCheckpoints: [], unmatchedSteps: [], deferredCompactions: [], baselineConflicts: [], baselineResolutions: [], lateHistory: [], historyRevisions: [], conflicts: [] });
    assert.deepEqual(readdirSync(dir), []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("inspect and explicit checkpoint import preserve unrelated sessions and support safe retries", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-reconcile-"));
  const ledger = new UsageLedger(dir);
  try {
    ledger.record(usage("s1", "a", 150), baseline);
    ledger.record(usage("s1", "b", 150), baseline);
    ledger.record(usage("s2", "other", 300), baseline);
    const before = ["usage.sqlite", "usage.sqlite-wal"].map((name) => { const stat = statSync(join(dir, name)); return [stat.size, stat.mtimeMs]; });
    const result = run("inspect", "--stats-dir", dir, "--session", "s1");
    const after = ["usage.sqlite", "usage.sqlite-wal"].map((name) => { const stat = statSync(join(dir, name)); return [stat.size, stat.mtimeMs]; });
    assert.deepEqual(after, before, "inspection must not modify the live database or WAL");
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.sessions.length, 1);
    assert.equal(report.sessions[0].baseline.cacheRead, 200);
    assert.deepEqual(report.sessions[0].observations.map((row) => row.messageID), ["a", "b"]);
    assert.equal(JSON.stringify(report).includes("prompt"), false);
    const file = join(dir, "evidence.json");
    const doc = { version: 1, sessionID: "s1", checkpoints: [
      { messageID: "a", included, evidence: "archive record a" }, { messageID: "b", included, evidence: "archive record b" },
    ] };
    writeFileSync(file, JSON.stringify({ ...doc, checkpoints: [doc.checkpoints[0], { ...doc.checkpoints[1], included: { ...included, cacheRead: 999 } }] }));
    const rejected = run("apply", "--stats-dir", dir, "--file", file);
    assert.notEqual(rejected.status, 0);
    assert.equal(ledger.unresolved("s1").length, 2);
    assert.equal(ledger.totals("s1").cacheRead, 200);
    writeFileSync(file, JSON.stringify(doc));
    const applied = run("apply", "--stats-dir", dir, "--file", file);
    assert.equal(applied.status, 0, applied.stderr);
    assert.equal(JSON.parse(applied.stdout).applied, 2);
    assert.equal(ledger.totals("s1").cacheRead, 300);
    assert.equal(ledger.unresolved("s2").length, 1);
    const retried = run("apply", "--stats-dir", dir, "--file", file);
    assert.equal(retried.status, 0, retried.stderr);
    assert.equal(JSON.parse(retried.stdout).alreadyApplied, 2);
    assert.equal(ledger.totals("s1").cacheRead, 300);
    const audit = JSON.parse(run("inspect", "--stats-dir", dir, "--session", "s1").stdout);
    assert.deepEqual(audit.resolvedCheckpoints.map((item) => item.evidence), ["archive record a", "archive record b"]);
    assert.ok(existsSync(join(dir, "usage.sqlite")));
  } finally { ledger.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("checkpoint import refreshes live-style session reports while retaining the legacy baseline", async () => {
  const ctx = tempContext();
  try {
    const session = ctx.registry.observe("legacy");
    const stats = ctx.registry.activate(session, { providerID: "deepseek", modelID: "deepseek-flash" });
    Object.assign(stats, { turns: 1, missInput: 10, cacheRead: 100, history: [] });
    ctx.store.put(stats);
    ctx.store.flush("legacy");
    const cutover = JSON.parse((await import("node:fs")).readFileSync(join(ctx.dir, "sessions", "legacy.json"), "utf8")).updatedAt;
    const hook = createEventHandler({ registry: ctx.registry, logger: ctx.logger, options: resolveOptions({}) });
    const info = assistantMessage({ id: "late", sessionID: "legacy", input: 20, cacheRead: 200 });
    info.time = { created: cutover - 10, completed: cutover + 10 };
    await hook({ event: { type: "message.updated", properties: { info } } });
    ctx.store.flushAll();
    const file = join(ctx.dir, "checkpoint.json");
    writeFileSync(file, JSON.stringify({ version: 1, sessionID: "legacy", checkpoints: [{
      messageID: "late", included, evidence: "independent cutover export 42",
    }] }));
    const result = run("apply", "--stats-dir", ctx.dir, "--file", file);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).reportsRefreshed, true);
    const updated = JSON.parse((await import("node:fs")).readFileSync(join(ctx.dir, "sessions", "legacy.json"), "utf8"));
    assert.equal(updated.turns, 1);
    assert.equal(updated.missInput, 20);
    assert.equal(updated.cacheRead, 200);
    assert.equal(updated.accountingUnresolved, 0);
  } finally { ctx.cleanup(); }
});

test("invalid session path and fractional token evidence are rejected", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-reconcile-invalid-"));
  const ledger = new UsageLedger(dir);
  try {
    ledger.record(usage("s1", "a", 150), baseline);
    const file = join(dir, "evidence.json");
    writeFileSync(file, JSON.stringify({ version: 1, sessionID: "../escape", checkpoints: [{ messageID: "a", included, evidence: "archive" }] }));
    assert.notEqual(run("apply", "--stats-dir", dir, "--file", file).status, 0);
    assert.notEqual(run("inspect", "--stats-dir", dir, "--session", "../escape").status, 0);
    writeFileSync(file, JSON.stringify({ version: 1, sessionID: "s1", checkpoints: [{ messageID: "a", included: { ...included, input: 0.5 }, evidence: "archive" }] }));
    assert.notEqual(run("apply", "--stats-dir", dir, "--file", file).status, 0);
    assert.equal(ledger.unresolved("s1").length, 1);
  } finally { ledger.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("concurrent imports of the same evidence are serialized and counted once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-reconcile-race-"));
  const ledger = new UsageLedger(dir);
  try {
    ledger.record(usage("s1", "a", 150), baseline);
    const file = join(dir, "checkpoint.json");
    writeFileSync(file, JSON.stringify({ version: 1, sessionID: "s1", checkpoints: [{ messageID: "a", included, evidence: "archive a" }] }));
    const apply = () => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [command, "apply", "--stats-dir", dir, "--file", file], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "", err = "";
      child.stdout.on("data", (chunk) => { out += chunk; });
      child.stderr.on("data", (chunk) => { err += chunk; });
      child.on("error", reject);
      child.on("exit", (code) => code === 0 ? resolve(JSON.parse(out)) : reject(new Error(err)));
    });
    const results = await Promise.all([apply(), apply()]);
    assert.deepEqual(results.map((result) => result.applied).sort(), [0, 1]);
    assert.equal(ledger.totals("s1").cacheRead, 250);
    assert.equal(ledger.unresolved("s1").length, 0);
  } finally { ledger.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("inspection exports unmatched V2 counters without arbitrary event content", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-reconcile-v2-"));
  const ledger = new UsageLedger(dir);
  try {
    ledger.rememberStepEnd({ sessionID: "s1", messageID: "m", eventID: "evt", sequence: 5, created: Date.now(),
      usageJSON: JSON.stringify({ tokens: { input: 10, cache: { read: 20 } }, cost: 0, extra: "PRIVATE_PROMPT_CONTENT" }) });
    const result = run("inspect", "--stats-dir", dir);
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /PRIVATE_PROMPT_CONTENT/);
    const report = JSON.parse(result.stdout);
    assert.equal(report.unmatchedSteps[0].usage.input, 10);
    assert.equal(report.unmatchedSteps[0].usage.cacheRead, 20);
    assert.equal(report.unmatchedSteps[0].usage.cacheWrite, null);
  } finally { ledger.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("inspection exports conflicting durable-step counters without changing recorded usage", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-reconcile-conflict-"));
  const ledger = new UsageLedger(dir);
  try {
    const original = { ...usage("s1", "evt", 100), requestAt: 200, kind: "step" };
    ledger.record(original);
    ledger.record({ ...original, cacheRead: 150 });
    const result = run("inspect", "--stats-dir", dir, "--session", "s1");
    assert.equal(result.status, 0, result.stderr);
    const report = JSON.parse(result.stdout);
    assert.equal(report.conflicts.length, 1);
    assert.equal(report.conflicts[0].observed.cacheRead, 150);
    assert.equal(ledger.totals("s1").cacheRead, 100);
  } finally { ledger.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("inspection exposes a deferred compaction without prompt content", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-inspect-deferred-"));
  try {
    const ledger = new UsageLedger(dir);
    ledger.rememberDeferredCompaction("ses_deferred", "compact-12", 12, "/workspace/private");
    ledger.close();
    const result = run("inspect", "--stats-dir", dir);
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(JSON.parse(result.stdout).deferredCompactions, [{ sessionID: "ses_deferred", eventID: "compact-12", sequence: 12 }]);
    assert.ok(!result.stdout.includes("/workspace/private"));
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("inspection preserves both conflicting legacy baseline candidates", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-inspect-baseline-conflict-"));
  try {
    const ledger = new UsageLedger(dir);
    const saved = { sessionID: "legacy", updatedAt: 200, missInput: 10, output: 0, reasoning: 0, cacheRead: 100, cacheWrite: 0, cost: 0, turns: 1, history: [] };
    ledger.withSnapshot("legacy", () => ledger.updateMetadata("legacy", JSON.stringify(saved)));
    ledger.recordDetailed({ ...usage("legacy", "new", 1), requestAt: 201 }, { cutoff: 100, input: 20, output: 0, reasoning: 0, cacheRead: 200, cacheWrite: 0, cost: 0, turns: 2 });
    ledger.close();
    const result = run("inspect", "--stats-dir", dir);
    assert.equal(result.status, 0, result.stderr);
    const [conflict] = JSON.parse(result.stdout).baselineConflicts;
    assert.equal(conflict.supplied.cacheRead, 200);
    assert.equal(conflict.persisted.cacheRead, 100);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("explicit baseline evidence resolves a conflict atomically and supports safe retries", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-resolve-baseline-"));
  try {
    const ledger = new UsageLedger(dir);
    const saved = { sessionID: "legacy", updatedAt: 200, missInput: 10, output: 0, reasoning: 0, cacheRead: 100, cacheWrite: 0, cost: 0, turns: 1, history: [] };
    ledger.withSnapshot("legacy", () => ledger.updateMetadata("legacy", JSON.stringify(saved)));
    ledger.recordDetailed({ ...usage("legacy", "new", 1), requestAt: 201 }, { cutoff: 100, input: 20, output: 0, reasoning: 0, cacheRead: 200, cacheWrite: 0, cost: 0, turns: 2 });
    ledger.record(usage("other", "other", 300), baseline);
    const file = join(dir, "baseline-evidence.json");
    const document = { version: 1, sessionID: "legacy", baseline: { cutoff: 200, input: 15, output: 0, reasoning: 0, cacheRead: 150, cacheWrite: 0, cost: 0, turns: 1 }, evidence: "independent export 42" };
    writeFileSync(file, JSON.stringify({ ...document, baseline: { ...document.baseline, cutoff: 201 } }));
    assert.notEqual(run("resolve-baseline", "--stats-dir", dir, "--file", file).status, 0);
    assert.equal(ledger.totals("legacy").cacheRead, 201);
    writeFileSync(file, JSON.stringify(document));
    const result = run("resolve-baseline", "--stats-dir", dir, "--file", file);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(ledger.totals("legacy").cacheRead, 151);
    ledger.withSnapshot("legacy", (_totals, unresolved) => assert.equal(unresolved, 0));
    assert.equal(ledger.totals("other").cacheRead, 200);
    assert.equal(JSON.parse(run("resolve-baseline", "--stats-dir", dir, "--file", file).stdout).alreadyApplied, true);
    writeFileSync(file, JSON.stringify({ ...document, evidence: "different evidence" }));
    assert.notEqual(run("resolve-baseline", "--stats-dir", dir, "--file", file).status, 0);
    const audit = JSON.parse(run("inspect", "--stats-dir", dir).stdout);
    assert.equal(audit.baselineConflicts.length, 0);
    assert.equal(audit.baselineResolutions[0].evidence, document.evidence);
    assert.equal(audit.baselineResolutions[0].supplied.cacheRead, 200);
    assert.equal(audit.baselineResolutions[0].persisted.cacheRead, 100);
    ledger.close();
    const reopened = new UsageLedger(dir);
    try { assert.equal(reopened.totals("legacy").cacheRead, 151); }
    finally { reopened.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("baseline resolution refreshes real session reports and leaves conflicts visible until confirmed", async () => {
  const ctx = tempContext();
  try {
    const session = ctx.registry.observe("legacy");
    const stats = ctx.registry.activate(session, { providerID: "deepseek", modelID: "deepseek-flash" });
    Object.assign(stats, { turns: 1, missInput: 10, cacheRead: 100 });
    ctx.store.put(stats); ctx.store.flush("legacy");
    const saved = JSON.parse((await import("node:fs")).readFileSync(join(ctx.dir, "sessions", "legacy.json"), "utf8"));
    const ledger = new UsageLedger(ctx.dir);
    const input = { ...usage("legacy", "new", 1), requestAt: saved.updatedAt + 1 };
    ledger.recordDetailed(input, { cutoff: saved.updatedAt - 1, input: 20, output: 0, reasoning: 0, cacheRead: 200, cacheWrite: 0, cost: 0, turns: 2 });
    ledger.close();
    ctx.store.flush("legacy");
    const before = (await import("node:fs")).readFileSync(join(ctx.dir, "summary.txt"), "utf8");
    assert.match(before, /legacy item\(s\) await reconciliation/);
    const file = join(ctx.dir, "verified.json");
    writeFileSync(file, JSON.stringify({ version: 1, sessionID: "legacy", evidence: "verified export",
      baseline: { cutoff: saved.updatedAt, input: 10, output: 0, reasoning: 0, cacheRead: 100, cacheWrite: 0, cost: 0, turns: 1 } }));
    const result = run("resolve-baseline", "--stats-dir", ctx.dir, "--file", file);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).reportsRefreshed, true);
    const after = (await import("node:fs")).readFileSync(join(ctx.dir, "summary.txt"), "utf8");
    assert.doesNotMatch(after, /legacy item\(s\) await reconciliation/);
    const updated = JSON.parse((await import("node:fs")).readFileSync(join(ctx.dir, "sessions", "legacy.json"), "utf8"));
    assert.equal(updated.cacheRead, 101);
    assert.equal(updated.accountingUnresolved, 0);
  } finally { ctx.cleanup(); }
});

test("concurrent identical baseline resolutions commit once", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-baseline-race-"));
  const ledger = new UsageLedger(dir);
  try {
    const saved = { sessionID: "s", updatedAt: 200, missInput: 10, output: 0, reasoning: 0, cacheRead: 100, cacheWrite: 0, cost: 0, turns: 1, history: [] };
    ledger.withSnapshot("s", () => ledger.updateMetadata("s", JSON.stringify(saved)));
    ledger.recordDetailed({ ...usage("s", "new", 1), requestAt: 201 }, { cutoff: 100, input: 20, output: 0, reasoning: 0, cacheRead: 200, cacheWrite: 0, cost: 0, turns: 2 });
    const file = join(dir, "baseline.json");
    writeFileSync(file, JSON.stringify({ version: 1, sessionID: "s", evidence: "archive 42", baseline: { cutoff: 200, input: 10, output: 0, reasoning: 0, cacheRead: 100, cacheWrite: 0, cost: 0, turns: 1 } }));
    const apply = () => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [command, "resolve-baseline", "--stats-dir", dir, "--file", file], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "", err = "";
      child.stdout.on("data", (chunk) => { out += chunk; }); child.stderr.on("data", (chunk) => { err += chunk; });
      child.on("error", reject); child.on("exit", (code) => code === 0 ? resolve(JSON.parse(out)) : reject(new Error(err)));
    });
    const results = await Promise.all([apply(), apply()]);
    assert.deepEqual(results.map((item) => item.alreadyApplied).sort(), [false, true]);
    assert.equal(ledger.totals("s").cacheRead, 101);
  } finally { ledger.close(); rmSync(dir, { recursive: true, force: true }); }
});

test("baseline turn correction preserves incompatible JSON-only history for both timestamp orders", async () => {
  for (const legacyAt of [1, Date.now() + 100000]) {
    const ctx = tempContext();
    try {
      const session = ctx.registry.observe("legacy");
      const stats = ctx.registry.activate(session, { providerID: "deepseek", modelID: "deepseek-flash" });
      Object.assign(stats, { turns: 2, missInput: 10, cacheRead: 100, history: [{ turn: 2, at: legacyAt, cacheRead: 40, missInput: 10, output: 0, cost: 0, hitRate: 0.8 }] });
      ctx.store.put(stats); ctx.store.flush("legacy");
      const fs = await import("node:fs");
      const saved = JSON.parse(fs.readFileSync(join(ctx.dir, "sessions", "legacy.json"), "utf8"));
      const ledger = new UsageLedger(ctx.dir);
      ledger.recordDetailed({ ...usage("legacy", "new", 1), requestAt: saved.updatedAt + 1 },
        { cutoff: saved.updatedAt - 1, input: 20, output: 0, reasoning: 0, cacheRead: 200, cacheWrite: 0, cost: 0, turns: 2 });
      ledger.close(); ctx.store.flush("legacy");
      const file = join(ctx.dir, "verified.json");
      writeFileSync(file, JSON.stringify({ version: 1, sessionID: "legacy", evidence: "independent baseline",
        baseline: { cutoff: saved.updatedAt, input: 10, output: 0, reasoning: 0, cacheRead: 100, cacheWrite: 0, cost: 0, turns: 1 } }));
      const result = run("resolve-baseline", "--stats-dir", ctx.dir, "--file", file);
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /historical.*evidence/i);
      const verify = new UsageLedger(ctx.dir);
      try {
        verify.withSnapshot("legacy", (_totals, unresolved) => assert.equal(unresolved, 1));
        assert.equal(verify.completedHistory("legacy")[0].turn, 3);
      } finally { verify.close(); }
      const after = JSON.parse(fs.readFileSync(join(ctx.dir, "sessions", "legacy.json"), "utf8"));
      assert.ok(after.history.some((point) => point.turn === 2 && !point.messageID));
    } finally { ctx.cleanup(); }
  }
});

test("baseline turn correction keeps compatible JSON history and shifted ledger points", async () => {
  const ctx = tempContext();
  try {
    const fs = await import("node:fs");
    const session = ctx.registry.observe("legacy");
    const stats = ctx.registry.activate(session, { providerID: "deepseek", modelID: "deepseek-flash" });
    Object.assign(stats, { turns: 2, missInput: 10, cacheRead: 100, history: [{ turn: 1, at: 1, cacheRead: 40, missInput: 10, output: 0, cost: 0, hitRate: 0.8 }] });
    ctx.store.put(stats); ctx.store.flush("legacy");
    const saved = JSON.parse(fs.readFileSync(join(ctx.dir, "sessions", "legacy.json"), "utf8"));
    const ledger = new UsageLedger(ctx.dir);
    ledger.recordDetailed({ ...usage("legacy", "new", 1), requestAt: saved.updatedAt + 1 },
      { cutoff: saved.updatedAt - 1, input: 20, output: 0, reasoning: 0, cacheRead: 200, cacheWrite: 0, cost: 0, turns: 2 });
    ledger.close(); ctx.store.flush("legacy");
    const file = join(ctx.dir, "verified.json");
    writeFileSync(file, JSON.stringify({ version: 1, sessionID: "legacy", evidence: "independent baseline",
      baseline: { cutoff: saved.updatedAt, input: 10, output: 0, reasoning: 0, cacheRead: 100, cacheWrite: 0, cost: 0, turns: 1 } }));
    const result = run("resolve-baseline", "--stats-dir", ctx.dir, "--file", file);
    assert.equal(result.status, 0, result.stderr);
    const after = JSON.parse(fs.readFileSync(join(ctx.dir, "sessions", "legacy.json"), "utf8"));
    assert.deepEqual(after.history.map((point) => [point.turn, point.messageID ?? null]), [[1, null], [2, "new"]]);
    assert.equal(after.turns, 2);
  } finally { ctx.cleanup(); }
});

test("baseline correction checks live JSON history when SQLite metadata is older", async () => {
  const ctx = tempContext();
  try {
    const fs = await import("node:fs");
    const session = ctx.registry.observe("legacy");
    const stats = ctx.registry.activate(session, { providerID: "deepseek", modelID: "deepseek-flash" });
    Object.assign(stats, { turns: 2, missInput: 10, cacheRead: 100, history: [] });
    ctx.store.put(stats); ctx.store.flush("legacy");
    const path = join(ctx.dir, "sessions", "legacy.json");
    const saved = JSON.parse(fs.readFileSync(path, "utf8"));
    const ledger = new UsageLedger(ctx.dir);
    ledger.recordDetailed({ ...usage("legacy", "new", 1), requestAt: saved.updatedAt + 1 },
      { cutoff: saved.updatedAt - 1, input: 20, output: 0, reasoning: 0, cacheRead: 200, cacheWrite: 0, cost: 0, turns: 2 });
    ledger.close(); ctx.store.flush("legacy");
    const disk = JSON.parse(fs.readFileSync(path, "utf8"));
    disk.history.push({ turn: 2, at: Date.now() + 1000, cacheRead: 40, missInput: 10, output: 0, cost: 0, hitRate: 0.8 });
    fs.writeFileSync(path, JSON.stringify(disk));
    const file = join(ctx.dir, "verified.json");
    writeFileSync(file, JSON.stringify({ version: 1, sessionID: "legacy", evidence: "independent baseline",
      baseline: { cutoff: saved.updatedAt, input: 10, output: 0, reasoning: 0, cacheRead: 100, cacheWrite: 0, cost: 0, turns: 1 } }));
    const result = run("resolve-baseline", "--stats-dir", ctx.dir, "--file", file);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /historical.*evidence/i);
    const preserved = JSON.parse(fs.readFileSync(path, "utf8"));
    assert.ok(preserved.history.some((point) => point.turn === 2 && !point.messageID));
    const document = JSON.parse(fs.readFileSync(file, "utf8"));
    document.history = { evidence: "verified historical export", points: [{ turn: 1, at: 1, cacheRead: 40, missInput: 10, output: 0, cost: 0, hitRate: 0.8 }] };
    fs.writeFileSync(file, JSON.stringify(document));
    const applied = run("resolve-baseline", "--stats-dir", ctx.dir, "--file", file);
    assert.equal(applied.status, 0, applied.stderr);
    const audit = JSON.parse(run("inspect", "--stats-dir", ctx.dir).stdout).baselineResolutions[0];
    assert.ok(audit.originalHistory.find((source) => source.source === "session").points.some((point) => point.turn === 2));
    assert.ok(!audit.originalHistory.find((source) => source.source === "ledger").points.some((point) => point.turn === 2 && point.at === disk.history.at(-1).at));
  } finally { ctx.cleanup(); }
});

test("explicit historical evidence resolves a conflicting turn correction and archives original history", async () => {
  const ctx = tempContext();
  try {
    const fs = await import("node:fs");
    const session = ctx.registry.observe("legacy");
    const stats = ctx.registry.activate(session, { providerID: "deepseek", modelID: "deepseek-flash" });
    const original = { turn: 2, at: 100, cacheRead: 40, missInput: 10, output: 0, cost: 0, hitRate: 0.8 };
    Object.assign(stats, { turns: 2, missInput: 10, cacheRead: 100, history: [original] });
    ctx.store.put(stats); ctx.store.flush("legacy");
    const saved = JSON.parse(fs.readFileSync(join(ctx.dir, "sessions", "legacy.json"), "utf8"));
    const ledger = new UsageLedger(ctx.dir);
    ledger.recordDetailed({ ...usage("legacy", "new", 1), requestAt: saved.updatedAt + 1 },
      { cutoff: saved.updatedAt - 1, input: 20, output: 0, reasoning: 0, cacheRead: 200, cacheWrite: 0, cost: 0, turns: 2 });
    ledger.close(); ctx.store.flush("legacy");
    const replacement = { turn: 1, at: 50, cacheRead: 40, missInput: 10, output: 0, cost: 0, hitRate: 0.8 };
    const file = join(ctx.dir, "verified.json");
    const doc = { version: 1, sessionID: "legacy", evidence: "independent baseline", history: { evidence: "independent turn export", points: [replacement] },
      baseline: { cutoff: saved.updatedAt, input: 10, output: 0, reasoning: 0, cacheRead: 100, cacheWrite: 0, cost: 0, turns: 1 } };
    writeFileSync(file, JSON.stringify(doc));
    const result = run("resolve-baseline", "--stats-dir", ctx.dir, "--file", file);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).reportsRefreshed, true);
    const after = JSON.parse(fs.readFileSync(join(ctx.dir, "sessions", "legacy.json"), "utf8"));
    assert.deepEqual(after.history.map((point) => [point.turn, point.messageID ?? null]), [[1, null], [2, "new"]]);
    const audit = JSON.parse(run("inspect", "--stats-dir", ctx.dir).stdout);
    assert.equal(audit.lateHistory.length, 0);
    assert.equal(audit.baselineResolutions[0].historyEvidence, "independent turn export");
    assert.ok(audit.baselineResolutions[0].originalHistory.some((snapshot) => snapshot.points.some((point) => point.turn === 2)));
    assert.equal(JSON.parse(run("resolve-baseline", "--stats-dir", ctx.dir, "--file", file).stdout).alreadyApplied, true);
    writeFileSync(file, JSON.stringify({ ...doc, history: { ...doc.history, evidence: "different" } }));
    assert.notEqual(run("resolve-baseline", "--stats-dir", ctx.dir, "--file", file).status, 0);
  } finally { ctx.cleanup(); }
});

test("invalid historical evidence rolls back baseline resolution and preserves the conflict", async () => {
  const ctx = tempContext();
  try {
    const session = ctx.registry.observe("legacy");
    const stats = ctx.registry.activate(session, { providerID: "deepseek", modelID: "deepseek-flash" });
    Object.assign(stats, { turns: 2, missInput: 10, cacheRead: 100, history: [{ turn: 2, at: 100, cacheRead: 40, missInput: 10, output: 0, cost: 0, hitRate: 0.8 }] });
    ctx.store.put(stats); ctx.store.flush("legacy");
    const saved = JSON.parse((await import("node:fs")).readFileSync(join(ctx.dir, "sessions", "legacy.json"), "utf8"));
    const ledger = new UsageLedger(ctx.dir);
    ledger.recordDetailed({ ...usage("legacy", "new", 1), requestAt: saved.updatedAt + 1 },
      { cutoff: saved.updatedAt - 1, input: 20, output: 0, reasoning: 0, cacheRead: 200, cacheWrite: 0, cost: 0, turns: 2 });
    const file = join(ctx.dir, "invalid.json");
    writeFileSync(file, JSON.stringify({ version: 1, sessionID: "legacy", evidence: "baseline export", history: { evidence: "turn export", points: [{ turn: 2, at: 1, cacheRead: 1, missInput: 1, output: 0, cost: 0, hitRate: 0.5 }] },
      baseline: { cutoff: saved.updatedAt, input: 10, output: 0, reasoning: 0, cacheRead: 100, cacheWrite: 0, cost: 0, turns: 1 } }));
    assert.notEqual(run("resolve-baseline", "--stats-dir", ctx.dir, "--file", file).status, 0);
    const invalid = JSON.parse((await import("node:fs")).readFileSync(file, "utf8"));
    invalid.history.points = [{ turn: 1, at: 1, cacheRead: 101, missInput: 1, output: 0, cost: 0, hitRate: 0.5 }];
    writeFileSync(file, JSON.stringify(invalid));
    assert.notEqual(run("resolve-baseline", "--stats-dir", ctx.dir, "--file", file).status, 0);
    ledger.withSnapshot("legacy", (_totals, unresolved) => assert.equal(unresolved, 1));
    assert.equal(ledger.totals("legacy").turns, 3);
    assert.equal(JSON.parse(run("inspect", "--stats-dir", ctx.dir).stdout).baselineResolutions.length, 0);
    ledger.close();
  } finally { ctx.cleanup(); }
});

test("an active store's unflushed legacy point is preserved after another store resolves history", async () => {
  const ctx = tempContext();
  const other = tempContext("other", ctx.dir);
  try {
    const fs = await import("node:fs");
    const session = ctx.registry.observe("legacy");
    const stats = ctx.registry.activate(session, { providerID: "deepseek", modelID: "deepseek-flash" });
    Object.assign(stats, { turns: 2, missInput: 10, cacheRead: 100, history: [] });
    ctx.store.put(stats); ctx.store.flush("legacy");
    const stale = other.store.read("legacy");
    stale.history.push({ turn: 2, at: 123, cacheRead: 50, missInput: 10, output: 0, cost: 0, hitRate: 0.83 });
    other.store.put(stale);
    other.registry.activate(other.registry.observe("control"), { providerID: "deepseek", modelID: "deepseek-flash" });
    other.store.flush("control");
    const saved = JSON.parse(fs.readFileSync(join(ctx.dir, "sessions", "legacy.json"), "utf8"));
    const ledger = new UsageLedger(ctx.dir);
    ledger.recordDetailed({ ...usage("legacy", "new", 1), requestAt: saved.updatedAt + 1 },
      { cutoff: saved.updatedAt - 1, input: 20, output: 0, reasoning: 0, cacheRead: 200, cacheWrite: 0, cost: 0, turns: 2 });
    ledger.record({ ...usage("other", "other", 333), requestAt: saved.updatedAt + 1 });
    ledger.close(); ctx.store.flush("legacy");
    const file = join(ctx.dir, "verified.json");
    writeFileSync(file, JSON.stringify({ version: 1, sessionID: "legacy", evidence: "baseline source", history: { evidence: "turn source", points: [] },
      baseline: { cutoff: saved.updatedAt, input: 10, output: 0, reasoning: 0, cacheRead: 100, cacheWrite: 0, cost: 0, turns: 1 } }));
    const result = run("resolve-baseline", "--stats-dir", ctx.dir, "--file", file);
    assert.equal(result.status, 0, result.stderr);
    // Force report publication to fail after the ledger has captured the point.
    const aggregatePath = join(ctx.dir, "aggregate.json");
    const aggregateBackup = join(ctx.dir, "aggregate-backup.json");
    fs.renameSync(aggregatePath, aggregateBackup);
    fs.mkdirSync(aggregatePath);
    other.store.writeDerived();
    fs.rmdirSync(aggregatePath);
    fs.renameSync(aggregateBackup, aggregatePath);
    assert.equal(JSON.parse(run("inspect", "--stats-dir", ctx.dir).stdout).lateHistory.length, 0);
    assert.ok(other.store.read("legacy").history.some((point) => point.at === 123));
    // Force session publication to fail without allowing a derived report to
    // capture the point before the transaction rollback is checked.
    const sessionPath = join(ctx.dir, "sessions", "legacy.json");
    const sessionBackup = join(ctx.dir, "sessions", "legacy-backup");
    fs.renameSync(sessionPath, sessionBackup);
    fs.mkdirSync(sessionPath);
    const writeDerived = other.store.writeDerived;
    other.store.writeDerived = () => {};
    assert.equal(other.store.flush("legacy"), false);
    other.store.writeDerived = writeDerived;
    fs.rmdirSync(sessionPath);
    fs.renameSync(sessionBackup, sessionPath);
    assert.equal(JSON.parse(run("inspect", "--stats-dir", ctx.dir).stdout).lateHistory.length, 0);
    assert.ok(other.store.read("legacy").history.some((point) => point.at === 123));
    other.store.writeDerived();
    const beforeFlush = JSON.parse(run("inspect", "--stats-dir", ctx.dir).stdout);
    assert.ok(beforeFlush.lateHistory.some((item) => item.sessionID === "legacy" && item.point.at === 123));
    const aggregate = JSON.parse(fs.readFileSync(join(ctx.dir, "aggregate.json"), "utf8"));
    assert.ok(aggregate.find((item) => item.sessionID === "legacy").accountingUnresolved > 0);
    other.store.flush("legacy");
    const audit = JSON.parse(run("inspect", "--stats-dir", ctx.dir).stdout);
    assert.ok(audit.lateHistory.some((item) => item.sessionID === "legacy" && item.point.at === 123));
    other.store.flush("legacy");
    assert.equal(JSON.parse(run("inspect", "--stats-dir", ctx.dir).stdout).lateHistory.length, 1);
    const after = JSON.parse(fs.readFileSync(join(ctx.dir, "sessions", "legacy.json"), "utf8"));
    assert.ok(after.accountingUnresolved > 0);
    other.store.close();
    const reopened = new UsageLedger(ctx.dir);
    try {
      reopened.withSnapshot("legacy", (_totals, unresolved) => assert.ok(unresolved > 0));
      assert.equal(reopened.pruneSession("legacy", Date.now() + 1000000, () => { throw new Error("unresolved history was pruned"); }), false);
    } finally { reopened.close(); }
    const evidenceFile = join(ctx.dir, "late-history-evidence.json");
    writeFileSync(evidenceFile, JSON.stringify({ version: 1, sessionID: "legacy", history: { evidence: "verified revised history", points: [{ turn: 1, at: 123, cacheRead: 50, missInput: 10, output: 0, cost: 0, hitRate: 0.83 }] } }));
    const applyHistory = () => new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [command, "resolve-history", "--stats-dir", ctx.dir, "--file", evidenceFile], { stdio: ["ignore", "pipe", "pipe"] });
      let out = "", err = "";
      child.stdout.on("data", (chunk) => { out += chunk; }); child.stderr.on("data", (chunk) => { err += chunk; });
      child.on("error", reject); child.on("exit", (code) => code === 0 ? resolve(JSON.parse(out)) : reject(new Error(err)));
    });
    const applied = await Promise.all([applyHistory(), applyHistory()]);
    assert.deepEqual(applied.map((item) => item.alreadyApplied).sort(), [false, true]);
    const final = JSON.parse(run("inspect", "--stats-dir", ctx.dir).stdout);
    assert.equal(final.lateHistory.length, 0);
    assert.ok(final.historyRevisions[0].lateHistory.some((point) => point.at === 123));
    assert.equal(final.baselineResolutions[0].historyEvidence, "turn source");
    assert.equal(final.historyRevisions[0].evidence, "verified revised history");
    const staleWriter = tempContext("stale-writer", ctx.dir);
    try { staleWriter.store.put(stale); staleWriter.store.flush("legacy"); }
    finally { staleWriter.cleanup(); }
    assert.equal(JSON.parse(run("inspect", "--stats-dir", ctx.dir).stdout).lateHistory.length, 0);
    assert.equal(JSON.parse(run("resolve-history", "--stats-dir", ctx.dir, "--file", evidenceFile).stdout).alreadyApplied, true);
    assert.equal(JSON.parse(run("resolve-baseline", "--stats-dir", ctx.dir, "--file", file).stdout).alreadyApplied, true);
    writeFileSync(evidenceFile, JSON.stringify({ version: 1, sessionID: "legacy", history: { evidence: "different source", points: [] } }));
    assert.notEqual(run("resolve-history", "--stats-dir", ctx.dir, "--file", evidenceFile).status, 0);
    stale.history.push({ turn: 1, at: 124, cacheRead: 40, missInput: 10, output: 0, cost: 0, hitRate: 0.8 });
    const lateWriter = tempContext("late-writer", ctx.dir);
    try { lateWriter.store.put(stale); lateWriter.store.flush("legacy"); } finally { lateWriter.cleanup(); }
    writeFileSync(evidenceFile, JSON.stringify({ version: 1, sessionID: "legacy", history: { evidence: "verified revised history", points: [{ turn: 1, at: 123, cacheRead: 50, missInput: 10, output: 0, cost: 0, hitRate: 0.83 }] } }));
    assert.equal(JSON.parse(run("resolve-history", "--stats-dir", ctx.dir, "--file", evidenceFile).stdout).alreadyApplied, true);
    assert.equal(JSON.parse(run("inspect", "--stats-dir", ctx.dir).stdout).lateHistory.length, 1);
    writeFileSync(evidenceFile, JSON.stringify({ version: 1, sessionID: "legacy", history: { evidence: "second independent export", points: [{ turn: 1, at: 124, cacheRead: 40, missInput: 10, output: 0, cost: 0, hitRate: 0.8 }] } }));
    assert.equal(run("resolve-history", "--stats-dir", ctx.dir, "--file", evidenceFile).status, 0);
    const secondAudit = JSON.parse(run("inspect", "--stats-dir", ctx.dir).stdout);
    assert.equal(secondAudit.lateHistory.length, 0);
    assert.equal(secondAudit.historyRevisions.length, 2);
    const finalLedger = new UsageLedger(ctx.dir);
    try { assert.equal(finalLedger.totals("other").cacheRead, 333); }
    finally { finalLedger.close(); }
  } finally { other.cleanup(); ctx.cleanup(); }
});

test("derived reports preserve a high-timestamp unflushed legacy point before merging", async () => {
  const ctx = tempContext();
  const other = tempContext("other", ctx.dir);
  try {
    const fs = await import("node:fs");
    const session = ctx.registry.observe("legacy");
    const stats = ctx.registry.activate(session, { providerID: "deepseek", modelID: "deepseek-flash" });
    Object.assign(stats, { turns: 2, missInput: 10, cacheRead: 100, history: [] });
    ctx.store.put(stats); ctx.store.flush("legacy");
    const stale = other.store.read("legacy");
    const laterAt = Date.now() + 100000;
    stale.history.push({ turn: 2, at: laterAt, cacheRead: 50, missInput: 10, output: 0, cost: 0, hitRate: 0.83 });
    other.store.put(stale);
    other.registry.activate(other.registry.observe("control"), { providerID: "deepseek", modelID: "deepseek-flash" });
    other.store.flush("control");
    const saved = JSON.parse(fs.readFileSync(join(ctx.dir, "sessions", "legacy.json"), "utf8"));
    const ledger = new UsageLedger(ctx.dir);
    ledger.recordDetailed({ ...usage("legacy", "new", 1), requestAt: saved.updatedAt + 1 },
      { cutoff: saved.updatedAt - 1, input: 20, output: 0, reasoning: 0, cacheRead: 200, cacheWrite: 0, cost: 0, turns: 2 });
    ledger.close(); ctx.store.flush("legacy");
    const file = join(ctx.dir, "verified.json");
    writeFileSync(file, JSON.stringify({ version: 1, sessionID: "legacy", evidence: "baseline source", history: { evidence: "turn source", points: [] },
      baseline: { cutoff: saved.updatedAt, input: 10, output: 0, reasoning: 0, cacheRead: 100, cacheWrite: 0, cost: 0, turns: 1 } }));
    const result = run("resolve-baseline", "--stats-dir", ctx.dir, "--file", file);
    assert.equal(result.status, 0, result.stderr);
    other.store.writeDerived();
    const audit = JSON.parse(run("inspect", "--stats-dir", ctx.dir).stdout);
    assert.ok(audit.lateHistory.some((item) => item.sessionID === "legacy" && item.point.at === laterAt));
    const aggregate = JSON.parse(fs.readFileSync(join(ctx.dir, "aggregate.json"), "utf8"));
    assert.ok(aggregate.find((item) => item.sessionID === "legacy").accountingUnresolved > 0);
  } finally { other.cleanup(); ctx.cleanup(); }
});

test("explicit V2 sequence evidence is atomic and replayable", async (t) => {
  const { UsageLedger } = await import("../dist/src/usage-ledger.js");
  const root = mkdtempSync(join(tmpdir(), "cachesnipe-order-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const ledger = new UsageLedger(root);
  try {
    const usageJSON = JSON.stringify({ tokens: { input: 10, cache: { read: 90 } }, cost: 0 });
    ledger.rememberStepEnd({ sessionID: "ses_order", messageID: "m", eventID: "step", sequence: -1, created: 20, usageJSON });
    ledger.rememberDeferredCompaction("ses_order", "compact", -1, "");
    assert.throws(() => ledger.importV2Order("ses_order", [{ eventID: "step", sequence: 2 }], "host trace"), /cover all/);
    assert.equal(ledger.unmatchedStepEnds("ses_order")[0].sequence, -1);
    ledger.recordStepStart({ sessionID: "ses_order", messageID: "m", eventID: "start", sequence: 9, started: 10, providerID: "deepseek", modelID: "deepseek-flash", directory: root });
    assert.throws(() => ledger.importV2Order("ses_order", [{ eventID: "compact", sequence: 9 }, { eventID: "step", sequence: 2 }], "host trace"), /Conflicting/);
    const entries = [{ eventID: "compact", sequence: 1 }, { eventID: "step", sequence: 2 }];
    assert.equal(ledger.importV2Order("ses_order", entries, "host trace"), 2);
    assert.equal(ledger.importV2Order("ses_order", entries, "host trace"), 0);
    assert.throws(() => ledger.importV2Order("ses_order", entries, "different"), /Conflicting/);
    assert.equal(ledger.unmatchedStepEnds("ses_order")[0].sequence, 2);
    assert.equal(ledger.deferredCompactions("ses_order")[0].sequence, 1);
  } finally { ledger.close(); }
});
