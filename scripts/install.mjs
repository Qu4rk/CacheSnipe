import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import { preparePluginInstall } from "./patch-config.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
const defaultStats = join(homedir(), ".local", "share", "opencode", "deepseek-cache");
const entryPath = join("dist", "src", "plugin.js");
const pluginSpec = pathToFileURL(resolve(repo)).href;
const commands = ["cache-stats.md", "cache-graph.md", "cache-reset.md", "cache-warm.md", "cache-doctor.md", "cache-why.md", "cache-models.md", "cache-compare.md"];

function readTarget(path) {
  const stat = lstatSync(path, { throwIfNoEntry: false });
  if (!stat) return undefined;
  if (!stat.isFile()) throw new Error(`Expected a regular file at ${path}`);
  return { text: readFileSync(path, "utf8"), mode: stat.mode & 0o777 };
}

// OpenCode's Markdown shell substitution uses backticks as delimiters. Encode
// paths so neither that parser nor the shell interprets characters in a path.
function shellPath(path) {
  if (path.endsWith("\n")) throw new Error("Command paths cannot end with a newline");
  const encoded = Buffer.from(path, "utf8").toString("base64");
  return `"$(node -p 'Buffer.from("${encoded}","base64").toString()')"`;
}

function renderCommand(name, statsDir, configDir) {
  return readFileSync(join(repo, "commands", name), "utf8")
    .replaceAll('"__CACHESNIPE_CLI__"', () => shellPath(join(repo, "scripts", "cachesnipe.mjs")))
    .replaceAll('"__CONFIG_DIR__"', () => shellPath(configDir))
    .replaceAll('"__STATS_DIR__"', () => shellPath(statsDir))
    .replaceAll('"$HOME/.local/share/opencode/deepseek-cache"', () => shellPath(statsDir))
    .replaceAll('"$HOME/.local/share/opencode/deepseek-cache/summary.txt"', () => shellPath(join(statsDir, "summary.txt")))
    .replaceAll('"$HOME/.local/share/opencode/deepseek-cache/graph.txt"', () => shellPath(join(statsDir, "graph.txt")))
    .replaceAll('"$HOME/.local/share/opencode/deepseek-cache-archive-$(date +%Y%m%dT%H%M%S)"', () => '"${d}-archive-$(date +%Y%m%dT%H%M%S)"')
    .replaceAll('"__CACHESNIPE_REPO__/scripts/warmup.mjs"', () =>
      `${shellPath(join(repo, "scripts", "warmup.mjs"))} --stats-dir ${shellPath(statsDir)}`);
}

function run(command, args) {
  const result = spawnSync(command, args, { cwd: repo, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`${command} ${args[0]} failed`);
}

function replaceFile({ path, before, text }) {
  const suffix = `${Date.now()}-${randomUUID()}`;
  const temp = `${path}.tmp-${suffix}`;
  mkdirSync(dirname(path), { recursive: true });
  if (readTarget(path)?.text !== before?.text) throw new Error(`File changed during installation: ${path}`);
  try {
    writeFileSync(temp, text, { flag: "wx", mode: before?.mode ?? 0o600 });
    if (before) {
      const backup = `${path}.bak-${suffix}`;
      writeFileSync(backup, before.text, { flag: "wx", mode: 0o600 });
      console.log(`Backup: ${backup}`);
    }
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
  console.log(`Updated ${path}`);
}

async function install() {
  const { values } = parseArgs({ options: {
    help: { type: "boolean", short: "h" },
    yes: { type: "boolean", short: "y" },
    "dry-run": { type: "boolean" },
    "no-commands": { type: "boolean" },
    "config-dir": { type: "string" },
    "stats-dir": { type: "string" },
    "replace-plugin-path": { type: "string", multiple: true },
    "strict-freeze": { type: "boolean" },
    safe: { type: "boolean" },
  } });
  if (values.help) {
    console.log("Usage: ./install.sh [--dry-run | --yes] [--config-dir PATH] [--stats-dir PATH]");
    console.log("                    [--safe | --strict-freeze] [--replace-plugin-path FILE] [--no-commands]");
    return;
  }
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major < 22 || (major === 22 && minor < 13)) throw new Error("Node.js 22.13 or newer is required");
  if (values.safe && values["strict-freeze"]) throw new Error("Choose --safe or --strict-freeze");
  for (const flag of ["config-dir", "stats-dir"]) {
    if (values[flag] === "") throw new Error(`--${flag} requires a nonempty path`);
  }
  const configDir = resolve(values["config-dir"] ?? join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode"));
  const previousPaths = [join(repo, entryPath), ...(values["replace-plugin-path"] ?? [])];
  if (basename(resolve(repo)) === "CacheSnipe") previousPaths.push(join(repo, "..", "Cache-Hitter", entryPath));
  const previousSpecs = previousPaths.flatMap((path) => {
    const absolute = resolve(path);
    return [pathToFileURL(absolute).href, `file://${absolute}`];
  });
  const requestedStats = values["stats-dir"] === undefined ? undefined : resolve(values["stats-dir"]);
  const mode = values.safe ? "safe" : values["strict-freeze"] ? "strict" : undefined;
  let configs = ["opencode.json", "opencode.jsonc"].map((name) => join(configDir, name)).filter(existsSync);
  if (!configs.length) configs = [join(configDir, "opencode.jsonc")];
  const destinations = new Set();
  const changes = configs.map((path) => {
    const before = readTarget(path);
    try {
      const { patched, statsDir } = preparePluginInstall(before?.text ?? "{}\n", {
        pluginSpec, previousSpecs, mode, statsDir: requestedStats,
      });
      if (statsDir && resolve(statsDir) !== statsDir) throw new Error("Use --stats-dir with an absolute path");
      destinations.add(statsDir ?? defaultStats);
      return { path, before, text: patched };
    } catch (error) {
      throw new Error(`${path}: ${error.message}`);
    }
  });
  if (!values["no-commands"]) {
    if (destinations.size !== 1) throw new Error("Configs disagree on statsDir. Choose a shared value with --stats-dir.");
    const [statsDir] = destinations;
    for (const name of commands) {
      const path = join(configDir, "commands", name);
      changes.push({ path, before: readTarget(path), text: renderCommand(name, statsDir, configDir) });
    }
  }
  const pending = changes.filter(({ before, text }) => before?.text !== text);
  console.log(`Plugin: ${pluginSpec}\nStats: ${[...destinations].join(", ")}`);
  for (const { path } of pending) console.log(`Would update ${path}`);
  if (values["dry-run"]) return;
  if (!values.yes) {
    const input = createInterface({ input: process.stdin, output: process.stdout });
    try {
      if (!/^y(?:es)?$/i.test((await input.question("Build and install CacheSnipe? [y/N] ")).trim())) return;
    } finally {
      input.close();
    }
  }
  if (existsSync(join(repo, "tsconfig.json"))) {
    if (!existsSync(join(repo, "node_modules", "typescript", "package.json"))) run("npm", ["ci", "--no-audit", "--no-fund"]);
    run("npm", ["run", "build"]);
  }
  if (!existsSync(join(repo, entryPath))) throw new Error("Compiled plugin entrypoint is missing; build the checkout before installing");
  for (const change of pending) replaceFile(change);
  console.log("Restart OpenCode to load CacheSnipe.");
}

install().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
