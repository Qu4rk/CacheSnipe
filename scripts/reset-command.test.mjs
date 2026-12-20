import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync, existsSync, readdirSync, realpathSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { archiveStore } from "./archive.mjs";
import { acquireStoreLease, withStoreGate } from "../dist/src/store-lease.js";
const run = (...args) => spawnSync(process.execPath, ["scripts/cachesnipe.mjs", "reset", ...args], { encoding: "utf8" });
test("reset archives only offline with no active writers", (t) => {
  const root = mkdtempSync(join(tmpdir(), "cachesnipe-reset-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "stats");
  mkdirSync(join(dir, "sessions"), { recursive: true });
  writeFileSync(join(dir, "sessions", "s.json"), "session data");
  writeFileSync(join(dir, "usage.sqlite"), "ledger data");
  const release = acquireStoreLease(dir);
  assert.notEqual(run("--stats-dir", dir, "--apply", "--offline").status, 0);
  release();
  assert.notEqual(run("--stats-dir", dir, "--apply").status, 0);
  assert.equal(run("--stats-dir", dir).status, 0);
  assert.equal(existsSync(dir), true);
  const result = run("--stats-dir", dir, "--apply", "--offline");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(dir), false);
  const archive = join(root, readdirSync(root).find(name => name.startsWith("stats-archive-")), "store");
  assert.equal(readFileSync(join(archive, "usage.sqlite"), "utf8"), "ledger data");
  assert.equal(readFileSync(join(archive, "sessions", "s.json"), "utf8"), "session data");
  const releaseNew = acquireStoreLease(dir);
  releaseNew();
  assert.equal(existsSync(join(dir, "usage.sqlite")), false);
});

test("reset refuses a separate ledger writer and archives a recoverable WAL", (t) => {
  const root = mkdtempSync(join(tmpdir(), "cachesnipe-reset-wal-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "stats");
  mkdirSync(dir);
  const crash = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { DatabaseSync } from "node:sqlite";
    import { join } from "node:path";
    const db = new DatabaseSync(join(process.argv[1], "usage.sqlite"));
    db.exec("PRAGMA journal_mode=WAL; CREATE TABLE fixture (value TEXT); INSERT INTO fixture VALUES ('preserved')");
    process.kill(process.pid, "SIGKILL");
  `, dir]);
  assert.equal(crash.signal, "SIGKILL");
  assert.equal(existsSync(join(dir, "usage.sqlite-wal")), true);
  const archivedWal = run("--stats-dir", dir, "--apply", "--offline");
  assert.equal(archivedWal.status, 0, archivedWal.stderr);
  const walArchive = join(root, readdirSync(root).find(name => name.startsWith("stats-archive-")), "store");
  assert.equal(existsSync(join(walArchive, "usage.sqlite-wal")), true);
  const walRead = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { DatabaseSync } from "node:sqlite";
    import { join } from "node:path";
    const db = new DatabaseSync(join(process.argv[1], "usage.sqlite"));
    console.log(db.prepare("SELECT value FROM fixture").get().value);
    db.close();
  `, walArchive], { encoding: "utf8" });
  assert.equal(walRead.status, 0, walRead.stderr);
  assert.equal(walRead.stdout.trim(), "preserved");
  mkdirSync(dir);
  const held = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { UsageLedger } from "./dist/src/usage-ledger.js";
    const ledger = new UsageLedger(process.argv[1]);
    const { spawnSync } = await import("node:child_process");
    const r = spawnSync(process.execPath, ["scripts/cachesnipe.mjs", "reset", "--stats-dir", process.argv[1], "--apply", "--offline"]);
    if (r.status === 0) process.exit(2);
    ledger.close();
  `, dir], { encoding: "utf8" });
  assert.equal(held.status, 0, held.stderr);
  const result = run("--stats-dir", dir, "--apply", "--offline");
  assert.equal(result.status, 0, result.stderr);
  const archive = join(root, readdirSync(root).find(name => name.startsWith("stats-archive-")), "store");
  const read = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { DatabaseSync } from "node:sqlite";
    import { join } from "node:path";
    const db = new DatabaseSync(join(process.argv[1], "usage.sqlite"));
    console.log(db.prepare("SELECT value FROM fixture").get().value);
    db.close();
  `, archive], { encoding: "utf8" });
  assert.equal(read.status, 0, read.stderr);
  assert.equal(read.stdout.trim(), "preserved");
});

test("startup waits for archive gate and leases the new directory", (t) => {
  const root = mkdtempSync(join(tmpdir(), "cachesnipe-reset-gate-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "stats");
  mkdirSync(dir);
  const gate = join(realpathSync(root), "stats.cachesnipe-lock");
  mkdirSync(gate);
  const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import { acquireStoreLease, withStoreGate } from "./dist/src/store-lease.js";
    try { acquireStoreLease(process.argv[1]); process.exit(2); }
    catch (e) { if (!e.message.includes("locked")) throw e; }
  `, dir], { encoding: "utf8" });
  assert.equal(child.status, 0, child.stderr);
  rmSync(gate, { recursive: true });
  writeFileSync(join(dir, "aggregate.json"), "[]");
  assert.equal(run("--stats-dir", dir, "--apply", "--offline").status, 0);
  const release = acquireStoreLease(dir);
  release();
  assert.equal(existsSync(join(dir, ".leases")), true);
  assert.equal(existsSync(join(dir, "aggregate.json")), false);
});

test("a writer starting during archive waits and opens the new store", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "cachesnipe-reset-overlap-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "stats"), dest = join(root, "archive");
  mkdirSync(dir);
  writeFileSync(join(dir, "aggregate.json"), "[]");
  const gate = join(realpathSync(root), "stats.cachesnipe-lock");
  mkdirSync(gate);
  const child = spawn(process.execPath, ["--input-type=module", "-e", `
    import { acquireStoreLease } from "./dist/src/store-lease.js";
    const release = acquireStoreLease(process.argv[1], () => process.stdout.write("waiting\\n"));
    process.stdout.write("acquired\\n");
    release();
  `, dir], { stdio: ["ignore", "pipe", "pipe"] });
  const exited = new Promise(resolve => child.on("exit", resolve));
  const first = await new Promise((resolve, reject) => {
    child.stdout.once("data", data => resolve(data.toString()));
    child.once("error", reject);
    child.once("exit", code => reject(new Error(`Child exited before attempt: ${code}`)));
  });
  assert.match(first, /waiting/);
  assert.equal(child.exitCode, null);
  assert.equal(existsSync(join(dir, ".leases")), false);
  renameSync(dir, dest);
  rmSync(gate, { recursive: true });
  assert.equal(await exited, 0);
  assert.equal(existsSync(join(dest, "aggregate.json")), true);
  assert.equal(existsSync(join(dir, ".leases")), true);
  assert.equal(existsSync(join(dir, "aggregate.json")), false);
});

test("stale leases allow archive but malformed leases and unrelated directories refuse", (t) => {
  const root = mkdtempSync(join(tmpdir(), "cachesnipe-reset-lease-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "stats");
  mkdirSync(join(dir, ".leases"), { recursive: true });
  writeFileSync(join(dir, "aggregate.json"), "[]");
  const lease = join(dir, ".leases", "test.json");
  writeFileSync(lease, '{"pid":0}');
  assert.notEqual(run("--stats-dir", dir, "--apply", "--offline").status, 0);
  writeFileSync(lease, JSON.stringify({ pid: 2147483647 }));
  assert.equal(run("--stats-dir", dir, "--apply", "--offline").status, 0);
  const other = join(root, "unrelated");
  mkdirSync(other);
  writeFileSync(join(other, "important"), "keep");
  assert.notEqual(run("--stats-dir", other, "--apply", "--offline").status, 0);
  assert.equal(readFileSync(join(other, "important"), "utf8"), "keep");
});

test("ledger initialization and close failures preserve lease until database closes", (t) => {
  const root = mkdtempSync(join(tmpdir(), "cachesnipe-reset-failure-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const result = spawnSync(process.execPath, ["--input-type=module", "-e", `
    import assert from "node:assert/strict";
    import { DatabaseSync } from "node:sqlite";
    import { join } from "node:path";
    import { UsageLedger } from "./dist/src/usage-ledger.js";
    import { assertNoStoreLeases } from "./dist/src/store-lease.js";
    const dir = process.argv[1];
    const exec = DatabaseSync.prototype.exec, close = DatabaseSync.prototype.close;
    let closed = false;
    DatabaseSync.prototype.exec = function() { throw new Error("injected init failure"); };
    DatabaseSync.prototype.close = function() { closed = true; return close.call(this); };
    assert.throws(() => new UsageLedger(dir), /injected init failure/);
    assert.equal(closed, true);
    assertNoStoreLeases(dir);
    DatabaseSync.prototype.exec = exec;
    const ledger = new UsageLedger(dir);
    DatabaseSync.prototype.close = function() { throw new Error("injected close failure"); };
    assert.throws(() => ledger.close(), /injected close failure/);
    assert.throws(() => assertNoStoreLeases(dir), /active/);
    DatabaseSync.prototype.close = close;
    ledger.close();
    assertNoStoreLeases(dir);
  `, join(root, "stats")], { encoding: "utf8" });
  assert.equal(result.status, 0, result.stderr);
});

test("archive collision preserves an existing directory and source", (t) => {
  const root = mkdtempSync(join(tmpdir(), "cachesnipe-reset-collision-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = join(root, "stats");
  mkdirSync(dir);
  writeFileSync(join(dir, "aggregate.json"), "[]");
  const now = () => new Date("2026-01-01T00:00:00Z");
  const preview = archiveStore(dir, false, false, () => "collision", now);
  mkdirSync(preview.destination);
  assert.throws(() => archiveStore(dir, true, true, () => "collision", now), /EEXIST/);
  assert.deepEqual(readdirSync(preview.destination), []);
  assert.equal(readFileSync(join(dir, "aggregate.json"), "utf8"), "[]");
});
