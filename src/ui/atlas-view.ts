/**
 * The Atlas view (§2.1): nodes — a name and a text entry —
 * linked to other nodes or attached to any reference.
 * Navigable via vim motions (j/k, gg/G, / to filter, enter/space to expand,
 * h/l or left/right to switch between list and detail, esc to return to Chat).
 *
 * Exposes `listPane` and `detailPane` so the host mounts the
 * list and detail inside real per-pane `ScrollView`s (no manual `scrollOffset`
 * or fixed line cap), while still rendering standalone for narrow viewports
 * and tests.
 */
import {
  fuzzyFilter,
  Input,
  matchesKey,
  truncateToWidth,
  visibleWidth,
  type Component,
  type Focusable,
  type ScrollView,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

import { handleOf } from "../domain/handles.js";
import type { AtlasNode, CartoBrain } from "../domain/records.js";
import { filterText, type PanelText } from "./frame.js";
import { canvasLine, raisedLine, renderMarkdown, selectedLine, shortTime, tokens } from "./tokens.js";
import { RecordControls } from "./record-controls.js";

export class AtlasView implements Component, Focusable {
  focused = false;
  onBack?: () => void;
  /** Called when a click lands inside a sub-pane so the host keeps keyboard focus on AtlasView. */
  onFocus?: () => void;
  /** The person's marks on the selected record: `a` archive, `d` delete, `u` withdraw, `!` apply now (§4.1). */
  readonly controls = new RecordControls();

  private focusedPane: "list" | "detail" = "list";
  private brain: CartoBrain | undefined;
  private nodes: AtlasNode[] = [];
  private selectedIndex = 0;
  private readonly filterInput = new Input({ prompt: "/" });
  private filtering = false;
  private detailExpanded = true;
  /** The record each line of the single panel belongs to, from the last render. */
  private rowAt: number[] = [];
  private staleHandles = new Set<string>();
  private listScroll: ScrollView | undefined;
  private detailScroll: ScrollView | undefined;

  /** Scrollable left list pane mounted in its own `ScrollView`. */
  readonly listPane: Component = {
    invalidate: () => {},
    render: (width) => this.renderListRows(width),
    handleMouse: (event) => this.handleListMouse(event),
  };

  /** Scrollable right detail pane mounted in its own `ScrollView`. */
  readonly detailPane: Component = {
    invalidate: () => {},
    render: (width) => this.renderSelectedDetail(width),
    handleMouse: (event) => this.handleDetailMouse(event),
  };

  /** Bind the host's per-pane `ScrollView`s so keyboard navigation drives real viewport scrolling. */
  attachScrolls(listScroll: ScrollView, detailScroll: ScrollView): void {
    this.listScroll = listScroll;
    this.detailScroll = detailScroll;
  }

  setData(brain: CartoBrain, staleList: Array<{ kind: string; label: string }>): void {
    this.brain = brain;
    this.nodes = [...brain.atlas].sort((a, b) => a.createdAt - b.createdAt);
    this.staleHandles.clear();
    for (const mark of staleList) {
      if (mark.kind === "atlas" && mark.label !== "") this.staleHandles.add(mark.label);
    }
    if (this.selectedIndex >= this.nodes.length) {
      this.selectedIndex = Math.max(0, this.nodes.length - 1);
    }
  }

  /** True while `/` is taking text: a command key is a letter of the filter then. */
  isFiltering(): boolean {
    return this.filtering;
  }

  /** The id the cursor is on, which the marks act on. */
  selectedId(): string | undefined {
    return this.getFilteredNodes()[this.selectedIndex]?.id;
  }

  /** Full selected node, including links and attachments, without terminal styling. */
  selectedText(): string | undefined {
    const node = this.getFilteredNodes()[this.selectedIndex];
    if (node === undefined) return undefined;
    const handle = this.brain === undefined ? undefined : handleOf(this.brain.handles, "atlas", node.id);
    const reference = (id: string) => this.brain?.handles.entries.find((entry) => entry.id === id)?.handle ?? "(gone)";
    return [`${handle ?? "A?"} ${node.title}`, node.text, "", "Links:",
      ...(node.links.length === 0 ? ["(none)"] : node.links.map(reference)), "", "Attachments:",
      ...(node.attachments.length === 0 ? ["(none)"] : node.attachments.map((item) => item.kind === "file" ? item.path : reference(item.id)))].join("\n");
  }

  private revealListRow(): void {
    const scroll = this.listScroll;
    if (scroll === undefined) return;
    const viewport = scroll.viewportHeight;
    if (viewport <= 0) return;
    const top = scroll.scrollTop;
    if (this.selectedIndex < top) scroll.scrollTo(this.selectedIndex);
    else if (this.selectedIndex >= top + viewport) scroll.scrollTo(this.selectedIndex - viewport + 1);
  }

  private selectIndex(next: number): void {
    const filtered = this.getFilteredNodes();
    this.selectedIndex = filtered.length === 0 ? 0 : Math.max(0, Math.min(filtered.length - 1, next));
    this.revealListRow();
    this.detailScroll?.scrollToStart();
  }

  private detailPageStep(): number {
    const viewport = this.detailScroll?.viewportHeight ?? 0;
    return viewport > 2 ? Math.max(1, Math.floor(viewport / 2)) : 10;
  }

  handleInput(data: string): void {
    if (this.filtering) {
      this.filterInput.focused = this.focused;
      if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
        this.filtering = false;
        this.filterInput.setValue("");
        this.selectIndex(0);
        return;
      }
      if (matchesKey(data, "enter")) {
        this.filtering = false;
        return;
      }
      if (matchesKey(data, "tab")) return;
      this.filterInput.handleInput(data);
      this.selectIndex(0);
      return;
    }

    // The marks are the same in both panes; paging the detail is ctrl+d/ctrl+u.
    if (this.controls.handleKey(data, this.selectedId())) return;

    if (this.focusedPane === "list") {
      if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
        this.onBack?.();
        return;
      }
      if (data === "/") {
        this.filtering = true;
        this.filterInput.setValue("");
        return;
      }
      if (matchesKey(data, "l") || matchesKey(data, "right") || matchesKey(data, "enter")) {
        this.focusedPane = "detail";
        this.detailScroll?.scrollToStart();
        return;
      }
      const filtered = this.getFilteredNodes();
      if (matchesKey(data, "j") || matchesKey(data, "down")) {
        this.selectIndex(this.selectedIndex + 1);
        return;
      }
      if (matchesKey(data, "k") || matchesKey(data, "up")) {
        this.selectIndex(this.selectedIndex - 1);
        return;
      }
      if (matchesKey(data, "g")) {
        this.selectIndex(0);
        return;
      }
      if (data === "G") {
        this.selectIndex(filtered.length - 1);
        return;
      }
      if (matchesKey(data, "space")) {
        this.detailExpanded = !this.detailExpanded;
        return;
      }
    } else {
      // Detail pane focused — drive the detail ScrollView directly.
      if (matchesKey(data, "h") || matchesKey(data, "left") || matchesKey(data, "escape")) {
        this.focusedPane = "list";
        return;
      }
      if (matchesKey(data, "j") || matchesKey(data, "down")) {
        this.detailScroll?.scrollBy(1);
        return;
      }
      if (matchesKey(data, "k") || matchesKey(data, "up")) {
        this.detailScroll?.scrollBy(-1);
        return;
      }
      if (matchesKey(data, "ctrl+d") || matchesKey(data, "pageDown")) {
        this.detailScroll?.scrollBy(this.detailPageStep());
        return;
      }
      if (matchesKey(data, "ctrl+u") || matchesKey(data, "pageUp")) {
        this.detailScroll?.scrollBy(-this.detailPageStep());
        return;
      }
      if (matchesKey(data, "g")) {
        this.detailScroll?.scrollToStart();
        return;
      }
      if (data === "G") {
        this.detailScroll?.scrollToEnd();
        return;
      }
    }
  }

  private handleListMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "press") {
      this.onFocus?.();
      return { handled: true };
    }
    if (event.type === "click") {
      const filtered = this.getFilteredNodes();
      if (event.y >= 0 && event.y < filtered.length) {
        this.focusedPane = "list";
        this.selectIndex(event.y);
        this.onFocus?.();
        return { handled: true, render: true };
      }
    }
    return undefined;
  }

  private handleDetailMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "press") {
      this.onFocus?.();
      return { handled: true };
    }
    if (event.type === "click") {
      this.focusedPane = "detail";
      this.onFocus?.();
      return { handled: true, render: true };
    }
    return undefined;
  }

  /** The mouse over the single panel: a click selects the record it lands on. */
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "wheel" && event.wheelDelta) {
      this.selectIndex(this.selectedIndex + (event.wheelDelta > 0 ? 1 : -1));
      return { handled: true, render: true };
    }
    if (event.type === "press") return { handled: true, focus: true };
    if (event.type !== "click") return undefined;
    const index = this.rowAt[event.y];
    if (index === undefined) return undefined;
    this.focusedPane = "list";
    this.selectIndex(index);
    return { handled: true, render: true };
  }

  invalidate(): void {
    // Stateless rendering from brain data.
  }

  private getFilteredNodes(): AtlasNode[] {
    const query = this.filterInput.getValue().trim();
    if (query.length === 0) return this.nodes;
    return fuzzyFilter(this.nodes, query, (node) => {
      const handle = (this.brain ? handleOf(this.brain.handles, "atlas", node.id) : "") ?? "";
      return `${handle} ${node.title} ${node.text}`;
    });
  }

  /** What the list's panel says: how many nodes, the filter that is on, and what is stale. */
  listText(): PanelText {
    const stale = this.staleHandles.size;
    return {
      title: `${tokens.bold(tokens.atlas("atlas"))} ${tokens.muted(String(this.getFilteredNodes().length))}${filterText(this.filterInput, this.filtering, this.focused)}`,
      ...(stale === 0 ? {} : { note: tokens.warn(`${stale} stale`) }),
      ...(this.controls.nowArmed ? { alert: tokens.danger("next mark applies now") } : {}),
    };
  }

  /** What the detail's panel says: the node, when it was written, and the keys. */
  detailText(): PanelText {
    const node = this.selectedNode();
    const keys = tokens.faint("l read here · h back · u withdraw a mark · / filter");
    if (node === undefined) return { title: tokens.muted("node"), keys };
    const handle = this.nodeHandle(node);
    return {
      title: `${tokens.bold(tokens.atlas(handle))} ${tokens.bold(tokens.text(node.title))}`,
      note: `${this.staleHandles.has(handle) ? `${tokens.warn("stale")} ${tokens.faint("·")} ` : ""}${tokens.muted(shortTime(node.updatedAt))}`,
      keys,
    };
  }

  detailHasKeys(): boolean {
    return this.focusedPane === "detail";
  }

  private selectedNode(): AtlasNode | undefined {
    const filtered = this.getFilteredNodes();
    return filtered[this.selectedIndex] ?? filtered[0];
  }

  private nodeHandle(node: AtlasNode): string {
    return (this.brain ? handleOf(this.brain.handles, "atlas", node.id) : undefined) ?? "A?";
  }

  private renderListRows(width: number): string[] {
    const filtered = this.getFilteredNodes();
    if (filtered.length === 0) return [canvasLine(` ${tokens.muted("No Atlas nodes.")}`, width)];
    return filtered.map((node, idx) => this.renderRow(node, idx === this.selectedIndex, width));
  }

  private renderRow(node: AtlasNode, selected: boolean, width: number): string {
    const handle = this.nodeHandle(node);
    const stale = this.staleHandles.has(handle) ? ` ${tokens.warn("!")}` : "";
    const mark = node.mark === undefined ? "" : `${tokens.warn(`◆ ${node.mark.action}`)} `;
    const head = `${selected ? tokens.accent("▌") : " "}${tokens.atlas(handle.padEnd(4))}${mark}`;
    const title = truncateToWidth(node.title, Math.max(1, width - visibleWidth(head) - visibleWidth(stale) - 1), "…");
    const row = `${head}${selected ? tokens.bold(tokens.text(title)) : tokens.text(title)}${stale}`;
    return selected ? selectedLine(row, width, this.focusedPane === "list") : canvasLine(row, width);
  }

  private renderSelectedDetail(width: number): string[] {
    const node = this.selectedNode();
    if (node === undefined) return [canvasLine("", width), canvasLine(` ${tokens.muted("The Atlas is empty. The agent creates nodes with the atlas tool.")}`, width)];
    return this.renderDetail(node, width);
  }

  /** A node in full. Its links and attachments are listed only when it has some. */
  private renderDetail(node: AtlasNode, width: number): string[] {
    const lines: string[] = [];
    const put = (line: string): void => { lines.push(canvasLine(line, width)); };
    if (node.mark !== undefined) put(` ${tokens.warn(`◆ ${node.mark.action} on collapse · ${node.mark.author === "user" ? "you" : "agent"}`)}`);
    put("");
    for (const line of renderMarkdown(node.text, Math.max(1, width - 4), tokens.text)) put(`  ${line}`);
    put("");

    const gone = tokens.danger("(gone)");
    if (node.links.length > 0) {
      put(`  ${tokens.faint("links")}`);
      for (const link of node.links) {
        const handle = this.brain?.handles.entries.find((entry) => entry.id === link && entry.kind === "atlas")?.handle;
        const title = this.nodes.find((candidate) => candidate.id === link)?.title ?? "";
        put(`  ${handle === undefined ? gone : `${tokens.atlas(handle.padEnd(4))}${tokens.muted(title)}`}`);
      }
      put("");
    }
    if (node.attachments.length > 0) {
      put(`  ${tokens.faint("attachments")}`);
      for (const attachment of node.attachments) {
        if (attachment.kind === "file") {
          put(`  ${tokens.muted(attachment.path)}`);
          continue;
        }
        const handle = this.brain?.handles.entries.find((entry) => entry.id === attachment.id)?.handle;
        put(`  ${handle === undefined ? gone : tokens.accent(handle)}`);
      }
      put("");
    }
    return lines;
  }

  /** One panel, for a narrow terminal: the list, with the selected record under its row. */
  render(width: number): string[] {
    const filtered = this.getFilteredNodes();
    this.rowAt = [];
    if (filtered.length === 0) return [canvasLine(` ${tokens.muted("The Atlas is empty. The agent creates nodes with the atlas tool.")}`, width)];
    const lines: string[] = [];
    filtered.forEach((node, idx) => {
      const selected = idx === this.selectedIndex;
      const from = lines.length;
      lines.push(this.renderRow(node, selected, width));
      if (selected && this.detailExpanded) {
        lines.push(raisedLine(` ${this.detailText().note ?? ""}`, width), ...this.renderDetail(node, width));
      }
      for (let line = from; line < lines.length; line += 1) this.rowAt[line] = idx;
    });
    return lines;
  }
}
