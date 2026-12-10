/**
 * The bash spill writer (plan 5.2, slice 4). A long `bash` command's full
 * output is kept in `.scratch/carto/spills/<G>/`, inside the project and
 * outside the `.brain` wall, so `read` reaches the spill file in both scope
 * modes. This module is the writer and the removal; there is no fallback
 * location (Decided 12): when the spill file cannot be created the command
 * fails with pi's own "Failed to preserve complete shell output".
 *
 * The override never calls `super.createTempFile` — that would leave an
 * empty `tmp-XXXX` directory in the OS temp directory. It `lstat`s every
 * level of the path, creates missing ones non-recursively, and creates each
 * file flat with the `wx` flag and an explicit mode.
 */
import { lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { FileError, err, ok, type Result } from "@earendil-works/pi-durable/env";
import type { Context } from "@earendil-works/chord/context";
import { walk } from "./scratch.js";

export interface SpillEnvOptions {
  cwd: string;
  /** The project's `.scratch/carto/`; undefined means scratch is off. */
  scratchDir?: string;
  /** The live generation; its spill folder survives, every other is removed. */
  generation: string;
}

function errnoCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException).code;
}

/**
 * pi-durable's own `toFileError` is not exported, so this maps the errno
 * codes the spill writer can meet into pi's `FileError` codes (gate A gap
 * G7). Anything unmapped is `unknown`, which pi reports as-is.
 */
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

/**
 * One execution environment per conversation (the harness's env factory),
 * carrying the live generation so every spill lands in its own folder. The
 * factory runs per call and `openLiveSession` reruns at every collapse, so
 * the closure always holds the current generation (gate A gap 9).
 */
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
      // Scratch is off: no spill home exists and none is built (Decided 12).
      // pi kills the command with its own spill error.
      return err(new FileError("not_supported", "Scratch is off; spill files have no home."));
    }
    // Every level must be a real directory. A symlink at any level fails,
    // never followed: the agent can replace a level through bash, and an
    // unchecked writer would create files outside scratch that no removal
    // could ever reach. Missing levels are made non-recursively, then
    // lstat-ed again (a racing mkdir that made a symlink must not pass).
    const spillsDir = join(scratchDir, "spills");
    const generationDir = join(spillsDir, this.spillGeneration);
    const levels = [scratchDir, spillsDir, generationDir];
    for (const level of levels) {
      let stat;
      try { stat = lstatSync(level); }
      catch (error) {
        if (errnoCode(error) !== "ENOENT") return err(toFileError(error, level));
        try { mkdirSync(level, { mode: 0o700 }); }
        catch (mkdirError) {
          // EEXIST is fine: someone else made it, and the lstat below is
          // what decides whether it is the directory this writer needs.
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

/**
 * The spill removal (the plan left this to gate A, which momo put out of
 * scope): every `spills/<X>` folder except the live generation's is walked
 * away, live generation included at restart — the live one survives because
 * its generation reopens. Failures are left in place and never thrown;
 * scratch never blocks a session.
 */
export async function removeStaleSpillFolders(spillsDir: string, keepGeneration: string): Promise<void> {
  let entries;
  try { entries = readdirSync(spillsDir, { withFileTypes: true }); }
  catch { return; } // No spills folder (or unreadable): nothing to remove, nothing to say.
  for (const entry of entries) {
    if (entry.name === keepGeneration) continue;
    try { await walk(join(spillsDir, entry.name)); }
    catch { /* left in place; scratch never blocks */ }
  }
}