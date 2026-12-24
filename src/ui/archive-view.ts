// -> ADR-0013 -- §5: the archive is the person's, and no tool reaches it
import {
  Input,
  fuzzyFilter,
  matchesKey,
  truncateToWidth,
  
  type Component,
  type Focusable,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

import type { Archive, ArchivedItem } from "../domain/archive.js";
import { filterText, type PanelText } from "./frame.js";
import { wrapText } from "./selection.js";
import { canvasLine, plainText, selectedLine, tokens } from "./tokens.js";
import { pinHandle } from "./prompt-handles.js";

// -> ADR-0013 -- §5: an archived record has no Brain handle
/** What a pin on the item is named by: the last part of its id. */
function handleOfRow(item: ArchivedItem): string {
  const record = item.record;
  if (record !== undefined && "handle" in record && typeof record.handle === "string") return record.handle;
  const short = item.id.split(":").at(-1) ?? item.id;
  return short === "" ? item.id : short;
}

export class ArchiveView implements Component, Focusable {
  focused = false;
  /** On `p`: place or remove the pin, which stops the item's grace. */
  onTogglePin?: (id: string) => void;
  /** On `r`: mark the item for restore at the next collapse. */
  onRestore?: (id: string) => void;
  /** On the first `d`: mark the item for delete at the next collapse. */
  onDelete?: (id: string) => void;
  /** On `r` while `!` is armed, and on the second `d`: apply the mark at once. */
  onApplyNow?: (id: string, action: "restore" | "delete") => void;
  /** On `u`: withdraw the mark on the item, whoever placed it. */
  onWithdrawMark?: (id: string) => void;
  onBack?: () => void;
  onReveal?: (line: number) => void;
  onFocus?: () => void;

  private allItems: ArchivedItem[] = [];
  private items: ArchivedItem[] = [];
  private selectedIndex = 0;
  private readonly filterInput = new Input({ prompt: "/", placeholder: "filter archive" });
  private filtering = false;
  private detailOpen = false;
  private detailCache: { item: ArchivedItem; width: number; lines: string[] } | undefined;
  private searchText = new Map<ArchivedItem, string>();
  private rowLines = new Map<number, number>();
  private detailLine = 0;
  private static readonly pageSize = 20;

  isFiltering(): boolean { return this.filtering; }

  pinSelected(): void {
    this.armed = undefined;
    this.nowArmed = false;
    const item = this.selectedItem();
    if (item !== undefined) this.onTogglePin?.(item.id);
  }

  private filterItems(selectedId?: string): void {
    const query = this.filterInput.getValue().trim();
    this.items = query === "" ? this.allItems : fuzzyFilter(this.allItems, query, (item) => {
      let text = this.searchText.get(item);
      if (text === undefined) {
        text = `${item.id} ${item.record?.kind ?? item.ephemeral?.kind ?? ""} ${item.sweptAtGeneration} ${JSON.stringify(item.record?.value ?? item.ephemeral ?? "")}`;
        this.searchText.set(item, text);
      }
      return text;
    });
    const index = selectedId === undefined ? -1 : this.items.findIndex((item) => item.id === selectedId);
    this.selectedIndex = Math.max(0, index);
    this.armed = undefined;
    this.nowArmed = false;
    this.detailOpen = false;
  }

  private select(index: number): void {
    this.selectedIndex = Math.max(0, Math.min(this.items.length - 1, index));
    this.armed = undefined;
    this.nowArmed = false;
    this.detailOpen = false;
    // -> ADR-0013 -- §5: the row's line is known only when its page is drawn
    this.revealSelection = true;
  }

  private revealSelection = false;
  // -> ADR-0013 -- §5: the second press is what makes the loss deliberate
  /** The item that the next `d` deletes now. */
  private armed: string | undefined;
  // -> ADR-0013 -- §5: it costs work, so it is armed every time and clears itself
  /** Set by `!`: the next `r` restores now. */
  private nowArmed = false;

  // -> ADR-0013 -- §5: the palette does what the key does
  selectedItem(): ArchivedItem | undefined {
    return this.items[this.selectedIndex];
  }

  /** The full content of the item, not its summary; a record as JSON. */
  selectedText(): string | undefined {
    const item = this.selectedItem();
    if (item?.ephemeral !== undefined) return item.ephemeral.text;
    if (item?.record !== undefined) return JSON.stringify(item.record.value, null, 2);
    return undefined;
  }

  /** The first `d` marks the item for delete, the second applies it now; returns which, for the status line. */
  deleteSelected(): "marked" | "applied" | "none" {
    const item = this.selectedItem();
    if (item === undefined) return "none";
    if (this.armed === item.id) {
      this.armed = undefined;
      this.nowArmed = false;
      this.onApplyNow?.(item.id, "delete");
      return "applied";
    }
    // -> ADR-0013 -- §5: `!` does not replace the second press
    this.nowArmed = false;
    this.armed = item.id;
    this.onDelete?.(item.id);
    return "marked";
  }

  /** Returns false when the item has no mark. */
  withdrawSelected(): boolean {
    const item = this.selectedItem();
    if (item === undefined || item.mark === undefined) return false;
    this.armed = undefined;
    this.nowArmed = false;
    this.onWithdrawMark?.(item.id);
    return true;
  }

  /** Marks the item for restore, or restores it now when `!` is armed. */
  restoreSelected(): "marked" | "applied" | "none" {
    const item = this.selectedItem();
    if (item === undefined) return "none";
    this.armed = undefined;
    if (this.nowArmed) {
      this.nowArmed = false;
      this.onApplyNow?.(item.id, "restore");
      return "applied";
    }
    this.onRestore?.(item.id);
    return "marked";
  }

  setData(archive: Archive): void {
    const selected = this.selectedItem()?.id;
    // -> ADR-0013 -- §5: a refresh keeps the same item selected
    this.allItems = [...archive.items].sort((left, right) => right.sweptAt - left.sweptAt);
    this.searchText.clear();
    const index = this.selectedIndex;
    const armed = this.armed;
    const nowArmed = this.nowArmed;
    const detailOpen = this.detailOpen;
    this.filterItems(selected);
    if (selected !== undefined && !this.items.some((item) => item.id === selected)) {
      this.selectedIndex = Math.min(index, Math.max(0, this.items.length - 1));
    }
    if (this.selectedItem()?.id === selected) {
      this.armed = armed;
      this.nowArmed = nowArmed;
      this.detailOpen = detailOpen;
    }
    this.detailCache = undefined;
  }

  invalidate(): void {
    // -> ADR-0013 -- §5: the kept lines belong to one item and one width
  }

  handleInput(data: string): void {
    if (this.filtering) {
      if (matchesKey(data, "escape") || matchesKey(data, "enter")) {
        this.filtering = false;
        return;
      }
      const before = this.filterInput.getValue();
      this.filterInput.handleInput(data);
      if (before !== this.filterInput.getValue()) {
        this.filterItems();
        this.revealSelection = true;
      }
      return;
    }
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+t") || matchesKey(data, "q")) {
      this.onBack?.();
      return;
    }
    if (data === "/") { this.filtering = true; this.armed = undefined; this.nowArmed = false; return; }
    if (matchesKey(data, "j") || matchesKey(data, "down")) { this.select(this.selectedIndex + 1); return; }
    if (matchesKey(data, "k") || matchesKey(data, "up")) { this.select(this.selectedIndex - 1); return; }
    if (matchesKey(data, "g")) { this.select(0); return; }
    if (data === "G") { this.select(this.items.length - 1); return; }
    if (matchesKey(data, "enter") || data === " ") {
      if (this.selectedItem() !== undefined) {
        this.detailOpen = !this.detailOpen;
        this.armed = undefined;
        this.nowArmed = false;
        this.revealSelection = true;
      }
      return;
    }
    const selected = this.selectedItem();
    if (selected === undefined) return;
    if (matchesKey(data, "p")) { this.pinSelected(); return; }
    if (matchesKey(data, "r")) { this.restoreSelected(); return; }
    if (matchesKey(data, "d")) { this.deleteSelected(); return; }
    if (matchesKey(data, "u")) { this.withdrawSelected(); return; }
    if (data === "!") { this.armed = undefined; this.nowArmed = !this.nowArmed; return; }
    this.armed = undefined;
    this.nowArmed = false;
  }

  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    // -> ADR-0013 -- §8: pi-tui starts a text selection from a press nobody handled
    if (event.type === "press") { this.onFocus?.(); return undefined; }
    if (event.type === "click") {
      const index = this.rowLines.get(event.y);
      if (index !== undefined) {
        this.select(index);
        this.onFocus?.();
        return { handled: true, render: true };
      }
    }
    return undefined;
  }

  // -> ADR-0013 -- §5: the person always knows which layer they look at
  panelText(): PanelText {
    return {
      title: `${tokens.bold(tokens.warn("archive"))} ${tokens.muted("the person's, never the agent's")}${filterText(this.filterInput, this.filtering, this.focused)}`,
      note: tokens.muted(`${this.items.length}/${this.allItems.length} items`),
      ...(this.nowArmed ? { alert: tokens.danger("! armed: r restores now · d twice deletes") } : {}),
      keys: ["/ filter", "enter full content"],
    };
  }

  render(width: number): string[] {
    const lines: string[] = [];
    const inner = Math.max(20, width - 2);
    if (this.items.length === 0) {
      lines.push(canvasLine(`  ${tokens.muted(this.allItems.length === 0 ? "Nothing is archived." : "No matching items.")}`, width));
      lines.push(canvasLine(`  ${tokens.faint("Unpinned items expire at the next collapse; Chat and pins stay.")}`, width));
      return lines;
    }
    lines.push(canvasLine(`  ${tokens.faint("unpinned items expire at the next collapse · Chat and pins stay")}`, width));
    lines.push(canvasLine("", width));
    const start = Math.floor(this.selectedIndex / ArchiveView.pageSize) * ArchiveView.pageSize;
    this.rowLines.clear();
    if (this.items.length > ArchiveView.pageSize) {
      lines.push(canvasLine(`  ${tokens.faint(`items ${start + 1}–${Math.min(start + ArchiveView.pageSize, this.items.length)} of ${this.items.length}`)}`, width));
    }
    this.items.slice(start, start + ArchiveView.pageSize).forEach((item, offset) => {
      const index = start + offset;
      const rowStart = lines.length;
      const selected = index === this.selectedIndex;
      const marker = selected ? tokens.warn("▌") : " ";
      // -> ADR-0013 -- §5: the pin's name, and nothing else on the row, uses the id
      const pin =
        item.pinned === undefined
          ? ""
          : ` ${tokens.pin(`${pinHandle(handleOfRow(item))} ${item.pinned === "user" ? "you" : "agent"}`)}`;
      // -> ADR-0013 -- §5: a key that shows nothing the first time looks broken
      const armed = this.armed === item.id ? ` ${tokens.warn("d again: delete now")}` : "";
      // -> ADR-0013 -- §5: a mark nobody can see looks as if nothing had happened
      const mark =
        item.mark === undefined
          ? ""
          : ` ${tokens.pin(`→ ${item.mark.action} at the next collapse · ${item.mark.author === "user" ? "you" : "agent"}`)}`;
      const kind = item.record !== undefined ? item.record.kind : (item.ephemeral?.kind ?? "item");
      // -> ADR-0013 -- §5: restoring a `read` says something about a file
      const from = item.ephemeral?.kind === "readResult" ? readPathOf(item) : undefined;
      // -> ADR-0013 -- §5: the mark comes first, so a long kind or pin does not hide it
      const pending = item.restorePending === true ? ` ${tokens.warn("restore pending")}` : "";
      const head = `${marker}${mark} ${selected ? tokens.bold(tokens.text(kind)) : tokens.muted(kind)}${pin}${armed}${pending}`;
      lines.push(selected ? selectedLine(head, width) : canvasLine(head, width));
      const summary = from === undefined ? summaryOf(item) : `read of ${from} — ${summaryOf(item)}`;
      const body = wrapText(summary, Math.max(16, inner - 6)).slice(0, 3);
      body.forEach((line) => {
        lines.push(canvasLine(`  ${tokens.muted(line)}`, width));
      });
      lines.push(canvasLine("", width));
      for (let line = rowStart; line < lines.length; line++) this.rowLines.set(line, index);
    });
    const selected = this.selectedItem();
    if (this.detailOpen && selected !== undefined) {
      this.detailLine = lines.length;
      lines.push(canvasLine(`  ${tokens.bold(tokens.text("full item"))} ${tokens.faint("· enter closes · scroll to read")}`, width));
      if (this.detailCache?.item !== selected || this.detailCache.width !== width) {
        // -> ADR-0013 -- §5: JSON keeps every stored field, not only the summary's
        const value = selected.record?.value as { text?: string } | undefined;
        const text = value?.text ?? selected.ephemeral?.text ?? "";
        const content = `${text}\n\nStored item (all fields):\n${JSON.stringify(selected, null, 2)}`;
        const wrapped = plainText(content).split("\n").flatMap((line) => wrapText(line, Math.max(1, width - 4)));
        this.detailCache = { item: selected, width, lines: wrapped.map((line) => canvasLine(`  ${line}`, width)) };
      }
      for (const line of this.detailCache.lines) lines.push(line);
    }
    if (this.revealSelection) {
      this.revealSelection = false;
      const line = this.detailOpen ? this.detailLine : [...this.rowLines].find(([, index]) => index === this.selectedIndex)?.[0];
      if (line !== undefined) this.onReveal?.(line);
    }
    return lines;
  }
}

/** The start of a record's title or text, or of an item's text: at most 100 cells. */
function summaryOf(item: ArchivedItem): string {
  if (item.record !== undefined) {
    const value = item.record.value as { title?: string; text?: string };
    return truncateToWidth(plainText(value.title ?? value.text ?? item.record.kind), 100);
  }
  return truncateToWidth(plainText((item.ephemeral?.text ?? "").slice(0, 400)).replace(/\s+/g, " "), 100);
}

/** The path that a swept `read` was given; undefined when the store recorded none. */
function readPathOf(item: ArchivedItem): string | undefined {
  const data = item.ephemeral?.data;
  if (data === null || typeof data !== "object") return undefined;
  const path = (data as { path?: unknown }).path;
  return typeof path === "string" ? path : undefined;
}
