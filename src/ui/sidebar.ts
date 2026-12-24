/**
 * The sidebar: where you are in the workspace (§8).
 *
 * Four small panels down the left, in btop's manner: the workspace's views, the
 * Brain's books, the layer, and a map of the prompt. Rows are body ink with
 * their figures right-aligned in one column, so a column of numbers can be read
 * down rather than scanned along. The view you are in is the lit row.
 *
 * A short terminal loses the map first, then the borders between the groups:
 * the rows themselves are always there.
 */
import { truncateToWidth, visibleWidth, wrapTextWithAnsi, type Component, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";

import { contextKindInk, type NodeKind, type PromptSection } from "./context-view.js";
import { bottomEdge, sided, topEdge } from "./frame.js";
import { columnWidth, padLine, selectedLine, tokens } from "./tokens.js";

export type BookKind = "chat" | "jobs" | "context" | "atlas" | "ledger" | "tree" | "skills";
export type SidebarLayer = "context" | "archive";

export interface SidebarCounts {
  chat: number;
  /** Persistent piped jobs (running + retained exited); defaults to 0 when omitted. */
  jobs?: number;
  /** Persistent jobs carrying unread output; defaults to 0 when omitted. */
  jobsUnread?: number;
  contextTokens: number;
  atlas: number;
  ledger: number;
  /** Entries carrying a mark, by book. */
  marked: Partial<Record<BookKind, number>>;
  /** Stale attachments, by book. */
  stale: Partial<Record<BookKind, number>>;
  /** The folders and files in the folder the Tree starts at; not known until the project has been read. */
  treeDirs?: number | undefined;
  treeFiles?: number | undefined;
  /** Skills found, and how many are on for this project; default to 0 when omitted. */
  skills?: number;
  skillsOn?: number;
  staleTotal: number;
  /** Things in the archive, and how many of them are pinned. */
  archive: number;
  archivePinned: number;
}

const EMPTY: SidebarCounts = {
  chat: 0,
  contextTokens: 0,
  atlas: 0,
  ledger: 0,
  marked: {},
  stale: {},
  staleTotal: 0,
  archive: 0,
  archivePinned: 0,
};

/**
 * 28 cells: wide enough inside its border for `transcript` and its figure with
 * room to spare, because a pane that truncates its own labels looks broken.
 */
export const sidebarWidth = 28;

/** A terminal at least this wide opens with the sidebar; `^h` shows or hides it at any width. */
export const SIDEBAR_FROM = 72;

/** Whether the sidebar is drawn: the person's own choice, or the terminal's width until they make one. */
export const sidebarShown = (width: number, choice: boolean | undefined): boolean => choice ?? width >= SIDEBAR_FROM;

/** The right-hand column the figures line up in. */
const FIGURE_GUTTER = 9;

/** Rows the four panels need around their content before the map gets any. */
const BOXED_ROWS = 14;

/** The map's strip: its first column in the pane, and its width. */
const MAP_X = 2;
const MAP_WIDTH = 3;
const inStrip = (x: number): boolean => x >= MAP_X && x < MAP_X + MAP_WIDTH;

interface MapEntry {
  region: string;
  kind: NodeKind;
  handle: string;
  label: string;
  tokens: number;
}

interface MapCell {
  entries: MapEntry[];
  /** The kind that fills most of this row. */
  kind: NodeKind | undefined;
  ink: (text: string) => string;
}

/** Divide the ordered token estimates into rows, retaining every contributor. */
function contextCells(entries: readonly MapEntry[], height: number): MapCell[] {
  const total = entries.reduce((sum, entry) => sum + entry.tokens, 0);
  if (height <= 0 || total <= 0) return [];
  const cells: MapCell[] = [];
  let index = 0;
  let start = 0;
  for (let row = 0; row < height; row += 1) {
    const from = total * row / height;
    const to = total * (row + 1) / height;
    for (let passed = entries[index]; passed !== undefined && start + passed.tokens <= from; passed = entries[index]) {
      start += passed.tokens;
      index += 1;
    }
    let cursor = start;
    let dominant = 0;
    let kind: NodeKind | undefined;
    const contributors: MapEntry[] = [];
    for (let at = index; at < entries.length && cursor < to; at += 1) {
      const entry = entries[at];
      if (entry === undefined) break;
      const overlap = Math.min(to, cursor + entry.tokens) - Math.max(from, cursor);
      if (overlap > 0) {
        contributors.push(entry);
        if (overlap > dominant) {
          dominant = overlap;
          kind = entry.kind;
        }
      }
      cursor += entry.tokens;
    }
    cells.push({ entries: contributors, kind, ink: kind === undefined ? tokens.muted : contextKindInk[kind] });
  }
  return cells;
}

export class Sidebar implements Component {
  private counts: SidebarCounts = EMPTY;
  private activeItem: BookKind = "chat";
  private layer: SidebarLayer = "context";
  /** Where each clickable line landed on the last render, so a click never has to guess. */
  private hitRows = new Map<number, "book" | "layer">();
  private hitIndex = new Map<number, number>();
  private renderedRows: Array<{ kind: BookKind } | { layer: SidebarLayer }> = [];
  /** Cells the widest marks beside a figure take, with their space; 0 when no row has any. */
  private markCells = 0;
  private mapEntries: MapEntry[] = [];
  private mapSignature = "";
  private mapStart = 0;
  private mapCells: MapCell[] = [];
  private hoveredRow: number | undefined;
  private mapOrigin: { x: number; y: number } | undefined;
  onSelect?: (book: BookKind) => void;
  onToggleLayer?: (layer: SidebarLayer) => void;

  /** Height of the pane, not the whole terminal; omitted for standalone previews. */
  constructor(private readonly availableRows: () => number = () => 0) {}

  setContextSections(sections: readonly PromptSection[]): boolean {
    const safe = (text: string) => text.replace(/[\x00-\x1f\x7f]/g, " ").replace(/\s+/g, " ").trim();
    const entries = sections.flatMap((section) => section.nodes
      .filter((node) => Number.isFinite(node.tokens) && node.tokens > 0)
      .map((node) => ({ region: safe(section.title), kind: node.kind, handle: safe(node.handle), label: safe(node.label), tokens: node.tokens })));
    const signature = JSON.stringify(entries);
    if (signature === this.mapSignature) return false;
    this.mapSignature = signature;
    this.mapEntries = entries;
    return true;
  }

  /** Clear hover when the pointer leaves the strip, including for other panes. */
  pointerMoved(screenX: number, screenY: number): boolean {
    const origin = this.mapOrigin;
    if (this.hoveredRow === undefined || origin === undefined) return false;
    const x = screenX - origin.x;
    const y = screenY - origin.y;
    if (inStrip(x) && y >= this.mapStart && y < this.mapStart + this.mapCells.length) return false;
    this.hoveredRow = undefined;
    return true;
  }

  setCounts(counts: SidebarCounts): void {
    this.counts = { ...counts, marked: { ...counts.marked }, stale: { ...counts.stale } };
  }

  setActiveBook(item: string): void {
    if (item === "chat" || item === "jobs" || item === "context" || item === "atlas" || item === "ledger" || item === "tree" || item === "skills") {
      this.activeItem = item;
    }
  }

  setLayer(layer: SidebarLayer): void {
    this.layer = layer;
  }

  invalidate(): void {
    // Stateless.
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    const inMap = inStrip(event.x) && event.y >= this.mapStart && event.y < this.mapStart + this.mapCells.length;
    if (inMap && (event.type === "move" || event.type === "press" || event.type === "click")) {
      this.mapOrigin = { x: event.screenX - event.x, y: event.screenY - event.y };
      const changed = this.hoveredRow !== event.y;
      this.hoveredRow = event.y;
      return { handled: true, render: changed };
    }
    if (event.type === "move" && this.hoveredRow !== undefined) {
      this.hoveredRow = undefined;
      return { handled: true, render: true };
    }
    if (event.type !== "click") return undefined;
    const which = this.hitRows.get(event.y);
    if (which === undefined) return undefined;
    if (which === "layer") {
      this.onToggleLayer?.(this.layer === "archive" ? "context" : "archive");
      return { handled: true, render: true };
    }
    const row = this.renderedRows[this.hitIndex.get(event.y) ?? -1];
    if (row !== undefined && "kind" in row) {
      this.onSelect?.(row.kind);
      return { handled: true, render: true };
    }
    return undefined;
  }

  /** The figure a row shows: a count, or a compact token figure for the context itself. */
  private figure(kind: BookKind): string {
    if (kind === "chat") return String(this.counts.chat);
    if (kind === "jobs") {
      const count = this.counts.jobs ?? 0;
      return count > 0 ? String(count) : "0";
    }
    if (kind === "context") {
      const tokens = this.counts.contextTokens;
      if (tokens <= 0) return "—";
      return tokens >= 1000 ? `${(tokens / 1000).toFixed(tokens >= 10_000 ? 0 : 1)}k` : String(Math.round(tokens));
    }
    if (kind === "skills") return `${this.counts.skillsOn ?? 0}/${this.counts.skills ?? 0}`;
    if (kind === "tree") {
      // Two figures, because a tree is two things: the folders and the files.
      // Faint, because they are counts of what is there, not a size to judge.
      return this.counts.treeDirs === undefined || this.counts.treeFiles === undefined ? "—" : `${this.counts.treeDirs}/${this.counts.treeFiles}`;
    }
    return String(kind === "atlas" ? this.counts.atlas : this.counts.ledger);
  }

  /** The quiet marks after a figure: marks, stale, unread jobs. One glyph each, never a sentence. */
  private marksOf(kind: BookKind): string {
    const parts: string[] = [];
    if (kind === "jobs" && (this.counts.jobsUnread ?? 0) > 0) parts.push(tokens.warn("●"));
    if ((this.counts.marked[kind] ?? 0) > 0) parts.push(tokens.warn("◆"));
    if ((this.counts.stale[kind] ?? 0) > 0) parts.push(tokens.warn("!"));
    return parts.join(" ");
  }

  /** One row's inside: label, and the figure column. Always exactly `width` cells. */
  private row(kind: BookKind, label: string, active: boolean, width: number): string {
    const marks = this.marksOf(kind);
    const figure = active ? tokens.text(this.figure(kind)) : tokens.muted(this.figure(kind));
    const right = marks === "" ? figure : `${figure} ${marks}`;
    const beside = marks === "" ? 0 : visibleWidth(marks) + 1;
    const name = active ? tokens.bold(tokens.accent(label)) : tokens.text(label);
    const head = truncateToWidth(` ${name}`, Math.max(4, width - FIGURE_GUTTER), "…");
    // The figures end in one column: a row leaves room for the marks another row has, when it can.
    const room = width - 1 - visibleWidth(head) - visibleWidth(right);
    const after = Math.max(0, Math.min(this.markCells - beside, room - 1));
    return this.lit(`${head}${" ".repeat(Math.max(1, room - after))}${right}`, width, active);
  }

  private lit(line: string, width: number, active: boolean): string {
    return active ? selectedLine(line, width) : padLine(line, width);
  }

  render(width: number): string[] {
    const lines: string[] = [];
    this.hitRows = new Map();
    this.hitIndex = new Map();
    this.renderedRows = [];
    const inner = Math.max(1, width - 2);
    const besides = [...(["chat", "jobs", "context", "skills", "atlas", "ledger", "tree"] as const).map((kind) => this.marksOf(kind)), this.layer === "archive" && this.counts.archivePinned > 0 ? "P" : ""];
    this.markCells = columnWidth(besides.filter((marks) => marks !== "").map((marks) => ` ${marks}`));
    const available = Math.max(0, Math.floor(this.availableRows()));
    // Without a height (a preview) every panel is drawn and the map is not.
    const boxes = available === 0 || available >= BOXED_ROWS;
    const put = (line: string): void => { lines.push(sided(line, width, false)); };
    const top = (title: string, note = ""): void => { lines.push(topEdge({ title: tokens.muted(title), note }, width, false)); };
    const bottom = (alert = ""): void => { lines.push(bottomEdge({ title: "", alert }, width, false)); };
    const book = (kind: BookKind, label: string): void => {
      this.hitRows.set(lines.length, "book");
      this.hitIndex.set(lines.length, this.renderedRows.length);
      this.renderedRows.push({ kind });
      // On the archive layer no book is current: the layer covers the workspace,
      // so a lit book row would say you are somewhere you are not.
      put(this.row(kind, label, this.layer === "context" && this.activeItem === kind, inner));
    };
    const stale = this.counts.staleTotal > 0 ? tokens.warn(`${this.counts.staleTotal} stale`) : "";

    top("workspace");
    book("chat", "transcript");
    book("jobs", "jobs");
    book("context", "context");
    book("skills", "skills");
    if (boxes) {
      bottom();
      top("brain");
    }
    book("atlas", "atlas");
    book("ledger", "ledger");
    book("tree", "tree");
    if (boxes) {
      bottom(stale);
      top("layer", tokens.faint(this.layer === "archive" ? "^t back" : "^t swap"));
    }
    // The layer is not a fourth book: it is the other half of the same
    // workspace (§3.3), so it has a panel of its own.
    const archived = this.layer === "archive";
    const name = archived ? tokens.bold(tokens.warn("archive")) : tokens.text("context");
    const figure = `${tokens.muted(archived ? String(this.counts.archive) : "—")}${archived && this.counts.archivePinned > 0 ? ` ${tokens.pin("P")}` : ""}`;
    const head = ` ${boxes ? "" : tokens.faint("layer ")}${name}`;
    const room = inner - 1 - visibleWidth(head) - visibleWidth(figure);
    const after = Math.max(0, Math.min(this.markCells - (archived && this.counts.archivePinned > 0 ? 2 : 0), room - 1));
    const gap = Math.max(1, room - after);
    this.hitRows.set(lines.length, "layer");
    put(this.lit(`${head}${" ".repeat(gap)}${figure}`, inner, archived));

    // The map takes what is left. It needs its two edges and a few rows to say
    // anything; when it does not have them the last panel runs to the foot.
    const mapHeight = available - lines.length - 3;
    this.mapCells = boxes && width >= 12 && mapHeight >= 3 ? contextCells(this.mapEntries, mapHeight) : [];
    if (this.mapCells.length === 0) {
      while (lines.length < available - 1) put("");
      bottom(boxes ? "" : stale);
      this.mapStart = lines.length;
      this.hoveredRow = undefined;
      return lines;
    }
    bottom();
    top("prompt");
    this.mapStart = lines.length;
    if (this.hoveredRow !== undefined && (this.hoveredRow < this.mapStart || this.hoveredRow >= this.mapStart + this.mapCells.length)) {
      this.hoveredRow = undefined;
    }
    const beside = this.hoveredRow === undefined ? this.mapNames() : this.mapHint(this.hoveredRow - this.mapStart, inner - MAP_X - MAP_WIDTH - 2);
    for (const [row, cell] of this.mapCells.entries()) put(` ${cell.ink("█".repeat(MAP_WIDTH))}  ${beside[row] ?? ""}`);
    bottom();
    return lines;
  }

  /** The kind each stretch of the strip is, named where it starts. */
  private mapNames(): string[] {
    let last: NodeKind | undefined;
    return this.mapCells.map((cell) => {
      if (cell.kind === last || cell.kind === undefined) return "";
      last = cell.kind;
      return tokens.faint(cell.kind);
    });
  }

  /** What the row under the pointer holds, beside it. */
  private mapHint(at: number, width: number): string[] {
    const entries = this.mapCells[at]?.entries ?? [];
    const [first] = entries;
    if (first === undefined) return [];
    const regions = [...new Set(entries.map((entry) => entry.region))].join(" + ");
    const estimated = Math.round(entries.reduce((sum, entry) => sum + entry.tokens, 0)).toLocaleString("en-US");
    const describe = (entry: MapEntry) => entry.label.toLowerCase().startsWith(entry.kind)
      ? entry.label : `${entry.kind} ${entry.label}`;
    const detail = entries.length === 1
      ? [regions, first.handle, `~${estimated} tok`, describe(first)].filter((word) => word !== "").join(" · ")
      : `${regions} · ${entries.length} entries · ~${estimated} tok · ${[...new Set(entries.map(describe))].join(", ")}`;
    const room = Math.max(1, width);
    const wrapped = wrapTextWithAnsi(detail, room);
    const limit = Math.min(4, this.mapCells.length);
    const hint = wrapped.slice(0, limit);
    if (wrapped.length > limit && limit > 0) hint[limit - 1] = truncateToWidth(`${hint[limit - 1] ?? ""}…`, room, "…");
    const start = Math.min(at, this.mapCells.length - hint.length);
    const out: string[] = [];
    hint.forEach((line, index) => { out[start + index] = tokens.muted(line); });
    return out;
  }
}
