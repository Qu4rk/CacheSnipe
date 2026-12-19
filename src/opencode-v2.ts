import type { Plugin as OpenCodeV2 } from "@opencode/plugin";
import type { Hooks, PluginOptions } from "@opencode-ai/plugin";
import { createLogger } from "./log.js";
import { UsageLedger } from "./usage-ledger.js";
import type { ModelIdentity } from "./types.js";

type V2Setup = OpenCodeV2.Plugin["setup"];
type EventInput = Parameters<NonNullable<Hooks["event"]>>[0];
type SystemInput = Parameters<NonNullable<Hooks["experimental.chat.system.transform"]>>[0];

type Start = (input: { directory: string; worktree: string; client: object; host: "v2" }, options: PluginOptions) => Promise<Hooks>;

export function createV2Setup(start: Start, resolveStatsDir: (options: Record<string, unknown>) => string,
  acceptsRoute: (identity: ModelIdentity, options: Record<string, unknown>) => boolean): V2Setup {
  return async (context) => {
    if (context.options.enabled === false) return;
    const directory = context.location.directory;
    const hooks = await start({ directory, worktree: directory, client: {}, host: "v2" }, context.options);
    const controller = new AbortController();
    const logger = createLogger({ dir: resolveStatsDir(context.options) });
    type StepRequest = { providerID: string; id: string; started: number; startEventID: string; sequence?: number; variant?: string };
    const requests = new Map<string, StepRequest[]>();
    let stepLedger: UsageLedger | undefined;
    try { stepLedger = new UsageLedger(resolveStatsDir(context.options)); }
    catch (error) { logger.warn("V2 step recovery unavailable", { error: error instanceof Error ? error.message : String(error) }); }
    const key = (sessionID: string, messageID: string) => `${sessionID}\u0000${messageID}`;
    const forgetRequest = (sessionID: string, messageID: string, startEventID: string | undefined): void => {
      if (!startEventID) return;
      const requestKey = key(sessionID, messageID);
      const remaining = (requests.get(requestKey) ?? []).filter((request) => request.startEventID !== startEventID);
      if (remaining.length) requests.set(requestKey, remaining);
      else requests.delete(requestKey);
    };
    const emit = async (type: string, properties: object) => {
      await hooks.event?.({ event: { type, properties: { ...properties, cacheSnipeExternalRetry: true } } } as EventInput);
    };

    const deliver = async (sessionID: string, eventID: string, created: number,
      request: { providerID: string; id: string; started: number; variant?: string }, tokens: unknown, cost: unknown) => {
      await emit("message.updated", { info: {
        role: "assistant", id: eventID, sessionID, cacheSnipeKind: "step",
        providerID: request.providerID, modelID: request.id, ...(request.variant ? { variant: request.variant } : {}),
        time: { created: request.started, completed: created }, tokens, cost,
      } });
      if (stepLedger?.hasUsage(sessionID, eventID) && stepLedger.forgetStepEnd(sessionID, eventID)) {
        await emit("cachesnipe.unmatched", {});
      }
    };
    const recoverPending = async (sessionID?: string, messageID?: string) => {
      if (!stepLedger) stepLedger = new UsageLedger(resolveStatsDir(context.options));
      const blockedSessions = new Set<string>();
      const steps = stepLedger.unmatchedStepEnds(sessionID, messageID, directory).map((pending) => ({ kind: "step" as const, pending, sequence: pending.sequence }));
      // An exactly identified excluded step does not affect usage order. Retire
      // it even when other retained events have ambiguous ordering.
      for (let index = steps.length - 1; index >= 0; index--) {
        const pending = steps[index]!.pending;
        const start = pending.providerID && pending.modelID && pending.started >= 0
          ? { providerID: pending.providerID, modelID: pending.modelID, eventID: pending.startEventID }
          : stepLedger.findStepStart(pending.sessionID, pending.messageID, pending.sequence, pending.eventID, directory);
        if (start && !acceptsRoute({ providerID: start.providerID, modelID: start.modelID }, context.options)) {
          stepLedger.retireFilteredStep(pending.sessionID, pending.messageID, pending.eventID, start.eventID || undefined, directory);
          forgetRequest(pending.sessionID, pending.messageID, start.eventID);
          steps.splice(index, 1);
          await emit("cachesnipe.unmatched", {});
        }
      }
      const compactions = stepLedger.deferredCompactions(sessionID, directory).map((pending) => ({ kind: "compaction" as const, pending, sequence: pending.sequence }));
      const events = [...steps, ...compactions].sort((a, b) => a.sequence - b.sequence);
      // A missing durable sequence cannot be ordered against another retained
      // event. Keep that session explicitly partial instead of inventing a
      // chronology; independent sessions can still recover normally.
      const sessions = new Map<string, typeof events>();
      for (const item of events) {
        const group = sessions.get(item.pending.sessionID) ?? [];
        group.push(item);
        sessions.set(item.pending.sessionID, group);
      }
      for (const [id, group] of sessions) {
        if (group.length > 1 && group.some((item) => item.sequence < 0)) blockedSessions.add(id);
      }
      for (const item of events) {
        const pending = item.pending;
        if (blockedSessions.has(pending.sessionID)) continue;
        try {
        if (item.kind === "compaction") {
          await emit("session.compacted", { sessionID: pending.sessionID, compactionID: pending.eventID });
          stepLedger.forgetDeferredCompaction(pending.sessionID, pending.eventID);
          await emit("cachesnipe.unmatched", {});
          continue;
        }
        const pendingStep = item.pending;
        const start = pendingStep.providerID && pendingStep.modelID && pendingStep.started >= 0
          ? { providerID: pendingStep.providerID, modelID: pendingStep.modelID, variant: pendingStep.variant, started: pendingStep.started, eventID: pendingStep.startEventID }
          : stepLedger.findStepStart(pendingStep.sessionID, pendingStep.messageID, pendingStep.sequence, pendingStep.eventID, directory);
        if (!start) { blockedSessions.add(pendingStep.sessionID); continue; }
        if (!acceptsRoute({ providerID: start.providerID, modelID: start.modelID }, context.options)) {
          stepLedger.retireFilteredStep(pendingStep.sessionID, pendingStep.messageID, pendingStep.eventID, start.eventID || undefined, directory);
          forgetRequest(pendingStep.sessionID, pendingStep.messageID, start.eventID);
          await emit("cachesnipe.unmatched", {});
          continue;
        }
        const data = JSON.parse(pendingStep.usageJSON) as { tokens: unknown; cost: unknown };
        const saved = stepLedger.rememberStepEnd({ sessionID: pendingStep.sessionID, messageID: pendingStep.messageID, eventID: pendingStep.eventID,
          sequence: pendingStep.sequence, created: pendingStep.created, usageJSON: pendingStep.usageJSON, directory,
          request: { providerID: start.providerID, modelID: start.modelID, started: start.started,
            ...(start.variant ? { variant: start.variant } : {}), ...(start.eventID ? { startEventID: start.eventID } : {}) } });
        if (saved.conflict) continue;
        await deliver(pendingStep.sessionID, pendingStep.eventID, pendingStep.created,
          { providerID: start.providerID, id: start.modelID, started: start.started, ...(start.variant ? { variant: start.variant } : {}) }, data.tokens, data.cost);
        if (stepLedger.hasUsage(pendingStep.sessionID, pendingStep.eventID)) forgetRequest(pendingStep.sessionID, pendingStep.messageID, start.eventID);
        } catch (error) {
          logger.warn("could not recover a retained V2 step", { sessionID: pending.sessionID, error: error instanceof Error ? error.message : String(error) });
          // Do not commit a later retained event ahead of this one.
          throw error;
        }
      }
    };

    await context.session.hook("context", async (event) => {
      const system = event.system.map((part) => part.type === "text" ? part.text : "");
      const original = [...system];
      await hooks["experimental.chat.system.transform"]?.(
        { sessionID: event.sessionID, model: event.model } as unknown as SystemInput,
        { system },
      );
      for (const [index, part] of event.system.entries()) {
        const replacement = system[index];
        if (part.type === "text" && replacement !== undefined && replacement !== original[index]) {
          event.system[index] = { ...part, text: replacement };
        }
      }
    });

    let recoveryNeeded = false;
    try { await recoverPending(); }
    catch (error) {
      recoveryNeeded = true;
      logger.warn("could not recover retained V2 steps; retry scheduled", { error: error instanceof Error ? error.message : String(error) });
    }
    const stream = context.event.subscribe({
      signal: controller.signal,
      types: ["session.step.started", "session.step.ended", "session.step.failed", "session.compaction.ended", "session.execution.succeeded"],
    });
    type V2Event = typeof stream extends AsyncIterable<infer E> ? E : never;
    const retryQueue: V2Event[] = [];
    let retryTimer: ReturnType<typeof setTimeout> | undefined;
    let processing = Promise.resolve();
    let drainingRetries = false;
    let disposing = false;
    let activeDrain: Promise<void> | undefined;
    let retryingEvent: V2Event | undefined;
    const serial = (work: () => Promise<void>): Promise<void> => {
      const next = processing.then(work);
      processing = next.catch(() => {});
      return next;
    };
    const scheduleRetry = (): void => {
      if (!retryTimer && !disposing) {
        retryTimer = setTimeout(() => {
          retryTimer = undefined;
          void retryPending();
        }, 500);
        retryTimer.unref?.();
      }
    };
    const enqueue = (event: V2Event): void => {
      if (event === retryingEvent) retryQueue.unshift(event);
      else retryQueue.push(event);
      scheduleRetry();
    };
    const retryPending = (): Promise<void> => {
      if (activeDrain) return activeDrain;
      drainingRetries = true;
      activeDrain = (async () => {
        if (recoveryNeeded) {
          try {
            await serial(() => recoverPending());
            recoveryNeeded = false;
          } catch (error) {
            logger.warn("retained V2 recovery still pending", { error: error instanceof Error ? error.message : String(error) });
            return;
          }
        }
        const batch = retryQueue.splice(0);
        for (let index = 0; index < batch.length; index++) {
          retryingEvent = batch[index]!;
          await serial(() => processEvent(batch[index]!));
          retryingEvent = undefined;
          const failedIndex = retryQueue.indexOf(batch[index]!);
          if (failedIndex >= 0) {
            retryQueue.splice(failedIndex + 1, 0, ...batch.slice(index + 1));
            break;
          }
        }
      })().finally(() => {
        retryingEvent = undefined;
        drainingRetries = false;
        activeDrain = undefined;
        if (recoveryNeeded || retryQueue.length > 0) scheduleRetry();
      });
      return activeDrain;
    };
    const processEvent = async (event: V2Event): Promise<void> => {
      if (event.location?.directory !== undefined && event.location.directory !== directory) return;
        const data = event.data;
        try {
        switch (event.type) {
          case "session.step.started": {
            const { assistantMessageID, sessionID, model, started } = event.data;
            const sequence = event.durable?.seq;
            const request = { providerID: model.providerID, id: model.id, started, startEventID: event.id,
              ...(Number.isSafeInteger(sequence) ? { sequence } : {}), ...(model.variant ? { variant: model.variant } : {}) };
            const requestKey = key(sessionID, assistantMessageID);
            const existing = requests.get(requestKey) ?? [];
            if (!existing.some((item) => item.startEventID === event.id)) existing.push(request);
            requests.set(requestKey, existing);
            if (requests.size > 2_000) {
              const oldest = requests.keys().next();
              if (!oldest.done) requests.delete(oldest.value);
            }
            try {
              if (!stepLedger) stepLedger = new UsageLedger(resolveStatsDir(context.options));
              if (Number.isSafeInteger(sequence)) {
                stepLedger.recordStepStart({ sessionID, messageID: assistantMessageID, eventID: event.id,
                  sequence, started, directory, providerID: model.providerID, modelID: model.id, ...(model.variant ? { variant: model.variant } : {}) });
                await recoverPending(sessionID);
              }
            } catch (error) {
              enqueue(event);
              logger.warn("could not persist V2 step start; queued for retry", { error: error instanceof Error ? error.message : String(error) });
            }
            break;
          }
          case "session.step.ended":
          case "session.step.failed": {
            const { assistantMessageID, sessionID, tokens, cost } = event.data;
            if (!stepLedger) stepLedger = new UsageLedger(resolveStatsDir(context.options));
            const requestKey = key(sessionID, assistantMessageID);
            const waiting = requests.get(requestKey) ?? [];
            const sequence = event.durable?.seq;
            if (tokens === undefined && cost === undefined) {
              let startEventID = waiting.length === 1 ? waiting[0]?.startEventID : undefined;
              if (!startEventID && waiting.length === 0 && stepLedger && Number.isSafeInteger(sequence)) {
                startEventID = stepLedger.findStepStart(sessionID, assistantMessageID, sequence, event.id, directory)?.eventID;
              }
              if (startEventID) stepLedger?.closeStepStart(sessionID, assistantMessageID, startEventID, event.id, directory);
              if (waiting.length === 1) requests.delete(requestKey);
              break;
            }
            const suppliedTokens = tokens ?? {};
            const candidates = waiting.filter((item) => item.sequence === undefined || !Number.isSafeInteger(sequence) || item.sequence < sequence);
            let request: { providerID: string; id: string; started: number; startEventID?: string; variant?: string } | undefined = candidates.length === 1 && waiting.length === 1 ? candidates[0] : undefined;
            if (!request && waiting.length === 0 && stepLedger && Number.isSafeInteger(sequence)) {
              const start = stepLedger.findStepStart(sessionID, assistantMessageID, sequence, event.id, directory);
              if (start) request = { providerID: start.providerID, id: start.modelID, started: start.started, startEventID: start.eventID, ...(start.variant ? { variant: start.variant } : {}) };
            }
            if (request && !acceptsRoute({ providerID: request.providerID, modelID: request.id }, context.options)) {
              if (request.startEventID) stepLedger.closeStepStart(sessionID, assistantMessageID, request.startEventID, event.id, directory);
              requests.delete(requestKey);
              break;
            }
            let retained = false;
            try {
              if (stepLedger) {
                const saved = stepLedger.rememberStepEnd({ sessionID, messageID: assistantMessageID, eventID: event.id,
                  sequence: Number.isSafeInteger(sequence) ? sequence : -1, created: event.created, directory,
                  usageJSON: JSON.stringify({ tokens: suppliedTokens, cost }),
                  ...(request ? { request: { providerID: request.providerID, modelID: request.id, started: request.started,
                    ...(request.variant ? { variant: request.variant } : {}), ...(request.startEventID ? { startEventID: request.startEventID } : {}) } } : {}) });
                if (saved.conflict) request = undefined;
                retained = true;
              }
            } catch (error) {
              if (error instanceof Error && error.message === "V2 step start already matched" && stepLedger) {
                // A replayed start is already paired with another end; retain
                // this event without inventing a route.
                request = undefined;
                requests.delete(requestKey);
                try {
                  stepLedger.rememberStepEnd({ sessionID, messageID: assistantMessageID, eventID: event.id,
                    sequence: Number.isSafeInteger(sequence) ? sequence : -1, created: event.created, directory,
                    usageJSON: JSON.stringify({ tokens: suppliedTokens, cost }) });
                  retained = true;
                } catch (retryError) {
                  logger.warn("could not retain ambiguous V2 step", { sessionID, error: retryError instanceof Error ? retryError.message : String(retryError) });
                }
              } else logger.warn("could not retain V2 step for recovery", { sessionID, error: error instanceof Error ? error.message : String(error) });
            }
            if (!retained) {
              enqueue(event);
              logger.warn("V2 step queued for retry because it could not be retained", { sessionID });
              break;
            }
            if (request) requests.delete(requestKey);
            if (!request) {
              logger.warn(retained ? "V2 step ended without a safely matched start; usage retained for reconciliation"
                : "V2 step ended without a safely matched start and could not be retained", { sessionID });
              if (retained) await emit("cachesnipe.unmatched", {});
              break;
            }
            // Deliver retained steps in durable order for this session; an
            // earlier event without route evidence stays visible and blocks
            // only this session until its start can be matched.
            await recoverPending(sessionID);
            if (stepLedger.unmatchedStepCount(sessionID) > 0) await emit("cachesnipe.unmatched", {});
            break;
          }
          case "session.compaction.ended": {
            if (!stepLedger) stepLedger = new UsageLedger(resolveStatsDir(context.options));
            const sequence = event.durable?.seq;
            const waiting = stepLedger.unmatchedStepEnds(data.sessionID, undefined, directory);
            const deferred = stepLedger.deferredCompactions(data.sessionID, directory);
            if (waiting.length > 0 || deferred.length > 0) {
              // Preserve missing ordering as unknown; it blocks only this
              // session and remains visible for later reconciliation.
              stepLedger.rememberDeferredCompaction(data.sessionID, event.id, Number.isSafeInteger(sequence) ? sequence! : -1, directory);
              await recoverPending(data.sessionID);
              if (stepLedger.unmatchedStepCount(data.sessionID) > 0) await emit("cachesnipe.unmatched", {});
            } else await emit("session.compacted", { sessionID: data.sessionID, compactionID: event.id });
            break;
          }
          case "session.execution.succeeded":
            await emit("session.idle", { sessionID: data.sessionID });
            break;
        }
        } catch (error) {
          enqueue(event);
          logger.warn("could not process V2 event; queued for retry", { type: event.type, error: error instanceof Error ? error.message : String(error) });
        }
    };
    if (recoveryNeeded) scheduleRetry();
    const subscription = (async () => {
      for await (const event of stream) {
        if (controller.signal.aborted) break;
        if (recoveryNeeded || retryQueue.length > 0 || drainingRetries) enqueue(event);
        else await serial(() => processEvent(event));
      }
    })().catch((error) => {
      if (!controller.signal.aborted) logger.warn("OpenCode V2 event subscription ended with an error", { error: error instanceof Error ? error.message : String(error) });
    });
    logger.info("CacheSnipe OpenCode V2 hooks registered");
    return async () => {
      disposing = true;
      controller.abort();
      await subscription;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = undefined;
      if (activeDrain) await activeDrain;
      if (recoveryNeeded || retryQueue.length > 0) await retryPending();
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = undefined;
      if (recoveryNeeded || retryQueue.length > 0) logger.warn("V2 events remain uncommitted at shutdown", { count: retryQueue.length, recoveryNeeded });
      requests.clear();
      try { await hooks.dispose?.(); }
      finally { stepLedger?.close(); }
    };
  };
}
