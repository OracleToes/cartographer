/**
 * The project's files, for the person's Tree view (§6.3).
 *
 * `ProjectFiles` reads one folder when the view shows it, and walks the whole
 * project in the background for search and folder sizes. Both work in short
 * slices: a large project never holds up the screen.
 *
 * What is never read: `.brain` (the Brain's own storage), `.git` (the
 * repository) and what a link points to (a link is listed, never entered).
 * Files git ignores are left out until the person asks for them, by the rules
 * of `gitignore.ts`; an ignored folder is not entered at all.
 *
 * The rest of this file is what the view does with one file: read its text,
 * ask git about it, and delete it.
 */
import { execFile } from "node:child_process";
import { accessSync, constants, lstatSync, opendirSync, realpathSync, type Stats } from "node:fs";
import { lstat, open, rm, stat } from "node:fs/promises";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

import { fuzzyFilter } from "@earendil-works/pi-tui";

import { handleOf } from "../domain/handles.js";
import type { CartoBrain } from "../domain/records.js";
import { baseIgnoreChain, deeperIgnoreChain, isIgnored, type IgnoreChain } from "./gitignore.js";

export interface ProjectEntry {
  name: string;
  /** Absolute, under the root as it was given. */
  path: string;
  /** False for a link, whatever it points to. */
  directory: boolean;
  link: boolean;
  /** A file's own bytes; 0 for a folder, whose total is in `ProjectFiles.total`. */
  size: number;
  mtimeMs: number;
  /** Git ignores it, or a folder above it. */
  ignored: boolean;
}

export interface Folder {
  path: string;
  /** Folders first, then by name. */
  entries: readonly ProjectEntry[];
  /** Entries left out because git ignores them. */
  hidden: number;
  /** It holds a `.git` or a `.brain`, which is never listed. */
  walled: boolean;
  /** Why the folder could not be read; `entries` is then empty. */
  problem?: string;
}

/** What a folder holds, all the way down. */
export interface FolderTotal {
  bytes: number;
  folders: number;
  files: number;
  /** Something in it could not be read, so the figures are a lower bound. */
  partial: boolean;
  /** What the figures leave out, and a delete would take: entries git ignores, and a `.git` or `.brain`. */
  hidden: number;
  walled: boolean;
}

/** How long a slice of background work may hold the thread. */
const SLICE_MS = 8;
/** A read this small is finished before the caller goes on, so a folder opens on the key press. */
const FIRST_STEPS = 2_000;

export class WallError extends Error {}

/** The absolute path, when it is inside the project and not in `.brain` or `.git` (§2.3, §7). */
export function insideProject(root: string, path: string): string {
  const top = resolve(root);
  const target = resolve(top, path);
  const rel = relative(top, target);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) throw new WallError(`${path} is outside the project.`);
  const parts = rel.split(sep);
  if (parts.includes(".brain")) throw new WallError("`.brain` holds the Brain's own storage.");
  if (parts.includes(".git")) throw new WallError("`.git` holds the repository.");
  return target;
}

/** Whether `path` is `folder` or below it. */
export const isUnder = (path: string, folder: string): boolean => path === folder || path.startsWith(folder.endsWith(sep) ? folder : `${folder}${sep}`);

/** Folders first, then by name without regard to case. */
export function inOrder(entries: readonly ProjectEntry[]): ProjectEntry[] {
  // Plain comparison of a key made once: `localeCompare` on a folder of 40,000 files holds the thread for most of a second.
  return entries
    .map((entry) => ({ entry, key: `${entry.directory ? 0 : 1}${entry.name.toLowerCase()}\u0000${entry.name}` }))
    .sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
    .map(({ entry }) => entry);
}

/** The ignore rules that hold inside one folder. */
interface Rules {
  chain: IgnoreChain;
  /** The folder itself is ignored, so all of it is. */
  ignored: boolean;
}

/** Run `work` in slices, giving the thread back between them. Its first `free` steps run at once. */
async function inSlices<T>(work: Generator<undefined, T>, free: number, signal?: AbortSignal): Promise<T | undefined> {
  let begun = performance.now();
  for (let taken = 0; ; taken += 1) {
    const step = work.next();
    if (step.done === true) return step.value;
    if (taken < free || performance.now() - begun < SLICE_MS) continue;
    await new Promise((next) => setImmediate(next));
    if (signal?.aborted === true) {
      // Closes the folder it was reading.
      work.return(undefined as T);
      return undefined;
    }
    begun = performance.now();
  }
}

function toTheEnd<T>(work: Generator<undefined, T>): T {
  for (;;) {
    const step = work.next();
    if (step.done === true) return step.value;
  }
}

const reasonOf = (error: unknown): string => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  if (code === "EACCES" || code === "EPERM") return "no permission";
  if (code === "ENOENT") return "it is gone";
  return error instanceof Error ? error.message : String(error);
};

export class ProjectFiles {
  readonly root: string;
  /** Every folder read so far, by path: the latest reading of each. */
  private folders = new Map<string, Folder>();
  private totals = new Map<string, FolderTotal>();
  private found: ProjectEntry[] = [];
  private stop: AbortController | undefined;
  private finishedAt: number | undefined;
  private tookMs = 0;

  constructor(root: string, private ignoredShown = false) {
    this.root = resolve(root);
  }

  get showsIgnored(): boolean { return this.ignoredShown; }
  /** Every file and folder the walk has found so far, or found last time. */
  get entries(): readonly ProjectEntry[] { return this.found; }
  /** True once a walk has reached the end: until then search and sizes do not know the whole project. */
  get complete(): boolean { return this.finishedAt !== undefined; }
  get walking(): boolean { return this.stop !== undefined; }
  /** How old the last finished walk is, and how long it took. */
  get walkAge(): number { return this.finishedAt === undefined ? Number.POSITIVE_INFINITY : performance.now() - this.finishedAt; }
  get walkTook(): number { return this.tookMs; }

  folder(path: string): Folder | undefined { return this.folders.get(path); }
  total(path: string): FolderTotal | undefined { return this.totals.get(path); }
  /** One entry as its folder was last read. */
  entry(path: string): ProjectEntry | undefined {
    return this.folders.get(dirname(path))?.entries.find((entry) => entry.path === path);
  }

  /** Show or leave out what git ignores. What is known so far no longer holds, so it is dropped. */
  showIgnored(shown: boolean): void {
    if (shown === this.ignoredShown) return;
    this.halt();
    this.ignoredShown = shown;
    this.folders = new Map();
    this.totals = new Map();
    this.found = [];
    this.finishedAt = undefined;
  }

  /** Read these folders from the disk. Small ones are known when this returns, before the promise settles. */
  async read(paths: readonly string[]): Promise<void> {
    await inSlices(this.reading(paths), FIRST_STEPS);
  }

  /** The same, without giving the thread back: for a preview and for tests. */
  readNow(paths: readonly string[]): void {
    toTheEnd(this.reading(paths));
  }

  private *reading(paths: readonly string[]): Generator<undefined, void> {
    const known = new Map<string, Rules>();
    const shown = this.ignoredShown;
    for (const path of paths) {
      const folder = yield* this.list(path, this.rulesOf(path, known));
      // `showIgnored` was called meanwhile: this reading answers a question nobody asks any more.
      if (shown !== this.ignoredShown) return;
      this.folders.set(path, folder);
    }
  }

  private rulesOf(path: string, known: Map<string, Rules>): Rules {
    const held = known.get(path);
    if (held !== undefined) return held;
    let rules: Rules;
    if (path === this.root || !isUnder(path, this.root)) rules = { chain: baseIgnoreChain(this.root), ignored: false };
    else {
      const above = this.rulesOf(dirname(path), known);
      rules = { chain: deeperIgnoreChain(above.chain, path), ignored: above.ignored || isIgnored(above.chain, path, basename(path), true) };
    }
    known.set(path, rules);
    return rules;
  }

  private *list(path: string, rules: Rules): Generator<undefined, Folder> {
    const entries: ProjectEntry[] = [];
    let hidden = 0;
    let walled = false;
    try {
      insideProject(this.root, path);
      const directory = opendirSync(path, { bufferSize: 256 });
      try {
        for (let child = directory.readSync(); child !== null; child = directory.readSync()) {
          yield;
          if (child.name === ".brain" || child.name === ".git") { walled = true; continue; }
          const childPath = join(path, child.name);
          const ignored = rules.ignored || isIgnored(rules.chain, childPath, child.name, child.isDirectory());
          if (ignored && !this.ignoredShown) { hidden += 1; continue; }
          let facts: Stats;
          try { facts = lstatSync(childPath); } catch {
            // Deleted since the folder was read: it is not an entry any more. But a name that is not
            // UTF-8 cannot be asked for either, and that entry is there: it is shown, and nothing can be done with it.
            // Such a folder cannot be read, so whatever holds it is not counted as if it were known whole.
            if (child.name.includes("\ufffd")) entries.push({ name: child.name, path: childPath, directory: child.isDirectory(), link: child.isSymbolicLink(), size: 0, mtimeMs: 0, ignored });
            continue;
          }
          const isFolder = facts.isDirectory();
          entries.push({ name: child.name, path: childPath, directory: isFolder, link: facts.isSymbolicLink(), size: isFolder ? 0 : facts.size, mtimeMs: facts.mtimeMs, ignored });
        }
      } finally {
        directory.closeSync();
      }
    } catch (error) {
      return { path, entries: [], hidden: 0, walled: false, problem: path.includes("\ufffd") ? "its name is not valid UTF-8" : reasonOf(error) };
    }
    return { path, entries: inOrder(entries), hidden, walled };
  }

  /**
   * Walk the whole project, breadth first. The first walk is of use while it
   * runs: what it has found is in `entries`, and `progress` is called now and
   * then. A later walk replaces the known project when it has finished.
   */
  async walk(progress: () => void = () => {}): Promise<void> {
    this.halt();
    const stop = new AbortController();
    this.stop = stop;
    const begun = performance.now();
    try {
      await new Promise((next) => setImmediate(next));
      if (stop.signal.aborted) return;
      const done = await inSlices(this.walkSteps(progress), 0, stop.signal);
      if (done === undefined) return;
      this.know(done);
      this.tookMs = performance.now() - begun;
    } finally {
      if (this.stop === stop) this.stop = undefined;
    }
    progress();
  }

  /** The same walk without giving the thread back: for a preview and for tests. */
  walkNow(): void {
    this.halt();
    this.know(toTheEnd(this.walkSteps(() => {})));
  }

  private know(done: { folders: Map<string, Folder>; totals: Map<string, FolderTotal>; found: ProjectEntry[] }): void {
    this.folders = done.folders;
    this.totals = done.totals;
    this.found = done.found;
    this.finishedAt = performance.now();
  }

  /** Stop a walk that is running. What it had found is kept for the first walk and dropped for a later one. */
  halt(): void {
    this.stop?.abort();
    this.stop = undefined;
  }

  private *walkSteps(progress: () => void): Generator<undefined, { folders: Map<string, Folder>; totals: Map<string, FolderTotal>; found: ProjectEntry[] }> {
    const folders = new Map<string, Folder>();
    const found: ProjectEntry[] = [];
    const first = !this.complete;
    if (first) this.found = found;
    const queue: Array<{ path: string; rules: Rules }> = [{ path: this.root, rules: { chain: baseIgnoreChain(this.root), ignored: false } }];
    let told = performance.now();
    // The queue grows while it is walked: the loop takes what is pushed on it too.
    for (const { path, rules } of queue) {
      const folder = yield* this.list(path, rules);
      folders.set(path, folder);
      if (first) this.folders.set(path, folder);
      for (const entry of folder.entries) {
        found.push(entry);
        // An ignored folder is listed when the person asked for ignored files, and walked like any other then.
        if (entry.directory) queue.push({ path: entry.path, rules: { chain: deeperIgnoreChain(rules.chain, entry.path), ignored: entry.ignored } });
      }
      if (first && performance.now() - told > 250) {
        progress();
        told = performance.now();
      }
    }
    // Children come after their folder, so backwards every total is ready when its folder needs it.
    const totals = new Map<string, FolderTotal>();
    for (const folder of [...folders.values()].reverse()) {
      yield;
      const total: FolderTotal = { bytes: 0, folders: 0, files: 0, partial: folder.problem !== undefined, hidden: folder.hidden, walled: folder.walled };
      for (const entry of folder.entries) {
        if (!entry.directory) {
          total.files += 1;
          total.bytes += entry.size;
          continue;
        }
        total.folders += 1;
        const below = totals.get(entry.path);
        if (below === undefined) { total.partial = true; continue; }
        total.folders += below.folders;
        total.files += below.files;
        total.bytes += below.bytes;
        total.partial ||= below.partial;
        total.hidden += below.hidden;
        total.walled ||= below.walled;
      }
      totals.set(folder.path, total);
    }
    return { folders, totals, found };
  }

  /** Take these paths, and what is below them, out of what is known: they are gone from the disk. */
  forget(paths: readonly string[]): void {
    for (const gone of paths) {
      const parent = this.folders.get(dirname(gone));
      if (parent !== undefined) this.folders.set(parent.path, { ...parent, entries: parent.entries.filter((entry) => entry.path !== gone) });
      for (const path of this.folders.keys()) if (isUnder(path, gone)) this.folders.delete(path);
    }
    const kept = this.found.filter((entry) => !paths.some((gone) => isUnder(entry.path, gone)));
    // In place: a first walk that is still running adds to this same array.
    this.found.length = 0;
    for (const entry of kept) this.found.push(entry);
  }
}

/**
 * The entries whose path matches, the best first. Each word of the query must
 * be in the path as it is written; only when no path has them all is a looser
 * match tried (the letters in order, pi's fuzzy match), so an exact word is not
 * lost among paths that merely contain its letters.
 */
export function searchEntries(root: string, entries: readonly ProjectEntry[], query: string): ProjectEntry[] {
  const words = query.toLowerCase().split(/\s+/).filter((word) => word !== "");
  if (words.length === 0) return [];
  const from = resolve(root).length + 1;
  const exact = entries.filter((entry) => {
    const path = entry.path.slice(from).toLowerCase();
    return words.every((word) => path.includes(word));
  });
  const last = words.at(-1)?.split("/").filter((part) => part !== "").at(-1) ?? "";
  return fuzzyFilter(exact.length > 0 ? exact : [...entries], query, (entry) => entry.path.slice(from), (entry) => {
    const name = entry.name.toLowerCase();
    const inName = name === last || name.startsWith(`${last}.`) ? -40 : name.includes(last) ? 0 : 40;
    return inName + 2 * entry.path.slice(from).split(sep).length;
  });
}

/** A size to read at a glance: bytes, then whole K, M or G. */
export function formatSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  let value = bytes / 1024;
  let unit = "K";
  if (value >= 1024) { value /= 1024; unit = "M"; }
  if (value >= 1024) { value /= 1024; unit = "G"; }
  return `${Math.round(value)}${unit}`;
}

/**
 * The files Atlas nodes are attached to, by absolute path, each with the
 * handles of its nodes. An attachment outside the project is left out: the
 * tree cannot show it.
 */
export function atlasAttachedPaths(brain: CartoBrain, root: string): Map<string, string[]> {
  const attached = new Map<string, string[]>();
  const top = resolve(root);
  for (const node of brain.atlas) {
    const handle = handleOf(brain.handles, "atlas", node.id) ?? "?";
    for (const attachment of node.attachments) {
      if (attachment.kind !== "file") continue;
      const path = resolve(top, attachment.path);
      if (!isUnder(path, top)) continue;
      const handles = attached.get(path) ?? [];
      if (!handles.includes(handle)) handles.push(handle);
      attached.set(path, handles);
    }
  }
  return attached;
}

// ── One file ───────────────────────────────────────────────────────────────

/** The most text the view reads of one file. */
export const TEXT_LIMIT = 256 * 1024;

export type FileText = { text: string; cut: boolean } | { problem: string };

/** The start of a file as text, or why there is none to show. */
export async function readFileText(path: string, limit = TEXT_LIMIT): Promise<FileText> {
  try {
    // Asked before opening: opening a pipe or a device can wait for ever.
    const facts = await stat(path);
    if (!facts.isFile()) return { problem: facts.isDirectory() ? "a link to a folder" : "not a regular file" };
    const file = await open(path, constants.O_RDONLY | constants.O_NONBLOCK);
    try {
      const buffer = Buffer.alloc(limit + 1);
      let length = 0;
      while (length < buffer.length) {
        const { bytesRead } = await file.read(buffer, length, buffer.length - length, length);
        if (bytesRead === 0) break;
        length += bytesRead;
      }
      const bytes = buffer.subarray(0, Math.min(length, limit));
      if (bytes.includes(0)) return { problem: "a binary file" };
      const cut = length > limit;
      // `stream` keeps back a character the limit cut in two.
      return { text: new TextDecoder().decode(bytes, { stream: cut }), cut };
    } finally {
      await file.close();
    }
  } catch (error) {
    return { problem: (error as NodeJS.ErrnoException).code === "ENOENT" ? "the link points to nothing, or the file is gone" : `it cannot be read: ${reasonOf(error)}` };
  }
}

const runGit = (cwd: string, args: readonly string[]): Promise<string | undefined> =>
  new Promise((done) => {
    // Without optional locks: this runs while the agent commits, and must not hold the index against it.
    execFile("git", args, { cwd, encoding: "utf8", maxBuffer: 64 * 1024 * 1024, timeout: 20_000, env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" } }, (error, stdout) => done(error === null ? stdout : undefined));
  });

/** What git says of each changed file, by absolute path; nothing when this is no repository. */
export async function gitStatuses(root: string): Promise<Map<string, string>> {
  const statuses = new Map<string, string>();
  const top = (await runGit(root, ["rev-parse", "--show-toplevel"]))?.trim();
  if (top === undefined || top === "") return statuses;
  // Git names paths from the repository, with links resolved; the tree names them from the root as given.
  let realRoot: string;
  try { realRoot = realpathSync(root); } catch { return statuses; }
  // `-z`: a path with a space or a newline comes through whole. All untracked files: each new file by name, not its folder.
  const records = (await runGit(root, ["status", "--porcelain", "-z", "--untracked-files=all"]))?.split("\u0000") ?? [];
  for (let index = 0; index < records.length; index += 1) {
    const record = records[index];
    if (record === undefined || record.length < 4) continue;
    const code = record.slice(0, 2);
    const path = resolve(top, record.slice(3));
    // The source of a rename or a copy is the next field, not a record of its own.
    if (/[RC]/.test(code)) index += 1;
    if (isUnder(path, realRoot)) statuses.set(resolve(root, relative(realRoot, path)), code === "??" ? "new" : code.trim());
  }
  return statuses;
}

// ── Delete ─────────────────────────────────────────────────────────────────

/** The path, when the person may delete it here: inside the project, not the project itself, not `.brain` or `.git`. */
export function deletablePath(root: string, path: string): string {
  const target = insideProject(root, path);
  if (target === resolve(root)) throw new WallError("the project itself is not deleted from here.");
  // Its folder may be reached through a link that leaves the project.
  insideProject(realpathSync(root), realpathSync(dirname(target)));
  return target;
}

/** `gio`, where the machine has it: it moves files to the desktop's trash. */
export function trashProgram(env: NodeJS.ProcessEnv = process.env): string | undefined {
  for (const folder of (env.PATH ?? "").split(delimiter)) {
    if (folder === "") continue;
    const program = join(folder, "gio");
    try { accessSync(program, constants.X_OK); return program; } catch { /* the next folder */ }
  }
  return undefined;
}

/** Whether something is on the disk under this path; a link counts, wherever it points. */
export const isThere = (path: string): Promise<boolean> => lstat(path).then(() => true, () => false);

/** Move a file or a folder to the trash. Throws when it is still there afterwards; it is never deleted instead. */
export async function moveToTrash(root: string, path: string, env: NodeJS.ProcessEnv = process.env): Promise<void> {
  const target = deletablePath(root, path);
  const program = trashProgram(env);
  if (program === undefined) throw new Error("this machine has no trash");
  const said = await new Promise<string>((done) => {
    execFile(program, ["trash", "--", target], { env, timeout: 30_000 }, (error, _out, errors) => done(error === null ? "" : errors.trim() || error.message));
  });
  if (await isThere(target)) throw new Error(said.split("\n")[0]?.replace(/^gio: /, "").replace(`${target}: `, "") || "the file is still there");
}

/** Delete a file, a link (not what it points to) or a folder with all that is in it. There is no way back. */
export async function deleteForGood(root: string, path: string): Promise<void> {
  await rm(deletablePath(root, path), { recursive: true });
}

/** The folder, or the nearest one above it that exists: a clean build must not strand the view. */
export function standingFolder(root: string, path: string): string {
  const top = resolve(root);
  let folder = resolve(top, path);
  if (!isUnder(folder, top)) return top;
  const isFolder = (): boolean => { try { return lstatSync(folder).isDirectory(); } catch { return false; } };
  while (folder !== top && !isFolder()) folder = dirname(folder);
  return folder;
}
