// -> ADR-0011 -- §6: a part of the interface takes its colour from a role, never from a hex of its own
import {
  backgroundAnsi,
  CURSOR_MARKER,
  getTerminalColorMode,
  Markdown,
  parseColor,
  stripTerminalSequences,
  styleText,
  truncateToWidth,
  visibleWidth,
  type MarkdownTheme,
  type TerminalColorMode,
  type TextStyle,
} from "@earendil-works/pi-tui";
import { CODE_START, TEXT_END, TEXT_START, wrapText } from "./selection.js";

const mode = (): TerminalColorMode => getTerminalColorMode();

const style = (hex: string, extra: Omit<TextStyle, "fg"> = {}) => {
  const color = parseColor(hex);
  return (text: string): string => styleText(text, { fg: color, ...extra }, mode());
};

// -> ADR-0011 -- §6: a 256-colour terminal has no dark teal
/** The colour a fill is painted in: the hex, or its grey on a 256-colour terminal. */
const fillColor = (hex: string) => parseColor((mode() === "256color" ? greyFills[hex] : undefined) ?? hex);

const background = (hex: string, extra: Omit<TextStyle, "bg"> = {}) =>
  (text: string): string => styleText(text, { bg: fillColor(hex), ...extra }, mode());

const both = (fgHex: string, bgHex: string, extra: Omit<TextStyle, "fg" | "bg"> = {}) => {
  const fg = parseColor(fgHex);
  return (text: string): string => styleText(text, { fg, bg: fillColor(bgHex), ...extra }, mode());
};

// -> ADR-0011 -- §7: the background is set again after every reset a child leaves
/** A line of a pane: exactly `width` cells, painted black from edge to edge. */
export const canvasLine = (line: string, width: number): string => fillLine(line, width, palette.background);

/** A header band, for the first line of an entry: one quiet step above its body. */
export const raisedLine = (line: string, width: number): string => fillLine(line, width, palette.raised);

// -> ADR-0011 -- §10: one screen, so one answer for every view
/** Whether the terminal has the keys; `Screen` sets it. */
let terminalFocus = true;
export const hasTerminalFocus = (): boolean => terminalFocus;
export const setTerminalFocus = (focused: boolean): void => { terminalFocus = focused; };

/** The selected row: its full tint where the keys are, a quieter one where they are not. */
export const selectedLine = (line: string, width: number, focused = true): string =>
  fillLine(line, width, focused && terminalFocus ? palette.selection : palette.selectionQuiet);

/** A line filled to the width in any one colour. */
export const fillLine = (line: string, width: number, hex: string): string => {
  const bg = backgroundAnsi(fillColor(hex), mode());
  // -> ADR-0011 -- §7: each of these resets clears the background as well
  const padded = padLine(line, width)
    .replaceAll("\u001b[49m", `\u001b[49m${bg}`)
    .replaceAll("\u001b[0m", `\u001b[0m${bg}`)
    .replaceAll("\u001b[m", `\u001b[m${bg}`);
  return `${bg}${padded}\u001b[49m`;
};

export const ruleLine = (width: number): string => tokens.rule("─".repeat(Math.max(0, width)));

export { visibleWidth, truncateToWidth };

// -> ADR-0011 -- §8: one long entry runs over instead of widening every row
/** The width of a list's column: its widest text, at least `least`. A text wider than `most` is left out. */
export function columnWidth(texts: Iterable<string>, least = 0, most = Number.POSITIVE_INFINITY): number {
  let widest = least;
  for (const text of texts) {
    const cells = visibleWidth(text);
    if (cells <= most && cells > widest) widest = cells;
  }
  return widest;
}

/** `text`, coloured or not, filled with spaces to the column's width. */
export const padColumn = (text: string, width: number): string => text + " ".repeat(Math.max(0, width - visibleWidth(text)));

// -> ADR-0011 -- §8: a pinned file named by its path is no handle, so its row runs over
/** The width of a column of handles: at least three cells (`F40`), more as they grow (`C1018`). */
export const handleColumn = (handles: Iterable<string>): number => columnWidth([...handles].filter((handle) => /^[A-Z]\d+$/.test(handle)), 3);
/** The line at exactly `width` cells: cut with `…`, or filled with spaces. */
export function padLine(str: string, width: number): string {
  return truncateToWidth(str, width, "…", true);
}

// -> ADR-0011 -- §6: raw values live in this file and nowhere else; every component names a role
const palette = {
  /** Every pane, margin and overlay: unlit. */
  background: "#000000",
  /** A header band inside a pane: an entry's first line in the transcript and the context. */
  raised: "#010f0a",
  /** A small chip on the page or on a band. */
  chip: "#0a2f44",
  /** The selected row's tint. */
  selection: "#06322e",
  /** The selected row where the keys are not. */
  selectionQuiet: "#032014",
  /** Borders and rules. */
  rule: "#0c4e47",

  /** Body text. */
  text: "#d7dbc7",
  /** Secondary text: labels, hints, counts. */
  textDim: "#7b9dab",
  /** Tertiary: placeholders, key hints, what is history. */
  textFaint: "#617799",

  /** The person. */
  you: "#3395a9",
  /** The agent's deliberate voice, its Chat. Also what is running, on or open. */
  agent: "#83c174",
  /** Reasoning: the agent at work, never addressing the person. */
  reasoning: "#a889c3", // lifted from the plum
  /** Non-chat model text: visible, quieter than either voice. */
  output: "#9bb3bb",
  /** The machinery: calls and their results. */
  tool: "#c2965d",

  // -> ADR-0011 -- §6: both mean "look here"
  /** A pin, and the warning tone. */
  gold: "#e7b63b", // lifted from the amber
  /** Errors, refusals, a failed call. */
  red: "#e46e3d", // lifted from the rust
  /** Focus, keys, and the primary accent. */
  focus: "#50b69c",

  // -> ADR-0011 -- §6: each book has one hue, wherever it appears
  atlas: "#7f9edd", // lifted from the periwinkle
  ledger: "#c8c281",
  chat: "#83c174",
} as const;

/** What the dark fills become on a 256-colour terminal. */
const greyFills: Readonly<Record<string, string>> = {
  [palette.raised]: "#121212",
  [palette.selection]: "#303030",
  [palette.selectionQuiet]: "#1c1c1c",
};

export const tokens = {
  /** Keys, the border and the cursor of what is focused, and the primary accent. */
  accent: style(palette.focus),
  /** The person's own voice, in the transcript and in Chat. */
  person: style(palette.you),
  /** The `carto` prefix and the agent's Chat. Also what is running, on or open. */
  agent: style(palette.agent),
  text: style(palette.text),
  /** Secondary text: labels, hints, counts. */
  muted: style(palette.textDim),
  /** Tertiary text: placeholders, key hints, what is history. */
  faint: style(palette.textFaint),
  /** Look here: what is stale, marked, unread or armed, and a mode or a way of looking that is not the usual one. */
  warn: style(palette.gold),
  /** Danger: an error, what is gone, and an act that deletes or that applies at once. */
  danger: style(palette.red),
  reasoning: style(palette.reasoning),
  output: style(palette.output),
  tool: style(palette.tool),
  pin: style(palette.gold),

  atlas: style(palette.atlas),
  ledger: style(palette.ledger),
  chat: style(palette.chat),

  rule: style(palette.rule),

  selectedBg: background(palette.selection),

  /** Bold text on the small chip colour. */
  handleBadge: both(palette.text, palette.chip, { bold: true }),

  /** For pi-tui's own search in the viewport, as is `searchCurrentMatch`. */
  searchMatch: both(palette.text, "#4b540a"),
  searchCurrentMatch: both(palette.background, palette.gold, { bold: true }),

  bold: (text: string) => styleText(text, { bold: true }, mode()),
  italic: (text: string) => styleText(text, { italic: true }, mode()),
  dim: (text: string) => styleText(text, { dim: true }, mode()),
  underline: (text: string) => styleText(text, { underline: true }, mode()),
  strikethrough: (text: string) => styleText(text, { strikethrough: true }, mode()),
} as const;

// -> ADR-0011 -- §11: pi-tui draws a message in reverse video
/** A transient message, as the text for pi-tui's `flash`: on the chip colour, with a bright first cell. */
export const toast = (message: string): string => `\u001b[27m${tokens.handleBadge(` ${message} `)}`;

/** Shared Markdown theme using Carto's semantic palette. */
export const markdownTheme: MarkdownTheme = {
  heading: (text) => tokens.bold(tokens.accent(text)),
  link: (text) => tokens.underline(tokens.accent(text)),
  linkUrl: (text) => tokens.faint(text),
  code: (text) => tokens.tool(text),
  // -> ADR-0011 -- §12: the two spaces before code, and the bar before a quote, are not text
  codeBlock: (text) => `${CODE_START}${tokens.text(text)}`,
  codeBlockBorder: (text) => tokens.rule(text),
  quote: (text) => tokens.muted(tokens.italic(text)),
  quoteBorder: (text) => `${tokens.rule(text)}${TEXT_START}`,
  hr: (text) => `${TEXT_END}${tokens.rule(text)}`,
  listBullet: (text) => tokens.accent(text),
  bold: (text) => tokens.bold(text),
  italic: (text) => tokens.italic(text),
  strikethrough: (text) => tokens.strikethrough(text),
  underline: (text) => tokens.underline(text),
};

// -> ADR-0011 -- §9: each block is wrapped here, so that its rows are marked for a selection
/** The rows of a Markdown text at this width, without the spaces at their ends. They are kept: change none. */
export function renderMarkdown(text: string, width: number, color: (text: string) => string = tokens.text): readonly string[] {
  if (text.trim().length === 0) return [];
  // -> ADR-0011 -- §9: the ink differs by the colour and by what the terminal can show
  const key = `${width} ${color("x")} ${text}`;
  const kept = drawnMarkdown.get(key) ?? drawMarkdown(text, width, color);
  drawnMarkdown.delete(key);
  drawnMarkdown.set(key, kept);
  const oldest = drawnMarkdown.keys().next().value;
  if (oldest !== undefined && drawnMarkdown.size > MOST_DRAWN) drawnMarkdown.delete(oldest);
  return kept;
}

// -> ADR-0011 -- §9: more messages than a Chat has between two collapses, as a rule
const MOST_DRAWN = 300;
const drawnMarkdown = new Map<string, readonly string[]>();

function drawMarkdown(text: string, width: number, color: (text: string) => string): readonly string[] {
  const md = new Markdown(plainText(text), 0, 0, markdownTheme, { color });
  const inside = md as unknown as { renderToken?: (token: { type: string }, width: number, ...rest: unknown[]) => string[] };
  const draw = inside.renderToken?.bind(md);
  if (draw !== undefined) {
    // -> ADR-0011 -- §9: a list and a quote are made of blocks that were wrapped already
    inside.renderToken = (token, space, ...rest) => {
      const lines = draw(token, space, ...rest);
      return token.type === "list" || token.type === "blockquote" ? lines : lines.flatMap((line) => wrapText(line, space));
    };
  }
  return md.render(Math.max(1, width)).map((line) => line.replace(/[ ]+$/, ""));
}

/** A book's hue by name, so a view can colour a handle without a branch at every call site. */
export const kindTint = {
  atlas: tokens.atlas,
  ledger: tokens.ledger,
  chat: tokens.chat,
} as const;

export const statusLine = (text: string): string => tokens.faint(tokens.italic(text));
export const statusWarnLine = (text: string): string => tokens.warn(tokens.italic(text));

/** Context bar colours distinguish status, not the contents of the context. */
export const barTokens = {
  fill: style(palette.focus),
  /** Occupancy before the server has measured it. */
  estimate: style(palette.textDim),
  prefilled: style(palette.gold),
  pending: style(palette.textFaint),
  track: style(palette.rule),
} as const;

/** The raw hex values. */
export const rawPalette = palette;

/** A Ledger record's status, as a mark and a word. The mark alone tells rows apart in a list. */
export const statusMark = (status: "open" | "answered" | "closed"): { mark: string; word: string } =>
  status === "open"
    ? { mark: tokens.agent("●"), word: tokens.agent("open") }
    : status === "answered"
      ? { mark: tokens.ledger("✓"), word: tokens.ledger("answered") }
      : { mark: tokens.faint("○"), word: tokens.faint("closed") };

/** A time as a person reads it: local, to the minute. */
export function shortTime(at: number): string {
  const date = new Date(at);
  const two = (value: number): string => String(value).padStart(2, "0");
  return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())} ${two(date.getHours())}:${two(date.getMinutes())}`;
}

// -> ADR-0011 -- §8: a file may hold anything
// -> ADR-0011 -- §8: a manual prints a bold `N` as `N`, a backspace and `N`
/** Text without escape sequences, controls or direction overrides. Tabs stay, and line breaks, as `\n`. */
export const plainText = (text: string): string => text.replace(/\r\n?/g, "\n").replace(SEQUENCES, "").replace(/[^\n\u0008]\u0008(?=[^\n\u0008])/gu, "").replace(UNDRAWABLE, "");
/** `plainText` with four spaces for a tab. */
export const drawable = (text: string): string => plainText(text).replaceAll("\t", "    ");
// -> ADR-0011 -- §8: pi-tui's own strip takes the text behind `ESC[?25l` along, up to the next `m`
const SEQUENCES = /\u001b(?:\[[0-?]*[ -/]*[@-~]|[\]P_^X][^\u0007\u001b\n]*(?:\u0007|\u001b\\)|[ -/]*[0-~])/g;
const UNDRAWABLE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g;

// -> ADR-0011 -- §8: the last step before the terminal, for text that no view has cleaned
/** A drawn line with colours, links and pi-tui's cursor mark, and no other sequence or control character. */
export const safeLine = (line: string): string =>
  line.split(OWN_SEQUENCES).map((part, index) => (index % 2 === 1 ? part : stripTerminalSequences(part).replace(/\n/g, "").replace(UNDRAWABLE, ""))).join("");
const OWN_SEQUENCES = new RegExp(String.raw`(\x1b\[[\d;:]*m|\x1b\]8;[^\x00-\x1f\x7f-\x9f]*(?:\x07|\x1b\\)|${CURSOR_MARKER})`);

/** A name on one row, whatever characters it holds. */
export const drawableName = (name: string): string => drawable(name).replaceAll("\n", "⏎");
