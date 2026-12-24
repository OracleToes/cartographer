// -> ADR-0009 -- §2: the project boundary, for the tools that name a path
import { accessSync, closeSync, constants, existsSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir } from "node:os";
import { fileURLToPath } from "node:url";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export class WorkspaceError extends Error {}

// -> SPEC.md -- §6.2: a limit of scope, not a permission the agent lacks
/** A tool path leads into `.brain`. */
export class BrainWallError extends Error {}

// -> ADR-0009 -- §2: the wall is in one place
/** Throws a BrainWallError when a folder or file between `rootReal` and `real`, or `real` itself, is `.brain`. */
export function refuseBrainPath(rootReal: string, real: string): void {
  const rel = relative(rootReal, real);
  if (rel === "") return;
  if (rel.split(sep).includes(".brain")) {
    throw new BrainWallError(
      "`.brain` is the Brain's own storage, and no tool reads, lists, or writes it. Work with the project files, and with the records your handles name.",
    );
  }
}

// -> ADR-0009 -- §2: a linked root and its real directory name one file the same way
/** A path inside the real root, given back under `root` as it was given; any other path unchanged. */
export function canonicalUnderRoot(root: string, path: string): string {
  const rel = relative(realpathSync(root), path);
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel) ? path : resolve(root, rel);
}

/** The path under the real root, by its name alone; it need not exist. Throws outside the root and in `.brain`. */
export function lexicalProjectPath(root: string, path: string): string {
  const rootReal = realpathSync(root);
  const named = resolve(root, path);
  const fromRoot = relative(resolve(root), named);
  const candidate = fromRoot === "" || (fromRoot !== ".." && !fromRoot.startsWith(`..${sep}`) && !isAbsolute(fromRoot))
    ? resolve(rootReal, fromRoot) : named;
  const rel = relative(rootReal, candidate);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
    throw new WorkspaceError(
      `that path resolves outside the project root (${candidate}), and everything you touch is inside it. Name a path relative to the root.`,
    );
  }
  refuseBrainPath(rootReal, candidate);
  return candidate;
}


// -> ADR-0009 -- §4: these settings are the person's, and are kept outside the agent's Brain
export type PathScope = "strict" | "relaxed";
export interface ProjectSettings {
  readOnly: boolean;
  pathScope: PathScope;
  /** Names of the skills that are on for this project. */
  skills: string[];
  // -> SPEC.md -- §10: a generation takes its snapshot of this when it is built
  /** The agent has the `sleep` tool. On by default; a change reaches the agent at the next collapse. */
  sleep: boolean;
}

export function readProjectSettings(root: string): ProjectSettings {
  const path = join(root, ".brain", "settings.json");
  let raw: string;
  try { raw = readFileSync(path, "utf8"); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { readOnly: false, pathScope: "strict", skills: [], sleep: true };
    throw error;
  }
  let value: unknown;
  try { value = JSON.parse(raw); }
  catch { throw new Error(`Invalid project settings at ${path}: not valid JSON.`); }
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error(`Invalid project settings at ${path}.`);
  const data = value as Record<string, unknown>;
  if (data.version !== 1 || (data.readOnly !== undefined && typeof data.readOnly !== "boolean") ||
      (data.pathScope !== undefined && data.pathScope !== "strict" && data.pathScope !== "relaxed") ||
      (data.skills !== undefined && (!Array.isArray(data.skills) || data.skills.some((name) => typeof name !== "string"))) ||
      (data.sleep !== undefined && typeof data.sleep !== "boolean")) {
    throw new Error(`Invalid project settings at ${path}: expected version 1, a boolean readOnly, strict or relaxed pathScope, a list of skill names, and a boolean sleep.`);
  }
  return {
    readOnly: data.readOnly === true,
    pathScope: data.pathScope === "relaxed" ? "relaxed" : "strict",
    skills: data.skills === undefined ? [] : [...new Set(data.skills as string[])],
    sleep: data.sleep !== false,
  };
}

// -> ADR-0009 -- §4: the file is written before the live state changes
/** Merge `update` into the settings file, which is replaced in one step; returns all the settings. */
export function writeProjectSettings(root: string, update: Partial<ProjectSettings>): ProjectSettings {
  const next: ProjectSettings = { ...readProjectSettings(root), ...update };
  // -> SPEC.md -- §6.1: a project that changes none keeps the file it always had
  const { skills, sleep, ...modes } = next;
  const stored = { ...modes, ...(skills.length === 0 ? {} : { skills }), ...(sleep ? {} : { sleep }) };
  const directory = join(root, ".brain");
  const path = join(directory, "settings.json");
  mkdirSync(directory, { recursive: true });
  const temp = join(directory, `.settings-${randomUUID()}.tmp`);
  try {
    writeFileSync(temp, `${JSON.stringify({ version: 1, ...stored }, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    renameSync(temp, path);
  } finally { rmSync(temp, { force: true }); }
  return next;
}

// -> ADR-0009 -- §3: the walls hold for the place the links lead to as well
/** Throws when the path, or what it leads to, is in `.brain`, or outside in `strict` scope, or a link leads nowhere. */
export function assertFileScope(root: string, path: string, scope: PathScope): void {
  const named = resolve(root, path);
  const rootReal = realpathSync(root);
  const fromRoot = relative(resolve(root), named);
  const absolute = fromRoot === "" || (!fromRoot.startsWith(`..${sep}`) && fromRoot !== ".." && !isAbsolute(fromRoot))
    ? resolve(rootReal, fromRoot) : named;
  refuseBrainPath(resolve(sep), absolute);
  if (scope === "strict") lexicalProjectPath(rootReal, absolute);
  // -> ADR-0009 -- §3: a file still to be made is judged by its nearest parent that exists
  let ancestor = absolute;
  while (true) {
    try {
      const actual = resolve(realpathSync(ancestor), relative(ancestor, absolute));
      refuseBrainPath(resolve(sep), actual);
      if (scope === "strict") lexicalProjectPath(rootReal, actual);
      return;
    } catch (error) {
      if (error instanceof BrainWallError || error instanceof WorkspaceError) throw error;
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
      try {
        if (lstatSync(ancestor).isSymbolicLink()) throw new WorkspaceError(`Cannot use an unresolved symlink: ${ancestor}`);
      } catch (statError) {
        if (statError instanceof WorkspaceError) throw statError;
        const statCode = (statError as NodeJS.ErrnoException).code;
        if (statCode !== "ENOENT" && statCode !== "ENOTDIR") throw statError;
      }
      const parent = dirname(ancestor);
      if (parent === ancestor) throw error;
      ancestor = parent;
    }
  }
}

// -> SPEC.md -- §6: a pin may follow a link out of the project
/** The path of the pinned entry itself. Throws when it is outside the project, or leads to `.brain` or nowhere. */
export function resolvePinnedFile(root: string, path: string): string {
  const resolved = lexicalProjectPath(root, path);
  assertFileScope(root, resolved, "relaxed");
  return resolved;
}

// -> ADR-0009 -- §3: the contents decide, not the extension
/** The file starts with the signature of a PNG, JPEG, GIF, WebP or BMP image. */
export function isImageFile(path: string): boolean {
  const fd = openSync(path, "r");
  try {
    const bytes = Buffer.alloc(16);
    const length = readSync(fd, bytes, 0, bytes.length, 0);
    const head = bytes.subarray(0, length);
    return head.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) ||
      (length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) ||
      (length >= 6 && (head.toString("ascii", 0, 6) === "GIF87a" || head.toString("ascii", 0, 6) === "GIF89a")) ||
      (length >= 12 && head.toString("ascii", 0, 4) === "RIFF" && head.toString("ascii", 8, 12) === "WEBP") ||
      (length >= 2 && head.toString("ascii", 0, 2) === "BM");
  } finally { closeSync(fd); }
}

/** Throws when the file cannot be pinned now: outside the walls, not a regular file, not readable, an image. */
export function assertPinnableFile(root: string, path: string): void {
  const resolved = resolvePinnedFile(root, path);
  try {
    if (!statSync(resolved).isFile()) throw new WorkspaceError(`Cannot pin ${path}: it is not a regular file.`);
    // -> ADR-0009 -- §3: readable now, and checked again when a head is built
    accessSync(resolved, constants.R_OK);
    if (isImageFile(resolved)) throw new WorkspaceError(`Cannot pin ${path}: image pins are not supported yet.`);
  } catch (error) {
    if (error instanceof WorkspaceError) throw error;
    throw new WorkspaceError(`Cannot pin ${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const UNICODE_SPACES = /[\u00A0\u2000-\u200A\u202F\u205F\u3000]/g;

/** The path as pi's environment places it: `~` and `file://` are resolved, other characters are kept. */
function placePath(root: string, path: string): string {
  if (path === "~") return homedir();
  if (path.startsWith("~/")) return join(homedir(), path.slice(2));
  if (path.startsWith("file://")) {
    try { return fileURLToPath(path); } catch { /* Pi treats malformed URLs as paths. */ }
  }
  return resolve(root, path);
}

// -> ADR-0009 -- §3: the same spellings as pi's `read` and `edit`, in the same order
/** The path as written and its macOS variants, then the same with plain spaces. */
function pathSpellings(path: string): Set<string> {
  let given = path;
  if (path.startsWith("file://")) {
    try { given = fileURLToPath(path); } catch { /* Pi treats malformed URLs as paths. */ }
  }
  const variants = (text: string): string[] => [text, text.replace(/ (AM|PM)\./gi, "\u202F$1."), text.normalize("NFD"),
    text.replace(/'/g, "\u2019"), text.normalize("NFD").replace(/'/g, "\u2019")];
  return new Set([...variants(given), ...variants(given.replace(UNICODE_SPACES, " "))]);
}

/** The first spelling of a path that exists. Each is checked by assertFileScope before it is looked for. */
function existingSpelling(root: string, path: string, scope: PathScope): string | undefined {
  for (const spelling of pathSpellings(path)) {
    const candidate = placePath(root, spelling);
    assertFileScope(root, candidate, scope);
    if (existsSync(candidate)) return candidate;
  }
  return undefined;
}

// -> ADR-0009 -- §3: found by the rule of pi's own tools
/** The file a `read` or `edit` names: the first spelling that exists, or else the path as written. */
export function resolveToolFile(root: string, path: string, scope: PathScope): string {
  return existingSpelling(root, path, scope) ?? placePath(root, path);
}

// -> ADR-0009 -- §3: a read saved before pi-durable 1.11 may carry a leading `@`
/** The file a saved read names: as resolveToolFile finds it, or else without a leading `@`. */
export function resolveReadReference(root: string, path: string, scope: PathScope): string {
  return existingSpelling(root, path, scope)
    ?? (path.startsWith("@") ? existingSpelling(root, path.slice(1), scope) : undefined)
    ?? placePath(root, path);
}
