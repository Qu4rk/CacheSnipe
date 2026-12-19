import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

test("the reset command does not discard JSON or ledger data before ledger-aware archiving exists", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-reset-"));
  try {
    mkdirSync(join(dir, "sessions"));
    writeFileSync(join(dir, "sessions", "session.json"), "session data");
    writeFileSync(join(dir, "usage.sqlite"), "ledger data");
    const markdown = readFileSync(new URL("../commands/cache-reset.md", import.meta.url), "utf8");
    const command = markdown.match(/^!`([^`]+)`$/m)?.[1];
    assert.ok(command, "the public command contains an injectable shell command");
    const result = spawnSync("/bin/sh", ["-c", command], { cwd: dir, encoding: "utf8" });
    assert.equal(result.status, 0);
    assert.match(result.stdout, /temporarily unavailable/i);
    assert.equal(readFileSync(join(dir, "sessions", "session.json"), "utf8"), "session data");
    assert.equal(readFileSync(join(dir, "usage.sqlite"), "utf8"), "ledger data");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
