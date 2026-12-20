import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { acquireStoreLease } from "./store-lease.js";
import type { Logger } from "./log.js";
import { UsageLedger, type UsageObservation, type UsageTotals } from "./usage-ledger.js";
import { loadPriceTable, type PriceTable } from "./prices.js";
import { renderGraph, renderSummary, type ConfigSnapshot } from "./render.js";
import { MAX_HISTORY_POINTS, isValidSessionID, type SessionStats, type Usage } from "./types.js";

/**
 * On-disk stats store.
 *
 * Layout (default dir: ~/.local/share/opencode/deepseek-cache/):
 *   sessions/<sessionID>.json   one record per DeepSeek session
 *   aggregate.json              derived: every session summed
 *   summary.txt                 derived: rendered for the /cache-stats command
 *   graph.txt                   derived: rendered for the /cache-graph command
 *   config.json                 last config snapshot observed via the config hook
 *   cachesnipe.log              plugin log
 *
 * The Desktop server instantiates one plugin per workspace directory, so
 * several instances can touch this directory at once. Every write is therefore
 * atomic (temp file + rename) and every derived file is recomputed from a scan
 * of `sessions/`, which makes concurrent writers converge instead of clobber.
 */

export type StorePaths = {
  dir: string;
  sessions: string;
  aggregate: string;
  summary: string;
  graph: string;
  config: string;
  log: string;
};

export function storePaths(dir: string): StorePaths {
  return {
    dir,
    sessions: join(dir, "sessions"),
    aggregate: join(dir, "aggregate.json"),
    summary: join(dir, "summary.txt"),
    graph: join(dir, "graph.txt"),
    config: join(dir, "config.json"),
    log: join(dir, "cachesnipe.log"),
  };
}

const RETENTION_MS_PER_DAY = 24 * 60 * 60 * 1000;

function writeAtomic(file: string, contents: string): void {
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  writeFileSync(tmp, contents);
  renameSync(tmp, file);
}

function mergeHistory(a: SessionStats["history"], b: SessionStats["history"]): SessionStats["history"] {
  const points = new Map<number, SessionStats["history"][number]>();
  for (const point of [...a, ...b]) {
    const existing = points.get(point.turn);
    if (!existing || point.at > existing.at) points.set(point.turn, point);
  }
  return [...points.values()].sort((left, right) => left.turn - right.turn).slice(-MAX_HISTORY_POINTS);
}

export function mergeSessions(a: SessionStats, b: SessionStats): SessionStats {
  // Used when two plugin instances observed the same session id (possible after
  // a workspace is opened twice): keep the larger counter for each field.
  const pick = (left: number, right: number): number => (left >= right ? left : right);
  return {
    ...a,
    updatedAt: pick(a.updatedAt, b.updatedAt),
    createdAt: Math.min(a.createdAt, b.createdAt),
    turns: pick(a.turns, b.turns),
    requests: pick(a.requests, b.requests),
    cacheRead: pick(a.cacheRead, b.cacheRead),
    cacheWrite: pick(a.cacheWrite, b.cacheWrite),
    missInput: pick(a.missInput, b.missInput),
    output: pick(a.output, b.output),
    reasoning: pick(a.reasoning, b.reasoning),
    cost: pick(a.cost, b.cost),
    prefixBreaks: pick(a.prefixBreaks, b.prefixBreaks),
    systemPromptBreaks: pick(a.systemPromptBreaks, b.systemPromptBreaks),
    rewinds: pick(a.rewinds, b.rewinds),
    compactions: pick(a.compactions, b.compactions),
    history: mergeHistory(a.history, b.history),
    notes: a.notes.length >= b.notes.length ? a.notes : b.notes,
    milestones: a.milestones.length >= b.milestones.length ? a.milestones : b.milestones,
  };
}

export class StatsStore {
  readonly paths: StorePaths;
  private releaseLease: (() => void) | undefined;
  private readonly logger: Logger;
  private readonly retentionDays: number;
  private priceTable: PriceTable | undefined;
  private usageLedger: UsageLedger | undefined;
  private readonly inMemory = new Map<string, SessionStats>();
  private readonly persistedBaselines = new Map<string, SessionStats>();
  private flushTimer: ReturnType<typeof setTimeout> | undefined;
  private pendingFlush = new Set<string>();
  private derivedPending = false;
  private pendingCompactionConsumption = new Set<string>();
  /**
   * The session whose stats were written most recently. `summary.txt` and
   * `graph.txt` are shared files, so without this the renderer had no session to
   * show and every report printed "this session (nothing observed yet)" — which is
   * what `/cache-stats` reads out. Last-flushed is the closest thing a shared file
   * has to "the session you are looking at".
   */
  private lastActive: SessionStats | undefined;

  constructor(input: { dir: string; logger: Logger; retentionDays?: number }) {
    this.releaseLease = acquireStoreLease(input.dir);
    this.paths = storePaths(input.dir);
    this.logger = input.logger;
    this.retentionDays = input.retentionDays ?? 30;
    try {
      mkdirSync(this.paths.sessions, { recursive: true });
    } catch (error) {
      this.logger.warn("could not create stats directory", { dir: input.dir, error: String(error) });
    }
  }

  private ledger(create = false): UsageLedger | undefined {
    if (!this.usageLedger && (create || existsSync(join(this.paths.dir, "usage.sqlite")))) {
      this.usageLedger = new UsageLedger(this.paths.dir);
    }
    return this.usageLedger;
  }

  private applyUsage(stats: SessionStats, totals: UsageTotals | undefined, unresolved: number): void {
    if (this.usageLedger?.archiveUnexpectedLegacyHistory(stats.sessionID, stats.history)) unresolved += 1;
    stats.compactions = this.usageLedger?.compactionCount(stats.sessionID) ?? stats.compactions;
    stats.unidentifiedCompactions = this.usageLedger?.unidentifiedCompactions(stats.sessionID) ?? stats.unidentifiedCompactions;
    stats.conflictingSteps = this.usageLedger?.conflictingStepCount(stats.sessionID) ?? stats.conflictingSteps;
    stats.unmatchedSteps = this.usageLedger?.unmatchedStepCount(stats.sessionID) ?? stats.unmatchedSteps;
    stats.pendingCompaction = this.usageLedger?.pendingCompaction(stats.sessionID) ?? stats.pendingCompaction;
    if (!totals) return;
    stats.missInput = totals.input;
    stats.output = totals.output;
    stats.reasoning = totals.reasoning;
    stats.cacheRead = totals.cacheRead;
    stats.cacheWrite = totals.cacheWrite;
    stats.cost = totals.cost;
    stats.turns = totals.turns;
    stats.accountingUnresolved = unresolved;
    stats.coverage = this.usageLedger?.coverage(stats.sessionID);
    stats.segments = this.usageLedger?.segments(stats.sessionID);
    const authoritative = this.usageLedger?.completedHistory(stats.sessionID) ?? [];
    const previous = new Map(stats.history.filter((point) => point.messageID).map((point) => [point.messageID, point]));
    const corrected = authoritative.map((point) => {
      const old = previous.get(point.messageID);
      return old ? { ...point, at: old.at } : point;
    });
    const replaced = new Set(corrected.map((point) => point.messageID));
    const verifiedLegacy = this.usageLedger?.verifiedLegacyHistory(stats.sessionID);
    stats.history = verifiedLegacy === undefined
      ? mergeHistory(stats.history.filter((point) => !point.messageID || !replaced.has(point.messageID)), corrected)
      : mergeHistory(verifiedLegacy, corrected);
    const boundaries = new Map((stats.segments ?? []).filter((segment) => segment.boundary).map((segment) => [segment.firstTurn, segment.boundary]));
    stats.history = stats.history.map((point) => {
      const boundary = boundaries.get(point.turn);
      const { boundary: _old, ...rest } = point;
      return boundary ? { ...rest, boundary } : rest;
    });
  }

  recordUsage(usage: Usage, stats: SessionStats): UsageObservation {
    const hasLegacyUsage = [stats.turns, stats.missInput, stats.output, stats.reasoning,
      stats.cacheRead, stats.cacheWrite, stats.cost].some((value) => value > 0);
    const baseline = hasLegacyUsage ? {
      cutoff: stats.updatedAt, input: stats.missInput, output: stats.output, reasoning: stats.reasoning,
      cacheRead: stats.cacheRead, cacheWrite: stats.cacheWrite, cost: stats.cost, turns: stats.turns,
    } : undefined;
    const ledger = this.ledger(true)!;
    const result = ledger.recordDetailed(usage, baseline, JSON.stringify(stats));
    stats.coverage = ledger.coverage(usage.sessionID);
    stats.conflictingSteps = ledger.conflictingStepCount(usage.sessionID);
    stats.unmatchedSteps = ledger.unmatchedStepCount(usage.sessionID, usage.kind === "step" ? usage.messageID : undefined);
    stats.segments = ledger.segments(usage.sessionID);
    return result;
  }

  recordCompaction(stats: SessionStats, eventID: string, reliable: boolean): { count: number; added: boolean } {
    return this.ledger(true)!.recordCompaction(stats.sessionID, eventID, reliable, stats.compactions, stats.turns, JSON.stringify(stats));
  }

  private refreshUsage(stats: SessionStats): void {
    this.ledger()?.withSnapshot(stats.sessionID, (totals, unresolved) => this.applyUsage(stats, totals, unresolved));
  }

  close(): void {
    if (this.flushTimer) clearTimeout(this.flushTimer);
    this.flushTimer = undefined;
    this.usageLedger?.close();
    this.usageLedger = undefined;
    this.releaseLease?.();
    this.releaseLease = undefined;
  }

  prices(): PriceTable {
    this.priceTable ??= loadPriceTable();
    return this.priceTable;
  }

  read(sessionID: string): SessionStats | undefined {
    if (!isValidSessionID(sessionID)) throw new Error("Invalid session ID");
    if (this.inMemory.has(sessionID)) return this.inMemory.get(sessionID);
    const file = join(this.paths.sessions, `${sessionID}.json`);
    try {
      const raw = existsSync(file) ? readFileSync(file, "utf8") : this.ledger()?.metadata(sessionID);
      if (raw === undefined) return undefined;
      const parsed = JSON.parse(raw) as SessionStats;
      if (parsed.sessionID !== sessionID) throw new Error("Session record identity mismatch");
      this.refreshUsage(parsed);
      this.inMemory.set(sessionID, parsed);
      this.persistedBaselines.set(sessionID, JSON.parse(JSON.stringify(parsed)) as SessionStats);
      return parsed;
    } catch (error) {
      this.logger.warn("could not read session stats", { sessionID, error: String(error) });
      return undefined;
    }
  }

  /** Registers a session record in memory (call `markDirty` to schedule the write). */
  put(stats: SessionStats): void {
    if (!isValidSessionID(stats.sessionID)) throw new Error("Invalid session ID");
    const existing = this.inMemory.get(stats.sessionID);
    if (!existing && !this.persistedBaselines.has(stats.sessionID)) {
      this.persistedBaselines.set(stats.sessionID, JSON.parse(JSON.stringify(stats)) as SessionStats);
    }
    this.inMemory.set(stats.sessionID, existing ? mergeSessions(stats, existing) : stats);
  }

  markDirty(sessionID: string, delayMs = 1200): void {
    this.pendingFlush.add(sessionID);
    this.scheduleFlush(delayMs);
  }

  private scheduleFlush(delayMs = 1200): void {
    this.flushTimer ??= setTimeout(() => {
      this.flushTimer = undefined;
      this.flush();
    }, delayMs);
    // Never hold the process open just for a stats write.
    this.flushTimer.unref?.();
  }

  flush(sessionID?: string, consumeCompaction = false): boolean {
    if (sessionID !== undefined && !isValidSessionID(sessionID)) throw new Error("Invalid session ID");
    if (consumeCompaction && sessionID) this.pendingCompactionConsumption.add(sessionID);
    const ids = sessionID ? [sessionID] : [...this.pendingFlush];
    let lastWritten: SessionStats | undefined;
    let failed = false;
    for (const id of ids) {
      const stats = this.inMemory.get(id);
      if (!stats) {
        this.pendingFlush.delete(id);
        failed = true;
        continue;
      }
      try {
        // Establish the shared lock before the first session file is written.
        const ledger = this.ledger(true)!;
        const draft = structuredClone(stats);
        const write = (totals: UsageTotals | undefined, unresolved: number): void => {
          // Preserve unflushed history before any merge keyed by turn can discard it.
          if (ledger.archiveUnexpectedLegacyHistory(id, draft.history)) unresolved += 1;
          const file = join(this.paths.sessions, `${id}.json`);
          if (existsSync(file)) {
            try {
              const disk = JSON.parse(readFileSync(file, "utf8")) as SessionStats;
              const merged = mergeSessions(draft, disk);
              const baseline = this.persistedBaselines.get(id);
              // Retain a newer on-disk value when this process has not edited
              // that field since its last read/write. Local edits still win.
              if (baseline) {
                for (const field of ["directory", "promptHash", "chain", "blocks", "frozenDate", "frozenCwd", "frozenBlocks"] as const) {
                  if (JSON.stringify(draft[field]) === JSON.stringify(baseline[field])) {
                    Object.assign(merged, { [field]: disk[field] });
                  }
                }
              }
              Object.assign(draft, merged);
            } catch { /* Preserve the in-memory record when the old file is unreadable. */ }
          }
          if (this.pendingCompactionConsumption.has(id)) ledger?.consumeCompactions(id);
          this.applyUsage(draft, totals, unresolved);
          draft.updatedAt = Date.now();
          writeAtomic(file, `${JSON.stringify(draft, null, 2)}\n`);
          this.usageLedger?.updateMetadata(id, JSON.stringify(draft));
        };
        ledger.withSnapshot(id, write);
        Object.assign(stats, draft);
        this.persistedBaselines.set(id, JSON.parse(JSON.stringify(draft)) as SessionStats);
        this.pendingFlush.delete(id);
        this.pendingCompactionConsumption.delete(id);
        lastWritten = stats;
      } catch (error) {
        failed = true;
        this.markDirty(id);
        this.logger.warn("could not write session stats", { sessionID: id, error: String(error) });
      }
    }
    // A failed write must not blank the report: keep showing the previous session.
    if (lastWritten) this.lastActive = lastWritten;
    if (ids.length > 0 || this.derivedPending) this.writeDerived(lastWritten ?? this.lastActive);
    return !failed;
  }

  flushAll(): void {
    for (const id of this.inMemory.keys()) this.pendingFlush.add(id);
    this.flush();
  }

  list(): SessionStats[] {
    const out: SessionStats[] = [];
    let names: string[] = [];
    try {
      names = readdirSync(this.paths.sessions).filter((name) => name.endsWith(".json"));
    } catch {
      return out;
    }
    for (const name of names) {
      const file = join(this.paths.sessions, name);
      try {
        const stats = JSON.parse(readFileSync(file, "utf8")) as SessionStats;
        if (!isValidSessionID(stats.sessionID) || name !== `${stats.sessionID}.json`) continue;
        this.refreshUsage(stats);
        out.push(stats);
      } catch {
        // Corrupt record: skip it rather than failing the whole report.
      }
    }
    const known = new Set(out.map((session) => session.sessionID));
    for (const id of this.ledger()?.sessionIDs() ?? []) {
      if (!isValidSessionID(id) || known.has(id)) continue;
      const restored = this.read(id);
      if (restored) out.push(restored);
    }
    return out;
  }

  /**
   * Recomputes aggregate.json/summary.txt/graph.txt from the on-disk scan.
   * Defaults to the last session written, so the rendered reports name a real
   * session instead of the placeholder.
   */
  writeDerived(current: SessionStats | undefined = this.lastActive): void {
    try {
      this.ledger(true)!.withGlobalSnapshot(() => {
        const sessions = this.list();
        const merged = sessions.map((session) => {
          const live = this.inMemory.get(session.sessionID);
          // Archive any unflushed legacy history before turn-key merging can
          // hide a point that collides with the on-disk snapshot.
          const liveCopy = live ? structuredClone(live) : undefined;
          if (liveCopy) this.refreshUsage(liveCopy);
          const combined = liveCopy ? mergeSessions(session, liveCopy) : session;
          // Reapply verified history after merging any stale live snapshot.
          this.refreshUsage(combined);
          return combined;
        });
        if (current) {
          const currentCopy = structuredClone(current);
          this.refreshUsage(currentCopy);
          const existing = merged.find((session) => session.sessionID === currentCopy.sessionID);
          if (existing) Object.assign(existing, currentCopy);
          else merged.push(currentCopy);
          current = currentCopy;
        }
        const config = this.readConfig();
        writeAtomic(this.paths.aggregate, `${JSON.stringify(merged, null, 2)}\n`);
        writeAtomic(this.paths.summary, renderSummary({ current, sessions: merged, priceTable: this.prices(), config, unmatchedSteps: this.ledger()?.unmatchedStepCount() ?? 0 }));
        writeAtomic(this.paths.graph, renderGraph({ current, sessions: merged, priceTable: this.prices() }));
      });
      this.derivedPending = false;
    } catch (error) {
      this.derivedPending = true;
      this.scheduleFlush();
      this.logger.warn("could not write derived reports; retry scheduled", { error: String(error) });
    }
  }

  writeConfig(config: ConfigSnapshot): void {
    try {
      writeAtomic(this.paths.config, `${JSON.stringify(config, null, 2)}\n`);
    } catch (error) {
      this.logger.warn("could not write config snapshot", { error: String(error) });
    }
  }

  readConfig(): ConfigSnapshot | undefined {
    try {
      return JSON.parse(readFileSync(this.paths.config, "utf8")) as ConfigSnapshot;
    } catch {
      return undefined;
    }
  }

  /** Deletes session records untouched for longer than the retention window. */
  cleanup(now = Date.now()): number {
    const cutoff = now - this.retentionDays * RETENTION_MS_PER_DAY;
    let removed = 0;
    let names: string[] = [];
    try {
      names = readdirSync(this.paths.sessions);
    } catch {
      return 0;
    }
    for (const name of names) {
      if (!name.endsWith(".json")) continue;
      const file = join(this.paths.sessions, name);
      try {
        const stats = JSON.parse(readFileSync(file, "utf8")) as SessionStats;
        if (!isValidSessionID(stats.sessionID) || name !== `${stats.sessionID}.json`) continue;
        const stamp = stats.updatedAt || statSync(file).mtimeMs;
        if (stamp < cutoff) {
          const ledger = this.ledger();
          const deleted = ledger ? ledger.pruneSession(stats.sessionID, cutoff, () => rmSync(file)) : (rmSync(file), true);
          if (deleted) {
            this.inMemory.delete(stats.sessionID);
            removed += 1;
          }
        }
      } catch {
        // Unreadable record: leave it alone.
      }
    }
    const ledger = this.ledger();
    if (ledger) {
      try { ledger.pruneOrphanSteps(cutoff); } catch (error) {
        this.logger.warn("could not prune old unmatched steps", { error: String(error) });
      }
      for (const id of ledger.sessionIDs()) {
        if (!isValidSessionID(id)) continue;
        const file = join(this.paths.sessions, `${id}.json`);
        if (existsSync(file)) continue;
        try {
          const raw = ledger.metadata(id);
          if (!raw) continue;
          const stats = JSON.parse(raw) as SessionStats;
          if (stats.updatedAt < cutoff && ledger.pruneSession(id, cutoff, () => {})) {
            this.inMemory.delete(id);
            removed += 1;
          }
        } catch {
          // Keep an unreadable ledger snapshot for manual recovery.
        }
      }
    }
    if (removed > 0) this.writeDerived();
    return removed;
  }
}
