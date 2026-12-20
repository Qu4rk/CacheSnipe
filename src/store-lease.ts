import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";

function canonicalDirectory(directory: string): string {
  const absolute = resolve(directory);
  mkdirSync(dirname(absolute), { recursive: true });
  try { return realpathSync(absolute); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    return join(realpathSync(dirname(absolute)), basename(absolute));
  }
}

export function withStoreGate<T>(directory: string, action: () => T, onWait?: () => void): T {
  const dir = canonicalDirectory(directory);
  const gate = `${dir}.cachesnipe-lock`;
  mkdirSync(dirname(dir), { recursive: true });
  const deadline = Date.now() + 2000;
  let notified = false;
  for (;;) {
    try { mkdirSync(gate); break; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      if (!notified) { notified = true; onWait?.(); }
      if (Date.now() >= deadline) throw new Error("Cache store is locked. Inspect the lock before retrying.");
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20);
    }
  }
  try { return action(); } finally { rmSync(gate, { recursive: true }); }
}
export function acquireStoreLease(directory: string, onWait?: () => void): () => void {
  const dir = canonicalDirectory(directory);
  const leases = join(dir, ".leases");
  const file = join(leases, `${process.pid}-${randomUUID()}.json`);
  withStoreGate(dir, () => {
    mkdirSync(leases, { recursive: true, mode: 0o700 });
    writeFileSync(file, JSON.stringify({ pid: process.pid }), { flag: "wx", mode: 0o600 });
  }, onWait);
  return () => rmSync(file, { force: true });
}
export function assertNoStoreLeases(directory: string): void {
  const leases = join(directory, ".leases");
  let entries: string[];
  try { entries = readdirSync(leases); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  for (const entry of entries) {
    const record = JSON.parse(readFileSync(join(leases, entry), "utf8")) as { pid?: unknown };
    if (typeof record.pid !== "number" || !Number.isSafeInteger(record.pid) || record.pid <= 0) throw new Error("Invalid cache writer lease; inspect before resetting.");
    try { process.kill(record.pid, 0); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ESRCH") continue;
      throw new Error("Cannot determine cache writer status.");
    }
    throw new Error("CacheSnipe is active. Stop OpenCode before resetting.");
  }
}
