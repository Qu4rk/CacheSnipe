import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { spawnSync } from "node:child_process";
const run = (...args) => spawnSync(process.execPath, ["scripts/cachesnipe.mjs", "verify", ...args], { encoding: "utf8" });
test("verify forwards help and validation failures", () => {
  assert.match(run("--help").stdout, /require-match/);
  const invalid = run("--min-hit", "2");
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /ratio/);
  assert.equal(run("--session", "a", "--directory", "b").status, 2);
});

test("verify reads a synthetic database through the public CLI", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-cli-verify-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "opencode.db");
  const db = new DatabaseSync(path);
  db.exec("CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT)");
  db.prepare("INSERT INTO message VALUES ('m','ses_test',10,?)").run(JSON.stringify({
    role: "assistant", providerID: "deepseek", modelID: "deepseek-flash",
    tokens: { input: 100, output: 10, cache: { read: 900, write: 0 } }, time: { completed: 20 }
  }));
  db.close();
  const result = run("--db", path, "--session", "ses_test", "--stats-dir", dir, "--json");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(JSON.parse(result.stdout).totals.cacheRead, 900);
  const args = ["--db", path, "--session", "ses_test", "--stats-dir", dir, "--require-match"];
  assert.equal(run(...args).status, 1);
  mkdirSync(join(dir, "sessions"));
  const totals = JSON.parse(result.stdout).totals;
  const file = join(dir, "sessions", "ses_test.json");
  writeFileSync(file, JSON.stringify(totals));
  assert.equal(run(...args).status, 1);
  totals.coverage = { input: "complete", cacheRead: "complete", cacheWrite: "complete" };
  writeFileSync(file, JSON.stringify(totals));
  assert.equal(run(...args).status, 0);
  writeFileSync(file, JSON.stringify({ ...totals, accountingUnresolved: 1, coverage: { input: "partial" } }));
  const partial = run(...args, "--json");
  assert.equal(partial.status, 1);
  assert.equal(JSON.parse(partial.stdout).comparison, "partial");
  for (const invalid of ["1", -1, null, false]) {
    writeFileSync(file, JSON.stringify({ ...totals, accountingUnresolved: invalid }));
    assert.equal(run(...args).status, 1);
  }
  writeFileSync(file, JSON.stringify({ ...totals, cacheRead: 10 }));
  assert.equal(run(...args).status, 1);
});
