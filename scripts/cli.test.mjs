import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, sep } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { filterSessions } from "./cachesnipe.mjs";

const cli = fileURLToPath(new URL("./cachesnipe.mjs", import.meta.url));
const run = (...args) => spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
const fixture = (now) => [
  { sessionID: "recent", providerID: "deepseek", modelID: "deepseek-flash", createdAt: now - 10000, updatedAt: now - 1000,
    turns: 2, requests: 2, cacheRead: 900, missInput: 100, output: 50, reasoning: 0, cacheWrite: 0, cost: 0.01,
    coverage: { input: "complete", cacheRead: "complete", output: "complete", reasoning: "complete", cacheWrite: "complete", cost: "complete" },
    segments: [{ providerID: "deepseek", modelID: "deepseek-flash", variant: "fast", firstTurn: 1, lastTurn: 2, turns: 2, cacheRead: 900, input: 100, coverage: { input: "complete", cacheRead: "complete" } }],
    directory: "/secret/private", frozenBlocks: { env: "SECRET_PROMPT" }, promptHash: "SECRET_HASH", notes: ["SECRET_NOTE"], unknown: "SECRET_EXTRA" },
  { sessionID: "old", providerID: "opencode", modelID: "hy4", createdAt: now - 20 * 86400000, updatedAt: now - 9 * 86400000,
    turns: 1, cacheRead: 20, missInput: 5, accountingUnresolved: 1, coverage: { input: "partial", cacheRead: "partial" } },
  { sessionID: "unknown", providerID: "inferway", modelID: "qwen", createdAt: now - 10000, updatedAt: now - 2000, turns: 1 },
];

test("stats filters whole sessions and clearly labels snapshot freshness and coverage", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe cli stats "));
  try {
    writeFileSync(join(dir, "aggregate.json"), JSON.stringify(fixture(Date.now())));
    const before = statSync(join(dir, "aggregate.json"));
    const result = run("stats", "--stats-dir", dir, "--last", "7d");
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /snapshot/i); assert.match(result.stdout, /whole sessions/i);
    assert.match(result.stdout, /recent/); assert.match(result.stdout, /unknown/); assert.doesNotMatch(result.stdout, /\bold\b/);
    assert.match(result.stdout, /900/); assert.match(result.stdout, /unavailable/i);
    assert.match(result.stdout, /turns 1–2.*deepseek\/deepseek-flash \(fast\)/);
    const after = statSync(join(dir, "aggregate.json"));
    assert.equal(after.mtimeMs, before.mtimeMs); assert.deepEqual(readdirSync(dir), ["aggregate.json"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("JSON export uses an allowlist and retains missing and partial fields", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-cli-export-"));
  try {
    writeFileSync(join(dir, "aggregate.json"), JSON.stringify(fixture(Date.now())));
    const result = run("export", "--stats-dir", dir, "--format", "json");
    assert.equal(result.status, 0, result.stderr);
    assert.doesNotMatch(result.stdout, /SECRET_|\/secret\/private/);
    const data = JSON.parse(result.stdout);
    assert.equal(data.version, 1); assert.equal(data.sessions.find((s) => s.sessionID === "recent").cacheRead, 900);
    assert.equal(data.sessions.find((s) => s.sessionID === "recent").segments[0].variant, "fast");
    assert.equal(data.sessions.find((s) => s.sessionID === "old").coverage.cacheRead, "partial");
    assert.equal(data.sessions.find((s) => s.sessionID === "unknown").cacheRead, null);
    assert.equal(data.sessions.find((s) => s.sessionID === "unknown").coverage.cacheRead, "unavailable");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("missing stats remain absent and malformed snapshots and options fail", () => {
  const root = mkdtempSync(join(tmpdir(), "cachesnipe-cli-errors-"));
  const missing = join(root, "does-not-exist");
  try {
    const empty = run("stats", "--stats-dir", missing);
    assert.equal(empty.status, 0, empty.stderr); assert.match(empty.stdout, /no .*snapshot/i); assert.equal(existsSync(missing), false);
    mkdirSync(missing); writeFileSync(join(missing, "aggregate.json"), '{"secret":"PRIVATE_PROMPT_CONTENT" invalid');
    const corrupt = run("stats", "--stats-dir", missing);
    assert.notEqual(corrupt.status, 0);
    assert.doesNotMatch(corrupt.stderr, /PRIVATE_PROMPT_CONTENT/);
    assert.notEqual(run("stats", "--stats-dir", missing, "--last", "1month").status, 0);
    assert.notEqual(run("export", "--stats-dir", missing, "--format", "yaml").status, 0);
    assert.notEqual(run("unknown").status, 0);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("packaged binary runs from a clean offline temporary install", () => {
  const root = mkdtempSync(join(tmpdir(), "cachesnipe-cli-package-"));
  const repo = fileURLToPath(new URL("..", import.meta.url));
  try {
    const staging = join(root, "source");
    cpSync(repo, staging, { recursive: true, filter: (source) => ![".git", ".quarkloop", ".freebuff", "node_modules", "dist"].some((name) => source === join(repo, name) || source.startsWith(`${join(repo, name)}${sep}`)) });
    symlinkSync(join(repo, "node_modules"), join(staging, "node_modules"), "dir");
    const pack = spawnSync("npm", ["pack", "--offline", "--pack-destination", root, "--json"], { cwd: staging, encoding: "utf8", env: { ...process.env, npm_config_cache: join(root, "cache") } });
    assert.equal(pack.status, 0, pack.stderr);
    const archive = join(root, JSON.parse(pack.stdout)[0].filename);
    const installDir = join(root, "consumer"); mkdirSync(installDir);
    const install = spawnSync("npm", ["install", "--ignore-scripts", "--offline", "--no-audit", "--no-fund", archive], { cwd: installDir, encoding: "utf8", env: { ...process.env, npm_config_cache: join(root, "cache") } });
    assert.equal(install.status, 0, install.stderr);
    const help = spawnSync(join(installDir, "node_modules", ".bin", "cachesnipe"), ["--help"], { encoding: "utf8" });
    assert.equal(help.status, 0, help.stderr); assert.match(help.stdout, /stats/); assert.match(help.stdout, /export/);
    const plugin = spawnSync(process.execPath, ["--input-type=module", "-e", "import('cachesnipe').then(m => { if (!m.default) process.exit(2); })"], { cwd: installDir, encoding: "utf8" });
    assert.equal(plugin.status, 0, plugin.stderr);
    const configDir = join(root, "opencode-config");
    const installer = spawnSync("bash", [join(installDir, "node_modules", "cachesnipe", "install.sh"), "--yes", "--no-commands", "--config-dir", configDir], { encoding: "utf8", env: { ...process.env, npm_config_cache: join(root, "cache") } });
    assert.equal(installer.status, 0, installer.stderr);
    assert.ok(readFileSync(join(configDir, "opencode.jsonc"), "utf8").includes("cachesnipe"));
  } finally { rmSync(root, { recursive: true, force: true }); }
});


test("last range includes the exact whole-session boundary and excludes unknown timestamps", () => {
  const now = 2000000000;
  const input = [{ sessionID: "before", updatedAt: now - 1001 }, { sessionID: "boundary", updatedAt: now - 1000 },
    { sessionID: "after", updatedAt: now - 999 }, { sessionID: "unknown", updatedAt: null }];
  assert.deepEqual(filterSessions(input, 1000, now).map((item) => item.sessionID), ["boundary", "after"]);
});

test("a missing metric cannot be reported as complete", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-cli-missing-"));
  try {
    const [session] = fixture(Date.now());
    delete session.cacheRead;
    writeFileSync(join(dir, "aggregate.json"), JSON.stringify([session]));
    const result = run("export", "--stats-dir", dir, "--format", "json");
    assert.equal(result.status, 0, result.stderr);
    const [exported] = JSON.parse(result.stdout).sessions;
    assert.equal(exported.cacheRead, null); assert.equal(exported.coverage.cacheRead, "unavailable");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("route fields reject absolute and traversal paths without echoing private values", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-cli-route-privacy-"));
  try {
    const file = join(dir, "aggregate.json");
    for (const placement of ["providerID", "modelID", "variant", "segmentProvider", "segmentModel", "segmentVariant"]) {
      for (const bad of ["/Users/alice/private", "../private/secret", "C:/Users/alice/private", "file:/Users/alice/private"]) {
        const [session] = fixture(Date.now());
        if (placement.startsWith("segment")) session.segments[0][placement === "segmentProvider" ? "providerID" : placement === "segmentModel" ? "modelID" : "variant"] = bad;
        else session[placement] = bad;
        const raw = JSON.stringify([session]); writeFileSync(file, raw);
        for (const command of [["stats"], ["export", "--format", "json"]]) {
          const result = run(...command, "--stats-dir", dir);
          assert.notEqual(result.status, 0, `${placement}: ${bad}`);
          assert.ok(!result.stdout.includes(bad) && !result.stderr.includes(bad));
          assert.equal(readFileSync(file, "utf8"), raw);
        }
      }
    }
    const [valid] = fixture(Date.now()); valid.modelID = "anthropic/claude-sonnet-4.5";
    writeFileSync(file, JSON.stringify([valid]));
    const accepted = run("export", "--format", "json", "--stats-dir", dir);
    assert.equal(accepted.status, 0, accepted.stderr);
    assert.equal(JSON.parse(accepted.stdout).sessions[0].modelID, "anthropic/claude-sonnet-4.5");
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
