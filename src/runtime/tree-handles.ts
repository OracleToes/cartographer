// -> ADR-0009 -- §6: the project's handle table, beside the Brain and not in it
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
  // -> ADR-0009 -- §6: a path that is now of the other kind gets a fresh number
  /** The active handle of each path, in the order given; a path without one gets the next number. */
  assign(paths: readonly string[], kinds: TreeKind | readonly TreeKind[]): Promise<string[]>;
  /** The active handle of each path, in the order given, when it is of the given kind. Takes no write lock. */
  knownHandles(paths: readonly string[], kinds: TreeKind | readonly TreeKind[]): Promise<Array<string | undefined>>;
  /** Absolute paths of the active entries directly inside a directory, whatever the disk now holds. */
  activeChildren(dir: string): Promise<string[]>;
  /** The active handle of a path, if it has one. */
  handleOfPath(path: string): Promise<string | undefined>;
  /** What a handle names: active, retired (with its last path) or unknown. */
  pathOfHandle(handle: string): Promise<TreeHandleLookup>;
  /** Retire a path's handle. True when an active handle was retired. */
  retire(path: string): Promise<boolean>;
  // -> ADR-0009 -- §6: when a path is found to be gone
  /** Retire the handles of known paths that are gone or changed kind, and all below them; returns those handles. */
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

// -> ADR-0009 -- §6: a range uses the index on the path, a pattern match does not
/** The keys `[lo, hi)` of all that is under a directory key: `0` is the character after `/`. */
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

// -> ADR-0009 -- §6: a second connection in this process would block the one it waits for
/** The table of a project root, on the Brain store's own connection. */
export async function createTreeHandles(database: SqliteDatabase, root: string): Promise<ProjectHandles> {
  // -> ADR-0009 -- §6: once for each connection, because each of these takes the write lock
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
      // -> ADR-0009 -- §6: a link counts as what it points at, and a dangling link is a file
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
        // -> ADR-0009 -- §6: what was inside a directory is gone with it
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
      // -> ADR-0009 -- §6: when every path is known, the write lock is left alone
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
