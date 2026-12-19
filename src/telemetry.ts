import { randomUUID } from "node:crypto";
import type { Hooks } from "@opencode-ai/plugin";
import type { Logger } from "./log.js";
import { isTelemetryModel } from "./models.js";
import type { ObservedSession, SessionRegistry } from "./registry.js";
import { hasWarmTurn, warmHitRate } from "./render.js";
import { REPORTED, ZERO_USAGE, type ResolvedOptions, type Usage, type UsageFields } from "./types.js";

/**
  * L1 — telemetry.
 *
 * Assistant messages carry full accounting (`tokens.cache.read/write`, miss
 * `input`, `reasoning`, `output`, `cost`), and opencode re-emits
 * `message.updated` as each step of a message completes. Numbers are cumulative
 * per message, so the durable ledger stores per-message maxima and derives
 * deltas transactionally across restarts and concurrent plugin instances.
 *
 * Event delivery is scoped: the plugin's `event` hook only receives events whose
 * `location.directory` matches this plugin instance, so counters here are per
 * workspace and the on-disk report merges across workspaces.
 */

export const MILESTONES = [0.5, 0.8, 0.9, 0.95, 0.99];

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : 0;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : undefined;
}

export function readUsage(info: unknown): Usage | undefined {
  const message = record(info);
  if (!message || message["role"] !== "assistant") return undefined;
  const tokens = record(message["tokens"]);
  if (!tokens) return undefined;
  const cache = record(tokens["cache"]) ?? {};
  const id = message["id"];
  const sessionID = message["sessionID"];
  // An aborted request still lands as an assistant message, but carries
  // `error: { name: "AbortedError" }` (or plain "Aborted") and no usage. It is
  // not a request, so it must never become a turn.
  const error = record(message["error"]) ?? message["error"];
  const errored =
    error !== undefined &&
    error !== null &&
    (typeof error === "string" || typeof (error as { name?: unknown }).name === "string");
  if (typeof id !== "string" || typeof sessionID !== "string") return undefined;
  const time = record(message["time"]);
  const requestAt = time?.["created"];
  const present = (value: unknown): boolean => typeof value === "number" && Number.isFinite(value) && value >= 0;
  const reportedMask = (present(tokens["input"]) ? REPORTED.input : 0) |
    (present(tokens["output"]) ? REPORTED.output : 0) |
    (present(tokens["reasoning"]) ? REPORTED.reasoning : 0) |
    (present(cache["read"]) ? REPORTED.cacheRead : 0) |
    (present(cache["write"]) ? REPORTED.cacheWrite : 0) |
    (present(message["cost"]) ? REPORTED.cost : 0);
  return {
    messageID: id,
    sessionID,
    reportedMask,
    ...(message["cacheSnipeKind"] === "step" ? { kind: "step" as const } : {}),
    modelID: typeof message["modelID"] === "string" ? message["modelID"] : "",
    providerID: typeof message["providerID"] === "string" ? message["providerID"] : "",
    ...(typeof message["variant"] === "string" && message["variant"] ? { variant: message["variant"] } : {}),
    ...(typeof requestAt === "number" && Number.isFinite(requestAt) ? { requestAt } : {}),
    input: num(tokens["input"]),
    output: num(tokens["output"]),
    reasoning: num(tokens["reasoning"]),
    cacheRead: num(cache["read"]),
    cacheWrite: num(cache["write"]),
    cost: num(message["cost"]),
    completed: typeof time?.["completed"] === "number" || errored,
    errored,
  };
}

export function fieldsOf(usage: Usage): UsageFields {
  return {
    input: usage.input,
    output: usage.output,
    reasoning: usage.reasoning,
    cacheRead: usage.cacheRead,
    cacheWrite: usage.cacheWrite,
    cost: usage.cost,
  };
}

export function subtract(previous: UsageFields, next: UsageFields): UsageFields {
  const delta = (a: number, b: number): number => Math.max(0, b - a);
  return {
    input: delta(previous.input, next.input),
    output: delta(previous.output, next.output),
    reasoning: delta(previous.reasoning, next.reasoning),
    cacheRead: delta(previous.cacheRead, next.cacheRead),
    cacheWrite: delta(previous.cacheWrite, next.cacheWrite),
    cost: delta(previous.cost, next.cost),
  };
}

export function add(left: UsageFields, right: UsageFields): UsageFields {
  return {
    input: left.input + right.input,
    output: left.output + right.output,
    reasoning: left.reasoning + right.reasoning,
    cacheRead: left.cacheRead + right.cacheRead,
    cacheWrite: left.cacheWrite + right.cacheWrite,
    cost: left.cost + right.cost,
  };
}

export function isZero(usage: UsageFields): boolean {
  return (
    usage.input === 0 &&
    usage.output === 0 &&
    usage.reasoning === 0 &&
    usage.cacheRead === 0 &&
    usage.cacheWrite === 0 &&
    usage.cost === 0
  );
}

/** Highest threshold just crossed, so a big jump announces once instead of three times. */
export function reachedMilestone(rate: number, announced: readonly number[]): number | undefined {
  const hit = MILESTONES.filter((milestone) => rate >= milestone && !announced.includes(milestone));
  return hit.length === 0 ? undefined : Math.max(...hit);
}

export type TelemetryDeps = {
  registry: SessionRegistry;
  logger: Logger;
  options: ResolvedOptions;
  onMilestone?: (sessionID: string, rate: number, milestone: number) => void;
  onTurn?: (sessionID: string, stats: { turns: number; cacheRead: number; missInput: number; hitRate: number }) => void;
};

export function createEventHandler(deps: TelemetryDeps): NonNullable<Hooks["event"]> & { drain: () => Promise<number> } {
  const { registry, logger, options } = deps;

  const finalizeTurn = (session: ObservedSession, messageID: string): void => {
    const stats = session.stats;
    if (!stats) return;
    registry.pushHistory(session, messageID);
    const warm = warmHitRate(stats.history);
    const measured = stats.coverage?.cacheRead === "complete" && stats.coverage.input === "complete" && !stats.accountingUnresolved && !stats.conflictingSteps && !stats.unmatchedSteps && hasWarmTurn(stats.history);
    const milestone = measured ? reachedMilestone(warm, [...session.announcedMilestones]) : undefined;
    if (milestone !== undefined && stats.history.some((point) => point.turn > 1)) {
      for (const threshold of MILESTONES) {
        if (threshold <= milestone) session.announcedMilestones.add(threshold);
      }
      stats.milestones = [...session.announcedMilestones].sort((a, b) => a - b);
      registry.note(session, `milestone: warm hit rate reached ${(milestone * 100).toFixed(0)}%`);
      logger.info("cache milestone", {
        sessionID: session.sessionID,
        milestone: `${(milestone * 100).toFixed(0)}%`,
        warmHitRate: `${(warm * 100).toFixed(1)}%`,
        turns: stats.turns,
      });
      deps.onMilestone?.(session.sessionID, warm, milestone);
    }
    if (measured) deps.onTurn?.(session.sessionID, {
      turns: stats.turns,
      cacheRead: stats.cacheRead,
      missInput: stats.missInput,
      hitRate: warm,
    });
    registry.markDirty(session);
  };

  type HookInput = Parameters<NonNullable<Hooks["event"]>>[0];
  const pending: HookInput[] = [];
  let retryTimer: ReturnType<typeof setTimeout> | undefined;
  let running: Promise<void> | undefined;
  let draining: Promise<void> | undefined;
  let retrying = false;
  let retryFailed = false;
  let closing = false;
  const schedule = (): void => {
    if (retryTimer || closing) return;
    retryTimer = setTimeout(() => { retryTimer = undefined; void drainQueue(); }, 500);
    retryTimer.unref?.();
  };
  const enqueue = (input: HookInput, failed = false): void => {
    if (failed && retrying) { pending.unshift(input); retryFailed = true; }
    else pending.push(input);
    schedule();
  };
  const process: NonNullable<Hooks["event"]> = async (input): Promise<void> => {
    const { event } = input;
    const properties = record((event as { properties?: unknown }).properties) ?? {};
    try {
      switch ((event as { type?: string }).type) {
        case "message.updated": {
          const usage = readUsage(properties["info"]);
          if (!usage) return;
          const identity = { providerID: usage.providerID, modelID: usage.modelID, ...(usage.variant ? { variant: usage.variant } : {}) };
          if (!isTelemetryModel(identity, options)) return;

          const session = registry.observe(usage.sessionID);
          const stats = registry.activate(session, identity);
          if (usage.errored && isZero(fieldsOf(usage))) {
            logger.debug("assistant message aborted without usage; not counted as a turn", {
              sessionID: session.sessionID, messageID: usage.messageID,
            });
            return;
          }

          // Commit before updating in-memory reports: other processes may see
          // the same message or different messages for this session.
          let observation;
          try {
            observation = registry.recordUsage(session, usage);
          } catch (error) {
            if (properties["cacheSnipeExternalRetry"] === true) throw error;
            enqueue(input, true);
            logger.warn("usage ledger write failed; queued for retry", {
              sessionID: usage.sessionID, messageID: usage.messageID,
              error: error instanceof Error ? error.message : String(error),
            });
            return;
          }
          const { totals, delta } = observation;
          stats.turns = totals.turns;
          stats.missInput = totals.input;
          stats.output = totals.output;
          stats.reasoning = totals.reasoning;
          stats.cacheRead = totals.cacheRead;
          stats.cacheWrite = totals.cacheWrite;
          stats.cost = totals.cost;
          if (observation.conflict) {
            registry.markDirty(session);
            logger.warn("conflicting replay of a durable usage event retained for inspection", { sessionID: usage.sessionID, messageID: usage.messageID });
            return;
          }
          if (observation.unresolved) {
            registry.markDirty(session);
            logger.warn("legacy usage needs reconciliation", { sessionID: session.sessionID, messageID: usage.messageID });
            return;
          }
          if (isZero(delta) && !observation.finalized && !observation.reportingChanged) return;

          if (observation.newTurn) {
            if (stats.turns === 1 && usage.completed && (usage.reportedMask! & REPORTED.cacheRead) !== 0 && usage.cacheRead === 0 && usage.input > 0) {
              registry.note(session, "turn 1 cold start (host reported zero cache reads)");
            }
          }
          if (usage.providerID) stats.providerID = usage.providerID;
          if (usage.modelID) stats.modelID = usage.modelID;
          if (!observation.legacyContribution && observation.turnIndex > 0) {
            const boundary = stats.segments?.find((segment) => segment.firstTurn === observation.turnIndex)?.boundary;
            session.pendingHistory.set(usage.messageID, {
              usage: observation.messageTotal, turn: observation.turnIndex, reportedMask: observation.reportedMask,
              ...(boundary ? { boundary } : {}),
              ...(usage.requestAt === undefined ? {} : { requestAt: usage.requestAt }), route: identity,
            });
          }

          if (observation.previouslyFinalized && !observation.legacyContribution) {
            registry.pushHistory(session, usage.messageID);
            registry.markDirty(session);
            return;
          }

          const denom = stats.cacheRead + stats.missInput;
          logger.debug("usage", {
            sessionID: session.sessionID,
            model: `${stats.providerID}/${stats.modelID}`,
            cacheRead: delta.cacheRead,
            missInput: delta.input,
            hitRate: denom === 0 ? "0%" : `${((stats.cacheRead / denom) * 100).toFixed(1)}%`,
            cost: delta.cost,
            completed: usage.completed,
          });

          if (observation.finalized && !session.finalized.has(usage.messageID)) {
            session.finalized.add(usage.messageID);
            finalizeTurn(session, usage.messageID);
          } else {
            registry.markDirty(session);
          }
          return;
        }

        case "cachesnipe.unmatched": {
          registry.writeDerived();
          return;
        }

        case "session.idle": {
          const sessionID = properties["sessionID"];
          if (typeof sessionID !== "string") return;
          const session = registry.peek(sessionID);
          if (!session?.stats) return;
          for (const messageID of [...session.pendingHistory.keys()]) finalizeTurn(session, messageID);
          registry.flush(session);
          return;
        }

        case "session.compacted": {
          const sessionID = properties["sessionID"];
          if (typeof sessionID !== "string") return;
          const session = registry.peek(sessionID) ?? registry.observe(sessionID);
          if (!session.stats) registry.activate(session, session.requestModel);
          if (!session.stats) return;
          const suppliedID = typeof properties["compactionID"] === "string" && properties["compactionID"]
            ? properties["compactionID"] : undefined;
          const eventID = suppliedID ?? `unidentified:${randomUUID()}`;
          const reliable = !!suppliedID && properties["compactionReliable"] !== false;
          let recorded;
          try {
            recorded = registry.recordCompaction(session, eventID, reliable);
          } catch (error) {
            if (properties["cacheSnipeExternalRetry"] === true) throw error;
            enqueue({ ...input, event: { ...event, properties: { ...properties, compactionID: eventID, compactionReliable: reliable } } } as unknown as typeof input, true);
            logger.warn("compaction ledger write failed; queued for retry", { sessionID, error: error instanceof Error ? error.message : String(error) });
            return;
          }
          session.stats.compactions = recorded.count;
          if (!recorded.added) return;
          session.pendingCompaction = true;
          registry.note(session, `compaction at turn ${session.stats.turns} (cache chain restarts)`);
          if (!reliable) registry.note(session, "compaction events without a stable host ID may be counted more than once");
          registry.markDirty(session);
          logger.info("compaction completed", { sessionID, compactions: session.stats.compactions });
          return;
        }

        default:
          return;
      }
    } catch (error) {
      if (properties["cacheSnipeExternalRetry"] === true) throw error;
      logger.warn("event handler failed", {
        error: error instanceof Error ? error.message : String(error),
        type: (event as { type?: string }).type,
      });
    }
  };
  const drainQueue = (): Promise<void> => {
    if (draining) return draining;
    draining = (async () => {
      if (running) await running;
      while (pending.length > 0) {
        const input = pending.shift()!;
        retrying = true;
        retryFailed = false;
        try { await process(input); } finally { retrying = false; }
        if (retryFailed) break;
      }
    })().finally(() => {
      draining = undefined;
      if (pending.length > 0) schedule();
    });
    return draining;
  };
  const handler: NonNullable<Hooks["event"]> = async (input): Promise<void> => {
    const properties = record((input.event as { properties?: unknown }).properties);
    if (properties?.["cacheSnipeExternalRetry"] === true) return process(input);
    while (running || draining) await (running ?? draining);
    if (pending.length > 0) { enqueue(input); return; }
    running = process(input);
    try { await running; } finally {
      running = undefined;
      if (pending.length > 0) schedule();
    }
  };
  return Object.assign(handler, {
    drain: async (): Promise<number> => {
      closing = true;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = undefined;
      if (draining) await draining;
      await drainQueue();
      return pending.length;
    },
  });
}

export const EMPTY_USAGE = ZERO_USAGE;
