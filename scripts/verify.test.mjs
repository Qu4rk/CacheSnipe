import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { verifyDatabase } from "./verify.mjs";

const digest = (path) => createHash("sha256").update(readFileSync(path)).digest("hex");
const tokens = (read, input) => ({ input, output: 10, reasoning: 0, cache: { read, write: 0 } });

for (const layout of ["v1", "v2", "hybrid"]) {
  test(`read-only cache verification of ${layout} SQLite layout`, (t) => {
    const root = mkdtempSync(join(tmpdir(), "cachesnipe-verify-"));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const path = join(root, "opencode.db");
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE session (id TEXT, directory TEXT, time_updated INTEGER); INSERT INTO session VALUES ('ses_fixture', '/work', 70)");
    const history = [
      ["m1", 10, "deepseek-flash", tokens(100, 200)],
      ["m2", 20, "deepseek-flash", tokens(900, 100)],
      ["m3", 40, "deepseek-flash", tokens(0, 150)],
      ["m4", 50, "deepseek-v4-pro", tokens(200, 200)],
      ["m5", 60, "deepseek-v4-pro", tokens(100, 150)],
    ];
    if (layout !== "v2") {
      db.exec("CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT); CREATE TABLE part (session_id TEXT, time_created INTEGER, data TEXT)");
      const insert = db.prepare("INSERT INTO message VALUES (?, 'ses_fixture', ?, ?)");
      for (const [id, time, modelID, usage] of history) {
        insert.run(id, time, JSON.stringify({ role: "assistant", providerID: "deepseek", modelID, tokens: usage, time: { completed: time } }));
      }
      db.prepare("INSERT INTO part VALUES ('ses_fixture', 30, ?)").run('{"type":"compaction"}');
    }
    if (layout !== "v1") {
      db.exec("CREATE TABLE session_message (id TEXT, session_id TEXT, seq INTEGER, time_created INTEGER, type TEXT, data TEXT)");
      const insert = db.prepare("INSERT INTO session_message VALUES (?, 'ses_fixture', ?, ?, ?, ?)");
      for (const [id, time, model, usage] of history) {
        insert.run(id, time, time, "assistant", JSON.stringify({ model: { providerID: "deepseek", id: model }, tokens: usage, finish: "stop" }));
      }
      insert.run("compact", 30, 30, "compaction", '{"status":"completed"}');
      insert.run("pending", 70, 70, "assistant", JSON.stringify({ tokens: tokens(70_000, 0) }));
    }
    db.close();
    const initial = digest(path);
    const report = verifyDatabase({ path, statsDir: root, directory: "/work", rejectColdResets: true });
    assert.equal(report.totals.cacheRead, 1300);
    assert.equal(report.totals.turns, 5);
    assert.equal(report.segments, 3);
    assert.deepEqual(report.turns[2].boundary, ["compaction"]);
    assert.deepEqual(report.turns[3].boundary, ["model-switched"]);
    assert.equal(report.drops, 100);
    assert.deepEqual(report.failures, []);
    assert.equal(report.comparison, "missing");
    assert.equal(digest(path), initial);

    mkdirSync(join(root, "sessions"));
    const record = join(root, "sessions", "ses_fixture.json");
    writeFileSync(record, JSON.stringify({ ...report.totals, coverage: { input: "complete", cacheRead: "complete", cacheWrite: "complete" }, turns: 1 }));
    assert.equal(verifyDatabase({ path, statsDir: root }).comparison, "partial");
    writeFileSync(record, JSON.stringify({ ...report.totals, coverage: { input: "complete", cacheRead: "complete", cacheWrite: "complete" }, cacheRead: 300 }));
    assert.equal(verifyDatabase({ path, statsDir: root }).comparison, "mismatch");
    writeFileSync(record, JSON.stringify({ ...report.totals, coverage: { input: "complete", cacheRead: "complete", cacheWrite: "complete" }, cacheRead: "invalid" }));
    const invalid = verifyDatabase({ path, statsDir: root, requireMatch: true });
    assert.equal(invalid.comparison, "unreadable");
    assert.equal(invalid.failures.length, 1);
    writeFileSync(record, JSON.stringify({ ...report.totals, coverage: { input: "complete", cacheRead: "complete", cacheWrite: "complete" } }));
    const threshold = verifyDatabase({ path, statsDir: root, minHit: 0.99, requireMatch: true });
    assert.equal(threshold.comparison, "matched");
    assert.equal(threshold.failures.length, 1);
  });
}

test("V2 uses sequence ordering for tied timestamps and ignores failed compaction", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-verify-order-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "opencode.db");
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE session_message (id TEXT, session_id TEXT, seq INTEGER, time_created INTEGER, type TEXT, data TEXT)");
  const insert = db.prepare("INSERT INTO session_message VALUES (?, 'ses_order', ?, ?, ?, ?)");
  const model = { id: "deepseek-flash", providerID: "deepseek" };
  for (const [seq, time, read] of [[1, 100, 100], [2, 101, 200], [4, 102, 0], [5, 103, 500], [7, 105, 0]]) {
    insert.run("message" + seq, seq, time, "assistant", JSON.stringify({ model, tokens: tokens(read, 200), finish: "stop" }));
  }
  insert.run("compaction3", 3, 101, "compaction", '{"status":"completed"}');
  insert.run("compaction6", 6, 104, "compaction", '{"status":"failed"}');
  db.close();
  const report = verifyDatabase({ path, statsDir: dir, rejectColdResets: true });
  assert.deepEqual(report.turns[1].boundary, []);
  assert.deepEqual(report.turns[2].boundary, ["compaction"]);
  assert.deepEqual(report.turns[4].boundary, []);
  assert.deepEqual(report.failures, ["Turn 5 has zero cached input after a hit with no recorded segment boundary"]);
});

test("WAL verification includes committed rows and does not touch source sidecars", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-verify-wal-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "opencode #?.db");
  const db = new DatabaseSync(path);
  try {
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT)");
    db.prepare("INSERT INTO message VALUES ('m1','ses_wal',10,?)").run(JSON.stringify({
      role: "assistant", providerID: "deepseek", modelID: "deepseek-flash",
      tokens: tokens(700, 200), time: { completed: 20 },
    }));
    const before = readdirSync(dir).sort().map((name) => [name, digest(join(dir, name))]);
    assert.equal(verifyDatabase({ path, statsDir: dir }).totals.cacheRead, 700);
    assert.deepEqual(readdirSync(dir).sort().map((name) => [name, digest(join(dir, name))]), before);
  } finally {
    db.close();
  }
  assert.equal(verifyDatabase({ path, statsDir: dir }).totals.cacheRead, 700);
  assert.deepEqual(readdirSync(dir), ["opencode #?.db"]);
});

test("usage without cache counters is distinguished from a measured zero hit rate", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-verify-usage-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "opencode.db");
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE session_message (id TEXT, session_id TEXT, seq INTEGER, time_created INTEGER, type TEXT, data TEXT)");
  const insert = db.prepare("INSERT INTO session_message VALUES (?, 'ses_no_cache', ?, ?, 'assistant', ?)");
  for (const seq of [1, 2]) {
    insert.run("message" + seq, seq, seq, JSON.stringify({
      model: { id: "model", providerID: "example" }, tokens: { input: 200, output: 1 }, finish: "stop",
    }));
  }
  db.close();
  const report = verifyDatabase({ path, statsDir: dir, minHit: 0.75 });
  assert.ok(report.turns.every(({ cacheAvailable, hitRate }) => !cacheAvailable && hitRate === null));
  assert.equal(report.warmHit, null);
  assert.deepEqual(report.failures, ["No comparable warm input to evaluate --min-hit"]);
});

test("missing cache writes do not create a numeric disagreement", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-verify-writes-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "opencode.db");
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE session_message (id TEXT, session_id TEXT, seq INTEGER, time_created INTEGER, type TEXT, data TEXT)");
  const insert = db.prepare("INSERT INTO session_message VALUES (?, 'ses_no_write', ?, ?, 'assistant', ?)");
  for (const seq of [1, 2]) {
    insert.run("message" + seq, seq, seq, JSON.stringify({
      model: { id: "model", providerID: "example" }, tokens: { input: 100, cache: { read: 100 } }, finish: "stop",
    }));
  }
  db.close();
  mkdirSync(join(dir, "sessions"));
  writeFileSync(join(dir, "sessions", "ses_no_write.json"), JSON.stringify({
    turns: 2, cacheRead: 200, missInput: 200, cacheWrite: 100,
  }));
  const report = verifyDatabase({ path, statsDir: dir, minHit: 0.5 });
  assert.equal(report.warmHit, 0.5);
  assert.equal(report.comparison, "partial");
  assert.deepEqual(report.failures, []);
});
