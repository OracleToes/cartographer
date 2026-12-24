// -> ADR-0011 -- §1: every region is one kind of thing, a bordered panel
import {
  HStack,
  ScrollView,
  VStack,
  type Component,
  type Input,
  type ScrollViewOptions,
  type StackEntry,
} from "@earendil-works/pi-tui";

import { TEXT_END } from "./selection.js";
import { canvasLine, hasTerminalFocus, tokens, truncateToWidth, visibleWidth } from "./tokens.js";

/** What a stack entry's `visible` is handed. */
export interface Viewport {
  width: number;
  height: number;
}

/** What a panel says about itself, in its border. Each part carries its own colour. */
export interface PanelText {
  /** Top left: what this is. */
  title: string;
  /** Top right: a figure or a state. */
  note?: string;
  // -> SPEC.md -- §8: shown in full, before any key
  /** Bottom left: something that is about to happen. */
  alert?: string;
  // -> ADR-0011 -- §2: those that do not fit are left out whole, from the end
  /** Bottom right: the keys that work here, the most useful first. */
  keys?: readonly string[];
  /** Bottom right instead of keys: a way of looking that is on, with its own colour. */
  mode?: string;
}

/** The filter a view is showing, or taking, as a part of its title. */
export function filterText(input: Input, filtering: boolean, focused: boolean): string {
  const query = input.getValue();
  if (!filtering) return query.length === 0 ? "" : ` ${tokens.accent(`/${query}`)}`;
  input.focused = focused;
  const width = Math.min(24, Math.max(6, visibleWidth(query) + 2));
  return ` ${tokens.accent((input.render(width)[0] ?? `/${query}`).trimEnd())}`;
}

/** Lit for the panel that has the keys, while the terminal itself has them. */
const borderInk = (focused: boolean): ((text: string) => string) => (focused && hasTerminalFocus() ? tokens.accent : tokens.rule);

/** The title keeps at least this many cells before the note beside it is dropped. */
const MIN_TITLE = 16;

// -> ADR-0011 -- §2: the left text is cut first, down to `MIN_TITLE`; then the right one goes
/** One horizontal edge, with text set into it at either end. */
export function edgeLine(side: "top" | "bottom" | "middle" | "rule", width: number, left: string, right: string, focused: boolean): string {
  const ink = borderInk(focused);
  const [start, end] = side === "top" ? ["╭", "╮"] : side === "bottom" ? ["╰", "╯"] : side === "middle" ? ["├", "┤"] : ["─", "─"];
  if (width < 6) return canvasLine(ink("─".repeat(Math.max(0, width))), width);
  const room = width - 4;
  const set = (text: string): number => (visibleWidth(text) === 0 ? 0 : visibleWidth(text) + 2);
  let first = left;
  let last = right;
  if (set(first) + set(last) + 1 > room) {
    if (room - set(last) - 3 < Math.min(MIN_TITLE, visibleWidth(first))) last = "";
    const most = room - set(last) - (last === "" ? 2 : 3);
    if (visibleWidth(first) > most) first = truncateToWidth(first, Math.max(1, most), "…");
  }
  const rule = "─".repeat(Math.max(0, room - set(first) - set(last)));
  const put = (text: string): string => (visibleWidth(text) === 0 ? "" : ` ${text} `);
  return canvasLine(`${ink(`${start}─`)}${put(first)}${ink(rule)}${put(last)}${ink(`─${end}`)}`, width);
}

/** A panel's two edges. */
export const topEdge = (text: PanelText, width: number, focused: boolean): string =>
  edgeLine("top", width, text.title, text.note ?? "", focused);
export function bottomEdge(text: PanelText, width: number, focused: boolean): string {
  const alert = text.alert ?? "";
  // -> SPEC.md -- §8: what is about to happen comes before any key
  const room = width - 4 - (visibleWidth(alert) === 0 ? 0 : visibleWidth(alert) + 3) - 2;
  let right = text.mode ?? "";
  if (visibleWidth(right) > room) right = "";
  if (right === "") {
    const keys = [...(text.keys ?? [])];
    while (keys.length > 0 && visibleWidth(keys.join(" · ")) > room) keys.pop();
    right = keys.length === 0 ? "" : tokens.faint(keys.join(" · "));
  }
  return edgeLine("bottom", width, alert, right, focused);
}

/** One line inside a border. */
export const sided = (line: string, width: number, focused: boolean): string => {
  const side = borderInk(focused)("│");
  return canvasLine(`${side}${canvasLine(line, Math.max(1, width - 2))}${side}`, width);
};

/** A whole panel as lines, for what is drawn in one piece: an overlay, the input of a job, a preview. */
export function boxed(lines: readonly string[], width: number, text: PanelText, focused: boolean): string[] {
  return [topEdge(text, width, focused), ...lines.map((line) => sided(line, width, focused)), bottomEdge(text, width, focused)];
}

// -> ADR-0011 -- §1: as tall as the screen, and the layout cuts it to the room there is
/** Rows that are all alike, drawn again only when the width, the height or the focus changes. */
class Rows implements Component {
  private key = "";
  private lines: string[] = [];

  constructor(
    private readonly rows: () => number,
    private readonly focused: () => boolean,
    private readonly draw: (width: number, focused: boolean) => string,
  ) {}

  invalidate(): void {
    this.key = "";
  }

  render(width: number): string[] {
    const rows = Math.max(1, this.rows());
    const focused = this.focused() && hasTerminalFocus();
    const key = `${width}x${rows}${focused}`;
    if (key !== this.key) {
      this.lines = new Array<string>(rows).fill(this.draw(width, focused));
      this.key = key;
    }
    return this.lines;
  }
}

/** One row drawn fresh on every frame: a panel's edge. */
class Edge implements Component {
  constructor(private readonly draw: (width: number) => string) {}

  invalidate(): void {
  }

  render(width: number): string[] {
    return [this.draw(width)];
  }
}

export interface PanelOptions {
  text: () => PanelText;
  /** Whether this panel has the keys. */
  focused: () => boolean;
  /** What it holds, top to bottom: `PaneScrollView`s, whose last column is the right border. */
  body: StackEntry[];
  /** The screen's height. */
  rows: () => number;
  /** The body fills the panel and paints all of it, so the panel gets no floor. */
  fills?: boolean;
}

/** A bordered panel around scrolling content. */
export function panel({ text, focused, body, rows, fills = false }: PanelOptions): Column {
  const side = new Rows(rows, focused, (width, lit) => canvasLine(borderInk(lit)("│"), width));
  const floor = new Rows(rows, focused, (width, lit) => canvasLine(`${" ".repeat(Math.max(0, width - 1))}${borderInk(lit)("│")}`, width));
  return new Column([
    { component: new Edge((width) => topEdge(text(), width, focused())), basis: 1 },
    {
      component: new Row([
        { component: side, basis: 1 },
        { component: new Column(fills ? body : [...body, { component: floor, basis: 0, grow: 1 }]), basis: 0, grow: 1 },
      ]),
      basis: 0,
      grow: 1,
      minSize: 1,
    },
    { component: new Edge((width) => bottomEdge(text(), width, focused())), basis: 1 },
  ]);
}

/** A view with this many columns shows its list and its detail side by side; one with fewer stacks them. */
export const SIDE_BY_SIDE_FROM = 72;

export interface SplitOptions {
  view: { listText(): PanelText; detailText(): PanelText };
  list: PaneScrollView;
  detail: PaneScrollView;
  /** The list's width beside the detail, when there is room for it. */
  listWidth: number;
  /** Which of the two has the keys; `undefined` when neither does. */
  keysIn: () => "list" | "detail" | undefined;
  /** Stacked, the detail takes the list's room as well while this is true: for reading in a narrow terminal. */
  detailAlone?: () => boolean;
  // -> ADR-0011 -- §5: so that it learns the room there is
  /** The list has the whole panel, however few rows it holds, and paints the empty rows itself. */
  listFills?: boolean;
  /** The columns the view has, of the whole screen's. */
  viewWidth: (viewport: Viewport) => number;
  rows: () => number;
}

/** A scrolling view takes the height of its content, up to the room there is; the panel's floor fills the rest. */
export const scrolling = (component: Component): StackEntry => ({ component, basis: "auto", shrink: 1, minSize: 1 });

// -> ADR-0011 -- §5: both arrangements hold the same two scroll views
/** A view as a list and a detail: side by side, or the list above the detail in a narrow one. */
export function splitView({ view, list, detail, listWidth, keysIn, viewWidth, rows, detailAlone = () => false, listFills = false }: SplitOptions): Column {
  const listPanel = panel({ text: () => view.listText(), focused: () => keysIn() === "list", body: [listFills ? { component: list, basis: 0, grow: 1 } : scrolling(list)], rows, fills: listFills });
  const detailPanel = panel({ text: () => view.detailText(), focused: () => keysIn() === "detail", body: [scrolling(detail)], rows });
  const filling = { basis: 0, grow: 1, minSize: 3 };
  const beside = (viewport: Viewport): boolean => viewWidth(viewport) >= SIDE_BY_SIDE_FROM;
  return new Column([
    {
      component: new Row([
        { component: listPanel, basis: listWidth, minSize: 26, shrink: 1 },
        { component: detailPanel, basis: 36, grow: 1, minSize: 36 },
      ]),
      ...filling,
      visible: beside,
    },
    {
      // -> ADR-0011 -- §5: 1 to 2 comes to about 43 and 57 in a hundred
      component: new Column([
        { component: listPanel, basis: 0, grow: 1, minSize: 3, visible: () => !detailAlone() },
        { component: detailPanel, basis: 0, grow: 2, minSize: 3 },
      ]),
      ...filling,
      visible: (viewport) => !beside(viewport),
    },
  ]);
}

// -> ADR-0011 -- §4: looks odd, must stay: measuring them drew the whole transcript at every level
/** An `HStack` that measures as nothing. Its parent must give it a definite height. */
export class Row extends HStack {
  override render(): string[] {
    return [];
  }
}

// -> Row -- the same for a `VStack`
export class Column extends VStack {
  override render(): string[] {
    return [];
  }
}

export interface PaneScrollViewOptions
  extends Omit<ScrollViewOptions, "scrollbar" | "scrollbarTrackStyle" | "scrollbarThumbStyle"> {
  /** Whether the panel around it has the keys: the scrollbar's track is that panel's right border. */
  focused?: () => boolean;
  /** Called when a layout gives the pane another height. */
  onHeight?: (rows: number) => void;
}

// -> ADR-0011 -- §3: the column is always reserved, so text does not reflow
/** A `ScrollView` whose scrollbar is the right border of its panel. */
export class PaneScrollView extends ScrollView {
  private readonly scrollState: { scrollable: boolean };
  private readonly onHeight: ((rows: number) => void) | undefined;

  constructor(component: Component, options: PaneScrollViewOptions = {}) {
    const { focused = () => false, onHeight, ...rest } = options;
    const scrollState = { scrollable: false };
    const cell = (glyph: string): string => `${TEXT_END}${canvasLine(glyph, 1)}`;
    super(component, {
      ...rest,
      scrollbar: "always",
      scrollbarTrackStyle: (glyph) => cell(borderInk(focused())(glyph)),
      scrollbarThumbStyle: (glyph) => {
        // -> ADR-0011 -- §3: pi-tui draws a thumb also when there is nothing to scroll
        if (!scrollState.scrollable) return cell(borderInk(focused())("│"));
        return cell(glyph === "█" || (focused() && hasTerminalFocus()) ? tokens.accent("┃") : tokens.muted("┃"));
      },
    });
    this.scrollState = scrollState;
    this.onHeight = onHeight;
  }

  /** Whether the latest layout pass had more content lines than viewport rows. */
  get isScrollable(): boolean {
    return this.scrollState.scrollable;
  }

  override updateLayout(contentHeight: number, viewportHeight: number, requestRender: () => void): void {
    this.scrollState.scrollable = viewportHeight > 0 && contentHeight > viewportHeight;
    const before = this.viewportHeight;
    super.updateLayout(contentHeight, viewportHeight, requestRender);
    if (viewportHeight !== before) this.onHeight?.(viewportHeight);
  }
}
