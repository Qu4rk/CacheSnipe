import type { Logger } from "./log.js";
import { mergeSessions, type StatsStore } from "./store.js";
import { MAX_HISTORY_POINTS, REPORTED, isValidSessionID, type Usage, type BlockHashes, type ChainPoint, type ModelIdentity, type SessionStats, type UsageFields } from "./types.js";

/**
 * Session registry.
 *
 * Plugin state is per workspace directory (opencode builds one plugin instance
 * per directory), but the hooks give us little more than a session id. The
 * registry keeps a lightweight in-memory record for every session we touch and
 * only *promotes* a record to a persisted, counted `SessionStats` when the
 * session is confirmed to be DeepSeek. Non-DeepSeek sessions therefore never
 * write a byte, which is how the "control session is untouched" criterion is met.
 */

export type ObservedSession = {
  sessionID: string;
  directory: string;
  active: boolean;
  requestModel?: ModelIdentity | undefined;
  stats: SessionStats | undefined;
  /** Session-start date, reused across resumes so the cache chain survives. */
  frozenDate: string;
  /** Session-start working directories, rewritten on every turn like the date. */
  frozenCwd: { working: string; root: string } | undefined;
  /** Raw session-start blocks; persisted only when strictFreeze is on. */
  frozenBlocks: Record<string, string>;
  /**
   * Session-start block text held in memory so drift can name the first differing
   * line. Kept out of the persisted record unless strictFreeze is on, because the
   * blocks can be large; a resumed session therefore attributes drift by name and
   * hint only until it re-reads a baseline.
   */
  baselineBlocks: Record<string, string>;
  blocks: BlockHashes;
  promptHash: string;
  /** Last prefix chain observed by the guard (hashes only). */
  chain: ChainPoint[];
  pendingHistory: Map<string, { usage: UsageFields; turn: number; requestAt?: number; route: ModelIdentity; reportedMask: number; boundary?: "compaction" | "route-switch" }>;
  /** Assistant message ids whose turn already produced a history point. */
  finalized: Set<string>;
  pendingCompaction: boolean;
  announcedMilestones: Set<number>;
  announcedBreaks: number;
  announcedPromptBreaks: number;
  touchedAt: number;
};

const MAX_HISTORY = MAX_HISTORY_POINTS;
const MAX_OBSERVED = 128;
const MAX_CHAIN_PERSISTED = 100;

function freshStats(sessionID: string, directory: string, identity: ModelIdentity | undefined, now: number): SessionStats {
  return {
    sessionID,
    directory,
    providerID: identity?.providerID ?? "",
    modelID: identity?.modelID ?? "",
    frozenDate: "",
    createdAt: now,
    updatedAt: now,
    turns: 0,
    requests: 0,
    cacheRead: 0,
    cacheWrite: 0,
    missInput: 0,
    output: 0,
    reasoning: 0,
    cost: 0,
    prefixBreaks: 0,
    systemPromptBreaks: 0,
    rewinds: 0,
    compactions: 0,
    promptHash: "",
    blocks: {},
    history: [],
    milestones: [],
    notes: [],
    chain: [],
  };
}

export class SessionRegistry {
  private readonly store: StatsStore;
  private readonly directory: string;
  private readonly logger: Logger;
  private readonly observed = new Map<string, ObservedSession>();

  constructor(input: { store: StatsStore; directory: string; logger: Logger }) {
    this.store = input.store;
    this.directory = input.directory;
    this.logger = input.logger;
  }

  observe(sessionID: string): ObservedSession {
    if (!isValidSessionID(sessionID)) throw new Error("Invalid session ID");
    const existing = this.observed.get(sessionID);
    if (existing) {
      existing.touchedAt = Date.now();
      return existing;
    }
    const restored = this.store.read(sessionID);
    const session: ObservedSession = {
      sessionID,
      directory: restored?.directory ?? this.directory,
      active: false,
      stats: undefined,
      frozenDate: restored?.frozenDate ?? "",
      frozenCwd: restored?.frozenCwd ?? undefined,
      frozenBlocks: restored?.frozenBlocks ?? {},
      baselineBlocks: { ...(restored?.baselineBlocks ?? restored?.frozenBlocks ?? {}) },
      blocks: restored?.blocks ?? {},
      promptHash: restored?.promptHash ?? "",
      chain: (restored?.chain ?? []).map((hash) => ({ hash, id: "", role: "" })),
      pendingHistory: new Map(),
      finalized: new Set(),
      pendingCompaction: restored?.pendingCompaction ?? false,
      announcedMilestones: new Set(restored?.milestones ?? []),
      announcedBreaks: 0,
      announcedPromptBreaks: 0,
      touchedAt: Date.now(),
    };
    // A restored record is only "active" once we see a DeepSeek request for it.
    this.observed.set(sessionID, session);
    this.evictIfNeeded();
    return session;
  }

  peek(sessionID: string): ObservedSession | undefined {
    return this.observed.get(sessionID);
  }

  /** Promotes a session to counted/persisted state. Idempotent. */
  activate(session: ObservedSession, identity: ModelIdentity | undefined): SessionStats {
    if (session.stats) {
      if (identity?.providerID) session.stats.providerID = identity.providerID;
      if (identity?.modelID) session.stats.modelID = identity.modelID;
      session.stats.directory = session.directory;
      return session.stats;
    }
    const now = Date.now();
    const existing = this.store.read(session.sessionID);
    const stats = existing ? mergeSessions(existing, freshStats(session.sessionID, session.directory, identity, now)) : freshStats(session.sessionID, session.directory, identity, now);
    if (existing) {
      // Preserve everything learned in an earlier process (frozen date, cwd, chain, totals).
      stats.frozenDate = existing.frozenDate || session.frozenDate;
      stats.frozenCwd = existing.frozenCwd ?? session.frozenCwd;
      stats.blocks = existing.blocks ?? {};
      stats.promptHash = existing.promptHash ?? "";
      stats.providerID = identity?.providerID || existing.providerID;
      stats.modelID = identity?.modelID || existing.modelID;
      stats.createdAt = existing.createdAt || now;
      session.chain = (existing.chain ?? []).map((hash) => ({ hash, id: "", role: "" }));
    }
    session.active = true;
    session.stats = stats;
    this.store.put(stats);
    return stats;
  }

  recordUsage(session: ObservedSession, usage: Usage) {
    if (!session.stats) throw new Error("Cannot record usage for an inactive session");
    return this.store.recordUsage(usage, session.stats);
  }

  recordCompaction(session: ObservedSession, eventID: string, reliable: boolean) {
    if (!session.stats) throw new Error("Cannot record compaction for an inactive session");
    return this.store.recordCompaction(session.stats, eventID, reliable);
  }

  turn(session: ObservedSession): SessionStats | undefined {
    return session.stats;
  }

  note(session: ObservedSession, text: string): void {
    const stats = session.stats;
    if (!stats) return;
    if (stats.notes.includes(text)) return;
    stats.notes.push(text);
    if (stats.notes.length > 40) stats.notes.splice(0, stats.notes.length - 40);
  }

  pushHistory(session: ObservedSession, messageID: string): void {
    const stats = session.stats;
    const pending = session.pendingHistory.get(messageID);
    if (!stats || !pending) return;
    const usage = pending.usage;
    const total = usage.input + usage.output + usage.reasoning + usage.cacheRead + usage.cacheWrite + usage.cost;
    if (total <= 0 || pending.turn <= 0) return;
    const denom = usage.cacheRead + usage.input;
    const point = {
      turn: pending.turn, messageID, reportedMask: pending.reportedMask, ...(pending.boundary ? { boundary: pending.boundary } : {}), at: Date.now(),
      ...(pending.requestAt === undefined ? {} : { requestAt: pending.requestAt }),
      route: pending.route, cacheRead: usage.cacheRead, missInput: usage.input,
      output: usage.output, cost: usage.cost,
      hitRate: (pending.reportedMask & (REPORTED.input | REPORTED.cacheRead)) === (REPORTED.input | REPORTED.cacheRead) && denom > 0
        ? usage.cacheRead / denom : null,
    };
    const index = stats.history.findIndex((item) => item.messageID === messageID);
    if (index === -1) stats.history.push(point);
    else stats.history[index] = point;
    stats.history.sort((a, b) => a.turn - b.turn);
    if (stats.history.length > MAX_HISTORY) stats.history.splice(0, stats.history.length - MAX_HISTORY);
    session.pendingHistory.delete(messageID);
  }

  consumeCompaction(session: ObservedSession): void {
    session.pendingCompaction = false;
    this.markDirty(session);
    // A failed disk write keeps the consumption queued for retry. The current
    // process has already observed the replacement chain and must not treat a
    // later unrelated divergence as another compaction.
    this.store.flush(session.sessionID, true);
  }

  markDirty(session: ObservedSession): void {
    const stats = session.stats;
    if (!stats) return;
    stats.pendingCompaction = session.pendingCompaction;
    stats.chain = session.chain.slice(-MAX_CHAIN_PERSISTED).map((point) => point.hash);
    stats.frozenDate = session.frozenDate || stats.frozenDate;
    if (session.frozenCwd) stats.frozenCwd = session.frozenCwd;
    stats.promptHash = session.promptHash || stats.promptHash;
    stats.blocks = { ...stats.blocks, ...session.blocks };
    if (session.frozenBlocks && Object.keys(session.frozenBlocks).length > 0) {
      stats.frozenBlocks = session.frozenBlocks;
    }
    this.store.put(stats);
    this.store.markDirty(session.sessionID);
  }

  flush(session?: ObservedSession): void {
    if (session) {
      this.markDirty(session);
      this.store.flush(session.sessionID);
      return;
    }
    this.store.flushAll();
  }

  writeDerived(): void {
    this.store.writeDerived();
  }

  /** Sessions we have counted in this process, for the report. */
  activeSessions(): SessionStats[] {
    const out: SessionStats[] = [];
    for (const session of this.observed.values()) if (session.stats) out.push(session.stats);
    return out;
  }

  private evictIfNeeded(): void {
    if (this.observed.size <= MAX_OBSERVED) return;
    let victimKey: string | undefined;
    let victimTouched = Number.POSITIVE_INFINITY;
    for (const [id, session] of this.observed) {
      if (session.stats) continue; // never evict a counted session
      if (session.touchedAt < victimTouched) {
        victimTouched = session.touchedAt;
        victimKey = id;
      }
    }
    if (victimKey) this.observed.delete(victimKey);
  }
}
