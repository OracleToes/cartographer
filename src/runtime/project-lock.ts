/**
 * One Carto on a project at a time (§2). pi lets one process write a store and
 * has no lock of its own: a second Carto takes over the unfinished run, and the
 * first one fails at its next write (VESSEL, 2026-12-22).
 *
 * The lock is an open SQLite transaction on a file of its own. The operating
 * system drops it when the process ends, however it ends, so a crash leaves
 * nothing to clean up and a pid that is used again means nothing.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { ensureBrainDirectory } from "./paths.js";

/** A Carto that is just closing gets this long to finish. */
const WAIT_MS = 1_000;
const SQLITE_BUSY = 5;

export interface ProjectLock { release(): void }

/** Referenced from here for as long as it is held: a collected connection would drop the lock. */
const held = new Set<DatabaseSync>();

/** Which Carto has the project, as far as its note says. Only words for the person: the lock itself decides. */
function describeOwner(notePath: string): string {
  try {
    const note = JSON.parse(readFileSync(notePath, "utf8")) as { pid?: unknown; since?: unknown; headless?: unknown };
    if (typeof note.pid !== "number" || typeof note.since !== "number") return "";
    return ` (process ${note.pid}${note.headless === true ? ", headless" : ""}, open since ${new Date(note.since).toLocaleString()})`;
  } catch {
    return "";
  }
}

/** Take the project, or throw an error that says who has it. */
export function lockProject(root: string, headless: boolean): ProjectLock {
  const directory = ensureBrainDirectory(root);
  const notePath = join(directory, "open.json");
  const database = new DatabaseSync(join(directory, "open.lock"), { timeout: WAIT_MS });
  try {
    database.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    database.close();
    if (((error as { errcode?: number }).errcode ?? 0) % 256 !== SQLITE_BUSY) throw error;
    throw new Error(`Carto is already open on this project${describeOwner(notePath)}. Two at once would break each other's session. Use that one, or close it first.\nProject: ${root}`);
  }
  held.add(database);
  writeFileSync(notePath, `${JSON.stringify({ pid: process.pid, since: Date.now(), headless })}\n`);
  return {
    release: () => {
      if (held.delete(database)) database.close();
    },
  };
}
