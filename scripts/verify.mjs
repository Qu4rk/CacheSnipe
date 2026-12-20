#!/usr/bin/env node
import { constants, copyFileSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { pathToFileURL } from "node:url";

const defaultData = join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "opencode");

function signature(path) {
  const stat = statSync(path, { bigint: true, throwIfNoEntry: false });
  return stat && `${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

export function readDatabase(path, read) {
  const wal = `${path}-wal`;
  const original = () => [signature(path), signature(wal)].join("|");
  for (let attempt = 0; attempt < 3; attempt++) {
    const before = original();
    const liveWal = (statSync(wal, { throwIfNoEntry: false })?.size ?? 0) > 0;
    const scratch = liveWal ? mkdtempSync(join(tmpdir(), "cachesnipe-verify-")) : undefined;
    try {
      let source;
      if (scratch) {
        source = join(scratch, "snapshot.db");
        copyFileSync(path, source, constants.COPYFILE_FICLONE);
        copyFileSync(wal, `${source}-wal`, constants.COPYFILE_FICLONE);
      } else {
        const url = pathToFileURL(path);
        url.searchParams.set("immutable", "1");
        source = url.href;
      }
      if (before !== original()) continue;
      const db = new DatabaseSync(source, { readOnly: true });
      try {
        db.exec("BEGIN");
        const result = read(db);
        if (scratch || before === original()) return result;
      } finally {
        db.close();
      }
    } catch (error) {
      if (before === original()) throw error;
    } finally {
      if (scratch) rmSync(scratch, { recursive: true, force: true });
    }
  }
  throw new Error("OpenCode is updating its database. Try verification after the session is idle.");
}

function inOrder(a, b) {
  return a.time - b.time || (a.seq ?? 0) - (b.seq ?? 0);
}

function readSession(db, tables, id) {
  const rows = new Map();
  const markers = [];
  if (tables.has("message")) {
    for (const row of db.prepare(`
      SELECT id, time_created AS time, json_extract(data, '$.providerID') AS provider,
        json_extract(data, '$.modelID') AS model, json_extract(data, '$.tokens') AS tokens,
        json_extract(data, '$.cost') AS cost
      FROM message WHERE session_id = ?
        AND json_extract(data, '$.role') = 'assistant'
        AND json_extract(data, '$.error') IS NULL AND json_extract(data, '$.time.completed') IS NOT NULL
      ORDER BY time_created, id
    `).iterate(id)) rows.set(row.id, row);
    if (tables.has("part")) {
      markers.push(...db.prepare(`
        SELECT time_created AS time, 'compaction' AS type FROM part
        WHERE session_id = ? AND json_extract(data, '$.type') = 'compaction'
      `).all(id));
    }
  }
  if (tables.has("session_message")) {
    for (const row of db.prepare(`
      SELECT id, seq, time_created AS time, type,
        json_extract(data, '$.model.providerID') AS provider, json_extract(data, '$.model.id') AS model,
        json_extract(data, '$.model.variant') AS variant, json_extract(data, '$.tokens') AS tokens,
        json_extract(data, '$.cost') AS cost
      FROM session_message WHERE session_id = ? AND
        (type = 'model-switched' OR
         (type = 'compaction' AND json_extract(data, '$.status') = 'completed') OR
         (type = 'assistant' AND json_extract(data, '$.error') IS NULL AND
          (json_extract(data, '$.finish') IS NOT NULL OR json_extract(data, '$.time.completed') IS NOT NULL)))
      ORDER BY seq
    `).iterate(id)) {
      if (row.type === "assistant") {
        if (numericUsage(row)) rows.set(row.id, row);
      } else markers.push(row);
    }
  }
  return { rows: [...rows.values()], markers };
}

function numericUsage(row) {
  if (!row.tokens) return undefined;
  const { input, output, reasoning, cache } = JSON.parse(row.tokens) ?? {};
  const num = (n) => typeof n === "number" && Number.isFinite(n) && n >= 0 ? n : 0;
  const cacheAvailable = Number.isFinite(cache?.read) && cache.read >= 0 && Number.isFinite(input) && input >= 0;
  const writeAvailable = Number.isFinite(cache?.write) && cache.write >= 0;
  const cacheRead = num(cache?.read);
  const missInput = num(input);
  const values = { cacheRead, missInput, cacheWrite: num(cache?.write), output: num(output), reasoning: num(reasoning), cost: num(row.cost) };
  if (Object.values(values).every((n) => n === 0)) return undefined;
  return { ...values, cacheAvailable, writeAvailable, hitRate: !cacheAvailable || cacheRead + missInput === 0 ? null : cacheRead / (cacheRead + missInput) };
}

function candidates(db, tables, directory) {
  const query = (table) => db.prepare(
    `SELECT id AS session, time_updated AS time FROM ${table}${directory ? " WHERE directory = ?" : ""} ORDER BY time_updated DESC LIMIT 200`,
  ).all(...(directory ? [directory] : []));
  const sessions = ["session", "session_v2"].flatMap((table) => tables.has(table) ? query(table) : []);
  if (sessions.length || directory) return sessions;
  return ["message", "session_message"].flatMap((table) => tables.has(table) ? db.prepare(
    `SELECT session_id AS session, max(time_created) AS time FROM ${table} GROUP BY session_id ORDER BY time DESC LIMIT 200`,
  ).all() : []);
}

export function verifyDatabase({ path, sessionID, directory, statsDir, minHit, requireMatch = false, rejectColdResets = false }) {
  if (sessionID && !/^[a-zA-Z0-9_-]+$/.test(sessionID)) throw new Error("Invalid session ID");
  let id;
  const selection = readDatabase(path, (db) => {
    const tables = new Set(db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table'").all().map((row) => row.name));
    const sessions = sessionID ? [sessionID]
      : [...new Set(candidates(db, tables, directory).sort((a, b) => b.time - a.time).map((row) => row.session))];
    for (const candidate of sessions) {
      const record = readSession(db, tables, candidate);
      if (record.rows.some(numericUsage)) {
        id = candidate;
        return record;
      }
    }
    return undefined;
  });
  if (!selection || !id || !/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error("No completed OpenCode usage found");
  const markers = selection.markers.sort(inOrder);
  const rows = selection.rows.sort((a, b) => inOrder(a, b) || a.id.localeCompare(b.id));
  let previous;
  let previousRow;
  let markerIndex = 0;
  let segment = 0;
  const turns = [];
  for (const row of rows) {
    const usage = numericUsage(row);
    if (!usage) continue;
    const route = [row.provider, row.model].join("/") + (row.variant ? `#${row.variant}` : "");
    const boundary = new Set();
    while (markers[markerIndex] && inOrder(markers[markerIndex], row) <= 0) {
      if (previousRow && inOrder(markers[markerIndex], previousRow) >= 0) boundary.add(markers[markerIndex].type);
      markerIndex++;
    }
    if (previous && previous.route !== route) boundary.add("model-switched");
    const first = !previous || boundary.size > 0;
    if (first) segment++;
    const change = first || usage.hitRate === null || previous.hitRate === null
      ? null : usage.cacheRead - previous.cacheRead;
    previous = { turn: turns.length + 1, time: row.time, route, segment, first, boundary: [...boundary], cacheReadChange: change, ...usage };
    previousRow = row;
    turns.push(previous);
  }
  const total = (key, records = turns) => records.reduce((sum, row) => sum + row[key], 0);
  const warm = turns.filter((turn) => !turn.first && turn.cacheAvailable);
  const warmRead = total("cacheRead", warm);
  const warmInput = warmRead + total("missInput", warm);
  const warmHit = warmInput ? warmRead / warmInput : null;
  const totals = { cacheRead: total("cacheRead"), missInput: total("missInput"), cacheWrite: total("cacheWrite"), cost: total("cost"), turns: turns.length };
  const failures = [];
  if (minHit !== undefined && (warmHit === null || warmHit < minHit)) {
    failures.push(warmHit === null ? "No comparable warm input to evaluate --min-hit" : `Warm cached input share is below ${(minHit * 100).toFixed(1)}%`);
  }
  if (rejectColdResets) {
    for (const turn of warm) {
      if (turn.cacheRead === 0 && turn.cacheReadChange < 0 && turn.missInput > 0) {
        failures.push(`Turn ${turn.turn} has zero cached input after a hit with no recorded segment boundary`);
      }
    }
  }
  let comparison = "missing";
  try {
    const plugin = JSON.parse(readFileSync(join(statsDir, "sessions", `${id}.json`), "utf8"));
    comparison = "matched";
    const fields = ["turns", "cacheRead", "missInput", "cacheWrite"];
    if (!fields.every((field) => Number.isFinite(plugin[field]) && plugin[field] >= 0)) {
      comparison = "unreadable";
    } else if (plugin.turns !== totals.turns ||
      [plugin.accountingUnresolved, plugin.conflictingSteps, plugin.unmatchedSteps].some(n => n !== undefined && (!Number.isSafeInteger(n) || n !== 0)) ||
      ["input", "cacheRead", "cacheWrite"].some(field => plugin.coverage?.[field] !== "complete") ||
      turns.some((turn) => !turn.cacheAvailable)) {
      comparison = "partial";
    } else {
      const writesComparable = turns.every((turn) => turn.writeAvailable);
      if (!writesComparable) comparison = "partial";
      for (const field of writesComparable ? ["cacheRead", "missInput", "cacheWrite"] : ["cacheRead", "missInput"]) {
        const expected = totals[field];
        const actual = plugin[field] ?? 0;
        if (Math.abs(actual - expected) > Math.max(actual, expected) * 0.01) {
          comparison = "mismatch";
          failures.push(`CacheSnipe ${field} differs from the OpenCode database (${actual} versus ${expected})`);
        }
      }
    }
  } catch (error) {
    if (error.code !== "ENOENT") comparison = "unreadable";
  }
  if (requireMatch && comparison !== "matched" && comparison !== "mismatch") {
    failures.push(`No comparable CacheSnipe record (${comparison})`);
  }
  const drops = turns.reduce((sum, turn) => sum + Math.max(0, -(turn.cacheReadChange ?? 0)), 0);
  return { sessionID: id, turns, totals, warmHit, segments: segment, drops, comparison, failures };
}

export function runVerify(args = process.argv.slice(2)) {
  const { values } = parseArgs({ args, options: {
    session: { type: "string" }, directory: { type: "string" }, db: { type: "string" },
    "stats-dir": { type: "string" }, "min-hit": { type: "string" }, json: { type: "boolean" },
    "require-match": { type: "boolean" }, "reject-cold-resets": { type: "boolean" }, help: { type: "boolean" },
  } });
  if (values.help) {
    console.log("CacheSnipe verify [--db PATH] [--session ID | --directory PATH] [--stats-dir PATH] [--min-hit RATIO] [--require-match] [--reject-cold-resets] [--json]");
    return 0;
  }
  const minimum = values["min-hit"] === undefined ? undefined : Number(values["min-hit"]);
  if (minimum !== undefined && (!Number.isFinite(minimum) || values["min-hit"].trim() === "" || minimum < 0 || minimum > 1)) {
    throw new Error("--min-hit must be a ratio between 0 and 1");
  }
  if (values.session && values.directory) throw new Error("Select either --session or --directory");
  const report = verifyDatabase({
    path: values.db ?? join(defaultData, "opencode.db"), sessionID: values.session, directory: values.directory,
    statsDir: values["stats-dir"] ?? join(defaultData, "deepseek-cache"), minHit: minimum, requireMatch: values["require-match"],
    rejectColdResets: values["reject-cold-resets"],
  });
  if (values.json) console.log(JSON.stringify(report, null, 2));
  else {
    console.log(`CacheSnipe verification for ${report.sessionID}`);
    console.log(`${report.totals.turns} turns in ${report.segments} cache segments`);
    for (const turn of report.turns) {
      const marker = turn.boundary.length ? ` [${turn.boundary.join(", ")}]` : "";
      const usage = turn.cacheAvailable ? `${turn.cacheRead} cached / ${turn.missInput} uncached` : "cache counters unavailable";
      console.log(`  ${turn.turn} ${turn.route}  ${usage}${marker}`);
    }
    console.log(`Warm cached input share ${report.warmHit === null ? "unavailable" : (report.warmHit * 100).toFixed(1) + "%"}`);
    console.log(`Cache read drops within segments ${report.drops} tokens`);
    console.log(`CacheSnipe comparison ${report.comparison}`);
    for (const failure of report.failures) console.log(`FAIL  ${failure}`);
  }
  return report.failures.length ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = runVerify();
  } catch (error) {
    console.error(error.message);
    process.exitCode = 2;
  }
}
