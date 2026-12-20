import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { spawnSync } from "node:child_process";
const run = (...args) => spawnSync(process.execPath, ["scripts/cachesnipe.mjs", ...args], { encoding: "utf8" });
test("doctor checks JSONC without printing secrets and models reports catalog", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-diagnostics-"));
  try {
    writeFileSync(join(dir, "opencode.jsonc"), '{ // comment\n "plugin": ["cachesnipe"], "secret": "PRIVATE" }');
    const result = run("doctor", "--config-dir", dir, "--stats-dir", dir);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /ok.*registration found/);
    assert.doesNotMatch(result.stdout, /PRIVATE/);
    writeFileSync(join(dir, "opencode.jsonc"), '{"plugins":[{"package":"cachesnipe"}]}');
    assert.match(run("doctor", "--config-dir", dir).stdout, /ok  opencode.jsonc  CacheSnipe registration found/);
    const repo = fileURLToPath(new URL("../", import.meta.url)).replace(/\/$/, "");
    writeFileSync(join(dir, "opencode.json"), JSON.stringify({ plugins: [{ package: pathToFileURL(repo).href }] }));
    assert.match(run("doctor", "--config-dir", dir).stdout, /ok  opencode.json  CacheSnipe registration found/);
    writeFileSync(join(dir, "opencode.json"), "{broken");
    assert.equal(run("doctor", "--config-dir", dir).status, 1);
    assert.match(run("models").stdout, /Direct DeepSeek catalog verified/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test("why reports recorded boundaries without inventing causes", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-why-"));
  try {
    const coverage = { cacheRead: "complete" };
    writeFileSync(join(dir, "aggregate.json"), JSON.stringify([{ sessionID: "s", segments: [
      { providerID: "p", modelID: "m", cacheRead: 100, coverage, firstTurn: 1, lastTurn: 1 },
      { providerID: "p", modelID: "m", cacheRead: 20, coverage, boundary: "compaction", firstTurn: 2, lastTurn: 2 }
    ] }]));
    const result = run("why", "--session", "s", "--stats-dir", dir);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /recorded boundary: compaction/);
    assert.match(result.stdout, /cause unknown/);
    assert.notEqual(run("why", "--session", "missing", "--stats-dir", dir).status, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
