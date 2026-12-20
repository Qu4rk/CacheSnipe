import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripJsonc } from "./patch-config.mjs";

const installer = fileURLToPath(new URL("../install.sh", import.meta.url));
const spec = pathToFileURL(fileURLToPath(new URL("../", import.meta.url)).replace(/\/$/, "")).href;
const oldSpec = new URL("../../Cache-Hitter/dist/src/plugin.js", import.meta.url).href;

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), "cachesnipe-install-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const configDir = join(root, "config ' `tick` $(touch nope)");
  mkdirSync(configDir);
  const configs = ["opencode.json", "opencode.jsonc"].map((name) => join(configDir, name));
  const initial = {
    plugin: ["foreign-plugin", [oldSpec, { strictFreeze: true, retentionDays: 7 }]],
    small_model: "vendor/my-model",
    compaction: { prune: true },
    agent: { compaction: { model: "vendor/compactor" } },
  };
  for (const file of configs) writeFileSync(file, JSON.stringify(initial, null, 2), { mode: 0o600 });
  const statsDir = join(root, "stats ' space `tick` $(touch nope)");
  const run = (...args) => spawnSync("bash", [
    installer, "--config-dir", configDir,
    "--replace-plugin-path", fileURLToPath(oldSpec), ...args,
  ], { encoding: "utf8", input: "n\n" });
  return { root, configDir, configs, initial, statsDir, run };
}

test("installer previews and declines from a checkout without dependencies or build output", (t) => {
  const { root, configDir, configs } = fixture(t);
  const repo = join(root, "CacheSnipe");
  for (const path of ["install.sh", "scripts/install.mjs", "scripts/patch-config.mjs", "commands"]) {
    cpSync(new URL(`../${path}`, import.meta.url), join(repo, path), { recursive: true });
  }
  const run = (...args) => spawnSync("bash", [join(repo, "install.sh"), "--config-dir", configDir, ...args], {
    encoding: "utf8", input: "n\n",
  });
  const before = configs.map((file) => readFileSync(file, "utf8"));
  for (const result of [run("--dry-run"), run()]) {
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(configs.map((file) => readFileSync(file, "utf8")), before);
    assert.deepEqual(readdirSync(configDir).sort(), ["opencode.json", "opencode.jsonc"]);
    assert.equal(existsSync(join(repo, "node_modules")), false);
    assert.equal(existsSync(join(repo, "dist")), false);
  }
});

test("installer migrates both config files and renders commands for a custom stats path", (t) => {
  const { root, configDir, configs, initial, statsDir, run } = fixture(t);
  writeFileSync(configs[1], readFileSync(configs[1], "utf8").replace("{", "{\n  // keep this comment"));
  const applied = run("--yes", "--safe", "--stats-dir", statsDir);
  assert.equal(applied.status, 0, applied.stderr);
  for (const file of configs) {
    const actual = JSON.parse(stripJsonc(readFileSync(file, "utf8")));
    const oldOptions = initial.plugin[1][1];
    const options = { ...oldOptions, strictFreeze: false, mode: "safe", statsDir };
    assert.deepEqual(actual, {
      ...initial,
      plugin: ["foreign-plugin", [spec, options]],
    });
    assert.equal(statSync(file).mode & 0o777, 0o600);
  }
  assert.match(readFileSync(configs[1], "utf8"), /keep this comment/);
  const commands = join(configDir, "commands");
  for (const name of ["doctor", "why", "models", "compare"]) {
    const text = readFileSync(join(commands, `cache-${name}.md`), "utf8");
    assert.doesNotMatch(text, /__CACHESNIPE_CLI__|__STATS_DIR__|__CONFIG_DIR__/);
  }
  const doctorText = readFileSync(join(commands, "cache-doctor.md"), "utf8");
  const doctorCommand = /!\x60([^\x60]+)\x60/.exec(doctorText)?.[1];
  const doctor = spawnSync("bash", ["-c", doctorCommand], { cwd: root, encoding: "utf8" });
  assert.equal(doctor.status, 0, doctor.stderr);
  assert.match(doctor.stdout, /CacheSnipe registration found/);
  const commandFile = join(commands, "cache-stats.md");
  const command = /!\x60([^\x60]+)\x60/.exec(readFileSync(commandFile, "utf8"))?.[1];
  mkdirSync(statsDir);
  writeFileSync(join(statsDir, "summary.txt"), "fixture report\n");
  assert.equal(spawnSync("bash", ["-c", command], { cwd: root, encoding: "utf8" }).stdout, "fixture report\n");
  assert.equal(existsSync(join(root, "nope")), false);
  const backups = readdirSync(configDir).filter((name) => name.includes(".bak-"));
  assert.equal(backups.length, 2);
  for (const name of backups) assert.equal(statSync(join(configDir, name)).mode & 0o777, 0o600);
  const repeated = run("--yes", "--safe", "--stats-dir", statsDir);
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.deepEqual(readdirSync(configDir).filter((name) => name.includes(".bak-")), backups);
});

test("installer leaves the first config and commands alone when the second config is invalid", (t) => {
  const { configDir, configs, run } = fixture(t);
  const before = readFileSync(configs[0], "utf8");
  writeFileSync(configs[1], '{"plugin":42}');
  assert.equal(run("--yes").status, 1);
  assert.equal(readFileSync(configs[0], "utf8"), before);
  assert.equal(existsSync(join(configDir, "commands")), false);
});
