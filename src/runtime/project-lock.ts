// -> ADR-0006 -- §15: an open transaction, which the system drops however the process ends
import { appendFileSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { ensureBrainDirectory } from "./paths.js";

/** A Carto that is just closing gets this long to finish. */
const WAIT_MS = 1_000;
const SQLITE_BUSY = 5;

export interface ProjectLock {
  /** After a wipe: takes the project again when the lock's file is gone, and only then lets go of the old one. */
  renew(): void;
  release(): void;
}

const fileId = (path: string): number | undefined => statSync(path, { throwIfNoEntry: false })?.ino;

// -> ADR-0006 -- §15: a connection that is garbage collected would drop the lock
/** The connections that hold a lock. */
const held = new Set<DatabaseSync>();

/** Which Carto has the project, as its note says; empty without a note. The lock itself decides. */
function describeOwner(notePath: string): string {
  try {
    const note = JSON.parse(readFileSync(notePath, "utf8")) as { pid?: unknown; since?: unknown; headless?: unknown };
    if (typeof note.pid !== "number" || typeof note.since !== "number") return "";
    return ` (process ${note.pid}${note.headless === true ? ", headless" : ""}, open since ${new Date(note.since).toLocaleString()})`;
  } catch {
    return "";
  }
}

// -> ADR-0006 -- §15: a wipe can take the file away while a second Carto waits for it
/** The locked file, or undefined when it is no longer the one at this path. */
function tryLock(root: string, path: string, notePath: string): { database: DatabaseSync; id: number } | undefined {
  // -> ADR-0006 -- §15: made first, so that its identity is known before it is opened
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
      // -> ADR-0006 -- §15: this process still holds the file, and would wait for itself
      if (fileId(current.path) === current.id) return;
      const old = current;
      current = take();
      letGo(old.database);
    },
    release: () => letGo(current.database),
  };
}
