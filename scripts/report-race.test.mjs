import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { tempContext, assistantMessage } from "../dist/src/testkit.js";
import { createEventHandler } from "../dist/src/telemetry.js";
import { resolveOptions } from "../dist/src/plugin.js";

const source = (name) => new URL(`../dist/src/${name}`, import.meta.url).href;
const runChild = (program, args) => {
  const child = spawn(process.execPath, ["--input-type=module", "-e", program, ...args], { stdio: ["ignore", "ignore", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const done = new Promise((resolve, reject) => {
    child.on("error", reject);
    child.on("exit", (code) => code === 0 ? resolve() : reject(new Error(stderr)));
  });
  return { child, done };
};
const until = async (condition, timeout = 5000) => {
  const end = Date.now() + timeout;
  while (!condition() && Date.now() < end) await delay(10);
  return condition();
};

test("a stale report writer cannot overwrite a newer process's final report", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-report-race-"));
  const ctx = tempContext("init", dir);
  let a, b;
  try {
    const hook = createEventHandler({ registry: ctx.registry, logger: ctx.logger, options: resolveOptions({}) });
    await hook({ event: { type: "message.updated", properties: { info: assistantMessage({ id: "a", sessionID: "s", input: 100, cacheRead: 900 }) } } });
    ctx.store.flushAll();
    ctx.cleanup();
    const scanned = join(dir, "scanned");
    const release = join(dir, "release");
    const finished = join(dir, "finished");
    const slow = `
      import { existsSync, writeFileSync } from "node:fs";
      import { tempContext } from ${JSON.stringify(source("testkit.js"))};
      const ctx = tempContext("slow", process.argv[1]);
      const list = ctx.store.list.bind(ctx.store);
      ctx.store.list = () => {
        const result = list(); writeFileSync(process.argv[2], "ready");
        const end = Date.now() + 10000;
        while (!existsSync(process.argv[3]) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        return result;
      };
      ctx.store.writeDerived(); ctx.cleanup();
    `;
    const writer = `
      import { writeFileSync } from "node:fs";
      import { tempContext, assistantMessage } from ${JSON.stringify(source("testkit.js"))};
      import { createEventHandler } from ${JSON.stringify(source("telemetry.js"))};
      import { resolveOptions } from ${JSON.stringify(source("plugin.js"))};
      const ctx = tempContext("writer", process.argv[1]);
      const hook = createEventHandler({ registry: ctx.registry, logger: ctx.logger, options: resolveOptions({}) });
      await hook({ event: { type: "message.updated", properties: { info: assistantMessage({ id: "b", sessionID: "s", input: 100, cacheRead: 1900 }) } } });
      ctx.store.flushAll(); writeFileSync(process.argv[2], "done"); ctx.cleanup();
    `;
    a = runChild(slow, [dir, scanned, release]);
    assert.ok(await until(() => existsSync(scanned)), "first process reached the report barrier");
    b = runChild(writer, [dir, finished]);
    await until(() => existsSync(finished), 500);
    writeFileSync(release, "go");
    await Promise.all([a.done, b.done]);
    const aggregate = JSON.parse(readFileSync(join(dir, "aggregate.json"), "utf8"));
    assert.equal(aggregate.find((item) => item.sessionID === "s")?.cacheRead, 2800);
    assert.match(readFileSync(join(dir, "summary.txt"), "utf8"), /2,800 tok/);
  } finally {
    if (a?.child.exitCode === null) a.child.kill();
    if (b?.child.exitCode === null) b.child.kill();
    ctx.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("a temporary report lock schedules a safe retry", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-report-retry-"));
  const ctx = tempContext("retry", dir);
  const { UsageLedger } = await import("../dist/src/usage-ledger.js");
  const original = UsageLedger.prototype.withGlobalSnapshot;
  let attempts = 0;
  try {
    UsageLedger.prototype.withGlobalSnapshot = function (write) {
      if (++attempts === 1) throw new Error("injected database lock");
      return original.call(this, write);
    };
    assert.doesNotThrow(() => ctx.store.writeDerived());
    assert.ok(await until(() => existsSync(join(dir, "aggregate.json")), 2500));
    assert.ok(attempts >= 2);
  } finally {
    UsageLedger.prototype.withGlobalSnapshot = original;
    ctx.cleanup();
    rmSync(dir, { recursive: true, force: true });
  }
});

test("first session writes serialize before the ledger exists", async () => {
  const dir = mkdtempSync(join(tmpdir(), "cachesnipe-first-write-race-"));
  const paused = join(dir, "paused");
  const release = join(dir, "release");
  const finished = join(dir, "finished");
  let a, b;
  try {
    const slow = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const write = fs.writeFileSync;
      fs.writeFileSync = function(path, ...args) {
        if (String(path).includes("/sessions/s.json.tmp-")) {
          write(process.argv[2], "paused");
          const end = Date.now() + 10000;
          while (!fs.existsSync(process.argv[3]) && Date.now() < end) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
        }
        return write.call(this, path, ...args);
      };
      syncBuiltinESMExports();
      const { tempContext } = await import(${JSON.stringify(source("testkit.js"))});
      const ctx = tempContext("old", process.argv[1]);
      const stats = ctx.registry.activate(ctx.registry.observe("s"), { providerID: "deepseek", modelID: "deepseek-flash" });
      stats.promptHash = "old";
      ctx.store.flushAll(); ctx.cleanup();
    `;
    const writer = `
      import { writeFileSync } from "node:fs";
      import { tempContext } from ${JSON.stringify(source("testkit.js"))};
      const ctx = tempContext("new", process.argv[1]);
      const stats = ctx.registry.activate(ctx.registry.observe("s"), { providerID: "deepseek", modelID: "deepseek-flash" });
      stats.promptHash = "new";
      ctx.store.put(stats);
      ctx.store.flushAll(); writeFileSync(process.argv[2], "done"); ctx.cleanup();
    `;
    a = runChild(slow, [dir, paused, release]);
    assert.ok(await until(() => existsSync(paused)), "first writer reached the session write barrier");
    b = runChild(writer, [dir, finished]);
    await until(() => existsSync(finished), 500);
    writeFileSync(release, "go");
    await Promise.all([a.done, b.done]);
    const stats = JSON.parse(readFileSync(join(dir, "sessions", "s.json"), "utf8"));
    assert.equal(stats.promptHash, "new");
    const aggregate = JSON.parse(readFileSync(join(dir, "aggregate.json"), "utf8"));
    assert.equal(aggregate.find((item) => item.sessionID === "s")?.promptHash, "new");
  } finally {
    if (a?.child.exitCode === null) a.child.kill();
    if (b?.child.exitCode === null) b.child.kill();
    rmSync(dir, { recursive: true, force: true });
  }
});
