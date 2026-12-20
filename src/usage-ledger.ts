import { acquireStoreLease } from "./store-lease.js";
import type { DatabaseSync as NodeDatabase } from "node:sqlite";
import { join } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { REPORTED, isValidSessionID, type TurnPoint, type Usage, type UsageCoverage, type UsageFields, type UsageSegment } from "./types.js";

type LedgerRow = {
  input: number;
  output: number;
  reasoning: number;
  cacheRead: number;
  cacheWrite: number;
  cost: number;
  completed: number;
  turnIndex: number;
  reportedMask: number;
  missingMask: number;
  kind: string;
  providerID: string;
  modelID: string;
  variant: string;
};

export type UsageTotals = UsageFields & { turns: number };
export type LegacyBaseline = UsageTotals & { cutoff: number };
export type LegacyHistoryEvidence = { evidence: string; points: TurnPoint[] };
export type LegacyCheckpoint = { messageID: string; included: UsageFields; evidence: string };
function normalizeLegacyHistory(history: LegacyHistoryEvidence, maxTurns: number): string {
  if (!history || typeof history.evidence !== "string" || !history.evidence.trim() || history.evidence.length > 1000 || history.evidence.includes("\0") ||
      !Array.isArray(history.points) || history.points.length > 200) throw new Error("Invalid historical evidence");
  const points: TurnPoint[] = [];
  let previousTurn = 0;
  for (const point of history.points) {
    if (!point || typeof point !== "object" || point.messageID !== undefined || !Number.isSafeInteger(point.turn) || point.turn <= previousTurn || point.turn > maxTurns ||
        !Number.isSafeInteger(point.at) || point.at < 0 || [point.cacheRead, point.missInput, point.output].some((n) => !Number.isSafeInteger(n) || n < 0) ||
        typeof point.cost !== "number" || !Number.isFinite(point.cost) || point.cost < 0 ||
        !(point.hitRate === null || (typeof point.hitRate === "number" && Number.isFinite(point.hitRate) && point.hitRate >= 0 && point.hitRate <= 1))) throw new Error("Invalid historical evidence point");
    previousTurn = point.turn;
    points.push({ turn: point.turn, at: point.at, cacheRead: point.cacheRead, missInput: point.missInput, output: point.output, cost: point.cost, hitRate: point.hitRate });
  }
  return JSON.stringify(points);
}

function validateLegacyHistoryTotals(selected: string, baseline: { input: number; output: number; cacheRead: number; cost: number }): void {
  const points = JSON.parse(selected) as TurnPoint[];
  const total = points.reduce((sum, point) => ({ input: sum.input + point.missInput, output: sum.output + point.output,
    cacheRead: sum.cacheRead + point.cacheRead, cost: sum.cost + point.cost }), { input: 0, output: 0, cacheRead: 0, cost: 0 });
  if (total.input > baseline.input || total.output > baseline.output || total.cacheRead > baseline.cacheRead || total.cost > baseline.cost + 1e-12) {
    throw new Error("Historical evidence exceeds verified baseline totals");
  }
}

export type UsageObservation = {
  totals: UsageTotals;
  delta: UsageFields;
  newTurn: boolean;
  finalized: boolean;
  unresolved: boolean;
  messageTotal: UsageFields;
  previouslyFinalized: boolean;
  legacyContribution: boolean;
  turnIndex: number;
  reportedMask: number;
  reportingChanged: boolean;
  conflict: boolean;
};

// OpenCode currently embeds Bun versions that do not implement node:sqlite.
// Both drivers expose the synchronous exec/prepare/get/all/run surface used here.
const sqliteModuleName = process.versions["bun"] ? "bun:sqlite" : "node:sqlite";
const sqliteModule = await import(sqliteModuleName);
const Database = (process.versions["bun"] ? sqliteModule.Database : sqliteModule.DatabaseSync) as typeof NodeDatabase;

function stepUsageSnapshot(json: string): Record<string, unknown> {
  const value = JSON.parse(json) as { tokens?: { input?: unknown; output?: unknown; reasoning?: unknown; cache?: { read?: unknown; write?: unknown } }; cost?: unknown };
  const numeric = (item: unknown): number | null => typeof item === "number" && Number.isFinite(item) && item >= 0 ? item : null;
  return { input: numeric(value?.tokens?.input), output: numeric(value?.tokens?.output), reasoning: numeric(value?.tokens?.reasoning),
    cacheRead: numeric(value?.tokens?.cache?.read), cacheWrite: numeric(value?.tokens?.cache?.write), cost: numeric(value?.cost) };
}

const emptyFields = (): UsageFields => ({ input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0 });

/**
 * Stores per-message cumulative usage transactionally. Duplicate and delayed
 * observations cannot reduce a message's counters or count it twice.
 */
export class UsageLedger {
  private readonly db: NodeDatabase;
  private readonly directory: string;
  private globalSnapshotActive = false;

  private releaseLease: () => void;

  constructor(directory: string) {
    this.releaseLease = acquireStoreLease(directory);
    let opened: NodeDatabase | undefined;
    try {
    this.directory = directory;
    this.db = opened = new Database(join(directory, "usage.sqlite"));
    this.db.exec("PRAGMA busy_timeout = 5000");
    let version = this.db.prepare("PRAGMA user_version").get() as { user_version: number };
    if (version.user_version > 19) {
      throw new Error(`Unsupported usage ledger version ${version.user_version}`);
    }
    // journal_mode can report SQLITE_BUSY immediately when several new
    // processes initialize the same file, even with busy_timeout configured.
    const deadline = Date.now() + 5000;
    for (;;) {
      try {
        this.db.exec("PRAGMA journal_mode = WAL");
        break;
      } catch (error) {
        if (!(error instanceof Error) || !error.message.includes("database is locked") || Date.now() >= deadline) {
              throw error;
        }
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
      }
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      // Another process may have migrated while this connection waited for the lock.
      version = this.db.prepare("PRAGMA user_version").get() as { user_version: number };
      if (version.user_version > 19) throw new Error(`Unsupported usage ledger version ${version.user_version}`);
      this.db.exec(`
      CREATE TABLE IF NOT EXISTS legacy_baseline_conflict (
        session_id TEXT PRIMARY KEY, supplied_json TEXT NOT NULL, persisted_json TEXT NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS legacy_baseline_resolution (
        session_id TEXT PRIMARY KEY, selected_json TEXT NOT NULL, evidence TEXT NOT NULL,
        supplied_json TEXT NOT NULL, persisted_json TEXT NOT NULL, resolved_at INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS legacy_baseline_history (
        session_id TEXT PRIMARY KEY, selected_json TEXT NOT NULL, evidence TEXT NOT NULL, original_json TEXT NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS legacy_late_history (
        session_id TEXT NOT NULL, point_json TEXT NOT NULL, first_seen INTEGER NOT NULL,
        PRIMARY KEY (session_id, point_json)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS legacy_history_revision (
        session_id TEXT NOT NULL, revision INTEGER NOT NULL, prior_json TEXT NOT NULL, prior_evidence TEXT NOT NULL,
        selected_json TEXT NOT NULL, evidence TEXT NOT NULL, late_json TEXT NOT NULL, resolved_at INTEGER NOT NULL,
        PRIMARY KEY(session_id, revision)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS session_metadata (
        session_id TEXT PRIMARY KEY,
        snapshot TEXT NOT NULL,
        last_usage_at INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS step_start (
        session_id TEXT NOT NULL, message_id TEXT NOT NULL, event_id TEXT NOT NULL,
        sequence INTEGER NOT NULL, started INTEGER NOT NULL, provider_id TEXT NOT NULL,
        model_id TEXT NOT NULL, variant TEXT NOT NULL, ended_event_id TEXT NOT NULL DEFAULT '', directory TEXT NOT NULL DEFAULT '',
        PRIMARY KEY (session_id, event_id)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS step_start_lookup ON step_start (session_id, message_id, sequence);
      CREATE TABLE IF NOT EXISTS unmatched_step_end (
        session_id TEXT NOT NULL, message_id TEXT NOT NULL, event_id TEXT NOT NULL,
        sequence INTEGER NOT NULL, created INTEGER NOT NULL, usage_json TEXT NOT NULL,
        provider_id TEXT NOT NULL DEFAULT '', model_id TEXT NOT NULL DEFAULT '', variant TEXT NOT NULL DEFAULT '', started INTEGER NOT NULL DEFAULT -1,
        start_event_id TEXT NOT NULL DEFAULT '', directory TEXT NOT NULL DEFAULT '', PRIMARY KEY (session_id, event_id)
      ) WITHOUT ROWID;
      CREATE INDEX IF NOT EXISTS unmatched_step_lookup ON unmatched_step_end (session_id, message_id, sequence);
      CREATE TABLE IF NOT EXISTS v2_order_evidence (
        session_id TEXT NOT NULL, event_id TEXT NOT NULL, sequence INTEGER NOT NULL, evidence TEXT NOT NULL,
        PRIMARY KEY (session_id, event_id)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS deferred_v2_compaction (
        session_id TEXT NOT NULL, event_id TEXT NOT NULL, sequence INTEGER NOT NULL, directory TEXT NOT NULL,
        PRIMARY KEY (session_id, event_id)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS compaction_baseline (
        session_id TEXT PRIMARY KEY, count INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS compaction_boundary (
        session_id TEXT NOT NULL, event_id TEXT NOT NULL, after_turn INTEGER NOT NULL,
        reliable INTEGER NOT NULL, guard_pending INTEGER NOT NULL DEFAULT 1, PRIMARY KEY (session_id, event_id)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS session_baseline (
        session_id TEXT PRIMARY KEY,
        cutoff REAL NOT NULL,
        input REAL NOT NULL,
        output REAL NOT NULL,
        reasoning REAL NOT NULL,
        cache_read REAL NOT NULL,
        cache_write REAL NOT NULL,
        cost REAL NOT NULL,
        turns INTEGER NOT NULL
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS unresolved_legacy_usage (
        session_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        variant TEXT NOT NULL DEFAULT '',
        request_at REAL,
        input REAL NOT NULL,
        output REAL NOT NULL,
        reasoning REAL NOT NULL,
        cache_read REAL NOT NULL,
        cache_write REAL NOT NULL,
        cost REAL NOT NULL,
        completed INTEGER NOT NULL,
        reported_mask INTEGER NOT NULL DEFAULT 0,
        missing_mask INTEGER NOT NULL DEFAULT 0,
        kind TEXT NOT NULL DEFAULT 'message',
        PRIMARY KEY (session_id, message_id)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS legacy_message_checkpoint (
        session_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        input REAL NOT NULL, output REAL NOT NULL, reasoning REAL NOT NULL,
        cache_read REAL NOT NULL, cache_write REAL NOT NULL, cost REAL NOT NULL,
        PRIMARY KEY (session_id, message_id)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS usage_conflict (
        session_id TEXT NOT NULL, message_id TEXT NOT NULL, observed_json TEXT NOT NULL, first_seen INTEGER NOT NULL,
        PRIMARY KEY (session_id, message_id, observed_json)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS legacy_checkpoint_evidence (
        session_id TEXT NOT NULL, message_id TEXT NOT NULL, evidence TEXT NOT NULL, imported_at INTEGER NOT NULL,
        PRIMARY KEY (session_id, message_id)
      ) WITHOUT ROWID;
      CREATE TABLE IF NOT EXISTS usage (
        session_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        provider_id TEXT NOT NULL,
        model_id TEXT NOT NULL,
        variant TEXT NOT NULL DEFAULT '',
        request_at REAL,
        input REAL NOT NULL,
        output REAL NOT NULL,
        reasoning REAL NOT NULL,
        cache_read REAL NOT NULL,
        cache_write REAL NOT NULL,
        cost REAL NOT NULL,
        completed INTEGER NOT NULL,
        count_turn INTEGER NOT NULL DEFAULT 1,
        turn_index INTEGER NOT NULL DEFAULT 0,
        reported_mask INTEGER NOT NULL DEFAULT 0,
        missing_mask INTEGER NOT NULL DEFAULT 0,
        kind TEXT NOT NULL DEFAULT 'message',
        PRIMARY KEY (session_id, message_id)
      ) WITHOUT ROWID;
      `);
      const columns = this.db.prepare("PRAGMA table_info(usage)").all() as Array<{ name: string }>;
      if (!columns.some((column) => column.name === "turn_index")) {
        this.db.exec("ALTER TABLE usage ADD COLUMN turn_index INTEGER NOT NULL DEFAULT 0");
      }
      for (const table of ["usage", "unresolved_legacy_usage"]) {
        const fields = this.db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>;
        if (!fields.some((column) => column.name === "reported_mask")) {
          this.db.exec(`ALTER TABLE ${table} ADD COLUMN reported_mask INTEGER NOT NULL DEFAULT 0`);
        }
        if (!fields.some((column) => column.name === "missing_mask")) {
          // Earlier schemas did not record missing updates, so their coverage
          // cannot honestly be asserted complete.
          this.db.exec(`ALTER TABLE ${table} ADD COLUMN missing_mask INTEGER NOT NULL DEFAULT 63`);
        }
        if (!fields.some((column) => column.name === "kind")) {
          this.db.exec(`ALTER TABLE ${table} ADD COLUMN kind TEXT NOT NULL DEFAULT 'message'`);
        }
        if (!fields.some((column) => column.name === "variant")) {
          this.db.exec(`ALTER TABLE ${table} ADD COLUMN variant TEXT NOT NULL DEFAULT ''`);
        }
      }
      const pendingFields = this.db.prepare("PRAGMA table_info(unmatched_step_end)").all() as Array<{ name: string }>;
      for (const column of ["provider_id", "model_id", "variant"]) {
        if (!pendingFields.some((field) => field.name === column)) this.db.exec(`ALTER TABLE unmatched_step_end ADD COLUMN ${column} TEXT NOT NULL DEFAULT ''`);
      }
      if (!pendingFields.some((field) => field.name === "started")) this.db.exec("ALTER TABLE unmatched_step_end ADD COLUMN started INTEGER NOT NULL DEFAULT -1");
      if (!pendingFields.some((field) => field.name === "start_event_id")) this.db.exec("ALTER TABLE unmatched_step_end ADD COLUMN start_event_id TEXT NOT NULL DEFAULT ''");
      if (!pendingFields.some((field) => field.name === "directory")) this.db.exec("ALTER TABLE unmatched_step_end ADD COLUMN directory TEXT NOT NULL DEFAULT ''");
      const startFields = this.db.prepare("PRAGMA table_info(step_start)").all() as Array<{ name: string }>;
      if (!startFields.some((field) => field.name === "ended_event_id")) this.db.exec("ALTER TABLE step_start ADD COLUMN ended_event_id TEXT NOT NULL DEFAULT ''");
      if (!startFields.some((field) => field.name === "directory")) this.db.exec("ALTER TABLE step_start ADD COLUMN directory TEXT NOT NULL DEFAULT ''");
      this.db.exec("CREATE UNIQUE INDEX IF NOT EXISTS step_end_binding ON step_start (session_id, ended_event_id) WHERE ended_event_id <> ''");
      const compactionFields = this.db.prepare("PRAGMA table_info(compaction_boundary)").all() as Array<{ name: string }>;
      if (!compactionFields.some((field) => field.name === "guard_pending")) {
        this.db.exec("ALTER TABLE compaction_boundary ADD COLUMN guard_pending INTEGER NOT NULL DEFAULT 1");
      }
      if (version.user_version < 2) {
        this.db.exec(`
          WITH ranked AS (
            SELECT u.session_id, u.message_id,
              coalesce(b.turns, 0) + row_number() OVER (
                PARTITION BY u.session_id ORDER BY u.request_at NULLS LAST, u.message_id
              ) AS n
            FROM usage u LEFT JOIN session_baseline b ON b.session_id = u.session_id
            WHERE u.count_turn = 1 AND u.input + u.output + u.reasoning + u.cache_read + u.cache_write + u.cost > 0
          )
          UPDATE usage SET turn_index = coalesce((SELECT n FROM ranked
            WHERE ranked.session_id = usage.session_id AND ranked.message_id = usage.message_id), 0);
        `);
      }
      if (version.user_version < 12) {
        for (const table of ["usage", "unresolved_legacy_usage"]) {
          this.db.exec(`UPDATE ${table} SET kind = 'step' WHERE EXISTS (SELECT 1 FROM step_start
            WHERE step_start.session_id = ${table}.session_id AND step_start.ended_event_id = ${table}.message_id)`);
        }
      }
      this.db.exec("PRAGMA user_version = 19");
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
    } catch (error) {
      if (opened) opened.close();
      this.releaseLease();
      throw error;
    }
  }

  record(usage: Usage, legacy?: LegacyBaseline): UsageTotals {
    return this.recordDetailed(usage, legacy).totals;
  }

  recordDetailed(usage: Usage, legacy?: LegacyBaseline, sessionSnapshot?: string): UsageObservation {
    const kind = usage.kind ?? "message";
    if (kind !== "message" && kind !== "step") throw new Error("Invalid usage identity kind");
    const reportedMask = usage.reportedMask ?? 0;
    if (!Number.isInteger(reportedMask) || reportedMask < 0 || reportedMask > 63) throw new Error("Invalid usage reporting mask");
    const counts = [usage.input, usage.output, usage.reasoning, usage.cacheRead, usage.cacheWrite, usage.cost];
    if (counts.some((n) => !Number.isFinite(n) || n < 0)) throw new Error("Invalid usage counters");
    const missingMask = counts.some((n) => n > 0) ? (63 & ~reportedMask) : 0;
    if (usage.errored && counts.every((n) => n === 0)) return { totals: this.totals(usage.sessionID), delta: emptyFields(), newTurn: false, finalized: false, unresolved: false,
      messageTotal: emptyFields(), previouslyFinalized: false, legacyContribution: false, turnIndex: 0, reportedMask: 0, reportingChanged: false, conflict: false };
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const zero = { cutoff: 0, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, cost: 0, turns: 0 };
      let baseline = legacy ?? zero;
      // A different in-memory copy can lag the last serialized snapshot. Read
      // the persisted baseline under the same lock used for initialization.
      if (!this.db.prepare("SELECT 1 FROM session_baseline WHERE session_id = ?").get(usage.sessionID)) {
        const metadata = this.db.prepare("SELECT snapshot FROM session_metadata WHERE session_id = ?").get(usage.sessionID) as { snapshot: string } | undefined;
        if (metadata) {
          let stored: Record<string, unknown> | undefined;
          try { stored = JSON.parse(metadata.snapshot) as Record<string, unknown>; } catch { /* Preserve unreadable metadata. */ }
          if (stored && stored.sessionID === usage.sessionID) {
            const numbers = [stored.updatedAt, stored.missInput, stored.output, stored.reasoning, stored.cacheRead, stored.cacheWrite, stored.cost, stored.turns];
            if (numbers.every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0) &&
                Number.isInteger(stored.turns) && (stored.updatedAt as number) > baseline.cutoff &&
                numbers.slice(1).some((n) => (n as number) > 0)) {
              const persisted = { cutoff: stored.updatedAt as number, input: stored.missInput as number, output: stored.output as number,
                reasoning: stored.reasoning as number, cacheRead: stored.cacheRead as number, cacheWrite: stored.cacheWrite as number,
                cost: stored.cost as number, turns: stored.turns as number };
              const fields = ["input", "output", "reasoning", "cacheRead", "cacheWrite", "cost", "turns"] as const;
              if (legacy && fields.some((field) => legacy[field] > persisted[field])) {
                this.db.prepare("INSERT OR IGNORE INTO legacy_baseline_conflict VALUES (?, ?, ?)")
                  .run(usage.sessionID, JSON.stringify(legacy), JSON.stringify(persisted));
                baseline = { ...legacy, cutoff: persisted.cutoff };
              } else baseline = persisted;
            }
          }
        }
      }
      const initial = [baseline.cutoff, baseline.input, baseline.output, baseline.reasoning,
        baseline.cacheRead, baseline.cacheWrite, baseline.cost, baseline.turns];
      if (initial.some((n) => !Number.isFinite(n) || n < 0) || !Number.isInteger(baseline.turns)) throw new Error("Invalid legacy baseline");
      if (baseline.cutoff === 0 && initial.slice(1).some((n) => n > 0)) throw new Error("Legacy baseline requires a cutover");
      this.db.prepare(`
        INSERT OR IGNORE INTO session_baseline
          (session_id, cutoff, input, output, reasoning, cache_read, cache_write, cost, turns)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(usage.sessionID, ...initial);
      if (sessionSnapshot !== undefined) {
        this.db.prepare(`INSERT INTO session_metadata (session_id, snapshot, last_usage_at) VALUES (?, ?, ?)
          ON CONFLICT(session_id) DO UPDATE SET last_usage_at = max(session_metadata.last_usage_at, excluded.last_usage_at)`)
          .run(usage.sessionID, sessionSnapshot, Date.now());
      }
      const checkpoint = this.db.prepare(
        "SELECT cutoff FROM session_baseline WHERE session_id = ?",
      ).get(usage.sessionID) as { cutoff: number };
      const cutover = this.db.prepare(`
        SELECT input, output, reasoning, cache_read AS cacheRead, cache_write AS cacheWrite, cost
        FROM legacy_message_checkpoint WHERE session_id = ? AND message_id = ?
      `).get(usage.sessionID, usage.messageID) as UsageFields | undefined;
      const pending = this.db.prepare(`SELECT input, output, reasoning, cache_read AS cacheRead, cache_write AS cacheWrite,
        cost, reported_mask AS reportedMask, missing_mask AS missingMask, kind, provider_id AS providerID,
        model_id AS modelID, variant FROM unresolved_legacy_usage WHERE session_id = ? AND message_id = ?`)
        .get(usage.sessionID, usage.messageID) as (UsageFields & { reportedMask: number; missingMask: number; kind: string; providerID: string; modelID: string; variant: string }) | undefined;
      const preserveConflict = (): void => {
        const observed = JSON.stringify({ providerID: usage.providerID, modelID: usage.modelID, variant: usage.variant ?? "",
          kind, input: usage.input, output: usage.output, reasoning: usage.reasoning, cacheRead: usage.cacheRead,
          cacheWrite: usage.cacheWrite, cost: usage.cost, reportedMask });
        this.db.prepare("INSERT OR IGNORE INTO usage_conflict VALUES (?, ?, ?, ?)")
          .run(usage.sessionID, usage.messageID, observed, Date.now());
      };
      if (!cutover && (pending || (checkpoint.cutoff > 0 && (usage.requestAt === undefined || usage.requestAt <= checkpoint.cutoff)))) {
        // A creation timestamp alone cannot establish whether a request's final
        // counters were included in the old aggregate. Keep the observation
        // durably for reconciliation instead of silently throwing it away.
        if (pending && (pending.kind === "step" || kind === "step")) {
          const old = [pending.input, pending.output, pending.reasoning, pending.cacheRead, pending.cacheWrite, pending.cost];
          const conflict = pending.kind !== kind || pending.providerID !== usage.providerID || pending.modelID !== usage.modelID ||
            pending.variant !== (usage.variant ?? "") || old.some((value, index) => value !== counts[index]) || pending.reportedMask !== reportedMask;
          if (conflict) preserveConflict();
          const totals = this.totals(usage.sessionID);
          this.db.exec("COMMIT");
          return { totals, delta: emptyFields(), newTurn: false, finalized: false, unresolved: true,
            messageTotal: emptyFields(), previouslyFinalized: false, legacyContribution: false, turnIndex: 0,
            reportedMask: 0, reportingChanged: false, conflict };
        }
        this.db.prepare(`
          INSERT INTO unresolved_legacy_usage (
            session_id, message_id, provider_id, model_id, variant, request_at,
            input, output, reasoning, cache_read, cache_write, cost, completed, reported_mask, missing_mask, kind
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT (session_id, message_id) DO UPDATE SET
            input = max(unresolved_legacy_usage.input, excluded.input),
            output = max(unresolved_legacy_usage.output, excluded.output),
            reasoning = max(unresolved_legacy_usage.reasoning, excluded.reasoning),
            cache_read = max(unresolved_legacy_usage.cache_read, excluded.cache_read),
            cache_write = max(unresolved_legacy_usage.cache_write, excluded.cache_write),
            cost = max(unresolved_legacy_usage.cost, excluded.cost),
            completed = max(unresolved_legacy_usage.completed, excluded.completed),
            reported_mask = unresolved_legacy_usage.reported_mask | excluded.reported_mask,
            missing_mask = unresolved_legacy_usage.missing_mask | excluded.missing_mask,
            variant = CASE WHEN unresolved_legacy_usage.variant = '' THEN excluded.variant ELSE unresolved_legacy_usage.variant END
        `).run(usage.sessionID, usage.messageID, usage.providerID, usage.modelID, usage.variant ?? "",
          usage.requestAt ?? null, ...counts, usage.completed ? 1 : 0, reportedMask, missingMask, kind);
        const totals = this.totals(usage.sessionID);
        this.db.exec("COMMIT");
        return { totals, delta: emptyFields(), newTurn: false, finalized: false, unresolved: true,
          messageTotal: emptyFields(), previouslyFinalized: false, legacyContribution: false, turnIndex: 0, reportedMask: 0, reportingChanged: false, conflict: false };
      }
      const previous = this.db.prepare(`SELECT input, output, reasoning, cache_read AS cacheRead,
        cache_write AS cacheWrite, cost, completed, turn_index AS turnIndex, reported_mask AS reportedMask, missing_mask AS missingMask, kind, provider_id AS providerID, model_id AS modelID, variant FROM usage WHERE session_id = ? AND message_id = ?`)
        .get(usage.sessionID, usage.messageID) as LedgerRow | undefined;
      const offsets = cutover ? [cutover.input, cutover.output, cutover.reasoning, cutover.cacheRead, cutover.cacheWrite, cutover.cost] : [0, 0, 0, 0, 0, 0];
      const delta = counts.map((value, index) => Math.max(0, value - (offsets[index] ?? 0)));
      const countTurn = offsets.some((value) => value > 0) ? 0 : 1;
      if (previous && (previous.kind === "step" || kind === "step")) {
        const old = [previous.input, previous.output, previous.reasoning, previous.cacheRead, previous.cacheWrite, previous.cost];
        const conflict = previous.kind !== kind || previous.providerID !== usage.providerID || previous.modelID !== usage.modelID ||
          previous.variant !== (usage.variant ?? "") || old.some((value, index) => value !== delta[index]) || previous.reportedMask !== reportedMask;
        if (conflict) preserveConflict();
        const totals = this.totals(usage.sessionID);
        this.db.exec("COMMIT");
        return { totals, delta: emptyFields(), newTurn: false, finalized: false, unresolved: false,
          messageTotal: { input: previous.input, output: previous.output, reasoning: previous.reasoning, cacheRead: previous.cacheRead,
            cacheWrite: previous.cacheWrite, cost: previous.cost }, previouslyFinalized: previous.completed !== 0,
          legacyContribution: countTurn === 0, turnIndex: previous.turnIndex,
          reportedMask: previous.reportedMask & ~previous.missingMask, reportingChanged: false, conflict };
      }
      this.db.prepare(`
        INSERT INTO usage (
          session_id, message_id, provider_id, model_id, variant, request_at,
          input, output, reasoning, cache_read, cache_write, cost, completed, count_turn, reported_mask, missing_mask, kind
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (session_id, message_id) DO UPDATE SET
          input = max(usage.input, excluded.input),
          output = max(usage.output, excluded.output),
          reasoning = max(usage.reasoning, excluded.reasoning),
          cache_read = max(usage.cache_read, excluded.cache_read),
          cache_write = max(usage.cache_write, excluded.cache_write),
          cost = max(usage.cost, excluded.cost),
          completed = max(usage.completed, excluded.completed),
          reported_mask = usage.reported_mask | excluded.reported_mask,
          missing_mask = usage.missing_mask | excluded.missing_mask,
          variant = CASE WHEN usage.variant = '' THEN excluded.variant ELSE usage.variant END
      `).run(
        usage.sessionID, usage.messageID, usage.providerID, usage.modelID, usage.variant ?? "", usage.requestAt ?? null,
        ...delta, usage.completed ? 1 : 0, countTurn, reportedMask, missingMask, kind,
      );
      const totals = this.totals(usage.sessionID);
      const before = previous ?? { ...emptyFields(), completed: 0, turnIndex: 0, reportedMask: 0, missingMask: 0, kind: "message", providerID: "", modelID: "", variant: "" };
      const current = delta.map((value, index) => Math.max(value, [before.input, before.output, before.reasoning, before.cacheRead, before.cacheWrite, before.cost][index] ?? 0));
      const difference = current.map((value, index) => value - ([before.input, before.output, before.reasoning, before.cacheRead, before.cacheWrite, before.cost][index] ?? 0));
      const hadUsage = [before.input, before.output, before.reasoning, before.cacheRead, before.cacheWrite, before.cost].some((n) => n > 0);
      const hasUsage = current.some((n) => n > 0);
      const [input = 0, output = 0, reasoning = 0, cacheRead = 0, cacheWrite = 0, cost = 0] = difference;
      const newTurn = !hadUsage && hasUsage && countTurn === 1;
      const turnIndex = newTurn ? totals.turns : before.turnIndex;
      if (newTurn) this.db.prepare("UPDATE usage SET turn_index = ? WHERE session_id = ? AND message_id = ?")
        .run(turnIndex, usage.sessionID, usage.messageID);
      this.db.exec("COMMIT");
      return {
        totals, delta: { input, output, reasoning, cacheRead, cacheWrite, cost },
        newTurn,
        finalized: hasUsage && (usage.completed || before.completed !== 0) && !(hadUsage && before.completed !== 0),
        unresolved: false,
        messageTotal: { input: current[0] ?? 0, output: current[1] ?? 0, reasoning: current[2] ?? 0,
          cacheRead: current[3] ?? 0, cacheWrite: current[4] ?? 0, cost: current[5] ?? 0 },
        previouslyFinalized: hadUsage && before.completed !== 0,
        legacyContribution: countTurn === 0,
        turnIndex,
        reportedMask: (before.reportedMask | reportedMask) & ~(before.missingMask | missingMask),
        reportingChanged: (before.reportedMask | reportedMask) !== before.reportedMask || (before.missingMask | missingMask) !== before.missingMask,
        conflict: false,
      };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  totals(sessionID: string): UsageTotals {
    const row = this.db.prepare(`
      SELECT coalesce(sum(input), 0) AS input, coalesce(sum(output), 0) AS output,
        coalesce(sum(reasoning), 0) AS reasoning, coalesce(sum(cache_read), 0) AS cacheRead,
        coalesce(sum(cache_write), 0) AS cacheWrite, coalesce(sum(cost), 0) AS cost,
        count(*) FILTER (WHERE count_turn = 1 AND input + output + reasoning + cache_read + cache_write + cost > 0) AS completed
      FROM usage WHERE session_id = ?
    `).get(sessionID) as LedgerRow;
    const baseline = this.db.prepare(`
      SELECT input, output, reasoning, cache_read AS cacheRead, cache_write AS cacheWrite, cost, turns
      FROM session_baseline WHERE session_id = ?
    `).get(sessionID) as UsageTotals | undefined;
    return {
      input: row.input + (baseline?.input ?? 0), output: row.output + (baseline?.output ?? 0),
      reasoning: row.reasoning + (baseline?.reasoning ?? 0), cacheRead: row.cacheRead + (baseline?.cacheRead ?? 0),
      cacheWrite: row.cacheWrite + (baseline?.cacheWrite ?? 0), cost: row.cost + (baseline?.cost ?? 0),
      turns: row.completed + (baseline?.turns ?? 0),
    };
  }

  completedHistory(sessionID: string): TurnPoint[] {
    const rows = this.db.prepare(`SELECT message_id AS messageID, turn_index AS turn,
      request_at AS requestAt, provider_id AS providerID, model_id AS modelID, variant,
      cache_read AS cacheRead, input AS missInput, output, cost, (reported_mask & ~missing_mask) AS reportedMask
      FROM usage WHERE session_id = ? AND completed = 1 AND count_turn = 1 AND turn_index > 0
      ORDER BY turn_index DESC LIMIT 200`).all(sessionID) as Array<{
        messageID: string; turn: number; requestAt: number | null; providerID: string; modelID: string; variant: string;
        cacheRead: number; missInput: number; output: number; cost: number; reportedMask: number;
      }>;
    return rows.reverse().map((row) => {
      const { requestAt, providerID, modelID, variant, ...point } = row;
      const total = point.cacheRead + point.missInput;
      return { ...point, at: requestAt ?? 0, ...(requestAt === null ? {} : { requestAt }),
        route: { providerID, modelID, ...(variant ? { variant } : {}) }, hitRate: total > 0 && (point.reportedMask & (REPORTED.input | REPORTED.cacheRead)) === (REPORTED.input | REPORTED.cacheRead)
          ? point.cacheRead / total : null };
    });
  }

  coverage(sessionID: string): UsageCoverage {
    const rows = this.db.prepare(`SELECT reported_mask AS mask, missing_mask AS missing FROM usage WHERE session_id = ? AND count_turn = 1
      AND input + output + reasoning + cache_read + cache_write + cost > 0`).all(sessionID) as Array<{ mask: number; missing: number }>;
    const baseline = this.db.prepare("SELECT cutoff FROM session_baseline WHERE session_id = ?").get(sessionID) as { cutoff: number } | undefined;
    const legacyUnknown = !!baseline && baseline.cutoff > 0;
    const total = rows.length + (legacyUnknown ? 1 : 0);
    const status = (bit: number): "complete" | "partial" | "unavailable" => {
      const present = rows.filter((row) => (row.mask & bit) !== 0).length;
      const complete = rows.filter((row) => (row.mask & bit) !== 0 && (row.missing & bit) === 0).length;
      return present === 0 ? "unavailable" : complete === total ? "complete" : "partial";
    };
    return { input: status(REPORTED.input), output: status(REPORTED.output), reasoning: status(REPORTED.reasoning),
      cacheRead: status(REPORTED.cacheRead), cacheWrite: status(REPORTED.cacheWrite), cost: status(REPORTED.cost) };
  }

  segments(sessionID: string): UsageSegment[] {
    const rows = this.db.prepare(`SELECT provider_id AS providerID, model_id AS modelID, variant, turn_index AS turn,
      input, output, reasoning, cache_read AS cacheRead, cache_write AS cacheWrite, cost, reported_mask AS mask, missing_mask AS missing
      FROM usage WHERE session_id = ? AND count_turn = 1 AND turn_index > 0 ORDER BY turn_index`).all(sessionID) as Array<
        UsageFields & { providerID: string; modelID: string; variant: string; turn: number; mask: number; missing: number }
      >;
    const boundaries = this.db.prepare("SELECT after_turn AS afterTurn FROM compaction_boundary WHERE session_id = ? ORDER BY after_turn")
      .all(sessionID) as Array<{ afterTurn: number }>;
    const groups: Array<{ segment: UsageSegment; masks: Array<{ mask: number; missing: number }> }> = [];
    for (const row of rows) {
      let group = groups.at(-1);
      const compacted = !!group && boundaries.some((boundary) => boundary.afterTurn >= group!.segment.lastTurn && boundary.afterTurn < row.turn);
      if (!group || compacted || group.segment.providerID !== row.providerID || group.segment.modelID !== row.modelID || (group.segment.variant ?? "") !== row.variant) {
        group = { segment: { providerID: row.providerID, modelID: row.modelID, ...(row.variant ? { variant: row.variant } : {}),
          firstTurn: row.turn, lastTurn: row.turn, ...(group ? { boundary: compacted ? "compaction" as const : "route-switch" as const } : {}),
          turns: 0, ...emptyFields(),
          coverage: { input: "unavailable", output: "unavailable", reasoning: "unavailable", cacheRead: "unavailable", cacheWrite: "unavailable", cost: "unavailable" } }, masks: [] };
        groups.push(group);
      }
      group.segment.lastTurn = row.turn;
      group.segment.turns += 1;
      for (const key of Object.keys(REPORTED) as Array<keyof UsageFields>) group.segment[key] += row[key];
      group.masks.push({ mask: row.mask, missing: row.missing });
    }
    return groups.map(({ segment, masks }) => {
      for (const key of Object.keys(REPORTED) as Array<keyof UsageFields>) {
        const count = masks.filter((item) => (item.mask & REPORTED[key]) !== 0).length;
        const complete = masks.filter((item) => (item.mask & REPORTED[key]) !== 0 && (item.missing & REPORTED[key]) === 0).length;
        segment.coverage[key] = count === 0 ? "unavailable" : complete === masks.length ? "complete" : "partial";
      }
      return segment;
    });
  }

  recordStepStart(input: { sessionID: string; messageID: string; eventID: string; sequence: number;
    started: number; providerID: string; modelID: string; variant?: string; directory?: string }): void {
    if (!Number.isSafeInteger(input.sequence) || input.sequence < 0 || !Number.isFinite(input.started)) throw new Error("Invalid step start ordering");
    this.db.prepare(`INSERT OR IGNORE INTO step_start (session_id, message_id, event_id, sequence, started, provider_id, model_id, variant, directory) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(input.sessionID, input.messageID, input.eventID, input.sequence, input.started,
        input.providerID, input.modelID, input.variant ?? "", input.directory ?? "");
  }

  closeStepStart(sessionID: string, messageID: string, startEventID: string, endEventID: string, directory = ""): boolean {
    return Number(this.db.prepare(`UPDATE step_start SET ended_event_id = ?
      WHERE session_id = ? AND message_id = ? AND event_id = ? AND directory = ? AND (ended_event_id = '' OR ended_event_id = ?)`)
      .run(endEventID, sessionID, messageID, startEventID, directory, endEventID).changes) > 0;
  }

  /** Retire an exactly matched, deliberately filtered end and its start atomically. */
  retireFilteredStep(sessionID: string, messageID: string, endEventID: string, startEventID: string | undefined, directory: string): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const pending = this.db.prepare("SELECT 1 FROM unmatched_step_end WHERE session_id = ? AND message_id = ? AND event_id = ? AND directory = ?")
        .get(sessionID, messageID, endEventID, directory);
      if (pending) {
        if (startEventID && !this.closeStepStart(sessionID, messageID, startEventID, endEventID, directory)) {
          throw new Error("Filtered V2 step start could not be closed");
        }
        this.db.prepare("DELETE FROM unmatched_step_end WHERE session_id = ? AND message_id = ? AND event_id = ? AND directory = ?")
          .run(sessionID, messageID, endEventID, directory);
      }
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  findStepStart(sessionID: string, messageID: string, endSequence: number, endEventID: string, directory = ""): { providerID: string; modelID: string; variant: string; started: number; eventID: string } | undefined {
    if (!Number.isSafeInteger(endSequence) || endSequence < 0) return undefined;
    const bound = this.db.prepare(`SELECT provider_id AS providerID, model_id AS modelID, variant, started, event_id AS eventID
      FROM step_start WHERE session_id = ? AND message_id = ? AND ended_event_id = ? AND directory = ?`)
      .get(sessionID, messageID, endEventID, directory) as { providerID: string; modelID: string; variant: string; started: number; eventID: string } | undefined;
    if (bound) return bound;
    const count = this.db.prepare(`SELECT count(*) AS count FROM step_start
      WHERE session_id = ? AND message_id = ? AND sequence < ? AND ended_event_id = '' AND directory = ?`).get(sessionID, messageID, endSequence, directory) as { count: number };
    // Multiple outstanding starts are ambiguous, even if one is adjacent.
    if (count.count !== 1) return undefined;
    return this.db.prepare(`SELECT provider_id AS providerID, model_id AS modelID, variant, started, event_id AS eventID FROM step_start
      WHERE session_id = ? AND message_id = ? AND sequence = ? - 1 AND ended_event_id = '' AND directory = ? LIMIT 1`)
      .get(sessionID, messageID, endSequence, directory) as { providerID: string; modelID: string; variant: string; started: number; eventID: string } | undefined;
  }

  rememberStepEnd(input: { sessionID: string; messageID: string; eventID: string; sequence: number; created: number; usageJSON: string; directory?: string;
    request?: { providerID: string; modelID: string; variant?: string; started: number; startEventID?: string } }): { conflict: boolean } {
    if (!Number.isSafeInteger(input.sequence) || input.sequence < -1 || !Number.isFinite(input.created)) throw new Error("Invalid step end ordering");
    const observedUsage = stepUsageSnapshot(input.usageJSON);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const existing = this.db.prepare(`SELECT message_id AS messageID, sequence, created, usage_json AS usageJSON,
        provider_id AS providerID, model_id AS modelID, variant, started, directory FROM unmatched_step_end WHERE session_id = ? AND event_id = ?`)
        .get(input.sessionID, input.eventID) as { messageID: string; sequence: number; created: number; usageJSON: string;
          providerID: string; modelID: string; variant: string; started: number; directory: string } | undefined;
      if (existing) {
        const changedUsage = JSON.stringify(stepUsageSnapshot(existing.usageJSON)) !== JSON.stringify(observedUsage);
        const changedRoute = !!input.request && !!existing.providerID && !!existing.modelID &&
          (existing.providerID !== input.request.providerID || existing.modelID !== input.request.modelID ||
           (!!existing.variant && !!input.request.variant && existing.variant !== input.request.variant) ||
           (existing.started >= 0 && existing.started !== input.request.started));
        const conflict = existing.messageID !== input.messageID || (!!existing.directory && !!input.directory && existing.directory !== input.directory) ||
          (existing.sequence >= 0 && input.sequence >= 0 && existing.sequence !== input.sequence) || existing.created !== input.created || changedUsage || changedRoute;
        if (conflict) {
          const observed = JSON.stringify({ ...observedUsage, kind: "step", providerID: input.request?.providerID ?? "", modelID: input.request?.modelID ?? "", variant: input.request?.variant ?? "" });
          this.db.prepare("INSERT OR IGNORE INTO usage_conflict VALUES (?, ?, ?, ?)").run(input.sessionID, input.eventID, observed, Date.now());
          this.db.exec("COMMIT");
          return { conflict: true };
        }
      }
      if (input.request?.startEventID) {
        const start = this.db.prepare("SELECT ended_event_id AS ended FROM step_start WHERE session_id = ? AND event_id = ? AND message_id = ? AND directory = ?")
          .get(input.sessionID, input.request.startEventID, input.messageID, input.directory ?? "") as { ended: string } | undefined;
        if (start?.ended && start.ended !== input.eventID) throw new Error("V2 step start already matched");
        if (start) this.db.prepare("UPDATE step_start SET ended_event_id = ? WHERE session_id = ? AND event_id = ?")
          .run(input.eventID, input.sessionID, input.request.startEventID);
      }
      this.db.prepare(`INSERT INTO unmatched_step_end (session_id, message_id, event_id, sequence, created, usage_json, provider_id, model_id, variant, started, start_event_id, directory)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(session_id, event_id) DO UPDATE SET
          provider_id = CASE WHEN unmatched_step_end.provider_id = '' THEN excluded.provider_id ELSE unmatched_step_end.provider_id END,
          model_id = CASE WHEN unmatched_step_end.model_id = '' THEN excluded.model_id ELSE unmatched_step_end.model_id END,
          variant = CASE WHEN unmatched_step_end.variant = '' THEN excluded.variant ELSE unmatched_step_end.variant END,
          started = CASE WHEN unmatched_step_end.started < 0 THEN excluded.started ELSE unmatched_step_end.started END,
          start_event_id = CASE WHEN unmatched_step_end.start_event_id = '' THEN excluded.start_event_id ELSE unmatched_step_end.start_event_id END,
          directory = CASE WHEN unmatched_step_end.directory = '' THEN excluded.directory ELSE unmatched_step_end.directory END`)
        .run(input.sessionID, input.messageID, input.eventID, input.sequence, input.created, input.usageJSON,
          input.request?.providerID ?? "", input.request?.modelID ?? "", input.request?.variant ?? "", input.request?.started ?? -1, input.request?.startEventID ?? "", input.directory ?? "");
      this.db.exec("COMMIT");
      return { conflict: false };
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  unmatchedStepEnds(sessionID?: string, messageID?: string, directory?: string): Array<{ sessionID: string; messageID: string; eventID: string;
    sequence: number; created: number; usageJSON: string; providerID: string; modelID: string; variant: string; started: number; startEventID: string; directory: string }> {
    return this.db.prepare(`SELECT session_id AS sessionID, message_id AS messageID, event_id AS eventID, sequence, created,
      usage_json AS usageJSON, provider_id AS providerID, model_id AS modelID, variant, started, start_event_id AS startEventID, directory
      FROM unmatched_step_end WHERE (? IS NULL OR session_id = ?) AND (? IS NULL OR message_id = ?)
        AND (? IS NULL OR directory = ?) ORDER BY sequence`)
      .all(sessionID ?? null, sessionID ?? null, messageID ?? null, messageID ?? null, directory ?? null, directory ?? null) as Array<{
        sessionID: string; messageID: string; eventID: string; sequence: number; created: number; usageJSON: string;
        providerID: string; modelID: string; variant: string; started: number; startEventID: string; directory: string;
      }>;
  }

  importV2Order(sessionID: string, entries: Array<{ eventID: string; sequence: number }>, evidence: string): number {
    if (!isValidSessionID(sessionID) || !Array.isArray(entries) || !entries.length || entries.length > 10000 ||
      typeof evidence !== "string" || !evidence.trim() || evidence.length > 1000 || evidence.includes("\0"))
      throw new Error("Invalid V2 order evidence");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const pending = [
        ...this.unmatchedStepEnds(sessionID).map(e => ({ ...e, table: "unmatched_step_end" })),
        ...this.deferredCompactions(sessionID).map(e => ({ ...e, table: "deferred_v2_compaction" })),
      ];
      const previous = this.db.prepare("SELECT event_id AS eventID, sequence, evidence FROM v2_order_evidence WHERE session_id = ?").all(sessionID) as Array<{eventID:string; sequence:number; evidence:string}>;
      const starts = this.db.prepare("SELECT event_id AS eventID, sequence FROM step_start WHERE session_id = ?").all(sessionID) as Array<{eventID:string; sequence:number}>;
      const ids = new Set<string>(), sequences = new Set<number>();
      let applied = 0;
      for (const entry of entries) {
        if (!entry || typeof entry.eventID !== "string" || !entry.eventID || entry.eventID.length > 512 || entry.eventID.includes("\0") ||
            !Number.isSafeInteger(entry.sequence) || entry.sequence < 0 || ids.has(entry.eventID) || sequences.has(entry.sequence))
          throw new Error("Invalid or duplicate V2 order entry");
        ids.add(entry.eventID); sequences.add(entry.sequence);
        const old = previous.find(e => e.eventID === entry.eventID);
        const matches = pending.filter(e => e.eventID === entry.eventID);
        if (old) {
          if (old.sequence !== entry.sequence || old.evidence !== evidence) throw new Error("Conflicting V2 order evidence");
          continue;
        }
        if (matches.length !== 1 || matches[0]!.sequence >= 0) throw new Error("Unknown or already sequenced V2 event");
        if (starts.some(e => e.eventID !== entry.eventID && e.sequence === entry.sequence) ||
            pending.some(e => e.eventID !== entry.eventID && e.sequence === entry.sequence) ||
            previous.some(e => e.sequence === entry.sequence)) throw new Error("Conflicting V2 sequence");
        const table = matches[0]!.table;
        this.db.prepare(`UPDATE ${table} SET sequence = ? WHERE session_id = ? AND event_id = ?`).run(entry.sequence, sessionID, entry.eventID);
        this.db.prepare("INSERT INTO v2_order_evidence VALUES (?, ?, ?, ?)").run(sessionID, entry.eventID, entry.sequence, evidence);
        matches[0]!.sequence = entry.sequence;
        applied++;
      }
      if (pending.some(e => e.sequence < 0)) throw new Error("Evidence must cover all unsequenced pending events");
      this.db.exec("COMMIT");
      return applied;
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  rememberDeferredCompaction(sessionID: string, eventID: string, sequence: number, directory: string): void {
    this.db.prepare("INSERT OR IGNORE INTO deferred_v2_compaction (session_id, event_id, sequence, directory) VALUES (?, ?, ?, ?)")
      .run(sessionID, eventID, sequence, directory);
  }

  deferredCompactions(sessionID?: string, directory?: string): Array<{ sessionID: string; eventID: string; sequence: number }> {
    return this.db.prepare(`SELECT session_id AS sessionID, event_id AS eventID, sequence FROM deferred_v2_compaction
      WHERE (? IS NULL OR session_id = ?) AND (? IS NULL OR directory = ?) ORDER BY sequence`)
      .all(sessionID ?? null, sessionID ?? null, directory ?? null, directory ?? null) as Array<{ sessionID: string; eventID: string; sequence: number }>;
  }

  forgetDeferredCompaction(sessionID: string, eventID: string): void {
    this.db.prepare("DELETE FROM deferred_v2_compaction WHERE session_id = ? AND event_id = ?").run(sessionID, eventID);
  }

  hasUsage(sessionID: string, eventID: string): boolean {
    return !!this.db.prepare("SELECT 1 FROM usage WHERE session_id = ? AND message_id = ? UNION ALL SELECT 1 FROM unresolved_legacy_usage WHERE session_id = ? AND message_id = ?")
      .get(sessionID, eventID, sessionID, eventID);
  }

  conflictingStepCount(sessionID: string): number {
    return (this.db.prepare("SELECT count(*) AS count FROM usage_conflict WHERE session_id = ?").get(sessionID) as { count: number }).count;
  }

  unmatchedStepCount(sessionID?: string, excludeEventID?: string): number {
    const row = this.db.prepare(`SELECT count(*) AS count FROM unmatched_step_end
      WHERE (? IS NULL OR session_id = ?) AND (? IS NULL OR event_id <> ?)`)
      .get(sessionID ?? null, sessionID ?? null, excludeEventID ?? null, excludeEventID ?? null) as { count: number };
    const deferred = this.db.prepare("SELECT count(*) AS count FROM deferred_v2_compaction WHERE (? IS NULL OR session_id = ?)")
      .get(sessionID ?? null, sessionID ?? null) as { count: number };
    return row.count + deferred.count;
  }

  pruneOrphanSteps(cutoff: number): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare(`DELETE FROM step_start WHERE started < ? AND NOT EXISTS
        (SELECT 1 FROM session_metadata WHERE session_metadata.session_id = step_start.session_id)
        AND NOT EXISTS (SELECT 1 FROM unmatched_step_end WHERE unmatched_step_end.session_id = step_start.session_id
          AND unmatched_step_end.message_id = step_start.message_id)`).run(cutoff);
      // Unmatched ends are accounting data, not disposable cache entries. Keep
      // them and their candidate starts until they can be reconciled explicitly.
      this.db.exec("COMMIT");
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  forgetStepEnd(sessionID: string, eventID: string): boolean {
    return Number(this.db.prepare("DELETE FROM unmatched_step_end WHERE session_id = ? AND event_id = ?").run(sessionID, eventID).changes) > 0;
  }

  recordCompaction(sessionID: string, eventID: string, reliable: boolean, legacyCount: number, legacyTurns: number, snapshot: string): { count: number; added: boolean } {
    if (!Number.isInteger(legacyCount) || legacyCount < 0 || !Number.isInteger(legacyTurns) || legacyTurns < 0) throw new Error("Invalid compaction baseline");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      this.db.prepare("INSERT OR IGNORE INTO compaction_baseline VALUES (?, ?)").run(sessionID, legacyCount);
      const baselineExists = this.db.prepare("SELECT 1 FROM session_baseline WHERE session_id = ?").get(sessionID);
      const afterTurn = baselineExists ? this.totals(sessionID).turns : legacyTurns;
      const result = this.db.prepare("INSERT OR IGNORE INTO compaction_boundary (session_id, event_id, after_turn, reliable) VALUES (?, ?, ?, ?)")
        .run(sessionID, eventID, afterTurn, reliable ? 1 : 0);
      this.db.prepare(`INSERT INTO session_metadata (session_id, snapshot, last_usage_at) VALUES (?, ?, ?)
        ON CONFLICT(session_id) DO UPDATE SET last_usage_at = max(session_metadata.last_usage_at, excluded.last_usage_at)`)
        .run(sessionID, snapshot, Date.now());
      const count = this.compactionCount(sessionID) ?? legacyCount;
      this.db.exec("COMMIT");
      return { count, added: Number(result.changes) > 0 };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  compactionCount(sessionID: string): number | undefined {
    const row = this.db.prepare(`SELECT count + (SELECT count(*) FROM compaction_boundary WHERE session_id = ?) AS total
      FROM compaction_baseline WHERE session_id = ?`).get(sessionID, sessionID) as { total: number } | undefined;
    return row?.total;
  }

  pendingCompaction(sessionID: string): boolean | undefined {
    const baseline = this.db.prepare("SELECT 1 FROM compaction_baseline WHERE session_id = ?").get(sessionID);
    if (!baseline) return undefined;
    return !!this.db.prepare("SELECT 1 FROM compaction_boundary WHERE session_id = ? AND guard_pending = 1 LIMIT 1").get(sessionID);
  }

  consumeCompactions(sessionID: string): void {
    this.db.prepare("UPDATE compaction_boundary SET guard_pending = 0 WHERE session_id = ? AND guard_pending = 1").run(sessionID);
  }

  unidentifiedCompactions(sessionID: string): number {
    const row = this.db.prepare("SELECT count(*) AS count FROM compaction_boundary WHERE session_id = ? AND reliable = 0").get(sessionID) as { count: number };
    return row.count;
  }

  metadata(sessionID: string): string | undefined {
    const row = this.db.prepare("SELECT snapshot FROM session_metadata WHERE session_id = ?").get(sessionID) as { snapshot: string } | undefined;
    return row?.snapshot;
  }

  sessionIDs(): string[] {
    return (this.db.prepare("SELECT session_id AS id FROM session_metadata").all() as Array<{ id: string }>).map((row) => row.id);
  }

  /** Call only inside withSnapshot to keep metadata and the disk snapshot serialized. */
  updateMetadata(sessionID: string, snapshot: string): void {
    this.db.prepare("INSERT INTO session_metadata (session_id, snapshot, last_usage_at) VALUES (?, ?, 0) ON CONFLICT(session_id) DO UPDATE SET snapshot = excluded.snapshot")
      .run(sessionID, snapshot);
  }

  /** Remove a session only if no ledger event has arrived since the retention cutoff. */
  pruneSession(sessionID: string, cutoff: number, removeFile: () => void): boolean {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const metadata = this.db.prepare("SELECT last_usage_at AS lastUsage FROM session_metadata WHERE session_id = ?")
        .get(sessionID) as { lastUsage: number } | undefined;
      const unresolved = this.db.prepare(`SELECT 1 FROM unresolved_legacy_usage WHERE session_id = ?
        UNION ALL SELECT 1 FROM unmatched_step_end WHERE session_id = ?
        UNION ALL SELECT 1 FROM legacy_baseline_conflict WHERE session_id = ?
        UNION ALL SELECT 1 FROM legacy_late_history WHERE session_id = ?
        UNION ALL SELECT 1 FROM deferred_v2_compaction WHERE session_id = ?
        UNION ALL SELECT 1 FROM usage_conflict WHERE session_id = ? LIMIT 1`).get(sessionID, sessionID, sessionID, sessionID, sessionID, sessionID);
      if ((metadata && metadata.lastUsage >= cutoff) || unresolved) {
        this.db.exec("COMMIT");
        return false;
      }
      for (const table of ["usage", "unresolved_legacy_usage", "legacy_baseline_conflict", "legacy_baseline_resolution", "legacy_baseline_history", "legacy_late_history", "legacy_history_revision", "legacy_message_checkpoint", "legacy_checkpoint_evidence", "usage_conflict", "step_start", "unmatched_step_end", "deferred_v2_compaction", "v2_order_evidence", "compaction_boundary", "compaction_baseline", "session_baseline", "session_metadata"]) {
        this.db.prepare(`DELETE FROM ${table} WHERE session_id = ?`).run(sessionID);
      }
      removeFile();
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Serialize a complete report scan and publication with ledger updates. */
  withGlobalSnapshot<T>(write: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    this.globalSnapshotActive = true;
    try {
      const result = write();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    } finally {
      this.globalSnapshotActive = false;
    }
  }

  /** Serialize an external session snapshot with concurrent ledger updates. */
  withSnapshot<T>(sessionID: string, write: (totals: UsageTotals | undefined, unresolved: number) => T): T {
    if (this.globalSnapshotActive) {
      const exists = this.db.prepare("SELECT 1 FROM session_baseline WHERE session_id = ?").get(sessionID);
      const count = this.db.prepare("SELECT (SELECT count(*) FROM unresolved_legacy_usage WHERE session_id = ?) + (SELECT count(*) FROM legacy_baseline_conflict WHERE session_id = ?) + (SELECT CASE WHEN EXISTS (SELECT 1 FROM legacy_late_history WHERE session_id = ?) THEN 1 ELSE 0 END) AS count").get(sessionID, sessionID, sessionID) as { count: number };
      return write(exists ? this.totals(sessionID) : undefined, count.count);
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const exists = this.db.prepare("SELECT 1 FROM session_baseline WHERE session_id = ?").get(sessionID);
      const count = this.db.prepare("SELECT (SELECT count(*) FROM unresolved_legacy_usage WHERE session_id = ?) + (SELECT count(*) FROM legacy_baseline_conflict WHERE session_id = ?) + (SELECT CASE WHEN EXISTS (SELECT 1 FROM legacy_late_history WHERE session_id = ?) THEN 1 ELSE 0 END) AS count").get(sessionID, sessionID, sessionID) as { count: number };
      const result = write(exists ? this.totals(sessionID) : undefined, count.count);
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Supply one independently verified per-message contribution to the old aggregate. */
  resolveLegacy(sessionID: string, messageID: string, included: UsageFields): void {
    this.importLegacyCheckpoints(sessionID, [{ messageID, included, evidence: "programmatic checkpoint; source not recorded" }]);
  }

  /** Atomically import explicit cutover evidence; never infer it from current counters. */
  importLegacyCheckpoints(sessionID: string, checkpoints: LegacyCheckpoint[]): { applied: number; alreadyApplied: number } {
    const validID = (id: unknown): id is string => typeof id === "string" && id.trim().length > 0 && id.length <= 512 && !id.includes("\0");
    if (!isValidSessionID(sessionID) || !Array.isArray(checkpoints) || checkpoints.length === 0 || checkpoints.length > 10_000) throw new Error("Invalid checkpoint batch");
    const names = new Set<string>();
    for (const checkpoint of checkpoints) {
      if (!checkpoint || !validID(checkpoint.messageID) || names.has(checkpoint.messageID) ||
        typeof checkpoint.evidence !== "string" || !checkpoint.evidence.trim() || checkpoint.evidence.length > 1000 || checkpoint.evidence.includes("\0")) {
        throw new Error("Invalid or duplicate checkpoint identity or evidence");
      }
      names.add(checkpoint.messageID);
      const included = checkpoint.included;
      if (!included || [included.input, included.output, included.reasoning, included.cacheRead, included.cacheWrite]
        .some((n) => typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) ||
        typeof included.cost !== "number" || !Number.isFinite(included.cost) || included.cost < 0) throw new Error("Invalid legacy checkpoint");
    }
    this.db.exec("BEGIN IMMEDIATE");
    try {
      let applied = 0;
      let alreadyApplied = 0;
      for (const checkpoint of checkpoints) {
        const { messageID, included, evidence } = checkpoint;
        const values = [included.input, included.output, included.reasoning, included.cacheRead, included.cacheWrite, included.cost];
        const priorCheckpoint = this.db.prepare(`SELECT c.input, c.output, c.reasoning, c.cache_read, c.cache_write, c.cost, e.evidence
          FROM legacy_message_checkpoint c LEFT JOIN legacy_checkpoint_evidence e
          ON e.session_id = c.session_id AND e.message_id = c.message_id WHERE c.session_id = ? AND c.message_id = ?`)
          .get(sessionID, messageID) as { input: number; output: number; reasoning: number; cache_read: number; cache_write: number; cost: number; evidence: string | null } | undefined;
        if (priorCheckpoint) {
          const old = [priorCheckpoint.input, priorCheckpoint.output, priorCheckpoint.reasoning, priorCheckpoint.cache_read, priorCheckpoint.cache_write, priorCheckpoint.cost];
          if (priorCheckpoint.evidence !== evidence || old.some((n, index) => n !== values[index])) throw new Error("Conflicting legacy checkpoint");
          alreadyApplied += 1;
          continue;
        }
        const row = this.db.prepare(`SELECT * FROM unresolved_legacy_usage WHERE session_id = ? AND message_id = ?`).get(sessionID, messageID) as {
          provider_id: string; model_id: string; variant: string; request_at: number | null; input: number; output: number;
          reasoning: number; cache_read: number; cache_write: number; cost: number; completed: number; reported_mask: number; missing_mask: number; kind: string;
        } | undefined;
        if (!row) throw new Error("No unresolved legacy observation for checkpoint");
        const baseline = this.db.prepare(`SELECT input, output, reasoning, cache_read, cache_write, cost FROM session_baseline WHERE session_id = ?`).get(sessionID) as Record<string, number> | undefined;
        if (!baseline) throw new Error("Missing legacy baseline");
        const prior = this.db.prepare(`SELECT coalesce(sum(input), 0) AS input, coalesce(sum(output), 0) AS output,
          coalesce(sum(reasoning), 0) AS reasoning, coalesce(sum(cache_read), 0) AS cache_read,
          coalesce(sum(cache_write), 0) AS cache_write, coalesce(sum(cost), 0) AS cost
          FROM legacy_message_checkpoint WHERE session_id = ?`).get(sessionID) as Record<string, number>;
        const keys = ["input", "output", "reasoning", "cache_read", "cache_write", "cost"] as const;
        if (keys.some((key, i) => (prior[key] ?? 0) + (values[i] ?? 0) > (baseline[key] ?? 0) + (key === "cost" ? 1e-12 : 0))) {
          throw new Error("Legacy checkpoints exceed aggregate baseline");
        }
        this.db.prepare(`INSERT INTO legacy_message_checkpoint VALUES (?, ?, ?, ?, ?, ?, ?, ?)`).run(sessionID, messageID, ...values);
        this.db.prepare(`INSERT INTO legacy_checkpoint_evidence VALUES (?, ?, ?, ?)`).run(sessionID, messageID, evidence, Date.now());
        const observed = [row.input, row.output, row.reasoning, row.cache_read, row.cache_write, row.cost];
        const delta = observed.map((n, i) => Math.max(0, n - (values[i] ?? 0)));
        this.db.prepare(`INSERT INTO usage (session_id, message_id, provider_id, model_id, variant, request_at,
          input, output, reasoning, cache_read, cache_write, cost, completed, count_turn, reported_mask, missing_mask, kind)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`).run(
          sessionID, messageID, row.provider_id, row.model_id, row.variant, row.request_at, ...delta, row.completed,
          values.some((n) => n > 0) ? 0 : 1, row.reported_mask, row.missing_mask, row.kind,
        );
        if (!values.some((n) => n > 0) && delta.some((n) => n > 0)) {
          this.db.prepare("UPDATE usage SET turn_index = ? WHERE session_id = ? AND message_id = ?")
            .run(this.totals(sessionID).turns, sessionID, messageID);
        }
        this.db.prepare(`DELETE FROM unresolved_legacy_usage WHERE session_id = ? AND message_id = ?`).run(sessionID, messageID);
        applied += 1;
      }
      this.db.exec("COMMIT");
      return { applied, alreadyApplied };
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  /** Resolve an ambiguous aggregate only using an explicit independently sourced baseline. */
  resolveLegacyBaseline(sessionID: string, baseline: LegacyBaseline, evidence: string, history?: LegacyHistoryEvidence): { alreadyApplied: boolean } {
    if (!isValidSessionID(sessionID) || !baseline || typeof evidence !== "string" || !evidence.trim() || evidence.length > 1000 || evidence.includes("\0") ||
      [baseline.cutoff, baseline.input, baseline.output, baseline.reasoning, baseline.cacheRead, baseline.cacheWrite, baseline.turns]
        .some((n) => typeof n !== "number" || !Number.isSafeInteger(n) || n < 0) ||
      typeof baseline.cost !== "number" || !Number.isFinite(baseline.cost) || baseline.cost < 0) throw new Error("Invalid baseline evidence");
    const normalized = { cutoff: baseline.cutoff, input: baseline.input, output: baseline.output, reasoning: baseline.reasoning,
      cacheRead: baseline.cacheRead, cacheWrite: baseline.cacheWrite, cost: baseline.cost, turns: baseline.turns };
    const selected = JSON.stringify(normalized);
    const selectedHistory = history === undefined ? undefined : normalizeLegacyHistory(history, normalized.turns);
    if (selectedHistory !== undefined) validateLegacyHistoryTotals(selectedHistory, normalized);
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const previous = this.db.prepare("SELECT selected_json AS selected, evidence FROM legacy_baseline_resolution WHERE session_id = ?")
        .get(sessionID) as { selected: string; evidence: string } | undefined;
      if (previous) {
        const priorHistory = (this.db.prepare("SELECT prior_json AS selected, prior_evidence AS evidence FROM legacy_history_revision WHERE session_id = ? ORDER BY revision LIMIT 1")
          .get(sessionID) ?? this.db.prepare("SELECT selected_json AS selected, evidence FROM legacy_baseline_history WHERE session_id = ?").get(sessionID)) as { selected: string; evidence: string } | undefined;
        if (previous.selected !== selected || previous.evidence !== evidence || (priorHistory?.selected ?? undefined) !== selectedHistory ||
            (priorHistory?.evidence ?? undefined) !== history?.evidence) throw new Error("Conflicting baseline resolution");
        this.db.exec("COMMIT");
        return { alreadyApplied: true };
      }
      const conflict = this.db.prepare("SELECT supplied_json AS supplied, persisted_json AS persisted FROM legacy_baseline_conflict WHERE session_id = ?")
        .get(sessionID) as { supplied: string; persisted: string } | undefined;
      const current = this.db.prepare("SELECT cutoff, turns FROM session_baseline WHERE session_id = ?").get(sessionID) as { cutoff: number; turns: number } | undefined;
      if (!conflict || !current) throw new Error("No unresolved legacy baseline conflict");
      // A changed cutoff can reclassify already-recorded messages; it needs a
      // separate reconciliation, not a silent aggregate replacement.
      if (current.cutoff !== normalized.cutoff) throw new Error("Baseline cutoff must match the existing cutover");
      const prior = this.db.prepare(`SELECT coalesce(sum(input), 0) AS input, coalesce(sum(output), 0) AS output,
        coalesce(sum(reasoning), 0) AS reasoning, coalesce(sum(cache_read), 0) AS cacheRead,
        coalesce(sum(cache_write), 0) AS cacheWrite, coalesce(sum(cost), 0) AS cost,
        coalesce(sum(CASE WHEN input > 0 OR output > 0 OR reasoning > 0 OR cache_read > 0 OR cache_write > 0 OR cost > 0 THEN 1 ELSE 0 END), 0) AS turns
        FROM legacy_message_checkpoint WHERE session_id = ?`).get(sessionID) as Record<string, number>;
      const fields = ["input", "output", "reasoning", "cacheRead", "cacheWrite", "cost", "turns"] as const;
      if (fields.some((field) => (prior[field] ?? 0) > normalized[field] + (field === "cost" ? 1e-12 : 0))) throw new Error("Baseline is below imported checkpoint evidence");
      const turnDelta = normalized.turns - current.turns;
      if (turnDelta !== 0 || selectedHistory !== undefined) {
        // Check both sources while holding the ledger write lock. A crash may
        // leave the JSON file newer than the last committed SQLite snapshot.
        const snapshot = this.db.prepare("SELECT snapshot FROM session_metadata WHERE session_id = ?").get(sessionID) as { snapshot: string } | undefined;
        const sources: Array<{ source: string; points: unknown[] }> = [];
        const addSource = (source: string, raw: string): void => {
          let metadata: { sessionID?: unknown; history?: unknown } | undefined;
          try { metadata = JSON.parse(raw) as typeof metadata; } catch { /* Reject without readable history. */ }
          if (!metadata || metadata.sessionID !== sessionID || !Array.isArray(metadata.history)) throw new Error("Historical turn evidence cannot be validated against an unreadable session snapshot");
          sources.push({ source, points: metadata.history });
        };
        if (snapshot) addSource("ledger", snapshot.snapshot);
        const sessionPath = join(this.directory, "sessions", `${sessionID}.json`);
        if (existsSync(sessionPath)) addSource("session", readFileSync(sessionPath, "utf8"));
        if (!sources.length) throw new Error("Historical turn evidence is required to change this baseline's turn count");
        const known = this.db.prepare("SELECT 1 FROM usage WHERE session_id = ? AND message_id = ? AND count_turn = 1");
        for (const source of sources) for (const point of source.points) {
          if (!point || typeof point !== "object") throw new Error("Historical turn evidence cannot be validated against an unreadable session snapshot");
          const item = point as { messageID?: unknown; turn?: unknown };
          const isLedgerPoint = typeof item.messageID === "string" && !!known.get(sessionID, item.messageID);
          if (!isLedgerPoint && (typeof item.turn !== "number" || !Number.isSafeInteger(item.turn) || item.turn < 1 || item.turn > normalized.turns) && selectedHistory === undefined) {
            throw new Error("Historical turn evidence is required to change this baseline's turn count");
          }
        }
        if (selectedHistory !== undefined) {
          this.db.prepare("INSERT INTO legacy_baseline_history VALUES (?, ?, ?, ?)")
            .run(sessionID, selectedHistory, history!.evidence, JSON.stringify(sources));
        }
      }
      if (turnDelta !== 0) {
        this.db.prepare("UPDATE usage SET turn_index = turn_index + ? WHERE session_id = ? AND count_turn = 1 AND turn_index > 0").run(turnDelta, sessionID);
        this.db.prepare("UPDATE compaction_boundary SET after_turn = after_turn + ? WHERE session_id = ? AND after_turn >= ?").run(turnDelta, sessionID, current.turns);
      }
      this.db.prepare(`UPDATE session_baseline SET input=?, output=?, reasoning=?, cache_read=?, cache_write=?, cost=?, turns=? WHERE session_id=?`)
        .run(normalized.input, normalized.output, normalized.reasoning, normalized.cacheRead, normalized.cacheWrite, normalized.cost, normalized.turns, sessionID);
      this.db.prepare("INSERT INTO legacy_baseline_resolution VALUES (?, ?, ?, ?, ?, ?)")
        .run(sessionID, selected, evidence, conflict.supplied, conflict.persisted, Date.now());
      this.db.prepare("DELETE FROM legacy_baseline_conflict WHERE session_id = ?").run(sessionID);
      this.db.exec("COMMIT");
      return { alreadyApplied: false };
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  /** Called inside a snapshot transaction before replacing a live history. */
  archiveUnexpectedLegacyHistory(sessionID: string, points: TurnPoint[]): boolean {
    const resolution = this.db.prepare("SELECT selected_json AS selected, original_json AS original FROM legacy_baseline_history WHERE session_id = ?")
      .get(sessionID) as { selected: string; original: string } | undefined;
    if (!resolution) return false;
    const canonical = (value: unknown): string => {
      if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
      if (value && typeof value === "object") return `{${Object.entries(value as Record<string, unknown>).filter(([, item]) => item !== undefined).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${canonical(item)}`).join(",")}}`;
      return JSON.stringify(value) ?? "null";
    };
    const selected = JSON.parse(resolution.selected) as unknown[];
    const originals = JSON.parse(resolution.original) as Array<{ points?: unknown[] }>;
    const revisions = this.db.prepare("SELECT prior_json AS prior, selected_json AS selected, late_json AS late FROM legacy_history_revision WHERE session_id = ?")
      .all(sessionID) as Array<{ prior: string; selected: string; late: string }>;
    const priorPoints = revisions.flatMap((revision) => [...(JSON.parse(revision.prior) as unknown[]), ...(JSON.parse(revision.selected) as unknown[]), ...(JSON.parse(revision.late) as unknown[])]);
    const known = new Set([...selected, ...originals.flatMap((source) => source.points ?? []), ...priorPoints].map(canonical));
    const present = !!this.db.prepare("SELECT 1 FROM legacy_late_history WHERE session_id = ? LIMIT 1").get(sessionID);
    const ledgerPoint = this.db.prepare("SELECT 1 FROM usage WHERE session_id = ? AND message_id = ? AND count_turn = 1");
    const insert = this.db.prepare("INSERT OR IGNORE INTO legacy_late_history VALUES (?, ?, ?)");
    let inserted = false;
    for (const point of points) {
      if (point.messageID && ledgerPoint.get(sessionID, point.messageID)) continue;
      const encoded = canonical(point);
      if (!known.has(encoded) && Number(insert.run(sessionID, encoded, Date.now()).changes) > 0) inserted = true;
    }
    return inserted && !present;
  }

  /** Resolve later-discovered legacy history with independently sourced replacement points. */
  resolveLateHistory(sessionID: string, history: LegacyHistoryEvidence): { alreadyApplied: boolean } {
    if (!isValidSessionID(sessionID)) throw new Error("Invalid session ID");
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const base = this.db.prepare("SELECT turns, input, output, cache_read AS cacheRead, cost FROM session_baseline WHERE session_id = ?").get(sessionID) as { turns: number; input: number; output: number; cacheRead: number; cost: number } | undefined;
      const current = this.db.prepare("SELECT selected_json AS selected, evidence FROM legacy_baseline_history WHERE session_id = ?")
        .get(sessionID) as { selected: string; evidence: string } | undefined;
      if (!base || !current) throw new Error("No verified legacy history exists for this session");
      const selected = normalizeLegacyHistory(history, base.turns);
      validateLegacyHistoryTotals(selected, base);
      // Capture persisted state that may have appeared since the previous import.
      const snapshot = this.db.prepare("SELECT snapshot FROM session_metadata WHERE session_id = ?").get(sessionID) as { snapshot: string } | undefined;
      const paths = [snapshot?.snapshot];
      const path = join(this.directory, "sessions", `${sessionID}.json`);
      if (existsSync(path)) paths.push(readFileSync(path, "utf8"));
      for (const raw of paths) if (raw !== undefined) {
        let value: { sessionID?: unknown; history?: unknown };
        try { value = JSON.parse(raw) as typeof value; } catch { throw new Error("Cannot validate unreadable session history"); }
        if (value.sessionID !== sessionID || !Array.isArray(value.history)) throw new Error("Cannot validate session history");
        this.archiveUnexpectedLegacyHistory(sessionID, value.history as TurnPoint[]);
      }
      const prior = this.db.prepare("SELECT 1 FROM legacy_history_revision WHERE session_id = ? AND selected_json = ? AND evidence = ? LIMIT 1")
        .get(sessionID, selected, history.evidence);
      if (prior) { this.db.exec("COMMIT"); return { alreadyApplied: true }; }
      const rows = this.db.prepare("SELECT point_json AS point FROM legacy_late_history WHERE session_id = ? ORDER BY first_seen, point_json")
        .all(sessionID) as Array<{ point: string }>;
      if (rows.length === 0) throw new Error("No unresolved late legacy history");
      const revision = this.db.prepare("SELECT coalesce(max(revision), 0) + 1 AS next FROM legacy_history_revision WHERE session_id = ?")
        .get(sessionID) as { next: number };
      this.db.prepare("INSERT INTO legacy_history_revision VALUES (?, ?, ?, ?, ?, ?, ?, ?)")
        .run(sessionID, revision.next, current.selected, current.evidence, selected, history.evidence, JSON.stringify(rows.map((row) => JSON.parse(row.point))), Date.now());
      this.db.prepare("UPDATE legacy_baseline_history SET selected_json = ?, evidence = ? WHERE session_id = ?").run(selected, history.evidence, sessionID);
      this.db.prepare("DELETE FROM legacy_late_history WHERE session_id = ?").run(sessionID);
      this.db.exec("COMMIT");
      return { alreadyApplied: false };
    } catch (error) { this.db.exec("ROLLBACK"); throw error; }
  }

  verifiedLegacyHistory(sessionID: string): TurnPoint[] | undefined {
    const row = this.db.prepare("SELECT selected_json AS selected FROM legacy_baseline_history WHERE session_id = ?").get(sessionID) as { selected: string } | undefined;
    return row ? JSON.parse(row.selected) as TurnPoint[] : undefined;
  }

  /** Observations that cannot be safely attributed to a legacy aggregate yet. */
  unresolved(sessionID: string): Usage[] {
    const rows = this.db.prepare(`
      SELECT session_id AS sessionID, message_id AS messageID, provider_id AS providerID,
        model_id AS modelID, variant, request_at AS requestAt, input, output, reasoning,
        cache_read AS cacheRead, cache_write AS cacheWrite, cost, completed, reported_mask AS reportedMask
      FROM unresolved_legacy_usage WHERE session_id = ? ORDER BY message_id
    `).all(sessionID) as Array<Omit<Usage, "requestAt" | "completed" | "errored"> & {
      requestAt: number | null; completed: number;
    }>;
    return rows.map(({ requestAt, completed, variant, ...row }) => ({
      ...row, ...(variant ? { variant } : {}), ...(requestAt === null ? {} : { requestAt }), completed: completed !== 0, errored: false,
    }));
  }

  close(): void {
    this.db.close();
    this.releaseLease();
  }
}
