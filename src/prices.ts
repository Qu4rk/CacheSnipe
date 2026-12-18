import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { ModelPrice, UsageFields } from "./types.js";

import deepseek from "./deepseek-models.json" with { type: "json" };

export const DEFAULT_MODELS_JSON = join(process.env["XDG_CACHE_HOME"] || join(homedir(), ".cache"), "opencode", "models.json");
export const DEEPSEEK_PRICE_DATE = deepseek.verifiedOn;

function directPrice(providerID: string, modelID: string): ModelPrice | undefined {
  if (providerID !== "deepseek") return undefined;
  const aliases: Readonly<Record<string, string>> = deepseek.aliases;
  const canonical = Object.hasOwn(aliases, modelID) ? aliases[modelID] : modelID;
  const models = deepseek.models;
  if (canonical === undefined || !Object.hasOwn(models, canonical)) return undefined;
  const quote = models[canonical as keyof typeof models];
  return { ...quote.offPeak, peak: quote.peak, origin: "deepseek" };
}

export type PriceTable = {
  readonly origin: "models.json" | "fallback";
  get(providerID: string, modelID: string): ModelPrice | undefined;
  /** All known prices, for diagnostics. */
  entries(): Array<{ id: string; price: ModelPrice }>;
};

type RawCost = { input?: unknown; output?: unknown; cache_read?: unknown };

function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;
}

function toPrice(cost: RawCost, origin: ModelPrice["origin"]): ModelPrice | undefined {
  const input = num(cost.input);
  const output = num(cost.output);
  const cacheRead = num(cost.cache_read);
  if (input === undefined || output === undefined || cacheRead === undefined) return undefined;
  return { input, output, cacheRead, origin };
}

export function parsePriceTable(raw: unknown): PriceTable {
  const exact = new Map<string, ModelPrice>();
  if (raw && typeof raw === "object") {
    for (const [providerID, provider] of Object.entries(raw as Record<string, unknown>)) {
      if (!provider || typeof provider !== "object") continue;
      const models = (provider as { models?: unknown }).models;
      if (!models || typeof models !== "object") continue;
      for (const [modelID, model] of Object.entries(models as Record<string, unknown>)) {
        const cost = (model as { cost?: unknown })?.cost;
        if (!cost || typeof cost !== "object") continue;
        const price = toPrice(cost as RawCost, "models.json");
        if (!price) continue;
        exact.set(`${providerID}/${modelID}`, price);
      }
    }
  }

  return {
    origin: "models.json",
    get(providerID, modelID) {
      return directPrice(providerID, modelID) ?? exact.get(`${providerID}/${modelID}`);
    },
    entries() {
      return [...exact.entries()].map(([id, price]) => ({ id, price }));
    },
  };
}

export function fallbackPriceTable(): PriceTable {
  return {
    origin: "fallback",
    get: directPrice,
    entries() {
      return Object.keys(deepseek.models).flatMap((id) => {
        const price = directPrice("deepseek", id);
        return price ? [{ id: `deepseek/${id}`, price }] : [];
      });
    },
  };
}

export function loadPriceTable(path: string = DEFAULT_MODELS_JSON): PriceTable {
  try {
    return parsePriceTable(JSON.parse(readFileSync(path, "utf8")));
  } catch {
    return fallbackPriceTable();
  }
}

/** USD saved by serving `tokens` from cache instead of as fresh input. */
export function estimateSavings(price: ModelPrice | undefined, tokens: number): number {
  if (!price) return 0;
  const delta = price.input - price.cacheRead;
  if (delta <= 0) return 0;
  return (tokens / 1_000_000) * delta;
}

/** Gross read discount at the catalog rates. Cache write charges are separate. */
export function savingsAt(price: ModelPrice, tokens: number, at?: number, holiday?: boolean): [number, number] {
  const offPeak = estimateSavings(price, tokens);
  if (!price.peak) return [offPeak, offPeak];
  const peak = estimateSavings({ ...price.peak, origin: price.origin }, tokens);
  if (at === undefined || !Number.isFinite(at) || at < Date.parse(DEEPSEEK_PRICE_DATE)) return [offPeak, peak];
  const date = new Date(at);
  const weekday = date.getUTCDay();
  const hour = date.getUTCHours();
  const scheduledPeak = weekday > 0 && weekday < 6 && ((hour >= 1 && hour < 4) || (hour >= 6 && hour < 10));
  if (!scheduledPeak || holiday === true) return [offPeak, offPeak];
  return holiday === false ? [peak, peak] : [offPeak, peak];
}

/** USD this usage would have cost with no cache reads at all. */
export function estimateUncached(price: ModelPrice | undefined, usage: UsageFields): number {
  if (!price) return 0;
  const inputTokens = usage.input + usage.cacheRead;
  return (inputTokens / 1_000_000) * price.input + (usage.output / 1_000_000) * price.output;
}

export function priceOf(table: PriceTable, providerID: string, modelID: string): ModelPrice | undefined {
  return table.get(providerID, modelID);
}

export function formatUsd(value: number): string {
  if (!Number.isFinite(value)) return "$0.0000";
  const abs = Math.abs(value);
  if (abs > 0 && abs < 0.0001) return `$${value.toExponential(2)}`;
  return `$${value.toFixed(4)}`;
}

export function formatTokens(value: number): string {
  if (!Number.isFinite(value)) return "0";
  return Math.round(value).toLocaleString("en-US");
}
