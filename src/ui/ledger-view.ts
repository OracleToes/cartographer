// -> ADR-0013 -- §1: a list and a detail, each mounted in a scroll view by the app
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
import type { CartoBrain, LedgerEntry } from "../domain/records.js";
import { filterText, type PanelText } from "./frame.js";
import { canvasLine, columnWidth, handleColumn, plainText, renderMarkdown, selectedLine, shortTime, statusMark, tokens } from "./tokens.js";
import { RecordControls } from "./record-controls.js";

export class LedgerView implements Component, Focusable {
  focused = false;
  onBack?: () => void;
  /** Called when a press or a click lands in a pane, so that the host gives this view the keys. */
  onFocus?: () => void;
  readonly controls = new RecordControls();

  private focusedPane: "list" | "detail" = "list";
  private brain: CartoBrain | undefined;
  private entries: LedgerEntry[] = [];
  private selectedIndex = 0;
  private readonly filterInput = new Input({ prompt: "/" });
  private filtering = false;
  private listScroll: ScrollView | undefined;
  private detailScroll: ScrollView | undefined;

  readonly listPane: Component = {
    invalidate: () => {},
    render: (width) => this.renderListRows(width),
    handleMouse: (event) => this.handleListMouse(event),
  };

  readonly detailPane: Component = {
    invalidate: () => {},
    render: (width) => this.renderSelectedDetail(width),
    handleMouse: (event) => this.handleDetailMouse(event),
  };

  /** The host's scroll views of the two panes, which the keys then scroll. */
  attachScrolls(listScroll: ScrollView, detailScroll: ScrollView): void {
    this.listScroll = listScroll;
    this.detailScroll = detailScroll;
  }

  setData(brain: CartoBrain): void {
    this.brain = brain;
    this.entries = [...brain.ledger].sort((a, b) => a.createdAt - b.createdAt);
    if (this.selectedIndex >= this.entries.length) {
      this.selectedIndex = Math.max(0, this.entries.length - 1);
    }
  }

  /** True while `/` takes text: a command key is a letter of the filter then. */
  isFiltering(): boolean {
    return this.filtering;
  }

  /** True while `esc` ends the filter being typed, or leaves the detail, and does not leave the view. */
  holdsEscape(): boolean {
    return this.filtering || this.focusedPane === "detail";
  }

  /** The id the cursor is on, which the marks act on. */
  selectedId(): string | undefined {
    return this.getFilteredEntries()[this.selectedIndex]?.id;
  }

  /** The whole selected record with its answer, not the cut row of the list: what `y` copies. */
  selectedText(): string | undefined {
    const entry = this.getFilteredEntries()[this.selectedIndex];
    if (entry === undefined) return undefined;
    const handle = this.brain === undefined ? undefined : handleOf(this.brain.handles, "ledger", entry.id);
    return [`${handle ?? "L?"} [${entry.kind} · ${entry.status}]`, entry.text,
      ...(entry.answer === null ? [] : ["", "Answer / Outcome:", entry.answer.text])].join("\n");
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
    const filtered = this.getFilteredEntries();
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

    // -> ADR-0013 -- §3: the same in both panes, so `d` and `u` do not page the detail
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
      const filtered = this.getFilteredEntries();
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
    } else {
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
      // -> ADR-0013 -- §8: pi-tui starts a text selection from a press nobody handled
      return undefined;
    }
    if (event.type === "click") {
      const filtered = this.getFilteredEntries();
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
    // -> ADR-0013 -- §8: nothing is handled, so pi-tui selects text here
    if (event.type === "press") {
      this.focusedPane = "detail";
      this.onFocus?.();
    }
    return undefined;
  }

  invalidate(): void {
  }

  private getFilteredEntries(): LedgerEntry[] {
    const query = this.filterInput.getValue().trim();
    if (query.length === 0) return this.entries;
    return fuzzyFilter(this.entries, query, (entry) => {
      const handle = (this.brain ? handleOf(this.brain.handles, "ledger", entry.id) : "") ?? "";
      return `${handle} ${entry.kind} ${entry.status} ${entry.text}`;
    });
  }

  listText(): PanelText {
    const filtered = this.getFilteredEntries();
    const open = filtered.filter((entry) => entry.status === "open").length;
    return {
      title: `${tokens.bold(tokens.ledger("ledger"))} ${tokens.muted(String(filtered.length))}${filterText(this.filterInput, this.filtering, this.focused)}`,
      note: tokens.muted(`${open} open`),
      ...(this.controls.nowArmed ? { alert: tokens.danger("next mark applies now") } : {}),
      keys: ["l read", "/ filter", "u withdraw a mark"],
    };
  }

  detailText(): PanelText {
    const entry = this.selectedEntry();
    const keys = ["h back", "j/k scroll", "^d/^u half a page"];
    if (entry === undefined) return { title: tokens.muted("record"), keys };
    const status = statusMark(entry.status);
    return {
      title: `${tokens.bold(tokens.ledger(this.entryHandle(entry)))} ${tokens.bold(tokens.text(entry.kind))}`,
      note: `${status.mark} ${status.word} ${tokens.muted(`· ${shortTime(entry.updatedAt)}`)}`,
      keys,
    };
  }

  detailHasKeys(): boolean {
    return this.focusedPane === "detail";
  }

  private selectedEntry(): LedgerEntry | undefined {
    const filtered = this.getFilteredEntries();
    return filtered[this.selectedIndex] ?? filtered[0];
  }

  private entryHandle(entry: LedgerEntry): string {
    return (this.brain ? handleOf(this.brain.handles, "ledger", entry.id) : undefined) ?? "L?";
  }

  private renderListRows(width: number): string[] {
    const filtered = this.getFilteredEntries();
    if (filtered.length === 0) return [canvasLine(` ${tokens.muted("No Ledger entries.")}`, width)];
    const handles = filtered.map((entry) => this.entryHandle(entry));
    const columns = { handle: handleColumn(handles), kind: columnWidth(filtered.map((entry) => entry.kind)) };
    return filtered.map((entry, idx) => this.renderRow(entry, handles[idx] ?? "", idx === this.selectedIndex, width, columns));
  }

  // -> ADR-0013 -- §4: which records are open is what the list is read for
  private renderRow(entry: LedgerEntry, handle: string, selected: boolean, width: number, columns: { handle: number; kind: number }): string {
    const mark = entry.mark === undefined ? "" : `${tokens.warn(`◆ ${entry.mark.action}`)} `;
    const head = `${selected ? tokens.accent("▌") : " "}${tokens.ledger(handle.padEnd(columns.handle))} ${statusMark(entry.status).mark} ${mark}${tokens.muted(entry.kind.padEnd(columns.kind))} `;
    const text = truncateToWidth(plainText(entry.text).replace(/\s+/g, " "), Math.max(1, width - visibleWidth(head) - 1), "…");
    const ink = entry.status === "open" || selected ? tokens.text : tokens.muted;
    const row = `${head}${selected ? tokens.bold(ink(text)) : ink(text)}`;
    return selected ? selectedLine(row, width, this.focusedPane === "list") : canvasLine(row, width);
  }

  private renderSelectedDetail(width: number): string[] {
    const entry = this.selectedEntry();
    if (entry === undefined) return [canvasLine("", width), canvasLine(` ${tokens.muted("The Ledger is empty. The agent opens goals, notes and questions with the ledger tool.")}`, width)];
    return this.renderDetail(entry, width);
  }

  private renderDetail(entry: LedgerEntry, width: number): string[] {
    const lines: string[] = [];
    const put = (line: string): void => { lines.push(canvasLine(line, width)); };
    if (entry.mark !== undefined) put(` ${tokens.warn(`◆ ${entry.mark.action} on collapse · ${entry.mark.author === "user" ? "you" : "agent"}`)}`);
    put("");
    for (const line of renderMarkdown(entry.text, Math.max(1, width - 4), tokens.text)) put(`  ${line}`);
    put("");
    if (entry.answer !== null) {
      put(`  ${tokens.faint("answer")}`);
      for (const line of renderMarkdown(entry.answer.text, Math.max(1, width - 4), tokens.agent)) put(`  ${line}`);
      put("");
    }
    return lines;
  }

  /** The two panes as one column, for a stand-alone frame: the app lays the panes out itself. */
  render(width: number): string[] {
    return [...this.listPane.render(width), ...this.detailPane.render(width)];
  }
}
