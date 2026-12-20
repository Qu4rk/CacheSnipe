import { DatabaseSync } from "node:sqlite";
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
    assert.equal(help.status, 0, help.stderr); assert.match(help.stdout, /stats/); assert.match(help.stdout, /export/); assert.match(help.stdout, /compare/); assert.match(help.stdout, /verify/);
    const statsDir = join(root, "packaged-stats"); mkdirSync(statsDir);
    writeFileSync(join(statsDir, "aggregate.json"), JSON.stringify(fixture(Date.now())));
    const compared = spawnSync(join(installDir, "node_modules", ".bin", "cachesnipe"), ["compare", "--group-by", "model", "--stats-dir", statsDir], { encoding: "utf8" });
    assert.equal(compared.status, 0, compared.stderr); assert.match(compared.stdout, /provider=deepseek model=deepseek-flash/);
    const verifyHelp = spawnSync(join(installDir, "node_modules", ".bin", "cachesnipe"), ["verify", "--help"], { encoding: "utf8" });
    assert.equal(verifyHelp.status, 0, verifyHelp.stderr); assert.match(verifyHelp.stdout, /require-match/);
    const dbPath = join(root, "fixture.db");
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE message (id TEXT, session_id TEXT, time_created INTEGER, data TEXT)");
    db.prepare("INSERT INTO message VALUES ('m','ses_test',10,?)").run(JSON.stringify({
      role: "assistant", providerID: "deepseek", modelID: "deepseek-flash",
      tokens: { input: 100, output: 10, cache: { read: 900, write: 0 } }, time: { completed: 20 }
    }));
    db.close();
    const binary = join(installDir, "node_modules", ".bin", "cachesnipe");
    const verified = spawnSync(binary, ["verify", "--db", dbPath, "--session", "ses_test", "--stats-dir", statsDir, "--json"], { encoding: "utf8" });
    assert.equal(verified.status, 0, verified.stderr);
    assert.equal(JSON.parse(verified.stdout).totals.cacheRead, 900);
    assert.equal(spawnSync(binary, ["verify", "--db", dbPath, "--session", "ses_test", "--stats-dir", statsDir, "--require-match"]).status, 1);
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

test("compare groups observed route segments and keeps legacy residual unallocated", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-cli-compare-"));
  try {
    const now = Date.now();
    const status = { input: "complete", cacheRead: "complete" };
    const segment = (providerID, modelID, variant, cacheRead, input) => ({ providerID, modelID, variant, firstTurn: 1, lastTurn: 1, turns: 1, cacheRead, input, coverage: status });
    const rows = [
      { sessionID: "s1", providerID: "p2", modelID: "m", updatedAt: now, createdAt: now, turns: 2, cacheRead: 1000, missInput: 200, coverage: status,
        segments: [segment("p1", "m", "fast", 600, 100), segment("p2", "m", null, 300, 50)] },
      { sessionID: "s2", providerID: "p2", modelID: "m", updatedAt: now, createdAt: now, turns: 1, cacheRead: 200, missInput: 50, coverage: status,
        segments: [segment("p2", "m", null, 200, 50)] },
      { sessionID: "legacy", providerID: "p1", modelID: "m", updatedAt: now, createdAt: now, turns: 1, cacheRead: 400, missInput: 100, coverage: status, frozenBlocks: { env: "PRIVATE_PROMPT" } },
    ];
    writeFileSync(join(dir, "aggregate.json"), JSON.stringify(rows));
    const result = run("compare", "--group-by", "model", "--stats-dir", dir);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /provider=p1 model=m variant=fast.*cache read 600.*miss input 100/);
    assert.match(result.stdout, /provider=p2 model=m.*cache read 500.*miss input 100/);
    assert.match(result.stdout, /unallocated.*cache read 500.*miss input 150/i);
    assert.match(result.stdout, /snapshot/i); assert.doesNotMatch(result.stdout, /PRIVATE_PROMPT|legacy/);
    const byProvider = run("compare", "--group-by", "provider", "--stats-dir", dir);
    assert.equal(byProvider.status, 0, byProvider.stderr); assert.match(byProvider.stdout, /p1.*cache read 600/); assert.match(byProvider.stdout, /p2.*cache read 500/);
    rows[1].updatedAt = now - 10 * 86400000;
    writeFileSync(join(dir, "aggregate.json"), JSON.stringify(rows));
    const recent = run("compare", "--group-by", "model", "--last", "7d", "--stats-dir", dir);
    assert.equal(recent.status, 0, recent.stderr); assert.match(recent.stdout, /provider=p2 model=m.*cache read 300/);
    assert.deepEqual(readdirSync(dir), ["aggregate.json"]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("compare preserves unknown residuals and never prints a precise incomplete rate", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-cli-compare-unknown-"));
  try {
    const now = Date.now();
    writeFileSync(join(dir, "aggregate.json"), JSON.stringify([{ sessionID: "s", providerID: "p", modelID: "m", updatedAt: now,
      cacheRead: 900, missInput: 100, coverage: { cacheRead: "partial", input: "partial" }, accountingUnresolved: 1,
      segments: [{ providerID: "p", modelID: "m", cacheRead: 700, input: 50, firstTurn: 1, lastTurn: 1, turns: 1,
        coverage: { cacheRead: "partial", input: "partial" } }] }]));
    const result = run("compare", "--group-by", "model", "--stats-dir", dir);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /provider=p model=m.*700 \(partial\).*50 \(partial\)/);
    assert.match(result.stdout, /unallocated.*unavailable/i); assert.doesNotMatch(result.stdout, /\d+\.\d+%/);
    assert.notEqual(run("compare", "--group-by", "price", "--stats-dir", dir).status, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("compare distinguishes a known zero residual and rejects inconsistent or overflowing totals", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-cli-compare-bounds-"));
  try {
    const now = Date.now(), status = { input: "complete", cacheRead: "complete" };
    const session = { sessionID: "s", providerID: "p", modelID: "m", updatedAt: now, cacheRead: 150, missInput: 100, coverage: status,
      segments: [{ providerID: "p", modelID: "m", cacheRead: 100, input: 100, firstTurn: 1, lastTurn: 1, turns: 1, coverage: status }] };
    const file = join(dir, "aggregate.json");
    writeFileSync(file, JSON.stringify([session]));
    const output = run("compare", "--group-by", "model", "--stats-dir", dir);
    assert.equal(output.status, 0, output.stderr);
    assert.match(output.stdout, /unallocated.*cache read 50.*miss input 0/);
    session.segments[0].cacheRead = 151;
    writeFileSync(file, JSON.stringify([session]));
    const inconsistent = run("compare", "--group-by", "model", "--stats-dir", dir);
    assert.notEqual(inconsistent.status, 0); assert.equal(inconsistent.stdout, "");
    session.cacheRead = Number.MAX_SAFE_INTEGER; session.missInput = Number.MAX_SAFE_INTEGER;
    session.segments[0].cacheRead = Number.MAX_SAFE_INTEGER; session.segments[0].input = Number.MAX_SAFE_INTEGER;
    writeFileSync(file, JSON.stringify([session]));
    assert.notEqual(run("compare", "--group-by", "model", "--stats-dir", dir).status, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("compare never presents an unknown residual as a numeric zero", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-cli-compare-zero-"));
  try {
    const now = Date.now();
    const complete = { input: "complete", cacheRead: "complete" };
    const rows = [
      { sessionID: "known", updatedAt: now, cacheRead: 0, missInput: 0, coverage: complete },
      { sessionID: "partial", updatedAt: now, cacheRead: 100, missInput: 20, coverage: { input: "partial", cacheRead: "partial" },
        segments: [{ providerID: "p", modelID: "m", cacheRead: 100, input: 20, coverage: { input: "partial", cacheRead: "partial" } }] },
    ];
    writeFileSync(join(dir, "aggregate.json"), JSON.stringify(rows));
    const result = run("compare", "--group-by", "model", "--stats-dir", dir);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /unallocated.*cache read unavailable.*miss input unavailable/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test("compare labels distinguish residuals and slash-bearing route components", () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-cli-compare-labels-"));
  try {
    const now = Date.now(), complete = { input: "complete", cacheRead: "complete" };
    const row = (id, providerID, modelID, cacheRead, input) => ({ sessionID: id, updatedAt: now, cacheRead, missInput: input, coverage: complete,
      segments: [{ providerID, modelID, cacheRead, input, firstTurn: 1, lastTurn: 1, turns: 1, coverage: complete }] });
    const rows = [row("a", "p/a", "b", 80, 10), row("b", "p", "a/b", 60, 20), row("c", "unallocated", "m", 40, 5),
      { sessionID: "legacy", updatedAt: now, cacheRead: 20, missInput: 10, coverage: complete }];
    writeFileSync(join(dir, "aggregate.json"), JSON.stringify(rows));
    const models = run("compare", "--group-by", "model", "--stats-dir", dir);
    assert.equal(models.status, 0, models.stderr);
    assert.match(models.stdout, /provider=p\/a model=b variant=\(none\).*cache read 80/);
    assert.match(models.stdout, /provider=p model=a\/b variant=\(none\).*cache read 60/);
    const providers = run("compare", "--group-by", "provider", "--stats-dir", dir);
    assert.equal(providers.status, 0, providers.stderr);
    assert.match(providers.stdout, /provider=unallocated.*cache read 40.*observed segment cache share/);
    assert.match(providers.stdout, /unallocated \(no route attribution\).*cache read 20.*unallocated cache share/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
