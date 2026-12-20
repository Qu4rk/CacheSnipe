import { randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, renameSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { assertNoStoreLeases, withStoreGate } from "../dist/src/store-lease.js";

export function archiveStore(directory, apply = false, offline = false, makeID = randomUUID, now = () => new Date()) {
  const requested = resolve(directory);
  const dir = existsSync(requested) && !lstatSync(requested).isSymbolicLink() ? realpathSync(requested) : requested;
  if (dir === dirname(dir) || dir === resolve(".")) throw new Error("Choose a cache directory, not a filesystem root or current directory");
  const stat = lstatSync(dir, { throwIfNoEntry: false });
  if (!stat) return { present: false };
  if (!stat.isDirectory() || realpathSync(dir) !== dir) throw new Error("Cache directory must be a real directory without symlinks");
  if (!["usage.sqlite", "sessions", "aggregate.json"].some(name => existsSync(join(dir, name))))
    throw new Error("Directory does not contain recognizable CacheSnipe records");
  const stamp = now().toISOString().replace(/[-:.]/g, "");
  const destination = join(dirname(dir), `${basename(dir)}-archive-${stamp}-${makeID()}`);
  if (apply && !offline) throw new Error("Stop all OpenCode instances and pass --offline to confirm older writers are stopped");
  return withStoreGate(dir, () => {
    if (!existsSync(dir)) return { present: false };
    assertNoStoreLeases(dir);
    if (apply) {
      // Reserve the archive container exclusively. A directory rename alone
      // can replace an existing empty directory on POSIX.
      mkdirSync(destination, { mode: 0o700 });
      renameSync(dir, join(destination, "store"));
    }
    return { present: true, applied: apply, destination };
  });
}
export function runArchive(args) {
  const { values } = parseArgs({ args, options: { "stats-dir": { type: "string" }, apply: { type: "boolean" }, offline: { type: "boolean" }, help: { type: "boolean" } } });
  if (values.help) { console.log("cachesnipe reset [--stats-dir DIR] [--apply --offline]"); return 0; }
  if (!values["stats-dir"]) throw new Error("reset requires --stats-dir DIR");
  const result = archiveStore(values["stats-dir"], values.apply, values.offline);
  if (!result.present) console.log("No cache directory found.");
  else console.log(`${result.applied ? "Archived to" : "Would archive to"} ${result.destination}`);
  return 0;
}
