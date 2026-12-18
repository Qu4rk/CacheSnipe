import type { Plugin as OpenCodeV2 } from "@opencode/plugin";
import type { Hooks, PluginOptions } from "@opencode-ai/plugin";
import { createLogger } from "./log.js";

type V2Setup = OpenCodeV2.Plugin["setup"];
type EventInput = Parameters<NonNullable<Hooks["event"]>>[0];
type SystemInput = Parameters<NonNullable<Hooks["experimental.chat.system.transform"]>>[0];

type Start = (input: { directory: string; worktree: string; client: object; host: "v2" }, options: PluginOptions) => Promise<Hooks>;

export function createV2Setup(start: Start, resolveStatsDir: (options: Record<string, unknown>) => string): V2Setup {
  return async (context) => {
    if (context.options.enabled === false) return;
    const directory = context.location.directory;
    const hooks = await start({ directory, worktree: directory, client: {}, host: "v2" }, context.options);
    const controller = new AbortController();
    const logger = createLogger({ dir: resolveStatsDir(context.options) });
    const requests = new Map<string, { providerID: string; id: string; started: number }>();
    const emit = async (type: string, properties: object) => {
      await hooks.event?.({ event: { type, properties } } as EventInput);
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

    const subscription = (async () => {
      for await (const event of context.event.subscribe({
        signal: controller.signal,
        types: ["session.step.started", "session.step.ended", "session.step.failed", "session.compaction.ended", "session.execution.succeeded"],
      })) {
        if (controller.signal.aborted) break;
        if (event.location?.directory !== undefined && event.location.directory !== directory) continue;
        const data = event.data;
        switch (event.type) {
          case "session.step.started": {
            const { assistantMessageID, model, started } = event.data;
            requests.set(assistantMessageID, { providerID: model.providerID, id: model.id, started });
            if (requests.size > 2_000) {
              const oldest = requests.keys().next();
              if (!oldest.done) requests.delete(oldest.value);
            }
            break;
          }
          case "session.step.ended": {
            const { assistantMessageID, sessionID, tokens, cost } = event.data;
            const request = requests.get(assistantMessageID);
            if (!request) break;
            requests.delete(assistantMessageID);
            await emit("message.updated", { info: {
              role: "assistant", id: event.id, sessionID,
              providerID: request.providerID, modelID: request.id,
              time: { created: request.started, completed: event.created }, tokens, cost,
            } });
            break;
          }
          case "session.step.failed":
            requests.delete(event.data.assistantMessageID);
            break;
          case "session.compaction.ended":
            await emit("session.compacted", { sessionID: data.sessionID });
            break;
          case "session.execution.succeeded":
            await emit("session.idle", { sessionID: data.sessionID });
            break;
        }
      }
    })().catch(() => {
      if (!controller.signal.aborted) logger.warn("OpenCode V2 event subscription ended with an error");
    });
    logger.info("CacheSnipe OpenCode V2 hooks registered");
    return async () => {
      controller.abort();
      await subscription;
      requests.clear();
      await hooks.dispose?.();
    };
  };
}
