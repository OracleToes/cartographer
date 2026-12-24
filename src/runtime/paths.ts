/**
 * Where things live (§2). The Brain is the only durable storage,
 * and it lives under `.brain/` inside the project. The agent holds no path
 * into it — the runtime computes these, and no tool takes a `.brain` path.
 *
 * Carto keeps exactly one global file outside the project:
 * `~/.carto/config.json`. `CARTO_HOME` overrides the directory (tests,
 * scripts, side-by-side installs); nothing else is configurable globally.
 */
import { appendFileSync, type Dir, lstatSync, mkdirSync, opendirSync, readFileSync, type Stats, writeFileSync } from "node:fs";
import { lstat, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { walk } from "./scratch.js";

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

export interface ScratchDecision {
  on: boolean;
  scratchDir?: string;
  reason?: string;
}

const SCRATCH_IGNORE_RULE = "*\n";

export function prepareScratch(root: string): ScratchDecision {
  const scratchRoot = resolve(root, ".scratch");
  const scratchDir = join(scratchRoot, "carto");
  const off = (reason: string): ScratchDecision => ({ on: false, reason });
  try {
    let stat: Stats;
    try { stat = lstatSync(scratchRoot); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      mkdirSync(scratchRoot);
    }
    stat = lstatSync(scratchRoot);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      return off(`.scratch must be a real directory, not a symlink or file (found at ${scratchRoot}).`);
    }
    try { mkdirSync(scratchDir); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    stat = lstatSync(scratchDir);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      return off(`.scratch/carto must be a real directory, not a symlink or file (found at ${scratchDir}).`);
    }
    try {
      writeFileSync(join(scratchDir, ".gitignore"), SCRATCH_IGNORE_RULE, { encoding: "utf8", flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    return { on: true, scratchDir };
  } catch (error) {
    return off(error instanceof Error ? error.message : String(error));
  }
}

export function ensureScratchForCommand(scratchDir: string): string | null {
  const scratchRoot = dirname(scratchDir);
  try {
    for (const directory of [scratchRoot, scratchDir]) {
      let stat: Stats;
      try { stat = lstatSync(directory); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT" || directory !== scratchDir) throw error;
        mkdirSync(directory);
        stat = lstatSync(directory);
      }
      if (!stat.isDirectory() || stat.isSymbolicLink()) return null;
    }
    try {
      writeFileSync(join(scratchDir, ".gitignore"), SCRATCH_IGNORE_RULE, { encoding: "utf8", flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    return scratchDir;
  } catch {
    return null;
  }
}

export async function clearScratch(root: string, scratch: ScratchDecision | undefined): Promise<{ error?: string }> {
  if (scratch?.on !== true || scratch.scratchDir === undefined) {
    return { error: `scratch is off${scratch?.reason === undefined ? "" : `: ${scratch.reason}`}` };
  }
  const errors: string[] = [];
  try {
    const result = await walk(scratch.scratchDir);
    for (const left of result.left) errors.push(`scratch entry could not be removed (${left.path}): ${left.reason}`);
  } catch (error) {
    errors.push(error instanceof Error ? error.message : String(error));
  }
  const fresh = prepareScratch(root);
  if (fresh.on !== true) {
    errors.push(`the scratch folder could not be recreated${fresh.reason === undefined ? "" : `: ${fresh.reason}`}`);
  }
  const error = errors.length > 0 ? errors.join("; ") : undefined;
  return error === undefined ? {} : { error };
}

export function scratchHolds(scratchDir: string): boolean {
  let dir: Dir;
  try { dir = opendirSync(scratchDir); }
  catch { return false; }
  try {
    while (true) {
      const entry = dir.readSync();
      if (entry === null) break;
      if (entry.name !== ".gitignore" && entry.name !== "spills") return true;
    }
    return false;
  } finally { dir.closeSync(); }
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

/** Remove this project's storage, never the project or a symlink target. */
export async function wipeProjectBrain(root: string): Promise<void> {
  const path = resolve(root, ".brain");
  let stat: Stats;
  try { stat = await lstat(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
    throw error;
  }
  if (!stat.isDirectory() || stat.isSymbolicLink()) {
    throw new Error(`Cannot wipe ${path}: .brain must be a real directory, not a symlink or file.`);
  }
  await rm(path, { recursive: true, force: false });
}
