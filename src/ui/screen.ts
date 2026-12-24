// -> ADR-0011 -- §10: whether the terminal has the keys, which pi-tui tells nobody
import { isKeyRelease, parseKey, renderFakeCursor, TuiAltScreen, type Terminal, type TuiAltScreenOptions } from "@earendil-works/pi-tui";

import { rowText, selectionText, type SelectedRow } from "./selection.js";
import { hasTerminalFocus, safeLine, setTerminalFocus } from "./tokens.js";

const FOCUS_IN = "\x1b[I";
const FOCUS_OUT = "\x1b[O";

// -> ADR-0011 -- §10: pi-tui does not export the two marks
/** What pi-tui puts around the character its cursor is drawn on. */
const [CURSOR_START = "", CURSOR_END = ""] = renderFakeCursor("\n").split("\n");

/** What this input says about the focus; undefined when it says nothing. */
export function focusSaid(data: string): boolean | undefined {
  if (data === FOCUS_OUT) return false;
  // -> ADR-0011 -- §10: a pressed key ends a lost report, letting go does not, and `é` has no name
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

// -> ADR-0011 -- §12: pi-tui has no option for it, so its own methods are replaced
/** The mouse selects the text of a pane only. A selection begun outside a pane stays as pi-tui makes it. */
function selectTextOnly(tui: unknown): void {
  const inside = tui as SelectionInside;
  const columns = inside.getSelectionColumns?.bind(tui);
  const whole = inside.getActiveSelectionText?.bind(tui);
  const bounds = inside.getSelectionBounds?.bind(tui);
  const source = inside.getSelectionSourceLine?.bind(tui);
  if (columns === undefined || whole === undefined || bounds === undefined || source === undefined) return;
  inside.getSelectionColumns = (line, row, selection, from, to) => {
    const selected = columns(line, row, selection, from, to);
    if (selection.start.scrollView === undefined) return selected;
    const text = rowText(line, from, to);
    return { start: Math.max(selected.start, text.start), end: Math.min(selected.end, text.end) };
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

// -> ADR-0011 -- §11: an agent can go on for an hour while the editor is open
/** How many messages are kept for the way back from an editor: the newest. */
const MOST_WAITING = 3;

export class Screen extends TuiAltScreen {
  // -> ADR-0011 -- §11: pi-tui drops the messages it holds at a start
  /** Messages that wait while the screen is stopped, for an editor; undefined while it is not. */
  private away: Array<[message: string, durationMs?: number]> | undefined;

  constructor(terminal: Terminal, options: TuiAltScreenOptions) {
    super(terminal, undefined, undefined, options);
    selectTextOnly(this);
    // -> ADR-0011 -- §10: pi-tui's own input listener is the first, and it keeps the reports
    const start = terminal.start.bind(terminal);
    terminal.start = (onInput, onResize) => {
      start((data) => {
        this.turn(focusSaid(data));
        onInput(data);
      }, onResize);
    };
  }

  // -> ADR-0011 -- §10: a terminal that never reports the focus stays lit
  /** Starts lit, also on the way back from an editor, and shows the messages that waited. */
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

  // -> ADR-0011 -- §8: pi-tui calls this for every line, those of an overlay included
  /** The cursor is a block where the keys are, and a line under the character where they are not. */
  protected override resolveFakeCursor(line: string): string {
    return safeLine(super.resolveFakeCursor(hasTerminalFocus() ? line : line.replaceAll(CURSOR_START, "\x1b[4m").replaceAll(CURSOR_END, "\x1b[24m")));
  }
}
