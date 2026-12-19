#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath } from "node:url";

const fields = ["input", "output", "reasoning", "cacheRead", "cacheWrite", "cost"];
const coverageValues = new Set(["complete", "partial", "unavailable"]);
const defaultDir = () => join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode", "deepseek-cache");
const identity = (value, name) => {
  if (value === undefined || value === null || value === "") return null;
  if (typeof value !== "string" || value.length > 200 || !/^[A-Za-z0-9_.:/@+-]+$/.test(value) ||
      value.startsWith("/") || /^[A-Za-z]:\//.test(value) || /^file:/i.test(value) || value.includes("://") ||
      value.split("/").some((part) => part === "" || part === "." || part === "..")) throw new Error(`Invalid ${name} in snapshot`);
  return value;
};
const number = (value, name, integer = true) => {
  if (value === undefined || value === null) return null;
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0 || (integer && !Number.isSafeInteger(value))) throw new Error(`Invalid ${name} in snapshot`);
  return value;
};
const time = (value, name) => {
  const result = number(value, name);
  if (result !== null && result > 8640000000000000) throw new Error(`Invalid ${name} in snapshot`);
  return result;
};
const coverage = (value, partial) => {
  if (value !== undefined && value !== null && (typeof value !== "object" || Array.isArray(value))) throw new Error("Invalid coverage in snapshot");
  return Object.fromEntries(fields.map((field) => {
  const status = value?.[field];
  if (status !== undefined && !coverageValues.has(status)) throw new Error(`Invalid ${field} coverage in snapshot`);
  return [field, partial && status === "complete" ? "partial" : status ?? "unavailable"];
  }));
};
const count = (value, name) => number(value, name);
const metric = (value, name, statuses) => {
  const result = number(value, name, name !== "cost");
  if (result === null) statuses[name] = "unavailable";
  return statuses[name] === "unavailable" ? null : result;
};

function sanitizeSegment(segment, partial) {
  if (!segment || typeof segment !== "object" || Array.isArray(segment)) throw new Error("Invalid segment in snapshot");
  const status = coverage(segment.coverage, partial);
  const boundary = segment.boundary ?? null;
  if (boundary !== null && boundary !== "compaction" && boundary !== "route-switch") throw new Error("Invalid segment boundary in snapshot");
  return { providerID: identity(segment.providerID, "provider"), modelID: identity(segment.modelID, "model"), variant: identity(segment.variant, "variant"),
    firstTurn: count(segment.firstTurn, "firstTurn"), lastTurn: count(segment.lastTurn, "lastTurn"), turns: count(segment.turns, "turns"), boundary,
    input: metric(segment.input, "input", status), output: metric(segment.output, "output", status),
    reasoning: metric(segment.reasoning, "reasoning", status), cacheRead: metric(segment.cacheRead, "cacheRead", status),
    cacheWrite: metric(segment.cacheWrite, "cacheWrite", status), cost: metric(segment.cost, "cost", status), coverage: status };
}

export function sanitizeSession(session) {
  if (!session || typeof session !== "object" || Array.isArray(session) || typeof session.sessionID !== "string" || !/^[A-Za-z0-9_-]{1,200}$/.test(session.sessionID)) throw new Error("Invalid session in snapshot");
  const unresolved = count(session.accountingUnresolved, "accountingUnresolved");
  const conflicts = count(session.conflictingSteps, "conflictingSteps");
  const unmatched = count(session.unmatchedSteps, "unmatchedSteps");
  const partial = [unresolved, conflicts, unmatched].some((n) => n !== null && n > 0);
  const status = coverage(session.coverage, partial);
  if (session.segments !== undefined && (!Array.isArray(session.segments) || session.segments.length > 10000)) throw new Error("Invalid segments in snapshot");
  return { sessionID: session.sessionID, providerID: identity(session.providerID, "provider"), modelID: identity(session.modelID, "model"),
    variant: identity(session.variant, "variant"), createdAt: time(session.createdAt, "createdAt"), updatedAt: time(session.updatedAt, "updatedAt"),
    turns: count(session.turns, "turns"), requests: count(session.requests, "requests"),
    input: metric(session.missInput, "input", status), output: metric(session.output, "output", status),
    reasoning: metric(session.reasoning, "reasoning", status), cacheRead: metric(session.cacheRead, "cacheRead", status),
    cacheWrite: metric(session.cacheWrite, "cacheWrite", status), cost: metric(session.cost, "cost", status),
    accountingUnresolved: unresolved, conflictingSteps: conflicts, unmatchedSteps: unmatched, coverage: status,
    segments: (session.segments ?? []).map((segment) => sanitizeSegment(segment, partial)) };
}

export function filterSessions(sessions, lastMs, now = Date.now()) {
  return lastMs === undefined ? sessions : sessions.filter((session) => session.updatedAt !== null && session.updatedAt >= now - lastMs);
}

function loadSnapshot(dir) {
  const path = join(dir, "aggregate.json");
  if (!existsSync(path)) return { present: false, capturedAt: null, sessions: [] };
  const stat = statSync(path);
  if (!stat.isFile() || stat.size > 64 * 1024 * 1024) throw new Error("Invalid or oversized aggregate snapshot");
  let raw;
  try { raw = JSON.parse(readFileSync(path, "utf8")); }
  catch (error) {
    if (error instanceof SyntaxError) throw new Error("Invalid aggregate snapshot: malformed JSON");
    throw error;
  }
  if (!Array.isArray(raw) || raw.length > 100000) throw new Error("Invalid aggregate snapshot");
  const sessions = raw.map(sanitizeSession);
  if (new Set(sessions.map((session) => session.sessionID)).size !== sessions.length) throw new Error("Duplicate sessions in snapshot");
  return { present: true, capturedAt: stat.mtimeMs, sessions };
}

function formatMetric(value, status) {
  if (value === null || status === "unavailable") return "unavailable";
  return `${value.toLocaleString("en-US")}${status === "partial" ? " (partial)" : ""}`;
}

export function runCli(args = process.argv.slice(2)) {
  if (args.length === 0 || args[0] === "--help" || args[0] === "help") {
    console.log("CacheSnipe\n\n  cachesnipe stats [--last Nd] [--stats-dir DIR]\n  cachesnipe export --format json [--stats-dir DIR]\n\nReads stored snapshots; active sessions may not yet be reflected. --last filters whole sessions by last update.");
    return 0;
  }
  const [command, ...rest] = args;
  if (command !== "stats" && command !== "export") throw new Error(`Unknown command: ${command}`);
  const { values } = parseArgs({ args: rest, options: { "stats-dir": { type: "string" }, last: { type: "string" }, format: { type: "string" }, help: { type: "boolean" } } });
  if (values.help) { console.log(command === "stats" ? "cachesnipe stats [--last Nd] [--stats-dir DIR]" : "cachesnipe export --format json [--stats-dir DIR]"); return 0; }
  if (command === "stats" && values.format !== undefined) throw new Error("--format is only supported by export");
  if (command === "export" && (values.last !== undefined || values.format !== "json")) throw new Error("export requires --format json and does not accept --last");
  let lastMs;
  if (values.last !== undefined) {
    const match = /^([1-9]\d{0,4})d$/.exec(values.last);
    if (!match) throw new Error("--last must be a positive number of days, such as 7d");
    lastMs = Number(match[1]) * 86400000;
  }
  const snapshot = loadSnapshot(values["stats-dir"] ?? defaultDir());
  const sessions = filterSessions(snapshot.sessions, lastMs);
  if (command === "export") {
    console.log(JSON.stringify({ version: 1, source: "stored aggregate snapshot; active sessions may not yet be reflected", capturedAt: snapshot.capturedAt, present: snapshot.present, sessions }, null, 2));
    return 0;
  }
  console.log("Stored snapshot; active sessions may not yet be reflected. --last filters whole sessions by last update.");
  if (snapshot.capturedAt !== null) console.log(`Snapshot modified ${new Date(snapshot.capturedAt).toISOString()}.`);
  if (lastMs !== undefined) {
    const missingTimes = snapshot.sessions.filter((session) => session.updatedAt === null).length;
    if (missingTimes) console.log(`${missingTimes} session(s) excluded because their last update is unavailable.`);
  }
  if (!snapshot.present) { console.log("No aggregate snapshot found."); return 0; }
  if (sessions.length === 0) { console.log("No sessions match."); return 0; }
  for (const session of sessions) {
    console.log(`\n${session.sessionID}  latest route ${session.providerID ?? "unknown"}/${session.modelID ?? "unknown"}`);
    console.log(`  updated ${session.updatedAt === null ? "unavailable" : new Date(session.updatedAt).toISOString()}  turns ${session.turns ?? "unavailable"}`);
    console.log(`  cache read ${formatMetric(session.cacheRead, session.coverage.cacheRead)}  miss input ${formatMetric(session.input, session.coverage.input)}`);
    const cost = session.cost === null ? "unavailable" : `$${session.cost}${session.coverage.cost === "partial" ? " (partial)" : ""}`;
    console.log(`  host-reported cost ${cost}`);
    for (const segment of session.segments) {
      const range = `${segment.firstTurn ?? "?"}–${segment.lastTurn ?? "?"}`;
      const boundary = segment.boundary ? `; ${segment.boundary}` : "";
      console.log(`  turns ${range}  ${segment.providerID ?? "unknown"}/${segment.modelID ?? "unknown"}${segment.variant ? ` (${segment.variant})` : ""}${boundary}  cache read ${formatMetric(segment.cacheRead, segment.coverage.cacheRead)}`);
    }
    if ([session.accountingUnresolved, session.conflictingSteps, session.unmatchedSteps].some((n) => n !== null && n > 0)) console.log("  accounting partial; inspect reconciliation evidence");
  }
  return 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  try { process.exitCode = runCli(); }
  catch (error) { console.error(`CacheSnipe: ${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1; }
}
