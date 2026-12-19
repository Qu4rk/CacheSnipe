import type { ModelIdentity, ResolvedOptions } from "./types.js";

/**
 * Model guard.
 *
 * The port must be invisible outside DeepSeek sessions. opencode hands us the
 * model in several shapes depending on the hook (`model.providerID` + `model.api.id`
 * for the system transform, `info.providerID` + `info.modelID` on assistant
 * messages), so extraction is defensive.
 */

export function modelIdentity(model: unknown): ModelIdentity | undefined {
  if (!model || typeof model !== "object") return undefined;
  const record = model as Record<string, unknown>;
  const api = (record["api"] as Record<string, unknown> | undefined) ?? undefined;
  const providerID = firstString(record["providerID"], record["provider"]);
  const modelID = firstString(
    record["modelID"],
    record["id"],
    api?.["id"],
    record["api"] && typeof record["api"] === "string" ? record["api"] : undefined,
  );
  if (!providerID && !modelID) return undefined;
  const variant = firstString(record["variant"]);
  return { providerID: providerID ?? "", modelID: modelID ?? "", ...(variant ? { variant } : {}) };
}

function firstString(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

export function isDeepseekModel(identity: ModelIdentity | undefined, options: ResolvedOptions): boolean {
  if (!options.enabled) return false;
  if (!identity) return false;
  const provider = identity.providerID.toLowerCase();
  const model = identity.modelID.toLowerCase();
  if (options.providers.length > 0 && !options.providers.some((entry) => entry.toLowerCase() === provider)) return false;
  if (options.models.length > 0 && !options.models.some((entry) => model.includes(entry.toLowerCase()))) {
    return false;
  }
  return provider === "deepseek" || (provider === "opencode" && model.includes("deepseek"));
}

/** Strict replay has only been established for the direct DeepSeek route. */
export function isStrictCompatible(identity: ModelIdentity | undefined, options: ResolvedOptions): boolean {
  return identity?.providerID.toLowerCase() === "deepseek" && isDeepseekModel(identity, options);
}

/** Telemetry does not imply that a provider supports prompt transformations. */
export function isTelemetryModel(identity: ModelIdentity | undefined, options: ResolvedOptions): boolean {
  if (!options.enabled || !identity || (!identity.providerID && !identity.modelID)) return false;
  const provider = identity.providerID.toLowerCase();
  const model = identity.modelID.toLowerCase();
  return (options.providers.length === 0 || options.providers.some((entry) => entry.toLowerCase() === provider)) &&
    (options.models.length === 0 || options.models.some((entry) => model.includes(entry.toLowerCase())));
}

export function describeModel(identity: ModelIdentity | undefined): string {
  if (!identity) return "(unknown model)";
  return `${identity.providerID || "?"}/${identity.modelID || "?"}`;
}
