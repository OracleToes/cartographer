// -> ADR-0010 -- §6: the external editor; §5 has `ctrl+c`
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { TUI } from "@earendil-works/pi-tui";

import { isThere } from "../runtime/project-files.js";

// -> ADR-0010 -- §6: pi-tui can hold a stranded render request, so the redraw is forced
/** Take the terminal back after the editor, and draw everything again. */
export function resumeAfterEditor(tui: Pick<TUI, "start" | "requestRender">): void {
  tui.start();
  tui.requestRender(true);
}

/** How long a lone `^c` on an empty line stays armed. */
export const CTRL_C_ARM_WINDOW_MS = 3_000;

// -> ADR-0010 -- §6: quotes are respected, and no shell is involved
/** A command and its arguments; empty when the variable is unset or blank. */
const splitCommand = (value: string | undefined): string[] => {
  if (value === undefined) return [];
  const parts: string[] = [];
  let current = "";
  let quote: '"' | "'" | undefined;
  let started = false;
  for (const character of value) {
    if (quote !== undefined) {
      if (character === quote) quote = undefined;
      else current += character;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      started = true;
      continue;
    }
    if (/\s/.test(character)) {
      if (started || current !== "") {
        parts.push(current);
        current = "";
        started = false;
      }
      continue;
    }
    current += character;
  }
  if (started || current !== "") parts.push(current);
  return parts;
};

// -> ADR-0010 -- §6: no silent fallback the person did not ask for
/** `$VISUAL`, else `$EDITOR`, else `vi`; undefined when the first of the two that is set is blank. */
export function editorCommand(env: NodeJS.ProcessEnv = process.env): { command: string; args: string[] } | undefined {
  for (const name of ["VISUAL", "EDITOR"] as const) {
    const value = env[name];
    if (value === undefined) continue;
    const parts = splitCommand(value);
    if (parts.length === 0) return undefined;
    const [command, ...args] = parts;
    return command === undefined ? undefined : { command, args };
  }
  return { command: "vi", args: [] };
}

export type EditorOutcome =
  | { ok: true; text: string; command: string }
  | { ok: false; error: string; command?: string };

// -> ADR-0010 -- §6: the caller has stopped the TUI, because the editor owns the terminal
/** Edit `text`; an exit code other than 0 is an error only when nothing was written. */
export async function composeInEditor(
  text: string,
  options: { env?: NodeJS.ProcessEnv; signal?: AbortSignal } = {},
): Promise<EditorOutcome> {
  const editor = editorCommand(options.env);
  if (editor === undefined) {
    return { ok: false, error: "no editor set — $VISUAL and $EDITOR are empty, and no fallback was asked for" };
  }
  const directory = await mkdtemp(join(tmpdir(), "carto-edit-"));
  const file = join(directory, "message.md");
  try {
    await writeFile(file, text, "utf8");
    const status = await new Promise<number>((resolve, reject) => {
      const child = spawn(editor.command, [...editor.args, file], { stdio: "inherit" });
      child.once("error", reject);
      child.once("close", (code, receivedSignal) => resolve(code ?? (receivedSignal === null ? 1 : 0)));
      options.signal?.addEventListener("abort", () => child.kill(), { once: true });
    });
    const written = await readFile(file, "utf8");
    if (status !== 0 && written === text) {
      return { ok: false, error: `${editor.command} exited ${status} and nothing was written`, command: editor.command };
    }
    return { ok: true, text: written, command: editor.command };
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : String(error),
      command: editor.command,
    };
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

/** Open the file itself: the editor writes the source. Refuses a name that is not there. */
export async function editSourceFile(file: string, env: NodeJS.ProcessEnv = process.env): Promise<{ ok: true } | { ok: false; error: string }> {
  const editor = editorCommand(env);
  if (editor === undefined) return { ok: false, error: "no editor is configured" };
  // -> ADR-0010 -- §6: an editor makes a new file of a name that is not there
  if (!(await isThere(file))) return { ok: false, error: file.includes("\ufffd") ? `the name of ${basename(file)} is not valid UTF-8, so it cannot be opened here` : `there is no file ${file}` };
  try {
    const status = await new Promise<number>((resolve, reject) => {
      const child = spawn(editor.command, [...editor.args, file], { stdio: "inherit" });
      child.once("error", reject);
      child.once("close", (code) => resolve(code ?? 1));
    });
    return status === 0 ? { ok: true } : { ok: false, error: `${editor.command} exited ${status}; the source may have been changed` };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

export type CtrlCOutcome =
  /** Text was on the line: it was cleared, nothing else happened. */
  | { action: "cleared" }
  /** The line was empty: leaving is armed, and a second press within the window leaves. */
  | { action: "armed"; windowMs: number }
  /** The line was empty and this is the second press inside the window: leave. */
  | { action: "quit" };

// -> ADR-0010 -- §5: a press that clears text arms nothing and disarms nothing
/** What one `^c` means; `armedAt` is the last press on an empty line, and the caller keeps the one returned. */
export function ctrlC(input: { typed: string; armedAt: number | undefined; now: number }): { outcome: CtrlCOutcome; armedAt: number | undefined } {
  if (input.typed.trim() !== "") {
    return { outcome: { action: "cleared" }, armedAt: input.armedAt };
  }
  if (input.armedAt !== undefined && input.now - input.armedAt <= CTRL_C_ARM_WINDOW_MS) {
    return { outcome: { action: "quit" }, armedAt: undefined };
  }
  return { outcome: { action: "armed", windowMs: CTRL_C_ARM_WINDOW_MS }, armedAt: input.now };
}
