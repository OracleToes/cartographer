/**
 * The screen, and whether the person is at it (§8).
 *
 * A terminal can say when its window, or its pane in tmux, gets the keys and
 * when it loses them. pi-tui asks for these reports and uses them to end a
 * drag, and tells nobody else. Carto shows them: without the keys the panel
 * that is in use, its selected row and the text cursor are drawn quietly. The
 * colours read that in `tokens.ts`, so a view has nothing to do for it.
 */
import { isKeyRelease, parseKey, renderFakeCursor, TuiAltScreen, type Terminal, type TuiAltScreenOptions } from "@earendil-works/pi-tui";

import { rowText, selectionText, type SelectedRow } from "./selection.js";
import { hasTerminalFocus, setTerminalFocus } from "./tokens.js";

const FOCUS_IN = "\x1b[I";
const FOCUS_OUT = "\x1b[O";

/** What pi-tui puts around the character its cursor is drawn on. */
const [CURSOR_START = "", CURSOR_END = ""] = renderFakeCursor("\n").split("\n");

/** What this input says about the focus; undefined when it says nothing. */
export function focusSaid(data: string): boolean | undefined {
  if (data === FOCUS_OUT) return false;
  // A key can only be pressed where the keys go, so it ends a report that was lost.
  // Letting go of one is no such sign: the key that led away is let go after it.
  // `parseKey` has no name for `é` or `日`; what is no escape sequence was typed.
  if (data === FOCUS_IN || !data.startsWith("\x1b") || (parseKey(data) !== undefined && !isKeyRelease(data))) return true;
  return undefined;
}

interface Point { row: number; col: number; scrollView?: unknown }
interface Selection { start: Point; end: Point }

/** What pi-tui keeps to itself about its mouse selection. */
interface SelectionInside {
  getSelectionBounds?: () => Selection | undefined;
  getSelectionSourceLine?: (point: Point) => string;
  getSelectionColumns?: (line: string, row: number, selection: Selection, from?: number, to?: number) => { start: number; end: number };
  getActiveSelectionText?: () => string | undefined;
}

/**
 * Let the mouse select the text of a pane and not its margins, bars and
 * gutters, and copy a wrapped line as one line (`selection.ts`). pi-tui has no
 * option for it, so its own methods are replaced; when a later version has
 * others, the selection is pi-tui's again. A selection that did not begin in a
 * pane crosses all of them and stays as pi-tui makes it.
 */
function selectTextOnly(tui: unknown): void {
  const inside = tui as SelectionInside;
  const columns = inside.getSelectionColumns?.bind(tui);
  const whole = inside.getActiveSelectionText?.bind(tui);
  const bounds = inside.getSelectionBounds?.bind(tui);
  const source = inside.getSelectionSourceLine?.bind(tui);
  if (columns === undefined || whole === undefined || bounds === undefined || source === undefined) return;
  inside.getSelectionColumns = (line, row, selection, from, to) => {
    const selected = columns(line, row, selection, from, to);
    const own = bounds()?.start;
    if (own?.scrollView === undefined) return selected;
    // To paint it, pi-tui asks in rows and columns of the screen, where the pane's row has a scrollbar over it.
    const across = selection.start.col - own.col;
    const text = rowText(source({ ...own, row: row - selection.start.row + own.row }));
    return { start: Math.max(selected.start, across + text.start), end: Math.min(selected.end, across + text.end) };
  };
  inside.getActiveSelectionText = () => {
    const selection = bounds();
    if (selection?.start.scrollView === undefined) return whole();
    const at = (row: number): string => source({ ...selection.start, row });
    const rows: SelectedRow[] = [];
    for (let row = selection.start.row; row <= selection.end.row; row += 1) {
      const line = at(row);
      rows.push({ line, ...columns(line, row, selection) });
    }
    return selectionText(rows, selection.start.row > 0 ? at(selection.start.row - 1) : "") || undefined;
  };
}

/** An agent can go on for an hour while the editor is open: only the newest messages are shown on the way back. */
const MOST_WAITING = 3;

export class Screen extends TuiAltScreen {
  /** An editor has the terminal: messages wait here, because pi-tui drops the ones it holds at a start. */
  private away: Array<[message: string, durationMs?: number]> | undefined;

  constructor(terminal: Terminal, options: TuiAltScreenOptions) {
    super(terminal, undefined, undefined, options);
    selectTextOnly(this);
    // Heard at the terminal: pi-tui's own listener is the first, and it keeps the reports.
    const start = terminal.start.bind(terminal);
    terminal.start = (onInput, onResize) => {
      start((data) => {
        this.turn(focusSaid(data));
        onInput(data);
      }, onResize);
    };
  }

  /** A terminal that never reports the focus stays lit, and so does one we come back to from an editor. */
  override start(): void {
    setTerminalFocus(true);
    super.start();
    const waited = this.away ?? [];
    this.away = undefined;
    for (const message of waited) super.flash(...message);
  }

  override stop(...options: Parameters<TuiAltScreen["stop"]>): void {
    this.away ??= [];
    super.stop(...options);
  }

  override flash(...message: [message: string, durationMs?: number]): void {
    if (this.away === undefined) super.flash(...message);
    else if (this.away.push(message) > MOST_WAITING) this.away.shift();
  }

  private turn(focused: boolean | undefined): void {
    if (focused === undefined || focused === hasTerminalFocus()) return;
    setTerminalFocus(focused);
    this.requestRender();
  }

  /** The cursor is a block where the keys are, and a line under the character where they are not. */
  protected override resolveFakeCursor(line: string): string {
    return super.resolveFakeCursor(hasTerminalFocus() ? line : line.replaceAll(CURSOR_START, "\x1b[4m").replaceAll(CURSOR_END, "\x1b[24m"));
  }
}
