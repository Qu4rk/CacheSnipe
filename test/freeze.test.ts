import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";
import type { Hooks } from "@opencode-ai/plugin";
import {
  applyFrozenCwd,
  applyFrozenDate,
  canonicalizeMcpBlock,
  canonicalizeSkillsBlock,
  changedBlocks,
  firstDifferingLine,
  hashBlocks,
  normalizeEnv,
  parseCwd,
  parseDateLine,
  scanBlocks,
} from "../src/freeze.js";
import { resolveOptions } from "../src/plugin.js";
import { createCompactingHook } from "../src/compaction.js";
import { createSystemTransform } from "../src/freeze.js";
import { systemPrompt, tempContext } from "../src/testkit.js";

type SystemTransform = NonNullable<Hooks["experimental.chat.system.transform"]>;
type SystemInput = Parameters<SystemTransform>[0];
type SystemOutput = Parameters<SystemTransform>[1];

function harness(ctx: ReturnType<typeof tempContext>, options = resolveOptions({ strictFreeze: false })) {
  const hook = createSystemTransform({ registry: ctx.registry, logger: ctx.logger, options });
  return async (
    input: { sessionID: string; providerID?: string; modelID?: string },
    prompt: string[],
  ): Promise<string[]> => {
    const output = { system: prompt } as SystemOutput;
    await hook(
      {
        sessionID: input.sessionID,
        model: { providerID: input.providerID ?? "deepseek", id: input.modelID ?? "deepseek-v4-flash" },
      } as unknown as SystemInput,
      output,
    );
    return output.system;
  };
}

function statsOf(ctx: ReturnType<typeof tempContext>, sessionID: string) {
  ctx.store.flushAll();
  return JSON.parse(readFileSync(join(ctx.dir, "sessions", `${sessionID}.json`), "utf8"));
}

test("pure helpers: date line parsing, normalization and diffs", () => {
  const env = " Working directory: /tmp/x\n Today's date: Wed Sep 16 2026\n";
  assert.equal(parseDateLine(env), "Wed Sep 16 2026");
  assert.equal(parseDateLine("no date here"), undefined);
  assert.ok(!normalizeEnv(env).includes("Sep 16"));
  assert.equal(
    firstDifferingLine("a\nb\nc", "a\nB\nc")?.line,
    2,
  );
  assert.equal(firstDifferingLine("same", "same"), undefined);

  const system = systemPrompt({ date: "Wed Sep 16 2026", skills: ["a"] });
  const applied = applyFrozenDate([...system], "Mon Jan 1 2024");
  assert.equal(applied, 1);
  assert.ok(applied === 1 && system[0]?.includes("Wed Sep 16 2026"));
});

test("L0: freezes the date on first sight and rewrites drift on later days", async () => {
  const ctx = tempContext();
  try {
    const run = harness(ctx, resolveOptions({ mode: "strict" }));
    const first = await run({ sessionID: "ses_a" }, systemPrompt({ date: "Wed Sep 16 2026" }));
    assert.ok(first[0]?.includes("Today's date: Wed Sep 16 2026"));

    const tomorrow = await run({ sessionID: "ses_a" }, systemPrompt({ date: "Thu Sep 17 2026" }));
    assert.ok(tomorrow[0]?.includes("Today's date: Wed Sep 16 2026"), "date must stay frozen");

    const stats = statsOf(ctx, "ses_a");
    assert.equal(stats.frozenDate, "Wed Sep 16 2026");
    assert.equal(stats.systemPromptBreaks, 0, "a rewritten date must not count as a prompt break");
    assert.equal(stats.blocks.date, stats.blocks.date);
  } finally {
    ctx.cleanup();
  }
});

test("L0: a resumed session reuses the persisted frozen date instead of re-busting", async () => {
  const first = tempContext();
  try {
    const run = harness(first, resolveOptions({ mode: "strict" }));
    await run({ sessionID: "ses_resume" }, systemPrompt({ date: "Wed Sep 16 2026" }));
    first.store.flushAll();
    assert.equal(statsOf(first, "ses_resume").frozenDate, "Wed Sep 16 2026");

    // New process: a second plugin instance over the same stats dir.
    const second = tempContext("cachesnipe", first.dir);
    const runAgain = harness(second, resolveOptions({ mode: "strict" }));
    const after = await runAgain({ sessionID: "ses_resume" }, systemPrompt({ date: "Fri Sep 18 2026" }));
    assert.ok(after[0]?.includes("Wed Sep 16 2026"), "resumed session must keep the original frozen date");
  } finally {
    first.cleanup();
  }
});

test("L0b: skills drift is counted once and attributed to the skills block", async () => {
  const ctx = tempContext();
  try {
    const run = harness(ctx);
    await run({ sessionID: "ses_b" }, systemPrompt({ date: "Wed Sep 16 2026", skills: ["quarkloop"] }));
    const afterBaseline = statsOf(ctx, "ses_b");
    assert.equal(afterBaseline.systemPromptBreaks, 0);
    assert.deepEqual(Object.keys(afterBaseline.blocks).sort(), ["date", "env", "skills"]);

    await run({ sessionID: "ses_b" }, systemPrompt({ date: "Wed Sep 16 2026", skills: ["quarkloop", "animejs"] }));
    const afterDrift = statsOf(ctx, "ses_b");
    assert.equal(afterDrift.systemPromptBreaks, 1);
    assert.ok(afterDrift.notes.some((note: string) => note.includes("skills")), "note must name the block");

    // Same drift again must not double count.
    await run({ sessionID: "ses_b" }, systemPrompt({ date: "Wed Sep 16 2026", skills: ["quarkloop", "animejs"] }));
    assert.equal(statsOf(ctx, "ses_b").systemPromptBreaks, 1);
  } finally {
    ctx.cleanup();
  }
});

test("L0b: safe mode attributes drift by block without retaining text", async () => {
  const ctx = tempContext();
  try {
    const run = harness(ctx);
    await run({ sessionID: "ses_line" }, systemPrompt({ date: "Wed Sep 16 2026", skills: ["quarkloop"] }));
    await run(
      { sessionID: "ses_line" },
      systemPrompt({ date: "Wed Sep 16 2026", skills: ["quarkloop", "animejs"] }),
    );
    const stats = statsOf(ctx, "ses_line");
    assert.equal(stats.systemPromptBreaks, 1);
    const note = stats.notes.find((entry: string) => entry.includes("skills"));
    assert.ok(note, "the note must name the skills block");
    assert.match(
      note,
      /system prompt changed: skills/,
      `attribute the changed block: ${note}`,
    );
    assert.equal(stats.frozenBlocks, undefined, "baseline text stays out of the record unless strictFreeze is on");
  } finally {
    ctx.cleanup();
  }
});

test("L0b: a restart preserves hash-based drift attribution", async () => {
  const first = tempContext();
  try {
    const run = harness(first);
    await run({ sessionID: "ses_restart" }, systemPrompt({ date: "Wed Sep 16 2026", skills: ["quarkloop"] }));
    first.store.flushAll();

    // A second instance can attribute drift using the persisted hashes alone.
    const second = tempContext("cachesnipe", first.dir);
    try {
      const afterRestart = harness(second);
      await afterRestart(
        { sessionID: "ses_restart" },
        systemPrompt({ date: "Wed Sep 16 2026", skills: ["quarkloop", "animejs"] }),
      );
      const stats = statsOf(second, "ses_restart");
      assert.equal(stats.systemPromptBreaks, 1);
      const note = stats.notes.find((entry: string) => entry.includes("skills"));
      assert.ok(note, "the drift must be named after a restart too");
      assert.match(
        note,
        /system prompt changed: skills/,
        `attribute the changed block after a restart: ${note}`,
      );
    } finally {
      second.cleanup();
    }
  } finally {
    first.cleanup();
  }
});

test("strictFreeze replays session-start blocks after a restart, so the prefix survives", async () => {
  const strict = resolveOptions({ strictFreeze: true });
  const first = tempContext();
  try {
    const run = harness(first, strict);
    const baseline = await run(
      { sessionID: "ses_frozen" },
      systemPrompt({ date: "Wed Sep 16 2026", skills: ["quarkloop"] }),
    );
    const skillsText = baseline[1];
    first.store.flushAll();

    const second = tempContext("cachesnipe", first.dir);
    try {
      const afterRestart = harness(second, strict);
      const drifted = await afterRestart(
        { sessionID: "ses_frozen" },
        systemPrompt({ date: "Thu Sep 17 2026", skills: ["quarkloop", "animejs"] }),
      );
      assert.equal(drifted[1], skillsText, "the pre-restart skills block must be re-emitted verbatim");
      assert.ok(drifted[0]?.includes("Wed Sep 16 2026"), "the frozen date survives the restart");
      assert.equal(
        statsOf(second, "ses_frozen").systemPromptBreaks,
        0,
        "replaying the original blocks is what avoids the restart-triggered prefix loss",
      );
      // The freshness cost must be visible, not silent: one added skill line.
      const resumedNote = statsOf(second, "ses_frozen").notes.find((entry: string) =>
        entry.includes("withheld"),
      );
      assert.ok(resumedNote, "the replay must record what it withheld");
      assert.match(resumedNote, /\d+ bytes.*withheld/);
    } finally {
      second.cleanup();
    }
  } finally {
    first.cleanup();
  }
});

test("L0b: mcp instructions appearing mid-session are attributed to the mcp block", async () => {
  const ctx = tempContext();
  try {
    const run = harness(ctx);
    await run({ sessionID: "ses_mcp" }, systemPrompt({ date: "Wed Sep 16 2026", mcp: false }));
    await run({ sessionID: "ses_mcp" }, systemPrompt({ date: "Wed Sep 16 2026", mcp: true }));
    const stats = statsOf(ctx, "ses_mcp");
    assert.equal(stats.systemPromptBreaks, 1);
    assert.ok(stats.notes.some((note: string) => note.includes("mcp")));
  } finally {
    ctx.cleanup();
  }
});

test("strictFreeze re-emits session-start blocks so the prefix stays identical", async () => {
  const ctx = tempContext();
  try {
    const run = harness(ctx, resolveOptions({ strictFreeze: true }));
    const baseline = await run({ sessionID: "ses_c" }, systemPrompt({ date: "Wed Sep 16 2026", skills: ["quarkloop"] }));
    const skillsText = baseline[1];

    const drifted = await run(
      { sessionID: "ses_c" },
      systemPrompt({ date: "Thu Sep 17 2026", skills: ["quarkloop", "animejs"] }),
    );
    assert.equal(drifted[1], skillsText, "skills block must be restored verbatim");
    assert.ok(drifted[0]?.includes("Wed Sep 16 2026"));
    assert.equal(statsOf(ctx, "ses_c").systemPromptBreaks, 0);
  } finally {
    ctx.cleanup();
  }
});

test("non-DeepSeek sessions are untouched and write nothing", async () => {
  const ctx = tempContext();
  try {
    const run = harness(ctx);
    const prompt = systemPrompt({ date: "Wed Sep 16 2026" });
    const before = JSON.stringify(prompt);
    const after = await run(
      { sessionID: "ses_other", providerID: "openrouter", modelID: "z-ai/glm-5.3" },
      prompt,
    );
    assert.equal(JSON.stringify(after), before, "prompt must not be rewritten");
    const sessionsDir = join(ctx.dir, "sessions");
    const files = existsSync(sessionsDir) ? readdirSync(sessionsDir) : [];
    assert.deepEqual(files, [], "no stats file for a non-DeepSeek session");
  } finally {
    ctx.cleanup();
  }
});

test("prompts without an env block (title generation) are ignored without throwing", async () => {
  const ctx = tempContext();
  try {
    const run = harness(ctx);
    const out = await run({ sessionID: "ses_title" }, ["You are generating a short title for this session."]);
    assert.deepEqual(out, ["You are generating a short title for this session."]);
    assert.deepEqual(readdirSync(join(ctx.dir, "sessions")), []);
  } finally {
    ctx.cleanup();
  }
});

test("block hashes isolate the date from the rest of the env block", () => {
  const a = scanBlocks(systemPrompt({ date: "Wed Sep 16 2026" }));
  const b = scanBlocks(systemPrompt({ date: "Thu Sep 17 2026" }));
  const hashesA = hashBlocks(a, "Wed Sep 16 2026");
  const hashesB = hashBlocks(b, "Thu Sep 17 2026");
  assert.equal(hashesA.env, hashesB.env, "env hash ignores the date line");
  assert.notEqual(hashesA.date, hashesB.date);
  assert.deepEqual(changedBlocks(hashesA, hashesB), ["date"]);
});

test("L0c: freezes cwd on first sight and rewrites drift without a break", async () => {
  const ctx = tempContext();
  try {
    const run = harness(ctx, resolveOptions({ mode: "strict" }));
    const first = await run({ sessionID: "ses_cwd" }, systemPrompt({ date: "Wed Sep 16 2026", cwd: "/tmp/project" }));
    assert.ok(first[0]?.includes("Working directory: /tmp/project"));

    const moved = await run({ sessionID: "ses_cwd" }, systemPrompt({ date: "Wed Sep 16 2026", cwd: "/tmp/other" }));
    assert.ok(moved[0]?.includes("Working directory: /tmp/project"), "cwd must stay frozen");
    assert.ok(moved[0]?.includes("Workspace root folder: /tmp/project"));
    const stats = statsOf(ctx, "ses_cwd");
    assert.equal(stats.systemPromptBreaks, 0, "a rewritten cwd must not count as a prompt break");
    assert.equal(stats.frozenCwd.working, "/tmp/project");
    assert.equal(stats.frozenCwd.root, "/tmp/project");
  } finally {
    ctx.cleanup();
  }
});

test("L0c: a resumed session reuses the persisted frozen cwd", async () => {
  const first = tempContext();
  try {
    const run = harness(first, resolveOptions({ mode: "strict" }));
    await run({ sessionID: "ses_cwd_resume" }, systemPrompt({ date: "Wed Sep 16 2026", cwd: "/tmp/project" }));
    first.store.flushAll();

    const second = tempContext("cachesnipe", first.dir);
    const runAgain = harness(second, resolveOptions({ mode: "strict" }));
    const after = await runAgain(
      { sessionID: "ses_cwd_resume" },
      systemPrompt({ date: "Wed Sep 16 2026", cwd: "/tmp/other" }),
    );
    assert.ok(after[0]?.includes("Working directory: /tmp/project"), "resumed session keeps frozen cwd");
  } finally {
    first.cleanup();
  }
});

test("pure helpers: cwd parsing, normalization and canonical ordering", () => {
  const env = " Working directory: /tmp/a\n Workspace root folder: /tmp/a\n Today's date: Wed Sep 16 2026\n";
  assert.deepEqual(parseCwd(env), { working: "/tmp/a", root: "/tmp/a" });
  assert.ok(!normalizeEnv(env).includes("/tmp/a"), "env hash must ignore cwd lines");

  const system = ["x", "y"];
  assert.equal(applyFrozenCwd(system, { working: "/tmp/a", root: "/tmp/a" }), 0);

  const reordered = [
    "Skills provide specialized instructions and workflows for specific tasks.",
    "Use the skill tool to load a skill when a task matches its description.",
    "<available_skills>",
    " <skill>",
    "  <name>zebra</name>",
    " </skill>",
    " <skill>",
    "  <name>apple</name>",
    " </skill>",
    "</available_skills>",
  ].join("\n");
  const canonical = canonicalizeSkillsBlock(reordered);
  assert.ok(canonical.indexOf("<name>apple</name>") < canonical.indexOf("<name>zebra</name>"));

  const mcp = [
    "<mcp_instructions>",
    ' <server name="zebra">',
    "  z",
    " </server>",
    ' <server name="apple">',
    "  a",
    " </server>",
    "</mcp_instructions>",
  ].join("\n");
  const mcpCanonical = canonicalizeMcpBlock(mcp);
  assert.ok(mcpCanonical.indexOf('name="apple"') < mcpCanonical.indexOf('name="zebra"'));
});

test("L0c: reordered skills collapse to identical bytes with no break", async () => {
  const ctx = tempContext();
  try {
    const run = harness(ctx);
    const forward = await run({ sessionID: "ses_order" }, systemPrompt({ date: "Wed Sep 16 2026", skills: ["apple", "zebra"] }));
    const reversed = await run({ sessionID: "ses_order" }, systemPrompt({ date: "Wed Sep 16 2026", skills: ["zebra", "apple"] }));
    assert.equal(reversed[1], forward[1], "skill reorder must canonicalize to identical output");
    assert.equal(statsOf(ctx, "ses_order").systemPromptBreaks, 0);
  } finally {
    ctx.cleanup();
  }
});

test("warmup hint: a stale resumed session suggests /cache-warm when warmup is on", async () => {
  const ctx = tempContext();
  try {
    const run = harness(ctx, resolveOptions({ mode: "strict", warmup: true }));
    await run({ sessionID: "ses_stale" }, systemPrompt({ date: "Wed Sep 16 2026" }));
    const observed = ctx.registry.peek("ses_stale");
    assert.ok(observed?.stats);
    observed.stats.turns = 5;
    observed.stats.updatedAt = Date.now() - 3 * 60 * 60 * 1000;
    await run({ sessionID: "ses_stale" }, systemPrompt({ date: "Wed Sep 16 2026" }));
    assert.ok(statsOf(ctx, "ses_stale").notes.some((note: string) => note.includes("/cache-warm")));

    const off = tempContext();
    try {
      const runOff = harness(off, resolveOptions({ warmup: false }));
      await runOff({ sessionID: "ses_fresh" }, systemPrompt({ date: "Wed Sep 16 2026" }));
      const seen = off.registry.peek("ses_fresh");
      assert.ok(seen?.stats);
      seen.stats.turns = 5;
      seen.stats.updatedAt = Date.now() - 3 * 60 * 60 * 1000;
      await runOff({ sessionID: "ses_fresh" }, systemPrompt({ date: "Wed Sep 16 2026" }));
      assert.ok(!statsOf(off, "ses_fresh").notes.some((note: string) => note.includes("/cache-warm")));
    } finally {
      off.cleanup();
    }
  } finally {
    ctx.cleanup();
  }
});

test("safe and observe preserve live context and persist fingerprints only", async () => {
  for (const mode of ["safe", "observe"]) {
    const ctx = tempContext();
    try {
      // Explicit mode wins over a legacy strictFreeze preference.
      const run = harness(ctx, resolveOptions({ mode, strictFreeze: true }));
      const id = `ses_${mode}`;
      await run({ sessionID: id }, systemPrompt({ date: "Wed Sep 16 2026", cwd: "/tmp/old", skills: ["alpha"] }));
      const next = systemPrompt({ date: "Thu Sep 17 2026", cwd: "/tmp/new", skills: ["alpha", "sensitive-marker"] });
      const before = [...next];
      await run({ sessionID: id }, next);
      assert.deepEqual(next, before);
      const stats = statsOf(ctx, id);
      assert.equal(stats.systemPromptBreaks, 1);
      assert.equal(stats.baselineBlocks, undefined);
      assert.equal(stats.frozenBlocks, undefined);
      assert.ok(!JSON.stringify(stats).includes("sensitive-marker"));
    } finally {
      ctx.cleanup();
    }
  }
});

test("an invalid explicit mode cannot enable legacy strict replay", () => {
  assert.equal(resolveOptions({ mode: "observe ", strictFreeze: true }).mode, "safe");
  assert.equal(resolveOptions({ strictFreeze: true }).mode, "strict");
});

test("strict compaction leaves the prompt alone after a switch to an unsupported route", async () => {
  const ctx = tempContext();
  try {
    const options = resolveOptions({ mode: "strict", compactionPrompt: "replace" });
    const run = harness(ctx, options);
    const compact = createCompactingHook({ registry: ctx.registry, logger: ctx.logger, options, getConfig: () => undefined });
    const sessionID = "ses_compact_switch";
    await run({ sessionID }, systemPrompt({ date: "Fri Dec 18 2026" }));
    const supported = { prompt: "original", context: [] };
    await compact({ sessionID }, supported);
    assert.notEqual(supported.prompt, "original");
    await run({ sessionID, providerID: "anthropic", modelID: "claude" }, []);
    const unsupported = { prompt: "original", context: [] };
    await compact({ sessionID }, unsupported);
    assert.deepEqual(unsupported, { prompt: "original", context: [] });
  } finally {
    ctx.cleanup();
  }
});

test("explicit provider filters do not enable strict prompt replay for unverified models", async () => {
  const ctx = tempContext();
  try {
    const run = harness(ctx, resolveOptions({ mode: "strict", providers: ["inferway"] }));
    const input = { sessionID: "custom", providerID: "inferway", modelID: "qwen-35b" };
    await run(input, systemPrompt({ date: "Mon Sep 14 2026" }));
    const next = systemPrompt({ date: "Tue Sep 15 2026" });
    assert.deepEqual(await run(input, [...next]), next);
  } finally { ctx.cleanup(); }
});

test("hosted DeepSeek preserves live context even when strict mode is selected", async () => {
  const ctx = tempContext();
  try {
    const run = harness(ctx, resolveOptions({ mode: "strict" }));
    const input = { sessionID: "hosted", providerID: "opencode", modelID: "deepseek-v4.1-flash-free" };
    await run(input, systemPrompt({ date: "Mon Sep 14 2026" }));
    const next = systemPrompt({ date: "Tue Sep 15 2026" });
    assert.deepEqual(await run(input, [...next]), next);
  } finally { ctx.cleanup(); }
});
