import { type Dirent, lstatSync, mkdirSync, readdirSync, type Stats, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { FileError, err, ok, type Result } from "@earendil-works/pi-durable/env";
import type { Context } from "@earendil-works/chord/context";
import { walk } from "./scratch.js";

export interface SpillEnvOptions {
  cwd: string;
  scratchDir?: string;
  generation: string;
}

function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

function toFileError(error: unknown, path?: string): FileError {
  const code = errnoCode(error);
  const message = error instanceof Error ? error.message : String(error);
  const cause = error instanceof Error ? error : undefined;
  switch (code) {
    case "ENOENT": return new FileError("not_found", message, path, cause);
    case "EACCES":
    case "EPERM": return new FileError("permission_denied", message, path, cause);
    case "ENOTDIR": return new FileError("not_directory", message, path, cause);
    case "EISDIR": return new FileError("is_directory", message, path, cause);
    default: return new FileError("unknown", message, path, cause);
  }
}

export class SpillExecutionEnv extends NodeExecutionEnv {
  private readonly spillScratchDir: string | undefined;
  private readonly spillGeneration: string;

  constructor(options: SpillEnvOptions) {
    super({ cwd: options.cwd });
    this.spillScratchDir = options.scratchDir;
    this.spillGeneration = options.generation;
  }

  override async createTempFile(
    options: { prefix?: string; suffix?: string } | undefined,
    context: Context,
  ): Promise<Result<string, FileError>> {
    if (context.abortSignal?.aborted === true) {
      return err(new FileError("aborted", "Spill file creation was aborted."));
    }
    const scratchDir = this.spillScratchDir;
    if (scratchDir === undefined) {
      return err(new FileError("not_supported", "Scratch is off; spill files have no home."));
    }
    const spillsDir = join(scratchDir, "spills");
    const generationDir = join(spillsDir, this.spillGeneration);
    const levels = [scratchDir, spillsDir, generationDir];
    for (const level of levels) {
      let stat: Stats;
      try { stat = lstatSync(level); }
      catch (error) {
        if (errnoCode(error) !== "ENOENT") return err(toFileError(error, level));
        try { mkdirSync(level, { mode: 0o700 }); }
        catch (mkdirError) {
          if (errnoCode(mkdirError) !== "EEXIST") return err(toFileError(mkdirError, level));
        }
        try { stat = lstatSync(level); }
        catch (error) { return err(toFileError(error, level)); }
      }
      if (!stat.isDirectory()) {
        return err(new FileError("not_directory", `Spill path level is not a real directory: ${level}`, level));
      }
    }
    const filePath = join(generationDir, `${options?.prefix ?? ""}${randomUUID()}${options?.suffix ?? ""}`);
    try {
      writeFileSync(filePath, "", { flag: "wx", mode: 0o600 });
      return ok(filePath);
    }
    catch (error) {
      return err(toFileError(error, filePath));
    }
  }
}

export async function removeStaleSpillFolders(spillsDir: string, keepGeneration: string): Promise<void> {
  let entries: Dirent[];
  try { entries = readdirSync(spillsDir, { withFileTypes: true }); }
  catch { return; }
  for (const entry of entries) {
    if (entry.name === keepGeneration) continue;
    try { await walk(join(spillsDir, entry.name)); }
    catch { }
  }
}