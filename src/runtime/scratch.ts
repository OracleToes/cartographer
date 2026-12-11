import { lstatSync, openSync, closeSync, fsyncSync, readdirSync, unlinkSync, rmdirSync } from "node:fs";
import { join } from "node:path";

export interface WalkResult {
  removed: string[];
  left: { path: string; reason: string }[];
}

export interface WalkOptions {
  skip?: readonly string[];
}

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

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
    try { unlinkSync(path); removed.push(path); }
    catch (error) { left.push({ path, reason: reasonOf(error) }); }
    return { removed, left };
  }
  const stack: ({ rmdir: string } | string)[] = [path];
  while (stack.length > 0) {
    const item = stack.pop() as { rmdir: string } | string;
    if (typeof item !== "string") {
      try { rmdirSync(item.rmdir); removed.push(item.rmdir); }
      catch (error) {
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
    stack.push({ rmdir: item });
    for (const directory of directories) stack.push(directory);
  }
  return { removed, left };
}

export function fsyncDir(path: string): void {
  const handle = openSync(path, "r");
  try { fsyncSync(handle); }
  finally { closeSync(handle); }
}