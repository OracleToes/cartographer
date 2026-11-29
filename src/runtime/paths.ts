/**
 * Where things live (§2). The Brain is the only durable storage,
 * and it lives under `.brain/` inside the project. The agent holds no path
 * into it — the runtime computes these, and no tool takes a `.brain` path.
 *
 * Carto keeps exactly one global file outside the project:
 * `~/.carto/config.json`. `CARTO_HOME` overrides the directory (tests,
 * scripts, side-by-side installs); nothing else is configurable globally.
 */
import { appendFileSync, closeSync, lstatSync, mkdirSync, openSync, readFileSync, writeFileSync } from "node:fs";
import { lstat, readdir, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function resolveProjectRoot(path?: string): string {
  return resolve(path ?? process.cwd());
}

/** Prepare Carto's project storage before any session files are created. */
export function ensureBrainDirectory(root: string): string {
  const directory = resolve(root, ".brain");
  mkdirSync(directory, { recursive: true });
  const stat = lstatSync(directory);
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`Cannot initialize ${directory}: .brain must be a real directory, not a symlink or file.`);
  }
  const ignore = join(directory, ".gitignore");
  const rule = "# Carto session data\n*\n";
  try {
    // Exclusive creation does not overwrite an existing file or follow a link.
    writeFileSync(ignore, rule, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const existing = lstatSync(ignore);
    if (!existing.isFile() || existing.isSymbolicLink()) {
      throw new Error(`Cannot initialize ${ignore}: it must be a regular file, not a symlink or directory.`);
    }
    // Preserve existing rules while making the last effective rule ignore all
    // contents, including this file. Reopening does not append duplicates.
    const text = readFileSync(ignore, "utf8");
    const rules = text.split(/\r?\n/).map((line) => line.trim()).filter((line) => line !== "" && !line.startsWith("#"));
    if (rules.at(-1) !== "*") appendFileSync(ignore, `${text.endsWith("\n") || text === "" ? "" : "\n"}${rule}`, "utf8");
  }
  return directory;
}

export function brainDatabasePath(root: string): string {
  return join(ensureBrainDirectory(root), "brain.sqlite");
}

/** Locate an existing Brain for inspection without creating project files. */
export function existingBrainDatabasePath(root: string): string {
  const directory = resolve(root, ".brain");
  const path = join(directory, "brain.sqlite");
  const dir = lstatSync(directory);
  const file = lstatSync(path);
  if (!dir.isDirectory() || dir.isSymbolicLink() || !file.isFile() || file.isSymbolicLink()) {
    throw new Error("Cannot inspect project evidence: .brain and brain.sqlite must be a real directory and file.");
  }
  for (const suffix of ["-wal", "-shm"]) {
    try {
      const sidecar = lstatSync(`${path}${suffix}`);
      if (!sidecar.isFile() || sidecar.isSymbolicLink()) throw new Error("Cannot inspect project evidence: Brain sidecars must be regular files.");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
  }
  return path;
}

const LEASE_NAME = ".carto-lease.sqlite";
const LEASE_FILES = new Set([LEASE_NAME, `${LEASE_NAME}-wal`, `${LEASE_NAME}-shm`, `${LEASE_NAME}-journal`]);
const leases = new WeakSet<object>();

/** Cooperative ownership among updated CLI processes; not a filesystem seal. */
export interface ProjectLease {
  readonly root: string;
  assertHeld(): void;
  close(): Promise<void>;
}

/** Hold Chord's SQLite write transaction for the lifetime of a CLI project. */
export async function acquireProjectLease(root: string): Promise<ProjectLease> {
  const project = resolve(root);
  const directory = resolve(project, ".brain");
  mkdirSync(directory, { recursive: true });
  const dir = lstatSync(directory, { bigint: true });
  if (!dir.isDirectory() || dir.isSymbolicLink()) throw new Error(`Cannot initialize ${directory}: .brain must be a real directory, not a symlink or file.`);
  const path = join(directory, LEASE_NAME);
  try { closeSync(openSync(path, "wx", 0o600)); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  const identity = () => {
    const currentDir = lstatSync(directory, { bigint: true });
    const file = lstatSync(path, { bigint: true });
    if (!currentDir.isDirectory() || currentDir.isSymbolicLink() || !file.isFile() || file.isSymbolicLink() || file.nlink !== 1n) {
      throw new Error("Cannot own project: .brain and its lock must be a real directory and regular file.");
    }
    for (const suffix of ["-wal", "-shm", "-journal"]) {
      try {
        const sidecar = lstatSync(`${path}${suffix}`, { bigint: true });
        if (!sidecar.isFile() || sidecar.isSymbolicLink() || sidecar.nlink !== 1n) throw new Error("Cannot own project: lock sidecars must be regular files.");
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    }
    return `${currentDir.dev}:${currentDir.ino}:${file.dev}:${file.ino}`;
  };
  const original = identity();
  const { openNodeSqliteDatabase } = await import("@earendil-works/chord/sqlite/node");
  const busy = (error: unknown): never => {
    if (error instanceof Error && /locked|busy/i.test(error.message)) throw new Error("Another Carto process owns this project; close it before opening or wiping the project.");
    throw error;
  };
  const database = await openNodeSqliteDatabase(path, { busyTimeoutMs: 0 }).catch(busy);
  const ready = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const transaction = database.transaction(async (tx) => {
    if (identity() !== original) throw new Error("Project ownership path changed; project data was preserved.");
    const objects = await tx.all<{ name: string }>("SELECT name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%'");
    if (objects.length !== 0) throw new Error("Project lock contains unexpected data; it was preserved.");
    ready.resolve();
    await release.promise;
  });
  void transaction.catch(ready.reject);
  try {
    await ready.promise;
    ensureBrainDirectory(project);
    if (identity() !== original) throw new Error("Project ownership path changed; project data was preserved.");
  } catch (error) {
    release.resolve();
    await transaction.catch(() => undefined);
    await database.close().catch(() => undefined);
    busy(error);
  }
  let closing: Promise<void> | undefined;
  const lease: ProjectLease = {
    root: project,
    assertHeld() {
      if (closing !== undefined || !leases.has(lease) || identity() !== original) throw new Error("Project ownership changed; project data was preserved.");
    },
    close() {
      if (closing === undefined) {
        leases.delete(lease);
        closing = (async () => {
          release.resolve();
          try { await transaction; } finally { await database.close(); }
        })();
      }
      return closing;
    },
  };
  leases.add(lease);
  return lease;
}

export function cartoHome(environment: NodeJS.ProcessEnv = process.env): string {
  const override = environment.CARTO_HOME;
  return override !== undefined && override.trim() !== "" ? override : join(homedir(), ".carto");
}

export function cartoConfigPath(home: string = cartoHome()): string {
  return join(home, "config.json");
}

/** Private TUI handoff: the CLI wipes only after all session stores close. */
export const WIPE_REQUESTED = 42;

/** Remove project data but retain the lock inode that coordinates CLI processes. */
export async function wipeProjectBrain(root: string, held?: ProjectLease): Promise<void> {
  const project = resolve(root);
  const path = resolve(project, ".brain");
  let stat;
  try { stat = await lstat(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT" && held === undefined) return;
    throw error;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`Cannot wipe ${path}: .brain must be a real directory, not a symlink or file.`);
  }
  const lease = held ?? await acquireProjectLease(project);
  try {
    if (!leases.has(lease) || lease.root !== project) throw new Error("Project ownership does not match this wipe; project data was preserved.");
    lease.assertHeld();
    for (const name of await readdir(path)) {
      if (LEASE_FILES.has(name)) continue;
      lease.assertHeld();
      await rm(join(path, name), { recursive: true, force: false });
    }
    lease.assertHeld();
    ensureBrainDirectory(project);
    lease.assertHeld();
  } finally {
    if (held === undefined) await lease.close();
  }
}
