// -> ADR-0009 -- §1: what Carto keeps, and where
import { appendFileSync, type Dir, lstatSync, mkdirSync, opendirSync, readFileSync, type Stats, writeFileSync } from "node:fs";
import { lstat, rm } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { walk } from "./scratch.js";

export function resolveProjectRoot(path?: string): string {
  return resolve(path ?? process.cwd());
}

// -> SPEC.md -- §2: what is made, and what is refused
/** The project's `.brain`, made when missing, with a `.gitignore` that ignores all of it. */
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
    // -> ADR-0009 -- §1: `wx` does not overwrite a file, and does not follow a link
    writeFileSync(ignore, rule, { encoding: "utf8", flag: "wx" });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const existing = lstatSync(ignore);
    if (!existing.isFile() || existing.isSymbolicLink()) {
      throw new Error(`Cannot initialize ${ignore}: it must be a regular file, not a symlink or directory.`);
    }
    // -> ADR-0009 -- §1: the last rule in force must be `*`, and opening again adds nothing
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

// -> ADR-0001 -- §2: never throws, and never follows a link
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

// -> ADR-0001 -- §4: only a missing `carto/` is made again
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

// -> ADR-0001 -- §7: emptied through the one deletion mechanism, then made again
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

// -> ADR-0001 -- §6: one directory read that stops at the first entry that is not Carto's own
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

// -> ADR-0009 -- §1: the wipe waits until every session store is closed
/** What `runTui` returns when the person asked for a wipe. It is no exit code of Carto. */
export const WIPE_REQUESTED = 42;

// -> SPEC.md -- §6: a `.brain` that is a link or a file is refused
/** Remove the project's `.brain` and nothing else. A missing one is no error. */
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
