/**
 * The frame around the workspace (§8): panels.
 *
 * Every region of the screen is one kind of thing: a black panel with a thin
 * rounded border. What the region is, how much it holds and which way of
 * looking at it is on are written into the top edge; the keys that work there
 * are written into the bottom edge. The panel that has the keys has its border
 * in the accent, and no other panel does.
 *
 * pi-tui has no bordered container (its `Box` is padding and a background), so
 * the border is built here from its stacks. The right border is the scroll
 * view's own scrollbar column: the track is the border and the thumb is a
 * heavier piece of it, so a panel costs one more box than its content. The left
 * border is a box of its own and not a part of the content, because text the
 * person selects with the mouse is cut from the content.
 *
 * pi-tui paints only the cells a component renders, so below a short list the
 * terminal would show through; a panel's floor (`Rows`) paints the rest.
 */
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
  /** Bottom left: something that is about to happen. It wins its room from the keys. */
  alert?: string;
  /** Bottom right: the keys that work here, the most useful first; those that do not fit are left out whole, from the end. */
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

/** The panel that has the keys is lit, while the terminal itself has them. */
const borderInk = (focused: boolean): ((text: string) => string) => (focused && hasTerminalFocus() ? tokens.accent : tokens.rule);

/** The title keeps at least this many cells before the note beside it is dropped. */
const MIN_TITLE = 16;

/**
 * One horizontal edge, with text set into it at either end. When both do not
 * fit, the left text is cut first, down to `MIN_TITLE`; then the right one goes.
 */
export function edgeLine(side: "top" | "bottom" | "middle" | "rule", width: number, left: string, right: string, focused: boolean): string {
  const ink = borderInk(focused);
  const [start, end] = side === "top" ? ["╭", "╮"] : side === "bottom" ? ["╰", "╯"] : side === "middle" ? ["├", "┤"] : ["─", "─"];
  if (width < 6) return canvasLine(ink("─".repeat(Math.max(0, width))), width);
  // `╭─`, a space either side of each text, and `─╮`.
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
  // What is about to happen is shown in full before any key is.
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

/** A whole panel as lines, for what is drawn in one piece: an overlay, the sidebar's boxes, a preview. */
export function boxed(lines: readonly string[], width: number, text: PanelText, focused: boolean): string[] {
  return [topEdge(text, width, focused), ...lines.map((line) => sided(line, width, focused)), bottomEdge(text, width, focused)];
}

/** A component of solid rows, as tall as the screen and cut by the layout to the room it has. */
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
    // Stateless.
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
  /** The body fills the panel and paints all of it, so there is nothing left for a floor to paint. */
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
  /** The list has the whole panel, however few rows it holds, so that it learns the room there is; it paints the empty rows itself. */
  listFills?: boolean;
  /** The columns the view has, of the whole screen's. */
  viewWidth: (viewport: Viewport) => number;
  rows: () => number;
}

/** A scrolling view takes the height of its content, up to the room there is; the panel's floor fills the rest. */
export const scrolling = (component: Component): StackEntry => ({ component, basis: "auto", shrink: 1, minSize: 1 });

/**
 * A view as a list and a detail: side by side, or the list above the detail in
 * a narrow one. Both arrangements hold the same two scroll views, so the cursor
 * is followed and the detail scrolls the same way at every width.
 */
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
      // pi-tui hands out what is left in rounds, so 1 to 2 comes to about 43 and 57 in a hundred.
      component: new Column([
        { component: listPanel, basis: 0, grow: 1, minSize: 3, visible: () => !detailAlone() },
        { component: detailPanel, basis: 0, grow: 2, minSize: 3 },
      ]),
      ...filling,
      visible: (viewport) => !beside(viewport),
    },
  ]);
}

/**
 * Stacks that cost nothing to measure.
 *
 * pi-tui's layout measures every entry of an `HStack` by calling its `render`,
 * and a stack's own `render` is the flattened, un-laid-out path: it renders and
 * composites every child row by row. Nested around a long transcript that is
 * the whole transcript composited again at every level, on every frame, and a
 * frame is requested for every chunk the model streams — about fifty times
 * slower than the layout itself, so the context bar lagged behind the stream.
 *
 * A layout that gives its stacks a definite height (every stack here sits in a
 * parent that does) never reads that measurement: children are stretched. So
 * these measure as nothing, and the layout pass is the only render.
 */
export class Row extends HStack {
  override render(): string[] {
    return [];
  }
}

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

/**
 * A `ScrollView` whose scrollbar is its panel's right border: the track is the
 * border, and the thumb, drawn only when there is something to scroll, is a
 * heavier piece of it. pi-tui does the geometry, the hover, the click on the
 * track and the drag. The column is always reserved (`scrollbar: "always"`), so
 * text does not reflow when the content outgrows the panel.
 */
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
