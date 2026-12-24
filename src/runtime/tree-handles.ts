/**
 * The project's tree-handle table (§5.4).
 *
 * A file or directory gets its `F`/`D` handle once, when first discovered, and
 * keeps it: the table is per project, lives on disk, and is shared by every
 * chat and session in that project. Numbers are never handed out twice. When a
 * path is found to be gone its handle is retired, not deleted; the row stays
 * so a retired handle reads as retired rather than unknown, and a file made
 * again at the same path gets a fresh number. A move is a delete plus a new
 * file.
 *
 * It lives in the Brain's own database file (`.brain/brain.sqlite`), in two
 * tables of its own, on the store's own connection: the project already has exactly
 * one persistent store, `wipe` removes the whole `.brain` directory so the
 * table goes with the Brain it belongs beside, and the file is already
 * ignored by git. It is not part of the Brain document, because the Brain
 * document is the agent's memory and is rewritten as one value; this table
 * is bookkeeping about the filesystem and is updated row by row.
 *
 * A second process opens its own connection to the same file. Counters are rows, allocated inside a `BEGIN IMMEDIATE` transaction, so a
 * number is unique across processes as well as within one: a second session
 * waits (busy timeout) for the first writer instead of overwriting it.
 *
 * Entries are keyed by the project-relative path of the canonical identity
 * `canonicalUnderRoot` gives (the one `pin` uses), with `/` separators and `.`
 * for the root itself.
 */
import { lstatSync, type Stats, statSync } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";

import type { SqliteDatabase, SqliteExecutor } from "@earendil-works/chord/sqlite";

import { canonicalUnderRoot } from "./workspace.js";

export type TreeKind = "file" | "dir";

export type TreeHandleLookup =
  | { state: "active"; handle: string; kind: TreeKind; path: string; rel: string }
  | { state: "retired"; handle: string; kind: TreeKind; path: string; rel: string }
  | { state: "unknown"; handle: string };

export interface ProjectHandles {
  /**
   * Give fresh handles to paths not yet known, in the order given, and return
   * the handle of every path in the same order. `kinds` is one kind for all or
   * one per path. A known path of the other kind (a file replaced by a
   * directory) is retired and takes a fresh number.
   */
  assign(paths: readonly string[], kinds: TreeKind | readonly TreeKind[]): Promise<string[]>;
  /**
   * The active handle of each path, in the order given, when it has one of the
   * given kind; undefined otherwise. Read-only: a hot refresh that finds every
   * path known takes no write lock.
   */
  knownHandles(paths: readonly string[], kinds: TreeKind | readonly TreeKind[]): Promise<Array<string | undefined>>;
  /** Absolute paths of the active entries directly inside a directory, whatever the disk now holds. */
  activeChildren(dir: string): Promise<string[]>;
  /** The active handle of a path, if it has one. */
  handleOfPath(path: string): Promise<string | undefined>;
  /** What a handle names: active, retired (with its last path) or unknown. */
  pathOfHandle(handle: string): Promise<TreeHandleLookup>;
  /** Retire a path's handle. True when an active handle was retired. */
  retire(path: string): Promise<boolean>;
  /**
   * Check known paths against the filesystem and retire the missing ones (or
   * those that changed kind); returns the handles retired. Paths without an
   * active handle are ignored. Used lazily, never on a timer.
   */
  retireMissing(paths: readonly string[]): Promise<string[]>;
  /** pathOfHandle after a lazy check of that one handle's path: a vanished path comes back retired. */
  resolve(handle: string): Promise<TreeHandleLookup>;
}

const HANDLE_TABLE =
  "CREATE TABLE IF NOT EXISTS tree_handle (handle TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('file','dir')), path TEXT NOT NULL, retired INTEGER NOT NULL DEFAULT 0)";
const ACTIVE_INDEX = "CREATE UNIQUE INDEX IF NOT EXISTS tree_handle_active_path ON tree_handle (path) WHERE retired = 0";
const COUNTER_TABLE = "CREATE TABLE IF NOT EXISTS tree_counter (prefix TEXT PRIMARY KEY CHECK (prefix IN ('F','D')), next INTEGER NOT NULL)";

const schemaReady = new WeakMap<SqliteDatabase, Promise<void>>();

interface Row { handle: string; kind: TreeKind; path: string; retired: number }

/** The key range `[lo, hi)` holding exactly what is under a directory key: `/` is 0x2F and `0` is 0x30, so this uses the path index and never a pattern match. */
const underRange = (key: string): [string, string] => [`${key}/`, `${key}0`];

/** The table's key for a path: relative to the root, `/`-separated, `.` for the root. Throws outside the root. */
export function treeKey(root: string, path: string): string {
  const canonical = canonicalUnderRoot(root, resolve(root, path));
  const rel = relative(resolve(root), canonical);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new Error(`${path} is outside the project root, so it has no tree handle.`);
  }
  return rel === "" ? "." : rel.split(sep).join("/");
}

/**
 * Bind the table to a project root on an open database: the Brain store's own
 * connection, never a second one. node:sqlite is synchronous, so a second
 * connection in this process that waits on a lock held across an await would
 * block the very event loop its holder needs, and time out; one connection
 * queues its transactions instead.
 */
export async function createTreeHandles(database: SqliteDatabase, root: string): Promise<ProjectHandles> {
  // The tables are created once per connection, not on every call: each DDL statement takes the write lock.
  let ready = schemaReady.get(database);
  if (ready === undefined) {
    ready = (async () => {
      await database.exec(HANDLE_TABLE);
      await database.exec(ACTIVE_INDEX);
      await database.exec(COUNTER_TABLE);
      await database.exec("INSERT OR IGNORE INTO tree_counter (prefix, next) VALUES ('F', 1), ('D', 1)");
    })();
    schemaReady.set(database, ready);
    ready.catch(() => schemaReady.delete(database));
  }
  await ready;

  const present = (key: string, kind: TreeKind): boolean => {
    const full = resolve(root, key);
    try {
      // A link counts as what it points at; a dangling link is still an entry (a file).
      let stat: Stats;
      try { stat = statSync(full); } catch { stat = lstatSync(full); }
      return kind === "dir" ? stat.isDirectory() : !stat.isDirectory();
    } catch {
      return false;
    }
  };

  const lookup = (row: Row | undefined, handle: string): TreeHandleLookup =>
    row === undefined
      ? { state: "unknown", handle }
      : { state: row.retired === 1 ? "retired" : "active", handle: row.handle, kind: row.kind, path: resolve(root, row.path), rel: row.path };

  /** Retire every active entry under a directory key (`src` takes `src/a`, never `srcx`); returns their handles. */
  const retireUnder = async (tx: SqliteExecutor, key: string): Promise<string[]> => {
    const rows = key === "."
      ? await tx.all<Row>("SELECT handle, kind, path, retired FROM tree_handle WHERE retired = 0 AND path != '.'")
      : await tx.all<Row>("SELECT handle, kind, path, retired FROM tree_handle WHERE retired = 0 AND path >= ? AND path < ?", ...underRange(key));
    for (const row of rows) await tx.run("UPDATE tree_handle SET retired = 1 WHERE handle = ?", row.handle);
    return rows.map((row) => row.handle);
  };

  const retireKeys = async (keys: readonly string[]): Promise<string[]> =>
    database.transaction(async (tx) => {
      const retired: string[] = [];
      for (const key of keys) {
        const row = await tx.get<Row>("SELECT handle, kind, path, retired FROM tree_handle WHERE path = ? AND retired = 0", key);
        if (row === undefined) continue;
        await tx.run("UPDATE tree_handle SET retired = 1 WHERE handle = ?", row.handle);
        retired.push(row.handle);
        // What was inside a directory is gone with it; a path made again gets a fresh number.
        if (row.kind === "dir") retired.push(...await retireUnder(tx, key));
      }
      return retired;
    });

  /** The active row of each key that has one, read without a write lock, a chunk of keys per query. */
  const activeRows = async (keys: readonly string[]): Promise<Map<string, Row>> => {
    const found = new Map<string, Row>();
    for (let start = 0; start < keys.length; start += 400) {
      const chunk = keys.slice(start, start + 400);
      const rows = await database.all<Row>(
        `SELECT handle, kind, path, retired FROM tree_handle WHERE retired = 0 AND path IN (${chunk.map(() => "?").join(",")})`,
        ...chunk,
      );
      for (const row of rows) found.set(row.path, row);
    }
    return found;
  };
  const kindAt = (kinds: TreeKind | readonly TreeKind[], index: number): TreeKind | undefined => (typeof kinds === "string" ? kinds : kinds[index]);
  /** The handle of each key that is active as the kind asked for. */
  const heldHandles = async (keys: readonly string[], kinds: TreeKind | readonly TreeKind[]): Promise<Array<string | undefined>> => {
    const rows = await activeRows(keys);
    return keys.map((key, index) => {
      const row = rows.get(key);
      return row !== undefined && row.kind === kindAt(kinds, index) ? row.handle : undefined;
    });
  };

  return {
    knownHandles: async (paths, kinds) => heldHandles(paths.map((path) => treeKey(root, path)), kinds),
    assign: async (paths, kinds) => {
      if (Array.isArray(kinds) && kinds.length !== paths.length) throw new Error("assign needs one kind per path, or a single kind.");
      if (paths.some((path) => path.trim() === "")) throw new Error("assign needs a path; an empty one would name the project root.");
      const keys = paths.map((path) => treeKey(root, path));
      keys.forEach((key, index) => {
        if (key === "." && kindAt(kinds, index) === "file") throw new Error("The project root is a directory; it cannot be assigned a file handle.");
      });
      // Everything already known: answer from a read, and leave the write lock alone.
      const held = await heldHandles(keys, kinds);
      if (held.every((handle) => handle !== undefined)) return held;
      return database.transaction(async (tx) => {
        const handles: string[] = [];
        for (const [index, key] of keys.entries()) {
          const kind = kindAt(kinds, index);
          if (kind === undefined) throw new Error("assign needs one kind per path, or a single kind.");
          const known = await tx.get<Row>("SELECT handle, kind, path, retired FROM tree_handle WHERE path = ? AND retired = 0", key);
          if (known !== undefined && known.kind === kind) { handles.push(known.handle); continue; }
          if (known !== undefined) {
            await tx.run("UPDATE tree_handle SET retired = 1 WHERE handle = ?", known.handle);
            if (known.kind === "dir") await retireUnder(tx, key);
          }
          const prefix = kind === "dir" ? "D" : "F";
          const counter = await tx.get<{ next: number }>("SELECT next FROM tree_counter WHERE prefix = ?", prefix);
          const next = counter?.next ?? 1;
          await tx.run("UPDATE tree_counter SET next = ? WHERE prefix = ?", next + 1, prefix);
          const handle = `${prefix}${next}`;
          await tx.run("INSERT INTO tree_handle (handle, kind, path, retired) VALUES (?, ?, ?, 0)", handle, kind, key);
          handles.push(handle);
        }
        return handles;
      });
    },
    activeChildren: async (dir) => {
      const key = treeKey(root, dir);
      const rows = key === "."
        ? await database.all<Row>("SELECT handle, kind, path, retired FROM tree_handle WHERE retired = 0 AND path != '.'")
        : await database.all<Row>("SELECT handle, kind, path, retired FROM tree_handle WHERE retired = 0 AND path >= ? AND path < ?", ...underRange(key));
      const prefix = key === "." ? "" : `${key}/`;
      return rows.filter((row) => !row.path.slice(prefix.length).includes("/")).map((row) => resolve(root, row.path));
    },
    handleOfPath: async (path) =>
      (await database.get<Row>("SELECT handle, kind, path, retired FROM tree_handle WHERE path = ? AND retired = 0", treeKey(root, path)))?.handle,
    pathOfHandle: async (handle) =>
      lookup(await database.get<Row>("SELECT handle, kind, path, retired FROM tree_handle WHERE handle = ?", handle), handle),
    retire: async (path) => (await retireKeys([treeKey(root, path)])).length > 0,
    retireMissing: async (paths) => {
      const keys: string[] = [];
      for (const path of paths) {
        const key = treeKey(root, path);
        const row = await database.get<Row>("SELECT handle, kind, path, retired FROM tree_handle WHERE path = ? AND retired = 0", key);
        if (row !== undefined && !present(key, row.kind)) keys.push(key);
      }
      return retireKeys(keys);
    },
    resolve: async (handle) => {
      const row = await database.get<Row>("SELECT handle, kind, path, retired FROM tree_handle WHERE handle = ?", handle);
      if (row !== undefined && row.retired === 0 && !present(row.path, row.kind)) {
        await retireKeys([row.path]);
        return lookup({ ...row, retired: 1 }, handle);
      }
      return lookup(row, handle);
    },
  };
}
