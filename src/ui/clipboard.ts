/**
 * Every copy path shares this backend, including pi-tui's mouse selection.
 * Native clipboard tools can reach a local display; inside tmux we also load
 * the tmux paste buffer and ask tmux to forward it to the attached terminal.
 * Without tmux, over SSH or where no native tool works, the text goes to the
 * terminal itself as OSC 52, so it lands where the person sits and not on the
 * machine Carto runs on. Neither way is confirmed by the terminal, so the
 * status says what was sent and not that it arrived.
 */
import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";

import { stripTerminalSequences } from "@earendil-works/pi-tui";

import { tokens } from "./tokens.js";

const TOOLS: ReadonlyArray<{ name: string; command: string; args: string[] }> = [
  { name: "wl-copy", command: "wl-copy", args: [] },
  { name: "xclip", command: "xclip", args: ["-selection", "clipboard"] },
  { name: "xsel", command: "xsel", args: ["--clipboard", "--input"] },
  { name: "pbcopy", command: "pbcopy", args: [] },
  { name: "clip.exe", command: "clip.exe", args: [] },
];

export interface ClipboardOutcome {
  /** A successfully invoked native clipboard tool, if any. */
  native?: string;
  /** `forward` means tmux accepted -w, not that the terminal accepted OSC 52. */
  tmux?: "forward" | "buffer";
  /** The text was written to the terminal as OSC 52; no terminal says whether it took it. */
  terminal?: true;
  error?: string;
}

/** Injection keeps the actual program and its stdin testable without a desktop or tmux server. */
export interface ClipboardOptions {
  env?: NodeJS.ProcessEnv;
  run?: (command: string, args: string[], text: string) => void;
  /** Writes to the terminal Carto is drawn on; without it OSC 52 is not used. */
  write?: (data: string) => void;
  /** Where a mouse selection was cut from (`selectionSource`). */
  source?: () => SelectionSource | undefined;
}

const runProgram = (command: string, args: string[], text: string): void => {
  execFileSync(command, args, { input: text, timeout: 2_000, stdio: ["pipe", "ignore", "ignore"] });
};

/** Try tmux and the native clipboard independently; neither implies the other. */
export function writeClipboard(text: string, options: ClipboardOptions = {}): ClipboardOutcome {
  const run = options.run ?? runProgram;
  const env = options.env ?? process.env;
  const outcome: ClipboardOutcome = {};
  if (env.TMUX) {
    // tmux's load-buffer silently ignores an empty stdin, even with -w. Do not
    // claim the old buffer was replaced in that case.
    if (text.length === 0) outcome.error = "tmux cannot store an empty buffer";
    else {
      try {
        run("tmux", ["load-buffer", "-w", "-"], text);
        outcome.tmux = "forward";
      } catch {
        // -w arrived in tmux 3.2. Older versions can still paste the buffer.
        try {
          run("tmux", ["load-buffer", "-"], text);
          outcome.tmux = "buffer";
        } catch {
          outcome.error = "tmux buffer unavailable";
        }
      }
    }
  }
  for (const tool of TOOLS) {
    try {
      run(tool.command, tool.args, text);
      outcome.native = tool.name;
      break;
    } catch { /* Try the next platform tool. */ }
  }
  const remote = Boolean(env.SSH_CONNECTION || env.SSH_TTY);
  if (options.write !== undefined && !env.TMUX && text.length > 0 && (remote || outcome.native === undefined)) {
    options.write(`\x1b]52;c;${Buffer.from(text, "utf8").toString("base64")}\x07`);
    outcome.terminal = true;
  }
  if (outcome.native === undefined && outcome.terminal === undefined && outcome.tmux === undefined && outcome.error === undefined) {
    outcome.error = "no clipboard tool available";
  }
  return outcome;
}

/** Describe only what is known: tmux's terminal clipboard has no acknowledgement. */
export function describeClipboard(result: ClipboardOutcome): string {
  const parts: string[] = [];
  if (result.native !== undefined) parts.push(`system clipboard via ${result.native}`);
  if (result.terminal === true) parts.push("sent to your terminal's clipboard (not verified)");
  if (result.tmux === "forward") parts.push("tmux buffer saved; terminal clipboard forwarding requested (not verified)");
  if (result.tmux === "buffer") parts.push("tmux buffer saved; terminal clipboard not forwarded (tmux -w unavailable)");
  if (result.error !== undefined) parts.push(result.error);
  return parts.join("; ");
}

export interface CopyOutcome {
  where: string;
  fallbackPath: string | undefined;
  fallbackError: string | undefined;
  bytes: number;
  clipboard: ClipboardOutcome;
}

async function saveFallback(text: string, stem: string): Promise<string> {
  const path = join(tmpdir(), `carto-${stem}-${randomUUID().slice(0, 8)}.txt`);
  await writeFile(path, text, { encoding: "utf8", mode: 0o600, flag: "wx" });
  return path;
}

/** Copy even if the temporary fallback cannot be written. */
export async function copyWithFallback(text: string, stem: string, options: ClipboardOptions = {}): Promise<CopyOutcome> {
  const clipboard = writeClipboard(text, options);
  let fallbackPath: string | undefined;
  let fallbackError: string | undefined;
  try { fallbackPath = await saveFallback(text, stem); }
  catch (error) { fallbackError = error instanceof Error ? error.message : String(error); }
  return { where: describeClipboard(clipboard), fallbackPath, fallbackError, bytes: Buffer.byteLength(text, "utf8"), clipboard };
}

export function describeFallback(result: Pick<CopyOutcome, "fallbackPath" | "fallbackError">): string {
  return result.fallbackPath === undefined ? `fallback unavailable (${result.fallbackError ?? "unknown error"})` : `saved to ${result.fallbackPath}`;
}

/** Where a selection was cut from: the column it starts at, and its rows as drawn, colours included. */
export interface SelectionSource {
  column: number;
  rows: readonly string[];
}

/**
 * The rows under pi-tui's mouse selection. pi-tui hands a copier the text only,
 * and keeps where it came from to itself, so this looks inside; when a later
 * version has moved it, there is no source and the text is copied less tidily.
 */
export function selectionSource(tui: unknown): SelectionSource | undefined {
  type Point = { row: number; col: number };
  const inside = tui as { getSelectionBounds?: () => { start: Point; end: Point } | undefined; getSelectionSourceLine?: (point: Point) => string };
  try {
    const bounds = inside.getSelectionBounds?.();
    if (bounds === undefined || inside.getSelectionSourceLine === undefined) return undefined;
    const rows: string[] = [];
    for (let row = bounds.start.row; row <= bounds.end.row; row += 1) rows.push(inside.getSelectionSourceLine({ ...bounds.start, row }));
    return { column: bounds.start.col, rows };
  } catch {
    return undefined;
  }
}

/** The bar beside a block, after the cursor's own bar when the block is selected. */
const BARS = /^ *▌ ?(?: *▌ ?)?/;

/** The cells before a drawn row's text that are bar or gutter; 0 when it has neither. */
function marked(row: string): number {
  const text = stripTerminalSequences(row);
  const bars = BARS.exec(text)?.[0].length ?? 0;
  // A gutter wears the rule's colour. A `│` that is part of the text (what `tree` prints) does not.
  const ink = tokens.rule("│").split("│")[0] ?? "";
  const at = row.indexOf("│");
  const gutter = /^ *│ ?/.exec(text.slice(bars))?.[0].length ?? 0;
  return gutter > 0 && at >= 0 && row.slice(0, at).endsWith(ink) ? bars + gutter : bars;
}

/**
 * What a mouse selection copies: the text without the margin, the bar and the
 * gutter the view draws beside it. Lines keep their indentation relative to
 * each other, so selected code is still code: the first line is measured as it
 * is drawn, also when the selection starts after its indentation.
 */
export function selectionText(raw: string, source?: SelectionSource): string {
  const lines = raw.split("\n");
  if (source === undefined || source.rows.length !== lines.length) {
    return lines.map((line, index) => (index === 0 && !BARS.test(line) ? line.trimStart() : line.replace(BARS, ""))).join("\n");
  }
  const rows = source.rows.map((row) => {
    const text = stripTerminalSequences(row).trimEnd();
    const cells = marked(row);
    const rest = text.slice(cells);
    return { cells, blank: rest.trim() === "", indent: rest.length - rest.trimStart().length };
  });
  // A card's header has no gutter and its body has one: each kind has a margin of its own.
  const common = (barred: boolean): number =>
    Math.min(...rows.filter((row) => !row.blank && row.cells > 0 === barred).map((row) => row.indent), Number.MAX_SAFE_INTEGER);
  const margins = { barred: common(true), bare: common(false) };
  return lines
    .map((line, index) => {
      const row = rows[index]!;
      const margin = row.cells + (row.cells > 0 ? margins.barred : margins.bare);
      return line.slice(Math.max(0, margin - (index === 0 ? source.column : 0)));
    })
    .join("\n");
}

/** pi-tui uses true for a confirmed native copy; a message can describe a tmux-only result honestly. */
export function createSelectionCopier(options: ClipboardOptions = {}): (text: string) => Promise<true | string> {
  return async (selected: string) => {
    const text = selectionText(selected, options.source?.());
    if (text.trim() === "") return "nothing but space selected";
    const clipboard = writeClipboard(text, options);
    if (clipboard.native !== undefined && clipboard.terminal === undefined) return true;
    try {
      const path = await saveFallback(text, "selection");
      // The name comes before the folder: on a narrow terminal the end is cut.
      const sent = clipboard.terminal === true || clipboard.tmux === "forward";
      return `${sent ? "copy sent, not verified" : describeClipboard(clipboard)} · ${basename(path)} in ${dirname(path)}`;
    } catch (error) {
      return `${describeClipboard(clipboard)}; fallback unavailable (${error instanceof Error ? error.message : String(error)})`;
    }
  };
}
