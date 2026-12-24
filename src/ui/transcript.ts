// -> ADR-0012 -- §1: everything the agent does, in the context's order
import { matchesKey, truncateToWidth, visibleWidth, type Component, type Focusable } from "@earendil-works/pi-tui";

import type { CartoBrain, Mark, PinnedEphemeral } from "../domain/records.js";
import { parseProjection } from "./context-view.js";
import type { PanelText } from "./frame.js";
import { TEXT_END, TEXT_START, wrapText } from "./selection.js";
import { canvasLine, drawableName, padLine, plainText, raisedLine, renderMarkdown, statusLine, statusWarnLine, tokens } from "./tokens.js";
import { RecordControls, type RecordAction } from "./record-controls.js";

// -> ADR-0012 -- §12: a key here is the same act as on the Context view's row
/** What a block is, in the Context view's terms: a Chat block its record, a card its ephemeral item. */
export type BlockTarget = { part: "chat" | "tool-work" | "ephemera"; id: string };

/** A block the keys can select: where it was drawn, and what it is. */
type Selectable = { key: string; target?: BlockTarget; text: string; start: number; end: number; /** A landed plain-text card can be promoted to Chat (§2.3). */ promotable?: boolean; /** An agent Chat block with no Chat record (not written yet, failed, or gone): its target is the `chat` call, which `p` must not pin (§3.2). */ unboundChat?: true };


/** What `p` says on an agent Chat block or `chat` call row with no Chat record: there is nothing to pin. */
export const NO_CHAT_RECORD = "this message has no Chat record, so it cannot be pinned";

type CardBase = {
  /** The same across rebuilds: `ctx-`, `result-` or `head-` for a landed card, `live-` or `livetool-` in flight. */
  id: string;
  /** `X3` for an item; `R` or `S` for a tool's result. */
  handle?: string;
  /** True in flight: the card starts open, and a landed one replaces it when the round lands. */
  live?: boolean;
  /** The state of a tool in flight; undefined on a landed card. */
  status?: "pending" | "running" | "sleeping" | "waiting" | "done";
  /** On a tool's result: the call came back as an error. */
  failed?: boolean;
  /** The sweep's id of the part it renders; `resultId` is the sweep's id of the result it renders. */
  sourceId?: string;
  resultId?: string;
  /** It is in the frozen head, even if it has since been unpinned. */
  headItem?: boolean;
  /** The person marked this item for deletion at the next collapse. */
  deleteMarked?: boolean;
  /** The model round it belongs to; consecutive entries of one round fold into one turn card. */
  turn?: number;
};
export type CardEntry =
  | (CardBase & { kind: "reasoning"; text: string })
  | (CardBase & { kind: "output"; text: string })
  | (CardBase & { kind: "tool"; name: string; args: string; /** Retained running output while the call executes; preferred as the card body when present. */ output?: string });

export type TranscriptEntry =
  | { kind: "person"; text: string; /** The `C` handle, stamped on the message or the frozen head record's. */ handle?: string; /** The Brain Chat record this line is, once it has one (§2.3). */ recordId?: string; /** Restored person messages without a Chat record are ephemeral. */ sourceId?: string; mark?: Mark | undefined; /** The person pinned this Chat record (§3.2). */ pinned?: true }
  | { kind: "agent"; text: string; /** The Brain chat record this block is a rendering of; omitted for boot-burst text. */ recordId?: string; /** The live call when no record can be found. */ sourceId?: string; /** The record's handle (§5.4). A Chat record survives a collapse, so its handle is the Brain's own. */ handle?: string; /** A pending Brain action, not historical transcript content. */ mark?: Mark | undefined; /** The person pinned this Chat record (§3.2). */ pinned?: true; /** The model round this Chat was written in; it renders inside that round's turn card. */ turn?: number }
  | { kind: "system"; text: string; /** The Brain chat record this system notice is (e.g. automatic collapse). */ recordId?: string; handle?: string; mark?: Mark | undefined; /** The person pinned this Chat record (§3.2). */ pinned?: true }
  | { kind: "status"; text: string; tone?: "warn"; turn?: number }
  | CardEntry;

export const isCard = (entry: TranscriptEntry): entry is CardEntry =>
  entry.kind === "reasoning" || entry.kind === "output" || entry.kind === "tool";

/** The model round of a card, of an agent's Chat or of a stop line, if it has one. */
const turnOf = (entry: TranscriptEntry): number | undefined => {
  if (isCard(entry)) return entry.turn;
  if (entry.kind === "agent" || entry.kind === "status") return entry.turn;
  return undefined;
};

/** The plain text of an entry, for copying a whole round. */
const entryText = (entry: TranscriptEntry): string => {
  if (entry.kind === "tool") return `tool ${entry.name}\n${entry.output ?? entry.args}`;
  return entry.text;
};

/** The frozen head's Chat and pinned items, in the head's order; the head's other entries are left out. */
export function frozenTranscript(
  text: string,
  brain: CartoBrain,
  chatIds: readonly string[],
  frozenItems: ReadonlyMap<string, PinnedEphemeral>,
  person: string,
): TranscriptEntry[] {
  const entries: TranscriptEntry[] = [];
  let chatIndex = 0;
  for (const row of parseProjection(text)) {
    const [header = ""] = row.lines;
    const lines = row.body;
    if (row.kind === "chat") {
      const id = chatIds[chatIndex++];
      const record = brain.chat.find((candidate) => candidate.id === id);
      const speaker = /^C\d+ \[([^\]]*)\]/.exec(header)?.[1];
      const author = record?.author ?? (speaker === "system" ? "system" : speaker === person ? "user" : "agent");
      const content = lines.join("\n");
      entries.push({
        kind: author === "user" ? "person" : author === "system" ? "system" : "agent",
        text: content,
        handle: row.key,
        ...(record === undefined ? {} : { recordId: record.id, mark: record.mark, ...(record.pinned === undefined ? {} : { pinned: true as const }) }),
      });
    } else if (row.kind === "ephemera") {
      const match = /^[XRS]\d+ \[([^\]]+)\] ?(.*)$/.exec(header);
      const kind = match?.[1];
      const content = [match?.[2] ?? "", ...lines].join("\n");
      const item = frozenItems.get(row.key);
      const source = item === undefined ? {} : { sourceId: item.id, headItem: true, deleteMarked: brain.ephemeralDeletes?.includes(item.id) === true };
      if (kind === "toolResult" || kind === "readResult") {
        entries.push({ kind: "tool", id: `head-${row.key}`, handle: row.key, name: item?.entity?.tool ?? (kind === "readResult" ? "read" : "result"), args: "", output: content, ...(item === undefined ? {} : { resultId: item.id, headItem: true, deleteMarked: brain.ephemeralDeletes?.includes(item.id) === true }) });
      } else if (kind === "reasoning") {
        entries.push({ kind: "reasoning", id: `head-${row.key}`, handle: row.key, text: content, ...source });
      } else {
        entries.push({ kind: "output", id: `head-${row.key}`, handle: row.key, text: content, ...source });
      }
    }
  }
  return entries;
}

/** The frozen head, then the live body by its place in the context. */
export function orderTranscript(head: readonly TranscriptEntry[], body: ReadonlyArray<{ key: number; entry: TranscriptEntry }>): TranscriptEntry[] {
  return [...head, ...[...body].sort((left, right) => left.key - right.key).map(({ entry }) => entry)];
}

/** Shows UI status through pi's flash; a repeat of the message on screen is dropped. */
export function createStatusNotifier(flash: (message: string, durationMs: number) => void, now: () => number = Date.now): (message: string) => void {
  let last: { message: string; at: number } | undefined;
  const duration = 3_000;
  return (message) => {
    const at = now();
    if (last?.message === message && at - last.at >= 0 && at - last.at < duration) return;
    last = { message, at };
    // -> drawableName -- a message may name a file, and a file's name can hold anything
    flash(drawableName(message), duration);
  };
}

/** A card's label column, after the spine and a gap: its body starts there, and every line of it lines up. */
const LABEL_WIDTH = 6;
const PREFIX_WIDTH = LABEL_WIDTH + 2;
/** The left margin, added to every line after it is built: a line must leave room for it. */
const INSET = 2;
const SPINE = "▌";
const GUTTER = "│ ";
/** How many lines of a streaming card are on screen while it is arriving. */
const LIVE_TAIL = 8;
// -> ADR-0012 -- §14: a fixed height, so the landed rows do not jump at every round
/** Rows of the stage at the tail while a run is on, its rule included. */
const STAGE_ROWS = 12;
// -> ADR-0012 -- §13: an open card is read, not skimmed
/** How many lines of an open landed card show before it asks to be opened fully. */
const OPEN_WINDOW = 24;

/** Where a card was drawn, and which of its rows is the header and which the hidden-lines rule. */
interface CardRange {
  id: string;
  start: number;
  end: number;
  /** The header's row: a click on it folds or opens the card. -1 when the stage has scrolled it out of sight. */
  header: number;
  /** The hidden-lines rule's row; undefined when no line is hidden or the rule is out of the stage's sight. */
  more?: number;
  /** What the range covers; undefined for a card. */
  kind?: "card" | "turn" | "chat";
}

// -> ADR-0012 -- §13: a long result needs a page and a short one does not
/** How much of a card shows: its header, a window on its body, or the whole body. */
type CardView = "folded" | "open" | "full";

interface WrapMemo {
  width: number;
  key: string;
  lines: string[];
}

/** What a card is called: a tool card by its tool's name, the others by what kind of thing they are. */
const kindLabel = (card: CardEntry): string => (card.kind === "reasoning" ? "thinking" : card.kind === "output" ? "text" : card.name.length > 0 ? drawableName(card.name) : "tool");
const kindTint = (card: CardEntry): ((text: string) => string) =>
  card.kind === "reasoning" ? tokens.reasoning : card.kind === "output" ? tokens.output : tokens.tool;

const oneLine = (text: string): string => plainText(text).replace(/\s+/g, " ").trim();
const firstLine = (text: string): string => {
  for (const line of plainText(text).split("\n")) {
    if (line.trim().length > 0) return line.trim();
  }
  return "";
};
const memoKey = (text: string): string => `${text.length}:${text.slice(0, 64)}:${text.slice(-64)}`;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function formatObjectArgs(obj: Record<string, unknown>): string {
  const entries = Object.entries(obj);
  if (entries.length === 0) return "{}";
  const lines: string[] = [];
  for (const [key, value] of entries) {
    if (value === undefined) continue;
    if (typeof value === "string") {
      if (value.includes("\n")) {
        lines.push(`${key}:`);
        for (const line of value.split("\n")) {
          lines.push(`  ${line}`);
        }
      } else {
        lines.push(`${key}: ${value}`);
      }
    } else if (typeof value === "number" || typeof value === "boolean") {
      lines.push(`${key}: ${value}`);
    } else if (Array.isArray(value)) {
      if (value.length === 0) {
        lines.push(`${key}: []`);
      } else if (value.every((item) => typeof item === "string" || typeof item === "number")) {
        lines.push(`${key}: [${value.join(", ")}]`);
      } else {
        lines.push(`${key}:`);
        for (const item of value) {
          if (isRecord(item)) {
            const inner = formatObjectArgs(item).split("\n");
            lines.push(`  - ${inner[0]}`);
            for (let i = 1; i < inner.length; i++) {
              lines.push(`    ${inner[i]}`);
            }
          } else {
            lines.push(`  - ${String(item)}`);
          }
        }
      }
    } else if (isRecord(value)) {
      lines.push(`${key}:`);
      const inner = formatObjectArgs(value).split("\n");
      for (const line of inner) {
        lines.push(`  ${line}`);
      }
    } else {
      lines.push(`${key}: ${JSON.stringify(value)}`);
    }
  }
  return lines.join("\n");
}

/** Arguments as `key: value` lines; while the name is unknown or the JSON is incomplete, the raw text. */
export function formatToolArgs(args: unknown, name?: string): string {
  if (args === undefined || args === null) return "";
  if (!name || name.trim() === "") {
    if (typeof args === "string") return args;
    try {
      return JSON.stringify(args, null, 2);
    } catch {
      return String(args);
    }
  }
  if (typeof args === "string") {
    const trimmed = args.trim();
    if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
      try {
        const parsed = JSON.parse(trimmed);
        if (isRecord(parsed)) return formatObjectArgs(parsed);
      } catch {
        // -> ADR-0012 -- §13: arguments that are not complete JSON yet are shown as they are
      }
    }
    return args;
  }
  if (isRecord(args)) return formatObjectArgs(args);
  return String(args);
}

interface TurnFigures { results: number; lines: number }

/** What each round's row counts, by the first entry of its run in `items`. */
function turnFigures(items: readonly TranscriptEntry[]): Map<TranscriptEntry, TurnFigures> {
  const figures = new Map<TranscriptEntry, TurnFigures>();
  let current: { turn: number; figures: TurnFigures } | undefined;
  for (const entry of items) {
    const turn = turnOf(entry);
    if (turn === undefined) { current = undefined; continue; }
    if (current?.turn !== turn) {
      current = { turn, figures: { results: 0, lines: 0 } };
      figures.set(entry, current.figures);
    }
    if (!isCard(entry) || entry.resultId === undefined) continue;
    current.figures.results += 1;
    current.figures.lines += (entry.kind === "tool" ? entry.output ?? entry.args : entry.text).split("\n").length;
  }
  return figures;
}

/** The counts as columns that line up from row to row: every text returned has the same width. */
function figureColumns(all: readonly TurnFigures[]): (figures: TurnFigures) => string {
  const count = (figures: TurnFigures) => (figures.results === 0 ? "no" : String(figures.results));
  const resultWord = (figures: TurnFigures) => (figures.results === 1 ? "result" : "results");
  const lineWord = (figures: TurnFigures) => (figures.lines === 1 ? "line" : "lines");
  const widest = (rows: readonly TurnFigures[], text: (figures: TurnFigures) => string) => Math.max(0, ...rows.map((row) => text(row).length));
  const counted = all.filter((figures) => figures.results > 0);
  const countWidth = widest(all, count);
  const resultWidth = widest(all, resultWord);
  const linesWidth = widest(counted, (figures) => String(figures.lines));
  const lineWidth = widest(counted, lineWord);
  const second = counted.length === 0 ? 0 : 3 + linesWidth + 1 + lineWidth;
  return (figures) => {
    const results = `${count(figures).padStart(countWidth)} ${resultWord(figures).padEnd(resultWidth)}`;
    if (figures.results === 0) return results + " ".repeat(second);
    return `${results} · ${String(figures.lines).padStart(linesWidth)} ${lineWord(figures).padEnd(lineWidth)}`;
  };
}

export class TranscriptView implements Component, Focusable {
  /** Set by the TUI when the focus moves here: the block cursor takes the keys while it is true. */
  focused = false;
  private items: TranscriptEntry[] = [];
  private queued: Array<{ text: string; mode: string }> = [];
  private liveCards: CardEntry[] = [];
  /** A run is on: the stage is reserved at the tail even between rounds. */
  private running = false;
  /** The first live row the stage shows, when the person has scrolled it; undefined follows the tail. */
  private stageScroll: number | undefined;
  /** Where the stage was drawn; `capacity` is how many of the `total` live rows it shows. */
  private stage: { start: number; end: number; total: number; capacity: number } | undefined;
  private views = new Map<string, CardView>();
  /** Each round's fold, by its id; a round the person opens stays open. */
  private turnViews = new Map<number, "folded" | "open">();
  /** True for a Chat block in a round that is folded, by its record or source id; it lands open. */
  private chatFolds = new Map<string, boolean>();
  private wrapMemo = new Map<string, WrapMemo>();
  private ranges: CardRange[] = [];
  private selectables: Selectable[] = [];
  private cacheWidth = -1;
  private cacheLines: string[] = [];
  private lastWidth = 80;
  private selecting = false;
  private cursorKey: string | undefined;
  private cursorIndex = 0;
  /** The card whose first `a` waits for a second one, as in the Context view. */
  private archiveConfirmation: string | undefined;
  /** The marks every view has; this class holds whether `!` is armed. */
  readonly controls = new RecordControls();

  /** `p` on the selected card or Chat block; on a Chat block it pins the record. */
  onTogglePin?: (part: BlockTarget["part"], id: string) => void;
  /** `p` on an agent Chat block with no Chat record: nothing is pinned, and the person is told why. */
  onPinRefused?: (reason: string) => void;
  onArchive?: (part: BlockTarget["part"], id: string, now: boolean) => void;
  onDelete?: (part: BlockTarget["part"], id: string, now: boolean) => void;
  onWithdrawMark?: (part: BlockTarget["part"], id: string) => void;
  /** Leave block selection: the host hands the focus back to the prompt. */
  onLeave?: () => void;
  /** Keep the selected block on screen: the host scrolls its pane to these lines. */
  onReveal?: (start: number, end: number) => void;

  constructor(private readonly options: { project?: string } = {}) {
    this.controls.onMark = (key, action, now) => this.markBlock(key, action, now);
    this.controls.onWithdraw = (key) => {
      const target = this.selectables.find((block) => block.key === key)?.target;
      if (this.archiveConfirmation === key) this.archiveConfirmation = undefined;
      else if (target !== undefined) this.onWithdrawMark?.(target.part, target.id);
      this.cacheWidth = -1;
    };
  }

  /** True while a block is selected and the keys are the block's. */
  isSelecting(): boolean {
    return this.selecting;
  }

  /** Select the last block, the one nearest the prompt; false when there is nothing to select. */
  startSelecting(): boolean {
    this.render(this.lastWidth);
    const last = this.selectables.at(-1);
    if (last === undefined) return false;
    this.selecting = true;
    this.cursorKey = last.key;
    this.cursorIndex = this.selectables.length - 1;
    this.cacheWidth = -1;
    this.reveal();
    return true;
  }

  stopSelecting(): void {
    this.selecting = false;
    this.cursorKey = undefined;
    this.archiveConfirmation = undefined;
    if (this.controls.nowArmed) this.controls.toggleApplyNow();
    this.cacheWidth = -1;
  }

  /** The key of the selected block, which the marks act on; undefined when none is selected. */
  selectedKey(): string | undefined {
    return this.selecting ? this.cursorKey : undefined;
  }

  private selectedBlock(): Selectable | undefined {
    return this.selectables.find((block) => block.key === this.cursorKey);
  }

  private moveCursor(to: number): void {
    if (this.selectables.length === 0) return;
    const index = Math.max(0, Math.min(this.selectables.length - 1, to));
    this.cursorIndex = index;
    this.cursorKey = this.selectables[index]?.key;
    this.archiveConfirmation = undefined;
    this.cacheWidth = -1;
    this.render(this.lastWidth);
    this.reveal();
  }

  private reveal(): void {
    const block = this.selectedBlock();
    if (block !== undefined) this.onReveal?.(block.start, block.end);
  }

  /** The whole text of the selected block, whatever its fold or the viewport. */
  selectedText(): string | undefined {
    if (!this.selecting) return undefined;
    this.render(this.lastWidth);
    return this.selectedBlock()?.text;
  }

  /** What the selected block is; undefined when it has no identity a key can act on. */
  selectedTarget(): BlockTarget | undefined {
    if (!this.selecting) return undefined;
    this.render(this.lastWidth);
    return this.selectedBlock()?.target;
  }

  /** The part of the selected block; undefined when nothing on it can be pinned or marked. */
  selectedPart(): BlockTarget["part"] | undefined {
    return this.selecting ? this.selectedBlock()?.target?.part : undefined;
  }

  // -> ADR-0012 -- §12: one act for the key and the palette, so they cannot drift
  /** The selected block's text when it can become Chat (a landed plain-text card); undefined for all else. */
  promoteSelected(): string | undefined {
    if (!this.selecting) return undefined;
    const block = this.selectedBlock();
    return block?.promotable === true ? block.text : undefined;
  }

  /** Pin or unpin the selected card or Chat block; `p` and the palette both call this. */
  pinSelected(): void {
    const block = this.selectedBlock();
    // -> ADR-0012 -- §12: a pin on the live item would not hold the words against the agent
    if (block?.unboundChat === true) {
      this.onPinRefused?.(NO_CHAT_RECORD);
      return;
    }
    const target = block?.target;
    if (target?.part === "tool-work" || target?.part === "ephemera" || target?.part === "chat") this.onTogglePin?.(target.part, target.id);
  }

  /** Mark the selected block; `a`, `d` and the palette all call this. */
  markSelected(action: RecordAction): void {
    this.controls.mark(this.cursorKey, action);
  }

  withdrawSelected(): void {
    this.controls.withdraw(this.cursorKey);
  }

  toggleApplyNow(): boolean {
    const armed = this.controls.toggleApplyNow();
    this.cacheWidth = -1;
    return armed;
  }

  // -> SPEC.md -- §4.1: an ephemeral item asks first, and the second `a` archives it at once
  private markBlock(key: string, action: RecordAction, now: boolean): void {
    const target = this.selectables.find((block) => block.key === key)?.target;
    if (target === undefined) return;
    const ephemeral = target.part === "tool-work" || target.part === "ephemera";
    if (ephemeral && action === "archive" && !now && this.archiveConfirmation !== key) {
      this.archiveConfirmation = key;
      this.cacheWidth = -1;
      return;
    }
    this.archiveConfirmation = undefined;
    if (action === "archive") this.onArchive?.(target.part, target.id, ephemeral || now);
    else this.onDelete?.(target.part, target.id, now);
    this.cacheWidth = -1;
  }

  /** The keys that move the cursor, fold and leave; `p` and the marks come through the command registry. */
  handleInput(data: string): void {
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
      this.onLeave?.();
      return;
    }
    if (matchesKey(data, "enter") || matchesKey(data, "space")) this.toggleSelected();
    else if (matchesKey(data, "k") || matchesKey(data, "up")) this.moveCursor(this.cursorIndex - 1);
    else if (matchesKey(data, "j") || matchesKey(data, "down")) this.moveCursor(this.cursorIndex + 1);
    else if (matchesKey(data, "g")) this.moveCursor(0);
    else if (data === "G") this.moveCursor(this.selectables.length - 1);
  }

  /** `enter` or `space`: open or fold the selected block: a round, a Chat block in one, or a card. */
  private toggleSelected(): void {
    const block = this.selectedBlock();
    if (block === undefined) return;
    if (block.key.startsWith("turn:")) {
      this.toggleTurn(Number(block.key.slice("turn:".length)));
    } else if (block.key.startsWith("chatblock:")) {
      const key = block.key.slice("chatblock:".length);
      this.chatFolds.set(key, this.chatFolds.get(key) !== true);
    } else if (block.key.startsWith("card:")) {
      const card = this.cardById(block.key.slice("card:".length));
      if (card === undefined) return;
      this.views.set(card.id, this.viewOf(card) === "folded" ? "open" : "folded");
    } else return;
    this.cacheWidth = -1;
    this.render(this.lastWidth);
    this.reveal();
  }

  // -> ADR-0012 -- §13: a manual fold survives the round being folded and opened again
  /** Open or fold a round; opening also opens each of its cards whose state the person has not chosen. */
  private toggleTurn(turn: number): void {
    const opens = (this.turnViews.get(turn) ?? "folded") === "folded";
    this.turnViews.set(turn, opens ? "open" : "folded");
    if (!opens) return;
    for (const entry of this.items) {
      if (isCard(entry) && turnOf(entry) === turn && this.views.get(entry.id) === undefined) {
        this.views.set(entry.id, "open");
      }
    }
  }

  /** Replace the landed list (already in final order) and the queued list (rendered after it). */
  setEntries(entries: TranscriptEntry[], queued: Array<{ text: string; mode: string }> = []): void {
    this.items = [...entries];
    this.queued = [...queued];
    this.pruneState();
    this.cacheWidth = -1;
  }

  /** Replace the cards of the round in flight, rendered after the landed list and before the queued lines. */
  setLive(cards: CardEntry[]): void {
    // -> ADR-0012 -- §14: a new round follows its tail again
    if (cards.length === 0 || cards[0]?.id !== this.liveCards[0]?.id) this.stageScroll = undefined;
    this.liveCards = [...cards];
    this.pruneState();
    this.cacheWidth = -1;
  }

  /** Whether a run is in flight: while it is, the stage is reserved at the tail. */
  setRunning(running: boolean): void {
    if (this.running === running) return;
    this.running = running;
    this.stageScroll = undefined;
    this.cacheWidth = -1;
  }

  snapshot(): TranscriptEntry[] {
    return [...this.items, ...this.liveCards];
  }

  reset(): void {
    this.items = [];
    this.queued = [];
    this.liveCards = [];
    this.views.clear();
    this.turnViews.clear();
    this.chatFolds.clear();
    this.wrapMemo.clear();
    this.cacheWidth = -1;
  }

  get length(): number {
    return this.items.length + this.liveCards.length + this.queued.length;
  }

  invalidate(): void {
    this.cacheWidth = -1;
  }

  // -> ADR-0012 -- §13: a card inside a folded round does not count as open
  /** Open every card and round, or fold them all when any on screen is open. */
  toggleAllCards(): void {
    const ids = this.cardIds();
    const turns = this.turnIds();
    if (ids.length === 0 && turns.length === 0) return;
    const anyOpen =
      ids.some((id) => {
        const card = this.cardById(id);
        const turn = card === undefined ? undefined : turnOf(card);
        const hidden = turn !== undefined && (this.turnViews.get(turn) ?? "folded") === "folded";
        return card !== undefined && !hidden && this.viewOf(card) !== "folded";
      }) ||
      turns.some((turn) => (this.turnViews.get(turn) ?? "folded") !== "folded");
    for (const id of ids) this.views.set(id, anyOpen ? "folded" : "open");
    for (const turn of turns) this.turnViews.set(turn, anyOpen ? "folded" : "open");
    this.cacheWidth = -1;
  }

  private turnIds(): number[] {
    const ids: number[] = [];
    const seen = new Set<number>();
    for (const entry of this.items) {
      const turn = turnOf(entry);
      if (turn !== undefined && !seen.has(turn)) {
        seen.add(turn);
        ids.push(turn);
      }
    }
    return ids;
  }

  private cardIds(): string[] {
    const ids: string[] = [];
    for (const entry of this.items) if (isCard(entry)) ids.push(entry.id);
    for (const card of this.liveCards) ids.push(card.id);
    return ids;
  }

  private cardById(id: string): CardEntry | undefined {
    for (const entry of this.items) if (isCard(entry) && entry.id === id) return entry;
    return this.liveCards.find((card) => card.id === id);
  }

  // -> ADR-0012 -- §13: a card in flight opens by itself, and a landed one starts folded
  private viewOf(card: CardEntry): CardView {
    return this.views.get(card.id) ?? (card.live === true ? "open" : "folded");
  }

  private pruneState(): void {
    const present = new Set(this.cardIds());
    for (const id of [...this.views.keys()]) if (!present.has(id)) this.views.delete(id);
    for (const id of [...this.wrapMemo.keys()]) if (!present.has(id)) this.wrapMemo.delete(id);
    const turns = new Set(this.turnIds());
    for (const turn of [...this.turnViews.keys()]) if (!turns.has(turn)) this.turnViews.delete(turn);
    const burgers = new Set<string>();
    for (const entry of this.items) {
      if (entry.kind !== "agent" || turnOf(entry) === undefined) continue;
      const key = entry.recordId ?? entry.sourceId;
      if (key !== undefined) burgers.add(key);
    }
    for (const key of [...this.chatFolds.keys()]) if (!burgers.has(key)) this.chatFolds.delete(key);
  }

  /** What the transcript's panel says. */
  panelText(): PanelText {
    return {
      title: tokens.bold(tokens.text("transcript")),
      ...(this.isSelecting() ? { keys: ["esc back to the prompt", "j/k walk", "enter opens", "y copies"] } : {}),
    };
  }

  /** Plain text of the whole transcript, for `/copy`: cards in full, never folded. */
  toPlainText(): string {
    const lines: string[] = [];
    for (const entry of this.items) {
      if (entry.kind === "person") lines.push(`you: ${entry.text}`);
      else if (entry.kind === "agent") lines.push(`carto: ${entry.text}`);
      else if (entry.kind === "system") lines.push(`system: ${entry.text}`);
      else if (entry.kind === "status") lines.push(`· ${entry.text}`);
      else if (entry.kind === "reasoning") lines.push(`thinking: ${entry.text}`);
      else if (entry.kind === "output") lines.push(`text: ${entry.text}`);
      else lines.push(`tool ${entry.name}`, ...(entry.output ?? entry.args).split("\n").map((line) => `  ${line}`));
    }
    for (const card of this.liveCards) {
      if (card.kind === "reasoning") lines.push(`thinking: ${card.text}`);
      else if (card.kind === "output") lines.push(`text: ${card.text}`);
      else lines.push(`tool ${card.name}`, ...(card.output ?? card.args).split("\n").map((line) => `  ${line}`));
    }
    for (const item of this.queued) lines.push(`you (queued): ${item.text}`);
    return lines.join("\n");
  }

  // -> ADR-0012 -- §13: the spine runs the full height, so a long reply is one object
  /** A voice block: a header row with spine, label and handle, then the body's lines. */
  private block(who: "you" | "carto" | "system", text: string, width: number, handle?: string, extra?: string): string[] {
    const tint = who === "you" ? tokens.person : who === "system" ? tokens.warn : tokens.agent;
    const label = who;
    const marker = [
      handle === undefined || handle.length === 0 ? "" : tokens.faint(handle),
      extra === undefined || extra.length === 0 ? "" : tokens.pin(extra),
    ]
      .filter((part) => part.length > 0)
      .map((part) => ` ${part}`)
      .join("");
    const spine = `${tint(SPINE)} ${TEXT_START}`;
    const header = `${spine}${tint(tokens.bold(label))}${marker}`;
    const body = Math.max(1, width - INSET - 2);
    const lines: string[] = [header];
    if (who === "carto") {
      const rendered = renderMarkdown(text, body, tokens.text);
      if (rendered.length === 0) lines.push(spine);
      else for (const line of rendered) lines.push(`${spine}${line}`);
      return lines;
    }
    const bodyInk = who === "system" ? tokens.muted : tokens.text;
    for (const logical of plainText(text).split("\n")) {
      if (logical.length === 0) {
        lines.push(spine);
        continue;
      }
      for (const line of wrapText(logical, body)) {
        lines.push(`${spine}${bodyInk(line)}`);
      }
    }
    return lines;
  }

  private wrapBody(card: CardEntry, width: number): string[] {
    const body = card.kind === "tool" ? card.output ?? card.args : card.text;
    const widthLimit = Math.max(1, width - PREFIX_WIDTH - visibleWidth(GUTTER));
    const key = memoKey(body);
    const cached = this.wrapMemo.get(card.id);
    if (cached !== undefined && cached.width === widthLimit && cached.key === key) return cached.lines;
    const lines: string[] = [];
    for (const logical of plainText(body).split("\n")) {
      if (logical.length === 0) {
        lines.push("");
        continue;
      }
      lines.push(...wrapText(logical, widthLimit));
    }
    this.wrapMemo.set(card.id, { width: widthLimit, key, lines });
    return lines;
  }

  private cardHeader(card: CardEntry, width: number, view: CardView, depth: number): string {
    const tint = kindTint(card);
    const glyph = view === "folded" ? "▸" : view === "open" ? "▾" : "⇣";
    const labelText = kindLabel(card);
    const label = tint(tokens.bold(labelText));
    const gap = "  ";
    // -> ADR-0012 -- §13: every caret stands in one column, with a handle or without
    const handle = card.handle === undefined ? "" : ` ${tokens.faint(card.handle)}`;
    const keyPrefix = `${"  ".repeat(depth + 1)}${tint(glyph)} ${TEXT_START}${label}${handle}`;

    const marks: string[] = [];
    if (card.deleteMarked === true) marks.push(tokens.danger("· delete on collapse"));
    if (card.failed === true) marks.push(tokens.danger("· failed"));
    else if (card.status === "running") marks.push(tokens.faint("· running"));
    else if (card.status === "pending") marks.push(tokens.faint("· queued"));
    else if (card.status === "sleeping") marks.push(tokens.faint("· sleeping"));
    else if (card.status === "waiting") marks.push(tokens.faint("· waiting"));

    if (view !== "folded") {
      const tail = marks.length > 0 ? ` ${marks.join(" ")}` : "";
      const depth = view === "full" ? ` ${tokens.faint("· full")}` : "";
      return `${keyPrefix}${depth}${tail}`;
    }
    const summary = card.kind === "tool"
      ? (card.args.trim().length > 0 ? oneLine(card.args) : "")
      : firstLine(card.text);
    const room = Math.max(1, width - visibleWidth(keyPrefix) - gap.length - 2);
    const preview = truncateToWidth(summary.length === 0 ? "…" : summary, room, "…");
    const tail = marks.length > 0 ? ` ${marks.join(" ")}` : "";
    return `${keyPrefix}${gap}${tokens.muted(preview)}${tail}`;
  }

  /** One card's lines, and where its header and its hidden-lines rule landed. */
  private renderCard(card: CardEntry, width: number, start: number, depth = 0): { lines: string[]; range: CardRange } {
    const view = this.viewOf(card);
    const lines = [this.cardHeader(card, width, view, depth)];
    const range: CardRange = { id: card.id, start, end: start, header: start };
    if (view === "folded") {
      range.end = start + 1;
      return { lines, range };
    }
    const body = this.wrapBody(card, width - depth * 2);
    const total = body.length;
    const indent = " ".repeat(PREFIX_WIDTH - 2 + depth * 2);
    const gutter = `${tokens.rule(GUTTER)}${TEXT_START}`;
    const paint = (line: string): string =>
      card.kind === "reasoning" ? tokens.reasoning(line) : card.kind === "output" ? tokens.output(line) : tokens.text(line);
    // -> ADR-0012 -- §13: a card in flight shows its end and a landed one its start
    const shown = card.live === true ? LIVE_TAIL : OPEN_WINDOW;
    const windowed = view !== "full" && total > shown;
    if (windowed) {
      const hidden = total - shown;
      const rule = `${indent}${gutter}${TEXT_END}${tokens.faint(`⋯ ${hidden} line${hidden === 1 ? "" : "s"} ${card.live === true ? "earlier" : "more"} · click to show`)}`;
      if (card.live === true) {
        range.more = lines.length + start;
        lines.push(rule);
        for (const line of body.slice(total - shown)) lines.push(`${indent}${gutter}${paint(line)}`);
      } else {
        for (const line of body.slice(0, shown)) lines.push(`${indent}${gutter}${paint(line)}`);
        range.more = lines.length + start;
        lines.push(rule);
      }
    } else {
      for (const line of body) lines.push(`${indent}${gutter}${paint(line)}`);
    }
    range.end = start + lines.length;
    return { lines, range };
  }

  private rangeAt(y: number): CardRange | undefined {
    return this.ranges.find((range) => y >= range.start && y < range.end);
  }

  // -> ADR-0012 -- §15: a click never pins or marks; those are keys
  handleMouse(event: import("@earendil-works/pi-tui").TuiMouseEvent): import("@earendil-works/pi-tui").TuiMouseEventResult | undefined {
    if (event.type === "wheel") return this.wheelStage(event.y, event.wheelDelta ?? 0);
    if (this.stage !== undefined && event.y === this.stage.start) {
      if (event.type === "click" && this.stageScroll !== undefined) {
        this.stageScroll = undefined;
        this.cacheWidth = -1;
        return { handled: true, render: true };
      }
      return undefined;
    }
    const cardRange = this.rangeAt(event.y);
    if (cardRange === undefined) return undefined;

    // -> ADR-0012 -- §15: a press must stay unhandled, or no text can be selected
    if (event.type === "click") {
      if (cardRange.kind === "turn") {
        // -> ADR-0012 -- §15: a click on a folded round opens it; an open one folds by its header only
        const turn = Number(cardRange.id.slice("turn:".length));
        const folded = (this.turnViews.get(turn) ?? "folded") === "folded";
        // -> ADR-0012 -- §15: a click that does nothing is unhandled, so a double click selects a word
        if (!folded && event.y !== cardRange.header) return undefined;
        this.toggleTurn(turn);
        this.cacheWidth = -1;
        return { handled: true, render: true };
      }
      if (cardRange.kind === "chat") {
        if (event.y !== cardRange.header) return undefined;
        this.chatFolds.set(cardRange.id, this.chatFolds.get(cardRange.id) !== true);
        this.cacheWidth = -1;
        return { handled: true, render: true };
      }
      const card = this.cardById(cardRange.id);
      if (card === undefined) return undefined;
      const view = this.viewOf(card);
      if (event.y === cardRange.header) {
        this.views.set(card.id, view === "folded" ? "open" : "folded");
      } else if (view === "full") {
        this.views.set(card.id, "open");
      } else if (cardRange.more !== undefined) {
        this.views.set(card.id, "full");
      } else {
        // -> ADR-0012 -- §15: a short body shows everything already, and a click must not fold it
        return undefined;
      }
      this.cacheWidth = -1;
      return { handled: true, render: true };
    }
    return undefined;
  }

  // -> ADR-0012 -- §14: the page stays put until the stage is at its edge
  /** Scrolls the stage under the wheel; undefined hands the wheel on to the page. */
  private wheelStage(y: number, delta: number): import("@earendil-works/pi-tui").TuiMouseEventResult | undefined {
    const stage = this.stage;
    if (stage === undefined || delta === 0 || y < stage.start || y >= stage.end) return undefined;
    const max = Math.max(0, stage.total - stage.capacity);
    const current = this.stageScroll ?? max;
    const next = Math.max(0, Math.min(max, current + delta));
    if (next === current) return undefined;
    this.stageScroll = next === max ? undefined : next;
    this.cacheWidth = -1;
    return { handled: true, render: true };
  }

  private emptyState(width: number): string[] {
    const project = this.options.project ?? "this project";
    const rule = tokens.rule("─".repeat(Math.max(1, Math.min(width - 4, 46))));
    return [
      "",
      `  ${tokens.bold(tokens.accent("carto"))}  ${tokens.bold(tokens.text(project))}`,
      `  ${rule}`,
      "",
      `  ${tokens.muted("Your working attention on this project. The Brain holds what it")}`,
      `  ${tokens.muted("understands; the context is rebuilt from it at every collapse.")}`,
      "",
      `  ${tokens.muted("Type to work. The agent speaks through")} ${tokens.agent("chat")}${tokens.muted("; its reasoning")}`,
      `  ${tokens.muted("and tool calls appear here as cards you can fold open.")}`,
      "",
      `  ${tokens.accent("^p")} ${tokens.faint("palette")}   ${tokens.accent("^o")} ${tokens.faint("jump")}   ${tokens.accent("/help")} ${tokens.faint("commands")}`,
      "",
    ];
  }

  render(width: number): string[] {
    if (this.cacheWidth === width) return this.cacheLines;
    this.lastWidth = width;
    const lines: string[] = [];
    const headers = new Set<number>();
    const total = this.items.length + this.liveCards.length + this.queued.length;
    this.ranges = [];
    this.selectables = [];
    this.stage = undefined;
    if (total === 0) {
      this.cacheLines = this.inset(this.emptyState(width), width);
      this.cacheWidth = width;
      return this.cacheLines;
    }
    let first = true;
    // -> ADR-0012 -- §13: a folded round without Chat stacks under the one above it
    let stacking = false;
    const gap = () => {
      stacking = false;
      if (first) first = false;
      else lines.push("");
    };
    const pushCard = (card: CardEntry, depth = 0) => {
      gap();
      const start = lines.length;
      headers.add(start);
      const drawn = this.renderCard(card, width, start, depth);
      lines.push(...drawn.lines);
      this.ranges.push(drawn.range);
      // -> ADR-0012 -- §12: a card in flight can be copied, but not marked
      const id = card.live === true ? undefined : (card.resultId ?? card.sourceId);
      const target: BlockTarget | undefined = id === undefined ? undefined : { part: card.headItem === true ? "ephemera" : "tool-work", id };
      const text = card.kind === "tool" ? `tool ${card.name}\n${card.output ?? card.args}` : card.text;
      // -> SPEC.md -- §2.3: the person recovers a message the model leaked into text
      const promotable = card.kind === "output" && card.live !== true;
      this.selectables.push({ key: `card:${card.id}`, ...(target === undefined ? {} : { target }), ...(promotable ? { promotable } : {}), text, start, end: lines.length });
    };
    const pushMarkLines = (mark: Mark) => {
      const text = `◆ ${mark.action} on collapse · ${mark.author === "user" ? "you" : "agent"}`;
      for (const line of wrapText(text, Math.max(1, width - INSET - 2))) lines.push(`  ${TEXT_START}${tokens.warn(line)}`);
    };
    /** Chat inside a round: open by default, folded by its header with a click or `enter`. */
    const pushChatBurger = (entry: Extract<TranscriptEntry, { kind: "agent" }>, width: number) => {
      gap();
      const start = lines.length;
      headers.add(start);
      const key = entry.recordId ?? entry.sourceId ?? `chatblock:${start}`;
      const target: BlockTarget | undefined = entry.recordId !== undefined
        ? { part: "chat", id: entry.recordId }
        : entry.sourceId !== undefined ? { part: "tool-work", id: entry.sourceId } : undefined;
      if (this.chatFolds.get(key) === true) {
        const handle = `${entry.handle === undefined ? "" : ` ${tokens.faint(entry.handle)}`}${entry.pinned === true ? ` ${tokens.pin("pinned")}` : ""}`;
        const preview = truncateToWidth(oneLine(entry.text), Math.max(1, width - 16), "…");
        lines.push(`  ${tokens.tool("▸")} ${TEXT_START}${tokens.agent(tokens.bold("carto"))}${handle} ${tokens.muted(`· ${preview}`)}`);
      } else {
        lines.push(...this.block("carto", entry.text, width, entry.handle, entry.pinned === true ? "pinned" : undefined));
        if (entry.mark !== undefined) pushMarkLines(entry.mark);
      }
      this.ranges.push({ id: key, start, end: lines.length, header: start, kind: "chat" });
      this.selectables.push({ key: `chatblock:${key}`, ...(target === undefined ? {} : { target }), ...(target?.part === "tool-work" ? { unboundChat: true as const } : {}), text: entry.text, start, end: lines.length });
    };
    // -> ADR-0012 -- §13: what differs between rounds is what the eye lands on
    /** One completed model round, folded into one row or open with its cards under it. */
    const pushTurn = (segment: TranscriptEntry[]) => {
      const first = segment[0];
      if (first === undefined) return;
      const turn = turnOf(first) ?? 0;
      const folded = (this.turnViews.get(turn) ?? "folded") === "folded";
      const burgers = segment.filter((entry): entry is Extract<TranscriptEntry, { kind: "agent" }> => entry.kind === "agent");
      const stacks = folded && burgers.length === 0;
      if (!(stacks && stacking)) gap();
      const start = lines.length;
      headers.add(start);
      const selectAt = this.selectables.length;
      const results = segment.filter((entry): entry is CardEntry => isCard(entry) && entry.resultId !== undefined);
      const calls = segment.filter((entry): entry is CardEntry => isCard(entry) && entry.resultId === undefined);
      const names: Array<{ label: string; tint: (text: string) => string; count: number }> = [];
      for (const call of calls) {
        const label = kindLabel(call);
        const last = names.at(-1);
        if (last !== undefined && last.label === label) last.count += 1;
        else names.push({ label, tint: kindTint(call), count: 1 });
      }
      const marks: string[] = [];
      if (segment.some((entry) => isCard(entry) && entry.deleteMarked === true)) marks.push(tokens.danger("· delete on collapse"));
      else if (results.some((entry) => entry.failed === true)) marks.push(tokens.danger("· failed"));
      const glyph = `  ${tokens.tool(folded ? "▸" : "▾")} ${TEXT_START}`;
      const plainLabels = names.map((name) => (name.count > 1 ? `${name.label} ×${name.count}` : name.label)).join(", ");
      const columns = summaryOf(figures.get(first) ?? { results: 0, lines: 0 });
      // -> ADR-0012 -- §13: in a narrow pane the names are cut and the count follows them
      const markText = marks.length > 0 ? ` ${marks.join(" ")}` : "";
      const markWidth = marks.length > 0 ? 1 + visibleWidth(marks.join(" ")) : 0;
      const rowWidth = width - INSET - 1;
      const roomBeside = (text: string) => Math.max(1, rowWidth - visibleWidth(glyph) - markWidth - text.length - 2);
      // -> ADR-0012 -- §13: too narrow for the columns and a readable name
      const inColumns = roomBeside(columns) >= Math.min(plainLabels.length, 12);
      const summary = inColumns ? columns : columns.trim().replace(/ +/g, " ");
      const labelRoom = roomBeside(summary);
      const labels = plainLabels.length === 0
        ? tokens.faint("no calls")
        : plainLabels.length <= labelRoom
          ? names.map((name) => name.tint(name.count > 1 ? `${name.label} ×${name.count}` : name.label)).join(tokens.faint(", "))
          : tokens.tool(truncateToWidth(plainLabels, labelRoom, "…"));
      const left = `${glyph}${labels}${markText}`;
      const room = rowWidth - visibleWidth(left) - summary.length;
      lines.push(room >= 2 ? `${left}${" ".repeat(room)}${tokens.faint(summary)}` : `${left} ${tokens.faint(`· ${summary}`)}`);
      if (folded) {
        // -> ADR-0012 -- §13: a stop line shows only when the round is open
        for (const burger of burgers) pushChatBurger(burger, width);
      } else {
        for (const entry of segment) {
          if (isCard(entry)) pushCard(entry, 1);
          else if (entry.kind === "agent") pushChatBurger(entry, width);
          else if (entry.kind === "status") {
            const text = entry.tone === "warn" ? statusWarnLine(plainText(entry.text)) : statusLine(plainText(entry.text));
            for (const line of wrapText(text, width - 5)) lines.push(`    ${TEXT_START}${line}`);
          }
        }
      }
      stacking = stacks;
      // -> ADR-0012 -- §13: the round is walked before its children, and copies whole
      this.selectables.splice(selectAt, 0, { key: `turn:${turn}`, text: segment.map(entryText).join("\n\n"), start, end: lines.length });
      // -> rangeAt -- takes the first match, so a child's range must come before its round's
      this.ranges.push({ id: `turn:${turn}`, start, end: lines.length, header: start, kind: "turn" });
    };
    const figures = turnFigures(this.items);
    const summaryOf = figureColumns([...figures.values()]);
    let runTurn: TranscriptEntry[] = [];
    let runTurnId: number | undefined;
    const flushTurnRun = () => {
      if (runTurn.length > 0) pushTurn(runTurn);
      runTurn = [];
      runTurnId = undefined;
    };
    for (const [index, entry] of this.items.entries()) {
      const turn = turnOf(entry);
      if (turn !== undefined) {
        if (runTurnId !== undefined && runTurnId !== turn) flushTurnRun();
        runTurnId = turn;
        runTurn.push(entry);
        continue;
      }
      flushTurnRun();
      if (isCard(entry)) {
        pushCard(entry);
        continue;
      }
      gap();
      if (entry.kind === "person" || entry.kind === "agent" || entry.kind === "system") {
        const start = lines.length;
        headers.add(start);
        const speaker = entry.kind === "person" ? "you" : entry.kind === "system" ? "system" : "carto";
        lines.push(...this.block(speaker, entry.text, width, entry.handle, entry.pinned === true ? "pinned" : undefined));
        if (entry.mark !== undefined) pushMarkLines(entry.mark);
        const target: BlockTarget | undefined = entry.recordId !== undefined
          ? { part: "chat", id: entry.recordId }
          : (entry.kind === "person" || entry.kind === "agent") && entry.sourceId !== undefined
            ? { part: "tool-work", id: entry.sourceId } : undefined;
        const key = entry.recordId !== undefined ? `chat:${entry.recordId}`
          : (entry.kind === "person" || entry.kind === "agent") && entry.sourceId !== undefined
            ? `${entry.kind}:${entry.sourceId}` : `message:${index}`;
        // -> ADR-0012 -- §12: a person's line with no record can be pinned; an agent's cannot
        this.selectables.push({ key, ...(target === undefined ? {} : { target }), ...(entry.kind === "agent" && target?.part === "tool-work" ? { unboundChat: true as const } : {}), text: entry.text, start, end: lines.length });
      } else {
        const text = entry.tone === "warn" ? statusWarnLine(plainText(entry.text)) : statusLine(plainText(entry.text));
        for (const line of wrapText(text, Math.max(1, width - INSET - 2))) lines.push(`  ${TEXT_START}${line}`);
      }
    }
    flushTurnRun();
    if (this.running) this.pushStage(lines, width, headers, pushCard, () => { first = true; });
    else for (const card of this.liveCards) pushCard(card);
    for (const [index, item] of this.queued.entries()) {
      gap();
      const start = lines.length;
      headers.add(start);
      const label = item.mode === "after run" ? "sends after the run" : item.mode === "now" ? "sends now" : "steers at the next boundary";
      lines.push(`${tokens.faint("⏸")} ${TEXT_START}${tokens.person(tokens.bold("you"))} ${tokens.faint(`· ${label}`)}`);
      const body = Math.max(1, width - INSET - 2);
      for (const line of wrapText(plainText(item.text), body)) {
        lines.push(`  ${TEXT_START}${tokens.faint(tokens.italic(line))}`);
      }
      this.selectables.push({ key: `queued:${index}`, text: item.text, start, end: lines.length });
    }
    this.cacheWidth = width;
    this.cacheLines = this.inset(lines, width, this.cursorLines(), headers);
    return this.cacheLines;
  }

  // -> ADR-0012 -- §14: a window on the round in flight
  /** Draws the stage at the end of `lines`; `suppressGap` leaves out the blank line before its first card. */
  private pushStage(lines: string[], width: number, headers: Set<number>, pushCard: (card: CardEntry) => void, suppressGap: () => void): void {
    if (lines.length > 0) lines.push("");
    const ruleRow = lines.length;
    lines.push("");
    const bodyStart = lines.length;
    if (this.liveCards.length === 0) lines.push(`  ${statusLine("working…")}`);
    suppressGap();
    for (const card of this.liveCards) pushCard(card);
    const capacity = STAGE_ROWS - 1;
    const total = lines.length - bodyStart;
    const max = Math.max(0, total - capacity);
    const top = this.stageScroll === undefined ? max : Math.min(max, this.stageScroll);
    if (top >= max) this.stageScroll = undefined;
    const below = max - top;
    const ruleWidth = Math.max(1, width - INSET - 2);
    // -> ADR-0012 -- §14: off the tail, the rule is the "jump to latest" control
    const chip = below > 0 ? ` ↓ jump to latest · ${below} line${below === 1 ? "" : "s"} below ` : "";
    lines[ruleRow] = chip.length === 0
      ? `  ${TEXT_END}${tokens.rule("─".repeat(ruleWidth))}`
      : `  ${TEXT_END}${tokens.rule("─".repeat(Math.max(0, ruleWidth - chip.length - 2)))}${tokens.selectedBg(`${tokens.accent(" ↓")}${tokens.text(chip.slice(2))}`)}${tokens.rule("──")}`;
    this.stage = { start: ruleRow, end: bodyStart + capacity, total, capacity };
    if (total <= capacity) {
      for (let row = total; row < capacity; row++) lines.push("");
      return;
    }
    // -> ADR-0012 -- §14: the stage has its own scrollbar, drawn as the page draws its own
    const thumbLength = Math.max(1, Math.round((capacity * capacity) / total));
    const thumbStart = max === 0 ? 0 : Math.round((top / max) * (capacity - thumbLength));
    const scrollbarAt = (row: number): string =>
      row >= thumbStart && row < thumbStart + thumbLength ? tokens.muted("┃") : tokens.rule("│");
    // -> ADR-0012 -- §14: what the cards recorded about their rows moves with the window
    lines.splice(bodyStart + top + capacity);
    lines.splice(bodyStart, top);
    const windowEnd = bodyStart + capacity;
    const shift = (row: number): number => row - top;
    this.ranges = this.ranges.flatMap((range) => {
      if (range.start < bodyStart) return [range];
      const start = Math.max(bodyStart, shift(range.start));
      const end = Math.min(windowEnd, shift(range.end));
      if (end <= start) return [];
      const header = shift(range.header);
      const visible = (row: number): boolean => row >= bodyStart && row < windowEnd;
      return [{ ...range, start, end, header: visible(header) ? header : -1, ...(range.more === undefined || !visible(shift(range.more)) ? {} : { more: shift(range.more) }) }];
    });
    for (const block of this.selectables) {
      if (block.start < bodyStart) continue;
      block.start = Math.max(bodyStart, Math.min(windowEnd, shift(block.start)));
      block.end = Math.max(block.start, Math.min(windowEnd, shift(block.end)));
    }
    for (const row of [...headers]) {
      if (row < bodyStart) continue;
      headers.delete(row);
      const moved = shift(row);
      if (moved >= bodyStart && moved < windowEnd) headers.add(moved);
    }
    for (let row = 0; row < capacity; row++) {
      lines[bodyStart + row] = `${padLine(lines[bodyStart + row] ?? "", width - INSET - 1)}${TEXT_END}${scrollbarAt(row)}`;
    }
  }

  /** The selected block's lines; when the block has gone, the cursor moves to its neighbour. */
  private cursorLines(): { start: number; end: number } | undefined {
    if (!this.selecting) return undefined;
    let at = this.selectables.findIndex((block) => block.key === this.cursorKey);
    if (at === -1) at = Math.min(this.cursorIndex, this.selectables.length - 1);
    const block = this.selectables[at];
    if (block === undefined) return undefined;
    this.cursorKey = block.key;
    this.cursorIndex = at;
    return block;
  }

  // -> ADR-0012 -- §13: the page is a surface, and a header sits one step above it
  private inset(lines: string[], width: number, selected?: { start: number; end: number }, headers?: ReadonlySet<number>): string[] {
    const armed = selected !== undefined && this.archiveConfirmation === this.cursorKey;
    return lines.map((line, index) => {
      // -> ADR-0012 -- §12: red while the next `a` archives
      const inside = selected !== undefined && index >= selected.start && index < selected.end;
      const margin = inside ? `${armed ? tokens.danger("▌") : tokens.accent("▌")} ` : "  ";
      if (line.length === 0) return headers?.has(index) ? raisedLine(margin, width) : canvasLine("", width);
      const paint = headers?.has(index) ? raisedLine : canvasLine;
      return paint(`${margin}${line}`, width);
    });
  }
}
