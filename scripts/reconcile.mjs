#!/usr/bin/env node
import { existsSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import { readDatabase } from "./verify.mjs";

const defaultStats = join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode", "deepseek-cache");

/** Read a consistent copy: inspecting never opens the user's live DB for writing. */
export function inspectUnresolved(statsDir, sessionID) {
  if (sessionID !== undefined && !/^[A-Za-z0-9_-]{1,200}$/.test(sessionID)) throw new Error("Invalid session ID");
  const path = join(statsDir, "usage.sqlite");
  if (!existsSync(path)) return { version: 1, sessions: [], resolvedCheckpoints: [], unmatchedSteps: [], deferredCompactions: [], baselineConflicts: [], baselineResolutions: [], lateHistory: [], historyRevisions: [], conflicts: [] };
  return readDatabase(path, (db) => {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map((row) => row.name));
    const sessions = [];
    if (tables.has("unresolved_legacy_usage") && tables.has("session_baseline")) {
      const ids = db.prepare(`SELECT DISTINCT session_id AS id FROM unresolved_legacy_usage
        WHERE (? IS NULL OR session_id = ?) ORDER BY session_id`).all(sessionID ?? null, sessionID ?? null);
      const columns = new Set(db.prepare("PRAGMA table_info(unresolved_legacy_usage)").all().map((row) => row.name));
      const reportingFields = `${columns.has("reported_mask") ? "reported_mask" : "0"} AS reportedMask, ${columns.has("missing_mask") ? "missing_mask" : "63"} AS missingMask`;
      for (const { id } of ids) {
        const baseline = db.prepare(`SELECT cutoff, input, output, reasoning, cache_read AS cacheRead,
          cache_write AS cacheWrite, cost, turns FROM session_baseline WHERE session_id = ?`).get(id);
        const observations = db.prepare(`SELECT message_id AS messageID, provider_id AS providerID,
          model_id AS modelID, request_at AS requestAt, input, output, reasoning,
          cache_read AS cacheRead, cache_write AS cacheWrite, cost, completed, ${reportingFields}
          FROM unresolved_legacy_usage WHERE session_id = ? ORDER BY message_id`).all(id);
        sessions.push({ sessionID: id, baseline, observations });
      }
    }
    let resolvedCheckpoints = [];
    if (tables.has("legacy_message_checkpoint")) {
      const hasEvidence = tables.has("legacy_checkpoint_evidence");
      const evidenceFields = hasEvidence ? "e.evidence, e.imported_at AS importedAt" : "NULL AS evidence, NULL AS importedAt";
      const evidenceJoin = hasEvidence ? "LEFT JOIN legacy_checkpoint_evidence e ON e.session_id = c.session_id AND e.message_id = c.message_id" : "";
      resolvedCheckpoints = db.prepare(`SELECT c.session_id AS sessionID, c.message_id AS messageID, c.input, c.output, c.reasoning,
        c.cache_read AS cacheRead, c.cache_write AS cacheWrite, c.cost, ${evidenceFields}
        FROM legacy_message_checkpoint c ${evidenceJoin} WHERE (? IS NULL OR c.session_id = ?)
        ORDER BY c.session_id, c.message_id`).all(sessionID ?? null, sessionID ?? null);
    }
    let unmatchedSteps = [];
    if (tables.has("unmatched_step_end")) {
      const fields = new Set(db.prepare("PRAGMA table_info(unmatched_step_end)").all().map((row) => row.name));
      const route = ["provider_id", "model_id", "variant", "started"].map((field) => fields.has(field) ? field : `NULL AS ${field}`).join(", ");
      const rows = db.prepare(`SELECT session_id AS sessionID, message_id AS messageID, event_id AS eventID,
        sequence, created, usage_json AS usageJSON, ${route} FROM unmatched_step_end
        WHERE (? IS NULL OR session_id = ?) ORDER BY session_id, sequence`).all(sessionID ?? null, sessionID ?? null);
      unmatchedSteps = rows.map(({ usageJSON, provider_id, model_id, ...row }) => {
        let usage = null;
        try {
          const value = JSON.parse(usageJSON);
          const numeric = (n) => typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null;
          usage = { input: numeric(value?.tokens?.input), output: numeric(value?.tokens?.output),
            reasoning: numeric(value?.tokens?.reasoning), cacheRead: numeric(value?.tokens?.cache?.read),
            cacheWrite: numeric(value?.tokens?.cache?.write), cost: numeric(value?.cost) };
        } catch { /* Keep the record visible even if its stored usage is unreadable. */ }
        return { ...row, providerID: provider_id || null, modelID: model_id || null, usage };
      });
    }
    const deferredCompactions = tables.has("deferred_v2_compaction")
      ? db.prepare(`SELECT session_id AS sessionID, event_id AS eventID, sequence FROM deferred_v2_compaction
          WHERE (? IS NULL OR session_id = ?) ORDER BY session_id, sequence`).all(sessionID ?? null, sessionID ?? null) : [];
    const baselineConflicts = tables.has("legacy_baseline_conflict")
      ? db.prepare(`SELECT c.session_id AS sessionID, c.supplied_json AS suppliedJSON, c.persisted_json AS persistedJSON, b.cutoff AS provisionalCutoff
          FROM legacy_baseline_conflict c LEFT JOIN session_baseline b ON b.session_id = c.session_id
          WHERE (? IS NULL OR c.session_id = ?) ORDER BY c.session_id`).all(sessionID ?? null, sessionID ?? null)
          .map(({ suppliedJSON, persistedJSON, ...row }) => {
            const safe = (json) => {
              try {
                const value = JSON.parse(json);
                return Object.fromEntries(["cutoff", "input", "output", "reasoning", "cacheRead", "cacheWrite", "cost", "turns"]
                  .map((key) => [key, typeof value?.[key] === "number" && Number.isFinite(value[key]) && value[key] >= 0 ? value[key] : null]));
              } catch { return null; }
            };
            return { ...row, supplied: safe(suppliedJSON), persisted: safe(persistedJSON) };
          }) : [];
    const baselineResolutions = tables.has("legacy_baseline_resolution")
      ? db.prepare(`SELECT session_id AS sessionID, selected_json AS selectedJSON, evidence,
          supplied_json AS suppliedJSON, persisted_json AS persistedJSON, resolved_at AS resolvedAt
          FROM legacy_baseline_resolution WHERE (? IS NULL OR session_id = ?) ORDER BY session_id`).all(sessionID ?? null, sessionID ?? null)
          .map(({ selectedJSON, suppliedJSON, persistedJSON, ...row }) => {
            const safe = (json) => {
              try {
                const value = JSON.parse(json);
                return Object.fromEntries(["cutoff", "input", "output", "reasoning", "cacheRead", "cacheWrite", "cost", "turns"]
                  .map((key) => [key, typeof value?.[key] === "number" && Number.isFinite(value[key]) && value[key] >= 0 ? value[key] : null]));
              } catch { return null; }
            };
            return { ...row, selected: safe(selectedJSON), supplied: safe(suppliedJSON), persisted: safe(persistedJSON) };
          }) : [];
    if (tables.has("legacy_baseline_history")) {
      const historyRows = db.prepare(`SELECT session_id AS sessionID, selected_json AS selectedJSON, evidence AS historyEvidence, original_json AS originalJSON
        FROM legacy_baseline_history WHERE (? IS NULL OR session_id = ?)`).all(sessionID ?? null, sessionID ?? null);
      const safePoints = (value) => Array.isArray(value) ? value.map((point) => {
        const safe = (n) => typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null;
        return { turn: safe(point?.turn), at: safe(point?.at), cacheRead: safe(point?.cacheRead), missInput: safe(point?.missInput),
          output: safe(point?.output), cost: safe(point?.cost), hitRate: safe(point?.hitRate) };
      }) : [];
      for (const row of historyRows) {
        const resolution = baselineResolutions.find((item) => item.sessionID === row.sessionID);
        if (!resolution) continue;
        const firstRevision = tables.has("legacy_history_revision") ? db.prepare(`SELECT prior_json AS selectedJSON, prior_evidence AS historyEvidence
          FROM legacy_history_revision WHERE session_id = ? ORDER BY revision LIMIT 1`).get(row.sessionID) : undefined;
        resolution.historyEvidence = firstRevision?.historyEvidence ?? row.historyEvidence;
        try { resolution.selectedHistory = safePoints(JSON.parse(firstRevision?.selectedJSON ?? row.selectedJSON)); } catch { resolution.selectedHistory = []; }
        try {
          const sources = JSON.parse(row.originalJSON);
          resolution.originalHistory = Array.isArray(sources) ? sources.map((source) => ({
            source: source?.source === "ledger" || source?.source === "session" ? source.source : "unknown", points: safePoints(source?.points),
          })) : [];
        } catch { resolution.originalHistory = []; }
      }
    }
    const lateHistory = tables.has("legacy_late_history")
      ? db.prepare(`SELECT session_id AS sessionID, point_json AS pointJSON, first_seen AS firstSeen
          FROM legacy_late_history WHERE (? IS NULL OR session_id = ?) ORDER BY session_id, first_seen`).all(sessionID ?? null, sessionID ?? null)
          .map(({ pointJSON, ...row }) => {
            try {
              const value = JSON.parse(pointJSON);
              const safe = (n) => typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null;
              return { ...row, point: { turn: safe(value?.turn), at: safe(value?.at), cacheRead: safe(value?.cacheRead), missInput: safe(value?.missInput),
                output: safe(value?.output), cost: safe(value?.cost), hitRate: safe(value?.hitRate) } };
            } catch { return { ...row, point: null }; }
          }) : [];
    const historyRevisions = tables.has("legacy_history_revision")
      ? db.prepare(`SELECT session_id AS sessionID, revision, prior_json AS priorJSON, prior_evidence AS priorEvidence,
          selected_json AS selectedJSON, evidence, late_json AS lateJSON, resolved_at AS resolvedAt
          FROM legacy_history_revision WHERE (? IS NULL OR session_id = ?) ORDER BY session_id, revision`).all(sessionID ?? null, sessionID ?? null)
          .map(({ priorJSON, selectedJSON, lateJSON, ...row }) => {
            const safe = (json) => {
              try { const points = JSON.parse(json); return Array.isArray(points) ? points.map((point) => {
                const numeric = (n) => typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : null;
                return { turn: numeric(point?.turn), at: numeric(point?.at), cacheRead: numeric(point?.cacheRead), missInput: numeric(point?.missInput),
                  output: numeric(point?.output), cost: numeric(point?.cost), hitRate: numeric(point?.hitRate) };
              }) : []; } catch { return []; }
            };
            return { ...row, priorHistory: safe(priorJSON), selectedHistory: safe(selectedJSON), lateHistory: safe(lateJSON) };
          }) : [];
    let conflicts = [];
    if (tables.has("usage_conflict")) {
      const rows = db.prepare(`SELECT session_id AS sessionID, message_id AS messageID, observed_json AS observedJSON, first_seen AS firstSeen
        FROM usage_conflict WHERE (? IS NULL OR session_id = ?) ORDER BY session_id, message_id, first_seen`).all(sessionID ?? null, sessionID ?? null);
      conflicts = rows.map(({ observedJSON, ...row }) => {
        let observed = null;
        try {
          const value = JSON.parse(observedJSON);
          const text = (item) => typeof item === "string" && item.length <= 200 ? item : null;
          const numeric = (item) => typeof item === "number" && Number.isFinite(item) && item >= 0 ? item : null;
          observed = { providerID: text(value?.providerID), modelID: text(value?.modelID), variant: text(value?.variant),
            kind: text(value?.kind), input: numeric(value?.input), output: numeric(value?.output), reasoning: numeric(value?.reasoning),
            cacheRead: numeric(value?.cacheRead), cacheWrite: numeric(value?.cacheWrite), cost: numeric(value?.cost), reportedMask: numeric(value?.reportedMask) };
        } catch { /* Keep an unreadable conflict visible without printing arbitrary contents. */ }
        return { ...row, observed };
      });
    }
    return { version: 1, sessions, resolvedCheckpoints, unmatchedSteps, deferredCompactions, baselineConflicts, baselineResolutions, lateHistory, historyRevisions, conflicts };
  });
}

export async function applyCheckpoints(statsDir, file) {
  if (!existsSync(join(statsDir, "usage.sqlite"))) throw new Error("No usage ledger exists in that statistics directory");
  if (statSync(file).size > 16 * 1024 * 1024) throw new Error("Checkpoint file exceeds 16 MiB");
  const document = JSON.parse(readFileSync(file, "utf8"));
  if (!document || typeof document !== "object" || document.version !== 1 ||
      typeof document.sessionID !== "string" || !Array.isArray(document.checkpoints)) throw new Error("Invalid checkpoint document");
  const { UsageLedger } = await import("../dist/src/usage-ledger.js");
  const ledger = new UsageLedger(statsDir);
  let result;
  try { result = ledger.importLegacyCheckpoints(document.sessionID, document.checkpoints); }
  finally { ledger.close(); }

  const reportsRefreshed = await refreshReports(statsDir, document.sessionID);
  return { ...result, reportsRefreshed };
}

async function refreshReports(statsDir, sessionID) {
  let reportsRefreshed = false;
  try {
    const [{ StatsStore }, { createLogger }] = await Promise.all([
      import("../dist/src/store.js"), import("../dist/src/log.js"),
    ]);
    const store = new StatsStore({ dir: statsDir, logger: createLogger({ dir: statsDir }) });
    try {
      const stats = store.read(sessionID);
      if (stats) { store.put(stats); reportsRefreshed = store.flush(sessionID); }
    } finally { store.close(); }
  } catch { /* The committed ledger remains available for the next report refresh. */ }
  return reportsRefreshed;
}

export async function resolveOrder(statsDir, file) {
  if (statSync(file).size > 16 * 1024 * 1024) throw new Error("Order evidence file exceeds 16 MiB");
  const doc = JSON.parse(readFileSync(file, "utf8"));
  if (!doc || doc.version !== 1 || typeof doc.sessionID !== "string") throw new Error("Invalid order evidence document");
  const { UsageLedger } = await import("../dist/src/usage-ledger.js");
  const ledger = new UsageLedger(statsDir);
  try { return { applied: ledger.importV2Order(doc.sessionID, doc.events, doc.evidence) }; }
  finally { ledger.close(); }
}

export async function resolveBaseline(statsDir, file) {
  if (!existsSync(join(statsDir, "usage.sqlite"))) throw new Error("No usage ledger exists in that statistics directory");
  if (statSync(file).size > 16 * 1024 * 1024) throw new Error("Baseline file exceeds 16 MiB");
  const document = JSON.parse(readFileSync(file, "utf8"));
  if (!document || typeof document !== "object" || document.version !== 1 || typeof document.sessionID !== "string" ||
      !document.baseline || typeof document.baseline !== "object" || typeof document.evidence !== "string") throw new Error("Invalid baseline document");
  const { UsageLedger } = await import("../dist/src/usage-ledger.js");
  const ledger = new UsageLedger(statsDir);
  let result;
  try { result = ledger.resolveLegacyBaseline(document.sessionID, document.baseline, document.evidence, document.history); }
  finally { ledger.close(); }
  const reportsRefreshed = await refreshReports(statsDir, document.sessionID);
  return { ...result, reportsRefreshed };
}

export async function resolveHistory(statsDir, file) {
  if (!existsSync(join(statsDir, "usage.sqlite"))) throw new Error("No usage ledger exists in that statistics directory");
  if (statSync(file).size > 16 * 1024 * 1024) throw new Error("History file exceeds 16 MiB");
  const document = JSON.parse(readFileSync(file, "utf8"));
  if (!document || typeof document !== "object" || document.version !== 1 || typeof document.sessionID !== "string" ||
      !document.history || typeof document.history !== "object") throw new Error("Invalid history document");
  const { UsageLedger } = await import("../dist/src/usage-ledger.js");
  const ledger = new UsageLedger(statsDir);
  let result;
  try { result = ledger.resolveLateHistory(document.sessionID, document.history); }
  finally { ledger.close(); }
  const reportsRefreshed = await refreshReports(statsDir, document.sessionID);
  return { ...result, reportsRefreshed };
}

export async function runReconcile(args = process.argv.slice(2)) {
  const [command, ...rest] = args;
  const { values } = parseArgs({ args: rest, options: {
    "stats-dir": { type: "string" }, session: { type: "string" }, file: { type: "string" }, help: { type: "boolean" },
  } });
  if (!command || command === "help" || values.help) {
    console.log(`CacheSnipe reconciliation\n\n  inspect [--stats-dir DIR] [--session ID]\n  apply --file CHECKPOINT.json [--stats-dir DIR]\n  resolve-baseline --file BASELINE.json [--stats-dir DIR]\n  resolve-order --file ORDER.json [--stats-dir DIR]\n  resolve-history --file HISTORY.json [--stats-dir DIR]\n\nInspection produces JSON without prompt contents. Apply only independently verified cutover counters; the source text records your evidence and is not independently verified by CacheSnipe.\nCheckpoint format: {"version":1,"sessionID":"...","checkpoints":[{"messageID":"...","included":{"input":0,"output":0,"reasoning":0,"cacheRead":0,"cacheWrite":0,"cost":0},"evidence":"source identifier"}]}\nBaseline format: {"version":1,"sessionID":"...","baseline":{"cutoff":0,"input":0,"output":0,"reasoning":0,"cacheRead":0,"cacheWrite":0,"cost":0,"turns":0},"evidence":"source identifier"}\nThe independently verified baseline must use the existing cutover timestamp shown by inspect; changing it requires separate reconciliation. If historic turns conflict, include history: {"evidence":"source identifier","points":[{"turn":1,"at":0,"cacheRead":0,"missInput":0,"output":0,"cost":0,"hitRate":null}]}. Original histories are archived in the ledger.\nLate-history format: {"version":1,"sessionID":"...","history":{"evidence":"source identifier","points":[]}}`);
    return 0;
  }
  const dir = values["stats-dir"] ?? defaultStats;
  if (command === "inspect") {
    if (values.file) throw new Error("--file applies only to checkpoint imports");
    console.log(JSON.stringify(inspectUnresolved(dir, values.session), null, 2));
  } else if (command === "apply") {
    if (!values.file || values.session) throw new Error("apply requires --file and takes the session ID from that document");
    console.log(JSON.stringify(await applyCheckpoints(dir, values.file), null, 2));
  } else if (command === "resolve-order") {
    if (!values.file || values.session) throw new Error("resolve-order requires --file");
    console.log(JSON.stringify(await resolveOrder(dir, values.file), null, 2));
  } else if (command === "resolve-baseline") {
    if (!values.file || values.session) throw new Error("resolve-baseline requires --file and takes the session ID from that document");
    console.log(JSON.stringify(await resolveBaseline(dir, values.file), null, 2));
  } else if (command === "resolve-history") {
    if (!values.file || values.session) throw new Error("resolve-history requires --file and takes the session ID from that document");
    console.log(JSON.stringify(await resolveHistory(dir, values.file), null, 2));
  } else throw new Error(`Unknown reconciliation command: ${command}`);
  return 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try { process.exitCode = await runReconcile(); }
  catch (error) { console.error(`CacheSnipe reconciliation: ${error instanceof Error ? error.message : String(error)}`); process.exitCode = 1; }
}
