/**
 * The workspace's colours (§8).
 *
 * Posting's model, adopted wholesale: a theme is a named set of role colours —
 * background, surface, panel, text, and a handful of semantic accents — and the
 * parts of the UI take their colour from a role, never from a hex of their own.
 * Every hue below exists because something in the product is that kind of
 * thing: a person, the agent's voice, its reasoning, a tool, a pin, each book
 * of the Brain, and the three quantities in the context bar.
 *
 * Nothing here is decoration. The page is true black, so on an OLED screen an
 * empty cell is an unlit one, and regions are told apart by thin borders rather
 * than by fills. The only fills are a header band and the selected row.
 *
 * The colours come from the person's own drawing, `RGBerries`: cream text,
 * blue-grey labels, and the deep teal of its outline as every border. Four of
 * its colours are too dark to read as text on black, so the palette keeps their
 * hue and raises their lightness; those say `lifted` below.
 *
 * Colours are hex, converted once at first use (after the terminal is up).
 */
import {
  backgroundAnsi,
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

/**
 * The colour a fill is painted in. A 256-colour terminal has no dark teal: the
 * nearest one to the selected row is a full green that its text cannot be read
 * on, and the nearest to a header band is black. There these fills are greys.
 */
const fillColor = (hex: string) => parseColor((mode() === "256color" ? greyFills[hex] : undefined) ?? hex);

const background = (hex: string, extra: Omit<TextStyle, "bg"> = {}) =>
  (text: string): string => styleText(text, { bg: fillColor(hex), ...extra }, mode());

/** Foreground and background in one pass; the badge and the selected row both need it. */
const both = (fgHex: string, bgHex: string, extra: Omit<TextStyle, "fg" | "bg"> = {}) => {
  const fg = parseColor(fgHex);
  return (text: string): string => styleText(text, { fg, bg: fillColor(bgHex), ...extra }, mode());
};

/**
 * A line of a pane: padded to the pane's width and painted black, edge to edge.
 * A child's own colour resets its background when it ends, so the background is
 * re-armed after every reset it leaves behind — otherwise a coloured fragment
 * would punch a hole in the page and the terminal's own background would show
 * through the middle of a row.
 */
export const canvasLine = (line: string, width: number): string => fillLine(line, width, palette.background);

/** A header band: an entry's first line, one quiet step above its body. */
export const raisedLine = (line: string, width: number): string => fillLine(line, width, palette.raised);

/** Whether the terminal has the keys (`screen.ts`). One screen, one answer, like the colour mode. */
let terminalFocus = true;
export const hasTerminalFocus = (): boolean => terminalFocus;
export const setTerminalFocus = (focused: boolean): void => { terminalFocus = focused; };

/** The selected row: its full tint where the keys are, a quieter one where they are not. */
export const selectedLine = (line: string, width: number, focused = true): string =>
  fillLine(line, width, focused && terminalFocus ? palette.selection : palette.selectionQuiet);

/** A line filled to the width in any one colour. */
export const fillLine = (line: string, width: number, hex: string): string => {
  const bg = backgroundAnsi(fillColor(hex), mode());
  // `ESC[0m` clears the background as well: the editor's cursor ends with one,
  // and without re-arming the rest of its row would fall back to the terminal's colour.
  const padded = padLine(line, width)
    .replaceAll("\u001b[49m", `\u001b[49m${bg}`)
    .replaceAll("\u001b[0m", `\u001b[0m${bg}`)
    .replaceAll("\u001b[m", `\u001b[m${bg}`);
  return `${bg}${padded}\u001b[49m`;
};

/** A horizontal rule in the seam colour: a hairline, never a box. */
export const ruleLine = (width: number): string => tokens.rule("─".repeat(Math.max(0, width)));

export { visibleWidth, truncateToWidth };

/**
 * The width of a list's column: its widest text, at least `least`. A text wider
 * than `most` is left out, so one long entry runs over instead of widening every row.
 */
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

/** Handles start at three cells (`F40`) and grow with the project (`C1018`). A pinned file named by its path is no handle: its row runs over. */
export const handleColumn = (handles: Iterable<string>): number => columnWidth([...handles].filter((handle) => /^[A-Z]\d+$/.test(handle)), 3);
/**
 * Fit a line to the width: truncate with ellipsis when wider than `width`,
 * pad with spaces when narrower, and leave exact-width lines untouched.
 * Delegates to pi-tui's `truncateToWidth(..., pad = true)`.
 */
export function padLine(str: string, width: number): string {
  return truncateToWidth(str, width, "…", true);
}

/**
 * The palette. Raw values live here and nowhere else; every component above
 * this file names a role.
 */
const palette = {
  /** Every pane, margin and overlay: unlit. */
  background: "#000000",
  /** A header band inside a pane: an entry's first line in the transcript and the context. */
  raised: "#010f0a",
  /** A small chip on the page or on a band. */
  chip: "#0a2f44",
  /** The selected row's tint. */
  selection: "#06322e",
  /** The selected row in a pane that does not have the keys. */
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
  /** The agent's deliberate voice — Chat, and nothing else. */
  agent: "#83c174",
  /** Reasoning: the agent at work, never addressing the person. */
  reasoning: "#a889c3", // lifted from the plum
  /** Non-chat model text: visible, quieter than either voice. */
  output: "#9bb3bb",
  /** The machinery: calls and their results. */
  tool: "#c2965d",

  /** A pin, and the warning tone: the same gold, because both mean "look here". */
  gold: "#e7b63b", // lifted from the amber
  /** Errors, refusals, a failed call. */
  red: "#e46e3d", // lifted from the rust
  /** Focus, keys, and the primary accent. */
  focus: "#50b69c",

  /** Each book of the Brain has one hue, used wherever that book appears. */
  atlas: "#7f9edd", // lifted from the periwinkle
  ledger: "#c8c281",
  chat: "#83c174",
} as const;

/** What the dark fills become on a 256-colour terminal; see `fillColor`. */
const greyFills: Readonly<Record<string, string>> = {
  [palette.raised]: "#121212",
  [palette.selection]: "#303030",
  [palette.selectionQuiet]: "#1c1c1c",
};

export const tokens = {
  /** Person-facing accent: keys, the `you` prefix, a focused border. */
  accent: style(palette.focus),
  /** The person's own voice, in the transcript and in Chat. */
  person: style(palette.you),
  /** Agent accent: the `carto` prefix and Chat records. */
  agent: style(palette.agent),
  /** Body ink. */
  text: style(palette.text),
  /** Secondary text: hints, rules, book names. */
  muted: style(palette.textDim),
  /** Tertiary ink: seams, the unfocused rail, placeholders. */
  faint: style(palette.textFaint),
  /** Warning: stale marks, an armed action, an over-window figure. */
  warn: style(palette.gold),
  /** Danger: a refusal, a failed call, a destructive key. */
  danger: style(palette.red),
  /** Reasoning: the agent at work, never addressing the person. */
  reasoning: style(palette.reasoning),
  /** Non-chat model text: visible, dimmer and greyer than either voice. */
  output: style(palette.output),
  /** Tool cards: the machinery of the work, its own hue. */
  tool: style(palette.tool),
  /** Pin marker: warm gold. */
  pin: style(palette.gold),

  /** The Brain's books, each with one hue. */
  atlas: style(palette.atlas),
  ledger: style(palette.ledger),
  chat: style(palette.chat),

  /** Borders and rules. */
  rule: style(palette.rule),

  selectedBg: background(palette.selection),

  /** Badges: a tinted chip, never a solid block of colour. */
  handleBadge: both(palette.text, palette.chip, { bold: true }),

  /** Search highlights for TuiAltScreen's built-in viewport search. */
  searchMatch: both(palette.text, "#4b540a"),
  searchCurrentMatch: both(palette.background, palette.gold, { bold: true }),

  bold: (text: string) => styleText(text, { bold: true }, mode()),
  italic: (text: string) => styleText(text, { italic: true }, mode()),
  dim: (text: string) => styleText(text, { dim: true }, mode()),
  underline: (text: string) => styleText(text, { underline: true }, mode()),
  strikethrough: (text: string) => styleText(text, { strikethrough: true }, mode()),
} as const;

/**
 * A transient message, as the text handed to pi-tui's `flash`. pi-tui draws a
 * flash in reverse video; this turns that off after its first cell, which is
 * left as the message's bright edge, and puts the message on the chip colour.
 */
export const toast = (message: string): string => `\u001b[27m${tokens.handleBadge(` ${message} `)}`;

/** Shared Markdown theme using Carto's semantic palette. */
export const markdownTheme: MarkdownTheme = {
  heading: (text) => tokens.bold(tokens.accent(text)),
  link: (text) => tokens.underline(tokens.accent(text)),
  linkUrl: (text) => tokens.faint(text),
  code: (text) => tokens.tool(text),
  // The two spaces before a line of code, and the bar before a quote, are not text.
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

/**
 * Render Markdown prose via pi-tui's `Markdown` component for a given content
 * width, trimming trailing padding spaces so callers can indent and paint the
 * enclosing surface edge to edge.
 *
 * pi-tui wraps a block after drawing it. Here each block is wrapped at once, to
 * the same width, by the wrap that marks its rows for a selection; its own then
 * finds nothing to do. A list and a quote are made of blocks that were wrapped.
 *
 * A Chat is drawn again at every change of its last message, so the rows of
 * the texts drawn last are kept.
 */
export function renderMarkdown(text: string, width: number, color: (text: string) => string = tokens.text): readonly string[] {
  if (text.trim().length === 0) return [];
  // The ink as it comes out: it differs by colour and by what the terminal can show.
  const key = `${width} ${color("x")} ${text}`;
  const kept = drawnMarkdown.get(key) ?? drawMarkdown(text, width, color);
  drawnMarkdown.delete(key);
  drawnMarkdown.set(key, kept);
  const oldest = drawnMarkdown.keys().next().value;
  if (oldest !== undefined && drawnMarkdown.size > MOST_DRAWN) drawnMarkdown.delete(oldest);
  return kept;
}

/** More messages than a Chat has between two collapses, as a rule. */
const MOST_DRAWN = 300;
const drawnMarkdown = new Map<string, readonly string[]>();

function drawMarkdown(text: string, width: number, color: (text: string) => string): readonly string[] {
  const md = new Markdown(text, 0, 0, markdownTheme, { color });
  const inside = md as unknown as { renderToken?: (token: { type: string }, width: number, ...rest: unknown[]) => string[] };
  const draw = inside.renderToken?.bind(md);
  if (draw !== undefined) {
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

/** Raw palette read, for the bar's blended cells and for anything drawing a track. */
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

/** Text from a file, safe to draw: no escape sequence or control character of it reaches the terminal, and none can reorder a line. */
export const drawable = (text: string): string =>
  stripTerminalSequences(text.replace(/\r\n?/g, "\n").replaceAll("\t", "    "))
    .replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u202a-\u202e\u2066-\u2069]/g, "");

/** A name on one row, whatever characters it holds. */
export const drawableName = (name: string): string => drawable(name).replaceAll("\n", "⏎");
