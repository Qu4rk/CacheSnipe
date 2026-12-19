import { DEEPSEEK_PRICE_DATE, savingsAt, formatTokens, formatUsd, type PriceTable } from "./prices.js";
import { REPORTED, type SessionStats, type TurnPoint, type UsageCoverage } from "./types.js";

/**
 * Pure renderers for the two files the `/cache-stats` and `/cache-graph`
 * commands `cat` into the prompt. Kept free of I/O so they can be unit tested
 * and so the commands stay dumb (inject file contents, print verbatim).
 */

export type ConfigSnapshot = {
  prune?: boolean | undefined;
  compactionModel?: string | undefined;
  compactionTemperature?: number | undefined;
  smallModel?: string | undefined;
  strictFreeze?: boolean | undefined;
  notifications?: boolean | undefined;
  opencodeVersion?: string | undefined;
  capturedAt?: number | undefined;
};

const BAR_WIDTH = 30;

function bar(rate: number, width = BAR_WIDTH): string {
  const clamped = Math.max(0, Math.min(1, rate));
  const filled = Math.round(clamped * width);
  return `${"█".repeat(filled)}${"░".repeat(Math.max(0, width - filled))}`;
}

export function hitRateOf(stats: Pick<SessionStats, "cacheRead" | "missInput">): number {
  const denom = stats.cacheRead + stats.missInput;
  return denom === 0 ? 0 : stats.cacheRead / denom;
}

/** Whether at least one comparable turn follows a segment's first request. */
export function hasWarmTurn(history: TurnPoint[]): boolean {
  return history.some((point) => point.turn > 1 && !point.boundary && rateReported(point));
}

/** Cached input share over the recorded turns after the first. */
export function warmHitRate(history: TurnPoint[]): number {
  const warm = history.filter((point) => point.turn > 1 && !point.boundary && rateReported(point));
  if (warm.length === 0) return 0;
  let read = 0;
  let miss = 0;
  for (const point of warm) {
    read += point.cacheRead;
    miss += point.missInput;
  }
  const denom = read + miss;
  return denom === 0 ? 0 : read / denom;
}

/** Sum of decreases between consecutive observations of cached input. */
export function cacheReadDrop(history: TurnPoint[]): number {
  let lost = 0;
  for (let index = 1; index < history.length; index += 1) {
    if (history[index]?.boundary) continue;
    lost += Math.max(0, (history[index - 1]?.cacheRead ?? 0) - (history[index]?.cacheRead ?? 0));
  }
  return lost;
}

export function pct(rate: number): string {
  return `${(rate * 100).toFixed(1)}%`;
}

function rateReported(point: TurnPoint): boolean {
  return point.hitRate !== null && ((point.reportedMask ?? 0) & (REPORTED.input | REPORTED.cacheRead)) === (REPORTED.input | REPORTED.cacheRead);
}

function completeRate(stats: SessionStats): boolean {
  return stats.coverage?.input === "complete" && stats.coverage.cacheRead === "complete" && !stats.accountingUnresolved && !stats.conflictingSteps && !stats.unmatchedSteps;
}

function metric(value: number, status: UsageCoverage[keyof UsageCoverage] | undefined, format: (n: number) => string): string {
  if (!status || status === "unavailable") return "unavailable";
  return `${format(value)}${status === "partial" ? " (partial)" : ""}`;
}

function statusFor(stats: SessionStats, key: keyof UsageCoverage): UsageCoverage[keyof UsageCoverage] {
  const status = stats.coverage?.[key] ?? "unavailable";
  return status === "complete" && (stats.accountingUnresolved || stats.conflictingSteps || stats.unmatchedSteps) ? "partial" : status;
}

function combinedStatus(sessions: SessionStats[], key: keyof UsageCoverage): UsageCoverage[keyof UsageCoverage] {
  const statuses = sessions.map((session) => statusFor(session, key));
  if (statuses.length === 0 || statuses.every((status) => status === "unavailable")) return "unavailable";
  return statuses.every((status) => status === "complete") ? "complete" : "partial";
}

function trendLines(stats: SessionStats): string[] {
  const lines: string[] = [];
  for (const point of stats.history.slice(-20)) {
    const first = point.turn === 1 ? "  first observed turn" : point.boundary ? `  after ${point.boundary}` : "";
    lines.push(!stats.accountingUnresolved && !stats.conflictingSteps && !stats.unmatchedSteps && rateReported(point)
      ? `  ${String(point.turn).padStart(3)}  ${pct(point.hitRate ?? 0).padStart(6)}  ${bar(point.hitRate ?? 0)} ${first}`
       : `  ${String(point.turn).padStart(3)}  unavailable (${stats.accountingUnresolved || stats.conflictingSteps || stats.unmatchedSteps ? "incomplete accounting" : "cache or input not reported"})${first}`);

  }
  return lines.length > 0 ? lines : ["  (no turns recorded yet)"];
}

function formatRange([low, high]: readonly [number, number]): string {
  return low === high ? formatUsd(low) : `${formatUsd(low)}–${formatUsd(high)}`;
}

function discountForSession(stats: SessionStats, table: PriceTable): string {
  if (stats.coverage?.cacheRead !== "complete" || stats.accountingUnresolved || stats.conflictingSteps || stats.unmatchedSteps) return "unavailable (incomplete cache accounting)";
  let accounted = 0;
  const range: [number, number] = [0, 0];
  let free = true;
  for (const point of stats.history) {
    if (point.cacheRead === 0) continue;
    const price = point.route && table.get(point.route.providerID, point.route.modelID);
    if (!price) return "unavailable (missing route or price)";
    const [low, high] = savingsAt(price, point.cacheRead, point.requestAt);
    accounted += point.cacheRead;
    free &&= price.input === 0;
    range[0] += low;
    range[1] += high;
  }
  if (accounted !== stats.cacheRead) return "unavailable (incomplete history)";
  return free && accounted > 0 ? "free input" : formatRange(range);
}

function sessionSection(
  stats: SessionStats,
  table: PriceTable,
  config: ConfigSnapshot | undefined,
): string[] {
  const price = table.get(stats.providerID, stats.modelID);
  const rate = (key: "cacheRead" | "input") => {
    if (!price) return "unknown price";
    const range = price.peak ? `–$${price.peak[key]}` : "";
    return `$${price[key]}${range}/1M`;
  };
  const warm = warmHitRate(stats.history);
  const drop = cacheReadDrop(stats.history);
  const lines: string[] = [
    `this session  ${stats.sessionID}  ${stats.providerID}/${stats.modelID}`,
    `  turns                 ${stats.turns} assistant messages / ${stats.requests} requests`,
    `  hit rate (turns 2+)   ${!completeRate(stats) ? "unavailable" : !hasWarmTurn(stats.history) ? "n/a (no comparable turns)" : `${pct(warm)}   ${bar(warm)}`}`,
    `  cache read drops     ${statusFor(stats, "cacheRead") === "complete" ? `${formatTokens(drop)} tok across reported turns` : "unavailable"}`,
    ...(stats.unmatchedSteps ? [`  accounting            partial: ${stats.unmatchedSteps} V2 event(s) await processing, route or order evidence`] : []),
    ...(stats.conflictingSteps ? [`  accounting            partial: ${stats.conflictingSteps} conflicting step observation(s) retained for inspection`] : []),
    ...(stats.accountingUnresolved ? [
      `  accounting            partial: ${stats.accountingUnresolved} legacy item(s) await reconciliation`,
      `  inspect               npm run reconcile -- inspect --session SESSION_ID`,
    ] : []),
    `  cache read            ${metric(stats.cacheRead, statusFor(stats, "cacheRead"), (n) => `${formatTokens(n)} tok`)}`,
    `  miss input            ${metric(stats.missInput, statusFor(stats, "input"), (n) => `${formatTokens(n)} tok`)}`,
    `  cache write           ${metric(stats.cacheWrite, statusFor(stats, "cacheWrite"), (n) => `${formatTokens(n)} tok`)}`,
    `  output                ${metric(stats.output, statusFor(stats, "output"), (n) => `${formatTokens(n)} tok`)}   reasoning ${metric(stats.reasoning, statusFor(stats, "reasoning"), (n) => `${formatTokens(n)} tok`)}`,
    `  reported cost         ${metric(stats.cost, statusFor(stats, "cost"), formatUsd)}`,
    `  est. read discount    ${discountForSession(stats, table)}`,
    `  latest route rates    cache read ${rate("cacheRead")}, input ${rate("input")}`,
    ...(stats.history.some((point) => point.route?.providerID === "deepseek") || price?.origin === "deepseek"
      ? [`  rate reference        DeepSeek ${DEEPSEEK_PRICE_DATE} rates, range when tariff is uncertain`] : []),
    `  prefix breaks         ${stats.prefixBreaks}`,
    `  system prompt breaks  ${stats.systemPromptBreaks}`,
    `  rewinds               ${stats.rewinds}    compactions ${stats.compactions}`,
    ...(stats.unidentifiedCompactions ? [`  compaction identity   ${stats.unidentifiedCompactions} event(s) lack stable IDs; duplicates are possible`] : []),
    `  frozen date           ${stats.frozenDate || "(not set)"}`,
    `  prompt hash           ${stats.promptHash || "(none)"}`,
    `  blocks                ${Object.entries(stats.blocks)
      .map(([name, hash]) => `${name}=${hash === "none" ? "none" : hash.slice(0, 8)}`)
      .join(" ") || "(none)"}`,
    `  first turn at         ${new Date(stats.createdAt).toISOString()}`,
  ];
  if (stats.segments?.length) {
    lines.push("  observed route segments");
    for (const segment of stats.segments) {
      const route = `${segment.providerID}/${segment.modelID}${segment.variant ? ` (${segment.variant})` : ""}`;
      lines.push(`    turns ${segment.firstTurn}–${segment.lastTurn}${segment.boundary ? ` after ${segment.boundary}` : ""}  ${route}  cached ${metric(segment.cacheRead, (stats.accountingUnresolved || stats.conflictingSteps || stats.unmatchedSteps) && segment.coverage.cacheRead === "complete" ? "partial" : segment.coverage.cacheRead, (n) => `${formatTokens(n)} tok`)}`);
    }
  }
  const notes = stats.notes.slice(-6);
  lines.push(`  break causes          ${notes.length === 0 ? "none" : ""}`);
  for (const note of notes) lines.push(`    - ${note}`);
  if (config) {
    lines.push("");
    lines.push("config snapshot");
    lines.push(
      `  compaction.prune      ${config.prune === false ? "false (good: pruning rewrites old tool outputs mid-history)" : String(config.prune)}`,
    );
    if (config.prune !== false) {
      lines.push("                        WARNING: prune is not disabled; it busts the prefix mid-session.");
    }
    lines.push(
      `  compaction agent      ${config.compactionModel ?? "(unset)"} @ temp ${config.compactionTemperature ?? "(unset)"}`,
    );
    lines.push(`  small_model           ${config.smallModel ?? "(unset)"}`);
    lines.push(
      `  plugin options        strictFreeze=${config.strictFreeze === true} notifications=${config.notifications === true}`,
    );
  }
  return lines;
}

export function renderSummary(input: {
  current: SessionStats | undefined;
  sessions: SessionStats[];
  priceTable: PriceTable;
  config?: ConfigSnapshot | undefined;
  now?: number;
  unmatchedSteps?: number;
}): string {
  const now = input.now ?? Date.now();
  const lines: string[] = [
    "CacheSnipe: prompt cache report",
    `generated ${new Date(now).toISOString()}`,
    "",
  ];

  if (input.unmatchedSteps) lines.push(`accounting partial: ${input.unmatchedSteps} V2 event(s) await processing, route or order evidence`, "");
  if (input.current) {
    lines.push(...sessionSection(input.current, input.priceTable, input.config));
    lines.push("");
    lines.push(`trend (last ${Math.min(20, input.current.history.length)} turns)`);
    lines.push(...trendLines(input.current));
    lines.push("");
  } else {
    lines.push("this session  (nothing observed yet)");
    lines.push("");
  }

  const withUsage = input.sessions.filter((session) => session.turns > 0);
  const read = withUsage.reduce((sum, session) => sum + session.cacheRead, 0);
  const miss = withUsage.reduce((sum, session) => sum + session.missInput, 0);
  const cost = withUsage.reduce((sum, session) => sum + session.cost, 0);
  const dirs = new Set(withUsage.map((session) => session.directory));
  const breaks = withUsage.reduce((sum, session) => sum + session.prefixBreaks, 0);
  const promptBreaks = withUsage.reduce((sum, session) => sum + session.systemPromptBreaks, 0);
  const compactions = withUsage.reduce((sum, session) => sum + session.compactions, 0);
  const denom = read + miss;
  const overallStatus = (key: keyof UsageCoverage): UsageCoverage[keyof UsageCoverage] => {
    const status = combinedStatus(withUsage, key);
    return input.unmatchedSteps && status === "complete" ? "partial" : status;
  };

  lines.push(`across ${withUsage.length} session(s) in ${dirs.size} directory(ies)  [${input.priceTable.origin}]`);
  lines.push(`  cache read            ${metric(read, overallStatus("cacheRead"), (n) => `${formatTokens(n)} tok`)}`);
  lines.push(`  miss input            ${metric(miss, overallStatus("input"), (n) => `${formatTokens(n)} tok`)}`);
  lines.push(`  blended hit rate      ${!input.unmatchedSteps && withUsage.length > 0 && withUsage.every(completeRate) ? `${pct(denom === 0 ? 0 : read / denom)}   ${bar(denom === 0 ? 0 : read / denom)}` : "unavailable"}`);
  lines.push(`  reported cost         ${metric(cost, overallStatus("cost"), formatUsd)}`);
  lines.push(`  breaks                prefix ${breaks} / system prompt ${promptBreaks} / compactions ${compactions}`);
  lines.push("");
  lines.push("sessions (newest first)");

  const ordered = [...withUsage].sort((a, b) => b.updatedAt - a.updatedAt).slice(0, 12);
  if (ordered.length === 0) lines.push("  (none yet)");
  for (const session of ordered) {
    lines.push(
      `  ${session.sessionID}  ${String(session.turns).padStart(3)} turns  ${(completeRate(session) && hasWarmTurn(session.history) ? pct(warmHitRate(session.history)) : "n/a").padStart(6)}  ` +
        `breaks ${session.prefixBreaks}/${session.systemPromptBreaks}  ${session.providerID}/${session.modelID}  ${session.directory}`,
    );
  }
  return `${lines.join("\n")}\n`;
}

export function renderGraph(input: {
  current: SessionStats | undefined;
  sessions: SessionStats[];
  priceTable: PriceTable;
  now?: number;
}): string {
  const now = input.now ?? Date.now();
  const lines: string[] = ["CacheSnipe: cache-hit trend", `generated ${new Date(now).toISOString()}`, ""];

  if (input.current) {
    lines.push(`session ${input.current.sessionID} (${input.current.providerID}/${input.current.modelID})`);
    if (input.current.accountingUnresolved || input.current.conflictingSteps || input.current.unmatchedSteps) lines.push("  accounting partial: some observations require inspection");
    lines.push("  turn     hit%  cache read      miss input        cost   ");
    for (const point of input.current.history.slice(-24)) {
      if (point.boundary) lines.push(`  -- ${point.boundary} --`);
      lines.push(
        `  ${String(point.turn).padStart(4)}  ${(!input.current.accountingUnresolved && !input.current.conflictingSteps && !input.current.unmatchedSteps && rateReported(point) ? pct(point.hitRate ?? 0) : "n/a").padStart(6)}  ` +
          `${((point.reportedMask ?? 0) & REPORTED.cacheRead ? formatTokens(point.cacheRead) : "n/a").padStart(11)}  ${((point.reportedMask ?? 0) & REPORTED.input ? formatTokens(point.missInput) : "n/a").padStart(11)}  ${((point.reportedMask ?? 0) & REPORTED.cost ? formatUsd(point.cost) : "n/a").padStart(9)}`,
      );
    }
    if (input.current.history.length === 0) lines.push("  (no turns recorded yet)");
    lines.push("");
    lines.push("  hit-rate bars");
    for (const point of input.current.history.slice(-24)) {
      lines.push(!input.current.accountingUnresolved && !input.current.conflictingSteps && !input.current.unmatchedSteps && rateReported(point) ? `  ${String(point.turn).padStart(4)}  ${bar(point.hitRate ?? 0, 24)} ${pct(point.hitRate ?? 0)}` : `  ${String(point.turn).padStart(4)}  unavailable`);
    }
    lines.push("");
  } else {
    lines.push("session (nothing observed yet)");
    lines.push("");
  }

  const ordered = [...input.sessions]
    .filter((session) => session.turns > 0)
    .sort((a, b) => b.updatedAt - a.updatedAt)
    .slice(0, 12);
  lines.push("recent sessions (warm hit rate, turns 2+)");
  if (ordered.length === 0) lines.push("  (none yet)");
  for (const session of ordered) {
    const rate = warmHitRate(session.history);
    lines.push(completeRate(session) && hasWarmTurn(session.history) ? `  ${session.sessionID}  ${bar(rate, 20)} ${pct(rate).padStart(6)}  ${session.turns} turns` : `  ${session.sessionID}  unavailable  ${session.turns} turns`);
  }
  lines.push("");
  lines.push("legend: hit rate uses host-reported cached input; the host may normalize unavailable provider fields.");
  return `${lines.join("\n")}\n`;
}
