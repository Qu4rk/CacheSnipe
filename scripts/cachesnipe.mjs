#!/usr/bin/env node
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { runBenchmark } from "./benchmark.mjs";
import { runArchive } from "./archive.mjs";
import { runVerify } from "./verify.mjs";
import { catalog, defaultConfigDir, doctor, explain } from "./diagnostics.mjs";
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

/** Aggregate only observed route segments; leave unexplained session totals unallocated. */
export function compareSessions(sessions, groupBy) {
  if (groupBy !== "model" && groupBy !== "provider") throw new Error("--group-by must be model or provider");
  const groups = new Map();
  const unknownKey = JSON.stringify(["unallocated"]);
  const make = (label, unallocated) => ({ label, unallocated, input: { sum: 0, known: false, partial: false }, cacheRead: { sum: 0, known: false, partial: false } });
  const add = (key, label, field, value, status) => {
    const group = groups.get(key) ?? make(label, key === unknownKey);
    groups.set(key, group);
    const metric = group[field];
    if (value === null || status === "unavailable") { metric.partial = true; return; }
    const next = metric.sum + value;
    if (!Number.isSafeInteger(next)) throw new Error("Comparison token total exceeds safe integer range");
    metric.sum = next; metric.known = true;
    if (status !== "complete") metric.partial = true;
  };
  const addUnallocated = (field, value, status) => add(unknownKey, "unallocated (no route attribution)", field, value, status);
  for (const session of sessions) {
    if (!session.segments.length) {
      for (const field of ["cacheRead", "input"]) addUnallocated(field, session[field], session.coverage[field]);
      continue;
    }
    for (const segment of session.segments) {
      const assigned = segment.providerID !== null && (groupBy === "provider" || segment.modelID !== null);
      const key = assigned ? JSON.stringify(["route", segment.providerID, ...(groupBy === "model" ? [segment.modelID, segment.variant] : [])]) : unknownKey;
      const label = !assigned ? "unallocated (no route attribution)" : groupBy === "provider" ? `provider=${segment.providerID}` : `provider=${segment.providerID} model=${segment.modelID} variant=${segment.variant ?? "(none)"}`;
      for (const field of ["cacheRead", "input"]) add(key, label, field, segment[field], segment.coverage[field]);
    }
    const residual = {};
    for (const field of ["cacheRead", "input"]) {
      const available = session[field] !== null && session.coverage[field] === "complete" && session.segments.every((segment) => segment[field] !== null && segment.coverage[field] === "complete");
      let observed = 0;
      if (available) for (const segment of session.segments) {
        observed += segment[field];
        if (!Number.isSafeInteger(observed)) throw new Error("Comparison token total exceeds safe integer range");
      }
      if (available && observed > session[field]) throw new Error("Inconsistent segment totals in snapshot");
      residual[field] = available ? session[field] - observed : null;
    }
    if (Object.values(residual).some((value) => value === null || value > 0)) {
      for (const field of ["cacheRead", "input"]) addUnallocated(field, residual[field], residual[field] === null ? "unavailable" : "complete");
    }
  }
  return [...groups.values()].map((group) => {
    const finish = (metric) => {
      if (!metric.known || (metric.partial && metric.sum === 0)) return { value: null, coverage: "unavailable" };
      return { value: metric.sum, coverage: metric.partial ? "partial" : "complete" };
    };
    return { label: group.label, unallocated: group.unallocated, input: finish(group.input), cacheRead: finish(group.cacheRead) };
  }).sort((a, b) => a.unallocated !== b.unallocated ? Number(a.unallocated) - Number(b.unallocated) : a.label.localeCompare(b.label));
}

export function runCli(args = process.argv.slice(2)) {
  if (args[0] === "benchmark") return runBenchmark(args.slice(1));
  if (args[0] === "reset") return runArchive(args.slice(1));
  if (args[0] === "verify") {
    return runVerify(args.slice(1));
  }
  if (["doctor", "models", "why"].includes(args[0])) {
    const [command, ...rest] = args;
    const { values } = parseArgs({ args: rest, options: {
      "config-dir": { type: "string" }, "stats-dir": { type: "string" }, session: { type: "string" }, help: { type: "boolean" },
    } });
    if (values.help) { console.log("cachesnipe doctor [--config-dir DIR] [--stats-dir DIR]\ncachesnipe models\ncachesnipe why --session ID [--stats-dir DIR]"); return 0; }
    if (command === "doctor") {
      if (values.session) throw new Error("--session is only supported by why");
      const checks = doctor(values["config-dir"] ?? defaultConfigDir(), values["stats-dir"] ?? defaultDir());
      for (const check of checks) console.log(`${check.status}  ${check.name}  ${check.detail ?? ""}`);
      return checks.some(c => c.status === "error") ? 1 : 0;
    }
    if (command === "models") {
      if (values.session || values["config-dir"] || values["stats-dir"]) throw new Error("models accepts no paths or session");
      console.log(`Direct DeepSeek catalog verified ${catalog.verifiedOn}; prices USD per million tokens.`);
      for (const [id, model] of Object.entries(catalog.models)) console.log(`${id} (${model.version}) input ${model.offPeak.input} cache read ${model.offPeak.cacheRead} output ${model.offPeak.output} off peak`);
      console.log("Catalog entries do not establish availability on your provider.");
      return 0;
    }
    if (!values.session || values["config-dir"]) throw new Error("why requires --session ID");
    const snapshot = loadSnapshot(values["stats-dir"] ?? defaultDir());
    const session = snapshot.sessions.find(s => s.sessionID === values.session);
    if (!session) throw new Error("Session not found in stored snapshot");
    console.log("Stored segment totals may lag active sessions. Differences alone cannot establish cause.");
    for (const line of explain(session)) console.log(line);
    return 0;
  }
  if (args.length === 0 || args[0] === "--help" || args[0] === "help") {
    console.log("CacheSnipe\n\n  cachesnipe benchmark [--binary opencode] [--send]\n  cachesnipe reset --stats-dir DIR [--apply --offline]\n  cachesnipe verify [--session ID] [--db PATH] [--json]\n  cachesnipe doctor [--config-dir DIR] [--stats-dir DIR]\n  cachesnipe models\n  cachesnipe why --session ID [--stats-dir DIR]\n  cachesnipe stats [--last Nd] [--stats-dir DIR]\n  cachesnipe compare --group-by model|provider [--last Nd] [--stats-dir DIR]\n  cachesnipe export --format json [--stats-dir DIR]\n\nReads stored snapshots; active sessions may not yet be reflected. --last filters whole sessions by last update.");
    return 0;
  }
  const [command, ...rest] = args;
  if (command !== "stats" && command !== "export" && command !== "compare") throw new Error(`Unknown command: ${command}`);
  const { values } = parseArgs({ args: rest, options: { "stats-dir": { type: "string" }, last: { type: "string" }, format: { type: "string" }, "group-by": { type: "string" }, help: { type: "boolean" } } });
  if (values.help) {
    console.log(command === "stats" ? "cachesnipe stats [--last Nd] [--stats-dir DIR]" : command === "compare" ? "cachesnipe compare --group-by model|provider [--last Nd] [--stats-dir DIR]" : "cachesnipe export --format json [--stats-dir DIR]");
    return 0;
  }
  if (command !== "compare" && values["group-by"] !== undefined) throw new Error("--group-by is only supported by compare");
  if (command === "compare" && !["model", "provider"].includes(values["group-by"])) throw new Error("compare requires --group-by model or provider");
  if (command !== "export" && values.format !== undefined) throw new Error("--format is only supported by export");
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
  const comparisonLines = command === "compare" && snapshot.present && sessions.length ? compareSessions(sessions, values["group-by"]).map((group) => {
    const complete = group.input.coverage === "complete" && group.cacheRead.coverage === "complete";
    const denominator = complete ? group.input.value + group.cacheRead.value : null;
    if (denominator !== null && !Number.isSafeInteger(denominator)) throw new Error("Comparison token total exceeds safe integer range");
    const rate = denominator !== null && denominator > 0 ? `${(100 * group.cacheRead.value / denominator).toFixed(1)}%` : "unavailable";
    const rateLabel = group.unallocated ? "unallocated cache share" : "observed segment cache share";
    return `${group.label}  cache read ${formatMetric(group.cacheRead.value, group.cacheRead.coverage)}  miss input ${formatMetric(group.input.value, group.input.coverage)}  ${rateLabel} ${rate}`;
  }) : [];
  console.log("Stored snapshot; active sessions may not yet be reflected. --last filters whole sessions by last update.");
  if (snapshot.capturedAt !== null) console.log(`Snapshot modified ${new Date(snapshot.capturedAt).toISOString()}.`);
  if (lastMs !== undefined) {
    const missingTimes = snapshot.sessions.filter((session) => session.updatedAt === null).length;
    if (missingTimes) console.log(`${missingTimes} session(s) excluded because their last update is unavailable.`);
  }
  if (!snapshot.present) { console.log("No aggregate snapshot found."); return 0; }
  if (sessions.length === 0) { console.log("No sessions match."); return 0; }
  if (command === "compare") {
    console.log("Route totals use observed segments; unallocated values are not assigned to a model. This is not a controlled improvement measurement.");
    for (const line of comparisonLines) console.log(line);
    return 0;
  }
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
  catch (error) { console.error(`CacheSnipe: ${error instanceof Error ? error.message : String(error)}`); process.exitCode = process.argv[2] === "verify" ? 2 : 1; }
}
