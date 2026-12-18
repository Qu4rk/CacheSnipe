import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

test("warm-up selects the recorded direct DeepSeek model and previews by default", (t) => {
  const root = mkdtempSync(join(tmpdir(), "cachesnipe-warm-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(join(root, "sessions"));
  const run = (providerID, modelID, ...flags) => {
    writeFileSync(join(root, "sessions", "fixture.json"), JSON.stringify({ providerID, modelID, frozenBlocks: { env: "private fixture" } }));
    return spawnSync(process.execPath, [
      fileURLToPath(new URL("./warmup.mjs", import.meta.url)), "--stats-dir", root, "--session", "fixture", ...flags,
    ], { encoding: "utf8" });
  };
  for (const [input, expected] of [["deepseek-v4-pro", "deepseek-v4-pro"], ["deepseek-v4-flash", "deepseek-flash"]]) {
    const result = run("deepseek", input);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, new RegExp(`dry-run: .*using ${expected} `));
    assert.doesNotMatch(result.stdout, /private fixture/);
  }
  const unsupported = run("openrouter", "deepseek-v4-pro");
  assert.equal(unsupported.status, 1);
  assert.match(unsupported.stderr, /direct DeepSeek session/);
  assert.equal(run("deepseek", "deepseek-v4-pro", "--model", "deepseek-flash").status, 1);
});
