/**
 * The one deletion mechanism for scratch folders (plan 5.1). Two callers:
 * the wipe (points at `.scratch/carto/`) and gate A's generation removal
 * (points at `.scratch/carto/spills/<G>/`). Nothing else deletes from
 * scratch; there is no second mechanism.
 *
 * The walk never follows a symlink: every entry is `lstat`ed, directories
 * are pushed onto an explicit stack (no recursion), and everything else —
 * including a symlink to a directory outside scratch — is unlinked as the
 * link itself, leaving its target untouched. A missing root is success.
 * Entries that cannot be removed are recorded in the result and left in
 * place; the walk continues.
 */
import { lstatSync, openSync, closeSync, fsyncSync, readdirSync, unlinkSync, rmdirSync } from "node:fs";
import { join } from "node:path";

export interface WalkResult {
  /** Paths successfully removed, including the root when it was a directory. */
  removed: string[];
  /** Paths that could not be removed, each with the reason it was left. */
  left: { path: string; reason: string }[];
}

export interface WalkOptions {
  /** Top-level names inside the root that are not touched; their contents survive. */
  skip?: readonly string[];
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Remove `path` and everything below it. The root itself is removed too:
 * callers point `walk` at the folder that is theirs (`.scratch/carto/`,
 * `spills/<G>/`); `.scratch/` itself stays because no caller points at it.
 * A missing root is success with an empty result.
 */
export async function walk(path: string, options: WalkOptions = {}): Promise<WalkResult> {
  const removed: string[] = [];
  const left: { path: string; reason: string }[] = [];
  const skip = new Set(options.skip ?? []);
  let stat;
  try { stat = lstatSync(path); }
  catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { removed, left };
    throw error;
  }
  if (!stat.isDirectory()) {
    // A file, symlink, socket or anything else at the root: unlink it as
    // itself, never followed.
    try { unlinkSync(path); removed.push(path); }
    catch (error) { left.push({ path, reason: reasonOf(error) }); }
    return { removed, left };
  }
  // Explicit stack, no recursion. A { rmdir } marker turns the walk
  // post-order: a directory is removed only after everything below it is
  // gone. A symlinked directory is never pushed because lstat says it is
  // not a directory.
  const stack: ({ rmdir: string } | string)[] = [path];
  while (stack.length > 0) {
    const item = stack.pop() as { rmdir: string } | string;
    if (typeof item !== "string") {
      try { rmdirSync(item.rmdir); removed.push(item.rmdir); }
      catch (error) {
        // Gone already: success. Otherwise left, and the reason stands for
        // the parent's own rmdir to report too.
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          left.push({ path: item.rmdir, reason: reasonOf(error) });
        }
      }
      continue;
    }
    let entries;
    try { entries = readdirSync(item, { withFileTypes: true }); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") {
        // Gone mid-walk: success, nothing left to remove inside it.
        continue;
      }
      left.push({ path: item, reason: reasonOf(error) });
      continue;
    }
    const directories: string[] = [];
    for (const entry of entries) {
      const entryPath = join(item, entry.name);
      if (item === path && skip.has(entry.name)) continue;
      if (entry.isDirectory() && !entry.isSymbolicLink()) {
        directories.push(entryPath);
        continue;
      }
      try { unlinkSync(entryPath); removed.push(entryPath); }
      catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
        left.push({ path: entryPath, reason: reasonOf(error) });
      }
    }
    // The marker sits below the children on the stack, so it is popped last:
    // this directory, the root included, is removed after its contents.
    stack.push({ rmdir: item });
    for (const directory of directories) stack.push(directory);
  }
  return { removed, left };
}

/** Flush a directory's removal to disk. Gate A's A.4 calls it before its clearing commit. */
export function fsyncDir(path: string): void {
  const handle = openSync(path, "r");
  try { fsyncSync(handle); }
  finally { closeSync(handle); }
}