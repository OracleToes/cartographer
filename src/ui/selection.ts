/**
 * What a mouse selection takes from a drawn row: the text, and nothing Carto
 * drew around it (§8).
 *
 * The selection is pi-tui's, and it works on the rows as they are drawn. A row
 * does not say where its text begins, or that it ends only because the pane
 * did. So the views say it, with marks in the row that a terminal ignores:
 * "primary font" (SGR 10), said more than once, which no program prints.
 */
import { sliceByColumn, stripTerminalSequences, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

const mark = (times: number): string => `\x1b[10${";10".repeat(times - 1)}m`;

/** The row's text begins here: what stands before it is a margin, a bar, a gutter or a caret. */
export const TEXT_START = mark(2);
/** The row's text is over: what follows is a scrollbar. */
export const TEXT_END = mark(3);
/** The two spaces before this were put there to set a line of code off; the ones before those belong to the text. */
export const CODE_START = mark(4);
const CODE_INDENT = 2;
/** The line goes on in the next row. The count of spaces the wrap dropped comes on top. */
const WRAPPED = 5;
/** A terminal takes at least sixteen values in one sequence. */
const MOST_SPACES = 12;

/**
 * pi-tui's wrap, with each row that the wrap ended marked as such. A row that
 * ends where a line of the text ends has no mark.
 */
export function wrapText(text: string, width: number): string[] {
  const rows = wrapTextWithAnsi(text, width);
  if (rows.length === 1) return rows;
  const plain = stripTerminalSequences(text);
  let at = 0;
  return rows.map((row) => {
    at += stripTerminalSequences(row).length;
    const spaces = /^[^\S\r\n]*/.exec(plain.slice(at, at + 1_000))?.[0].length ?? 0;
    at += spaces;
    const end = /^(?:\r\n|\r|\n|$)/.exec(plain.slice(at, at + 2));
    if (end === null) return `${row}${mark(WRAPPED + Math.min(spaces, MOST_SPACES))}`;
    at += end[0].length;
    return row;
  });
}

/** The text of a drawn row, in cells of that row. */
interface RowText {
  start: number;
  end: number;
  /** The spaces that belong to the text, before its first letter. */
  indent: number;
  /** The view said where the text begins. */
  marked: boolean;
  /** The line goes on in the next row, after this many spaces. */
  wrapped?: number;
}

const MARKS = /(\x1b\[10(?:;10)+m)/;

/** The text of a pane's row. */
export function rowText(line: string): RowText {
  let start = 0;
  let end = visibleWidth(line);
  let marked = false;
  let code: number | undefined;
  let wrap: { at: number; spaces: number } | undefined;
  let column = 0;
  for (const part of line.split(MARKS)) {
    if (!MARKS.test(part)) {
      column += visibleWidth(part);
      continue;
    }
    if (part === TEXT_START) {
      start = column;
      marked = true;
      code = undefined;
    } else if (part === CODE_START) {
      code = Math.max(0, column - start - CODE_INDENT);
      start = column;
    } else if (part === TEXT_END) end = Math.min(end, column);
    else wrap = { at: column, spaces: part.split(";").length - WRAPPED };
  }
  const cells = stripTerminalSequences(sliceByColumn(line, start, Math.max(0, end - start), true));
  // A row that does not say it can still begin with the cursor's bar.
  const before = marked || code !== undefined ? 0 : (/^ *▌ ?/.exec(cells)?.[0].length ?? 0);
  const text = cells.slice(before);
  const indent = text.length - text.trimStart().length;
  const first = Math.min(end, start + before + indent);
  const last = first + visibleWidth(text.trim());
  return { start: first, end: last, indent: indent + (code ?? 0), marked, ...(wrap !== undefined && last > first && wrap.at >= last ? { wrapped: wrap.spaces } : {}) };
}

/** A row under a selection, and the columns the selection has in it. */
export interface SelectedRow {
  line: string;
  start: number;
  end: number;
}

/**
 * The selected rows as text. A line the pane wrapped is one line again. Lines
 * keep their indentation relative to each other, so selected code is still
 * code: the first line is measured as it is drawn, also when the selection
 * starts after its indentation. `before` is the row above the selection.
 */
export function selectionText(rows: readonly SelectedRow[], before = ""): string {
  let goesOn = rowText(before).wrapped;
  const read = rows.map((row) => {
    const text = rowText(row.line);
    const start = Math.max(row.start, text.start);
    const said = stripTerminalSequences(sliceByColumn(row.line, start, Math.max(0, Math.min(row.end, text.end) - start), true)).trimEnd();
    const joined = text.end > text.start ? goesOn : undefined;
    goesOn = text.wrapped;
    return { ...text, said, joined, fromStart: row.start <= text.start };
  });
  // Rows that say where their text begins and rows that do not are measured apart.
  const margin = (marked: boolean): number =>
    Math.min(...read.filter((row) => row.end > row.start && row.joined === undefined && row.marked === marked).map((row) => row.indent), Number.MAX_SAFE_INTEGER);
  const margins = { marked: margin(true), bare: margin(false) };
  return read
    .map((row, index) => {
      if (row.joined !== undefined) return row.said === "" ? "" : `${index === 0 ? "" : " ".repeat(row.joined)}${row.said}`;
      const indent = row.said === "" || !row.fromStart ? 0 : row.indent - (row.marked ? margins.marked : margins.bare);
      return `${index === 0 ? "" : "\n"}${" ".repeat(indent)}${row.said}`;
    })
    .join("");
}
