// -> ADR-0011 -- §12: the views mark where the text of a row begins and ends
import { sliceByColumn, stripTerminalSequences, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";

const mark = (times: number): string => `\x1b[10${";10".repeat(times - 1)}m`;

/** The row's text begins here: what stands before it is a margin, a bar, a gutter or a caret. */
export const TEXT_START = mark(2);
/** The row's text is over: what follows is a scrollbar, or a rule on a row without text. */
export const TEXT_END = mark(3);
/** The two spaces before this set a line of code off; the ones before those belong to the text. */
export const CODE_START = mark(4);
const CODE_INDENT = 2;
/** Said this often or more, the line goes on in the next row; the spaces the wrap dropped come on top. */
const WRAPPED = 5;
// -> ADR-0011 -- §12: a terminal may limit the values in one sequence
/** Dropped spaces beyond this many are not counted. */
const MOST_SPACES = 12;

/** pi-tui's wrap. A row that the wrap ended has a mark; one that ends where a line of the text ends has none. */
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
  /** The space that belongs to the text, before its first letter. */
  lead: string;
  /** The view said where the text begins. */
  marked: boolean;
  /** The line goes on in the next row, after this many spaces. */
  wrapped?: number;
}

const MARKS = /(\x1b\[10(?:;10)+m)/;

// -> ADR-0011 -- §13: `dropped` is for a word longer than the pane, drawn under an empty row
/** The text of a pane's row, or of a screen's row between the two columns the pane has there. */
export function rowText(line: string, from = 0, to = visibleWidth(line), dropped = 0): RowText {
  let start = from;
  let end = Math.min(to, visibleWidth(line));
  let marked = false;
  let code: string | undefined;
  let wrapped: number | undefined;
  let column = 0;
  for (const part of line.split(MARKS)) {
    if (!MARKS.test(part)) {
      column += visibleWidth(part);
      continue;
    }
    if (column < from || column > to) continue;
    if (part === TEXT_START) {
      start = column;
      marked = true;
      code = undefined;
    } else if (part === CODE_START) {
      code = " ".repeat(Math.max(0, column - start + dropped - CODE_INDENT));
      start = column;
    } else if (part === TEXT_END) end = Math.min(end, column);
    else wrapped = part.split(";").length - WRAPPED;
  }
  const cells = stripTerminalSequences(sliceByColumn(line, start, Math.max(0, end - start), true));
  // -> ADR-0011 -- §13: the cursor's bar stands in the place of a space
  const text = marked || code !== undefined ? cells : cells.replace(/^ *▌/, (bar) => " ".repeat(bar.length));
  const lead = text.slice(0, text.length - text.trimStart().length);
  const first = Math.min(end, start + visibleWidth(lead));
  return { start: first, end: first + visibleWidth(text.trim()), lead: (code ?? " ".repeat(dropped)) + lead, marked, ...(wrapped === undefined ? {} : { wrapped }) };
}

/** A row under a selection, and the columns the selection has in it. */
export interface SelectedRow {
  line: string;
  start: number;
  end: number;
}

/** Whether the line of this row, which has some of its text, goes on. */
const goesOnAfter = (row: RowText): row is RowText & { wrapped: number } => row.wrapped !== undefined && row.end > row.start;

/** What all of these begin with. */
const shared = (leads: readonly string[]): number => {
  const [first = "", ...others] = leads;
  let length = first.length;
  for (const lead of others) while (!lead.startsWith(first.slice(0, length))) length -= 1;
  return length;
};

// -> ADR-0011 -- §13: lines keep their indentation relative to each other
/** The selected rows as text, a wrapped line as one line. `before` is the row above the selection. */
export function selectionText(rows: readonly SelectedRow[], before = ""): string {
  const read: Array<RowText & { said: string; joined: number | undefined; whole: boolean }> = [];
  let above = rowText(before);
  for (const { line, start, end } of rows) {
    const under = above.end <= above.start ? above.wrapped : undefined;
    const text = rowText(line, 0, undefined, under);
    const from = Math.max(start, text.start);
    const said = stripTerminalSequences(sliceByColumn(line, from, Math.max(0, Math.min(end, text.end) - from), true)).trimEnd();
    const goesOn = text.end > text.start ? above.wrapped : undefined;
    if (text.end <= text.start && text.wrapped !== undefined) {
      // -> ADR-0011 -- §13: the empty row above a long word can also stand inside a line
      above = goesOnAfter(above) ? { ...above, wrapped: above.wrapped + text.wrapped } : text;
      continue;
    }
    above = text;
    read.push({ ...text, said, joined: under === undefined ? goesOn : undefined, whole: start <= text.start });
  }
  // -> ADR-0011 -- §13: marked and bare rows are measured apart
  const margin = (marked: boolean): number =>
    shared(read.filter((row) => row.end > row.start && row.joined === undefined && row.marked === marked).map((row) => row.lead));
  const margins = { marked: margin(true), bare: margin(false) };
  return read
    .map((row, index) => {
      if (row.joined !== undefined) return row.said === "" ? "" : `${index === 0 ? "" : " ".repeat(row.joined)}${row.said}`;
      const lead = row.said === "" || !row.whole ? "" : row.lead.slice(row.marked ? margins.marked : margins.bare);
      return `${index === 0 ? "" : "\n"}${lead}${row.said}`;
    })
    .join("");
}
