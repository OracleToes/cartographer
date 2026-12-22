/**
 * One Carto on a project at a time (§2). pi lets one process write a store and
 * has no lock of its own: a second Carto takes over the unfinished run, and the
 * first one fails at its next write (VESSEL, 2026-12-22).
 *
 * The lock is an open SQLite transaction on a file of its own. The operating
 * system drops it when the process ends, however it ends, so a crash leaves
 * nothing to clean up and a pid that is used again means nothing.
 */
import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { ensureBrainDirectory } from "./paths.js";

/** A Carto that is just closing gets this long to finish. */
const WAIT_MS = 1_000;
const SQLITE_BUSY = 5;

export interface ProjectLock {
  /** After a wipe: when the lock's file went with `.brain`, take the project again, and only then let go of the old one. */
  renew(): void;
  release(): void;
}

const fileId = (path: string): number | undefined => statSync(path, { throwIfNoEntry: false })?.ino;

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

/** The locked file, or undefined when it is no longer the one at this path: a wipe took it away while this waited. */
function tryLock(root: string, path: string, notePath: string): { database: DatabaseSync; id: number } | undefined {
  // Made first, so that the file asked about is there before it is opened.
  appendFileSync(path, "");
  const id = fileId(path);
  const database = new DatabaseSync(path, { timeout: WAIT_MS });
  try {
    database.exec("BEGIN EXCLUSIVE");
  } catch (error) {
    database.close();
    if (((error as { errcode?: number }).errcode ?? 0) % 256 !== SQLITE_BUSY) throw error;
    throw new Error(`Carto is already open on this project${describeOwner(notePath)}. Two at once would break each other's session. Use that one, or close it first.\nProject: ${root}`);
  }
  if (id !== undefined && fileId(path) === id) return { database, id };
  database.close();
  return undefined;
}

/** Take the project, or throw an error that says who has it. */
export function lockProject(root: string, headless: boolean): ProjectLock {
  const take = (): { database: DatabaseSync; id: number; path: string } => {
    for (;;) {
      const directory = ensureBrainDirectory(root);
      const path = join(directory, "open.lock");
      const notePath = join(directory, "open.json");
      const locked = tryLock(root, path, notePath);
      if (locked === undefined) continue;
      held.add(locked.database);
      writeFileSync(notePath, `${JSON.stringify({ pid: process.pid, since: Math.round(performance.timeOrigin), headless })}\n`);
      return { ...locked, path };
    }
  };
  let current = take();
  const letGo = (database: DatabaseSync): void => { if (held.delete(database)) database.close(); };
  return {
    renew: () => {
      // The wipe left the file: this process still holds it, and would wait for itself.
      if (fileId(current.path) === current.id) return;
      const old = current;
      current = take();
      letGo(old.database);
    },
    release: () => letGo(current.database),
  };
}
