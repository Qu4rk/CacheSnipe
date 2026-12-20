import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { homedir } from "node:os";
import { fileURLToPath, pathToFileURL } from "node:url";
import { stripJsonc } from "./patch-config.mjs";

const repo = fileURLToPath(new URL("../", import.meta.url));
export const catalog = JSON.parse(readFileSync(new URL("../dist/src/deepseek-models.json", import.meta.url), "utf8"));
export function doctor(configDir, statsDir) {
  const [major, minor] = process.versions.node.split(".").map(Number);
  const checks = [{ name: "Node runtime", status: major > 22 || (major === 22 && minor >= 13) ? "ok" : "error" }];
  for (const name of ["opencode.json", "opencode.jsonc"]) {
    const path = join(configDir, name);
    if (!existsSync(path)) continue;
    try {
      const config = JSON.parse(stripJsonc(readFileSync(path, "utf8")));
      if (!config || typeof config !== "object" || Array.isArray(config)) throw new Error();
      const specs = [...(Array.isArray(config.plugin) ? config.plugin : []), ...(Array.isArray(config.plugins) ? config.plugins : [])]
        .map(p => Array.isArray(p) ? p[0] : p && typeof p === "object" ? p.package : p);
      const registered = specs.some(p => typeof p === "string" && (p === "cachesnipe" || p === pathToFileURL(repo.replace(/\/$/, "")).href || p === pathToFileURL(join(repo, "dist/src/plugin.js")).href));
      checks.push({ name, status: registered ? "ok" : "warning", detail: registered ? "CacheSnipe registration found" : "CacheSnipe registration not recognized" });
    } catch { checks.push({ name, status: "error", detail: "Cannot parse configuration" }); }
  }
  if (checks.length === 1) checks.push({ name: "OpenCode config", status: "warning", detail: "No config found in selected directory" });
  checks.push({ name: "Statistics snapshot", status: existsSync(join(statsDir, "aggregate.json")) ? "ok" : "warning", detail: "Presence only; use stats to inspect contents" });
  checks.push({ name: "Direct price catalog", status: "info", detail: `Verified ${catalog.verifiedOn}` });
  return checks;
}
export const defaultConfigDir = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode");
export function explain(session) {
  const lines = [];
  let previous;
  for (const s of session.segments) {
    const label = `turns ${s.firstTurn ?? "?"}–${s.lastTurn ?? "?"} ${s.providerID ?? "unknown"}/${s.modelID ?? "unknown"}`;
    if (s.boundary) lines.push(`${label} recorded boundary: ${s.boundary}`);
    if (previous && previous.coverage.cacheRead === "complete" && s.coverage.cacheRead === "complete" && s.cacheRead < previous.cacheRead)
      lines.push(`${label} cache read lower than preceding segment; cause unknown`);
    previous = s;
  }
  if (!lines.length) lines.push("No recorded boundary or comparable segment drop; cause unknown.");
  if (session.accountingUnresolved || session.conflictingSteps || session.unmatchedSteps) lines.push("Accounting is partial; some usage remains unresolved.");
  return lines;
}
