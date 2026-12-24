/**
 * The context (§8): the prompt the model reads, in the order it reads it.
 *
 * This view is not a browser for the Brain and not a debug dump. It is the
 * prefill itself — head, body, tail (§5) — with a fold tree over it:
 *
 * - **head** is fixed and clustered by type: the system prompt, the tool
 *   definitions, then the Brain (atlas, ledger, chat) and the pinned material;
 * - **body** is the live context in the order it occurred: the person's
 *   messages, reasoning, tool calls, and their results, one entry at a time;
 * - **tail** appears only in a stand-alone frame; a live context keeps its state
 *   blocks and deltas in the body, where they were placed (§5.6).
 *
 * Everything carries its generation-local handle (§5.4), because the handle is
 * how the agent addresses the item and how the person talks about it. The
 * numbers come from the Brain's table for records and from prompt order for
 * everything ephemeral.
 *
 * **The view has two forms, as the books have.** On a wide screen it is a list
 * and a detail (`listPane`, `detailPane`, each mounted by the
 * host in its own scroll view): the list is one line an entry, and the detail
 * is the entry under the cursor in full, so reading a long entry never moves
 * the list. `enter` or `l` gives the detail the keys, and `h` or `esc` gives
 * them back. On a narrow screen, in a stand-alone frame and in a test it is one
 * pane (`render`), and an entry's body opens under its own row.
 *
 * **Every entry carries a fold, and none starts open.** The prompt is long,
 * and its shape is the first thing to read: a row is one line — its handle, its
 * name, and a one-line summary — until `enter` or a click opens it. A tool
 * call's arguments, a result, the person's own message: all of them fold the
 * same way, so there is one class of row here and not two. A section heading
 * closes its section to one line, and `toggleAll` folds the whole prompt.
 *
 * **Moving.** `j`/`k` walk the entries; `ctrl+d`/`ctrl+u` go half a pane; `[`
 * and `]` go to a section heading; `{` and `}` go to the person's messages;
 * `/` filters; `s` puts the largest entry first. A filter and the size order
 * are ways to look at the prompt and never change it (§5.2): the header names
 * the one that is on.
 *
 * `tab` swaps between the **human** view and the **real** view for
 * schema-shaped content: the same entry, as a person reads it and as the model
 * receives it.
 *
 * Marks are made here and are not deletions (§4.1): `a` marks the entry under
 * the cursor for archive, `d` marks it for delete, `u` withdraws a mark, `!`
 * arms "now" so the next mark is applied at once instead of waiting for the
 * collapse, and `c` collapses.
 */
import {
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

import { estimateSerialized, estimateTokens } from "../domain/estimate.js";
import { handleOf } from "../domain/handles.js";
import type { CartoBrain, ChatRecord, Mark, PinnedEphemeral } from "../domain/records.js";
import { ATLAS_INDEX_TITLE, projectContext, type AtlasMode } from "../domain/projection.js";
import { carriesPlainTextNudge } from "../domain/state-footer.js";
import { filterText, type PanelText } from "./frame.js";
import { TEXT_START, wrapText } from "./selection.js";
import { canvasLine, columnWidth, handleColumn, padColumn, raisedLine, selectedLine, tokens } from "./tokens.js";
import type { PromptHandles } from "./prompt-handles.js";

export interface ContextToolItem {
  name: string;
  description: string;
  parameters: unknown;
}

/** A kept state message of the body: a full block or a compact delta, where it sits in the context. */
export interface ContextStateMessage {
  id: string | number;
  entry: number;
  /** Within its entry: a block carried by a person's message precedes that message. */
  order: number;
  text: string;
  /** The footer a tool result carries: a row of its own directly under that result, labelled "state footer". */
  footer?: boolean | undefined;
}

export interface ContextDialogueMessage {
  id: string | number;
  /** Generation-scoped sweep identity for a live person message. */
  targetId?: string | undefined;
  /** Exact Chat identity, or null when the live entry cannot be safely matched. */
  recordId?: string | null | undefined;
  /** The Chat handle the message was stamped with, when it carries one. */
  handle?: string | undefined;
  /** The stamp line itself, as the model receives it ahead of the words. */
  stamp?: string | undefined;
  /**
   * The context entry this message is, and where it sits in the body. A message
   * id can be a composite (`"7-0"` for a chat call's part), so the order comes
   * from here rather than from parsing the id.
   */
  entry?: number | undefined;
  order?: number | undefined;
  role: string;
  text: string;
  timestamp?: number | undefined;
}

export interface ContextWorkItem {
  /** The item's id, which is also the id a pin on it uses: the sweep names it the same way (§3.1). */
  id: string | number;
  /**
   * The context entry this item belongs to. The body is ordered by entry, then
   * by the item's place within it — never by parsing the id, which is a
   * generation-stamped sweep key and carries no order of its own.
   */
  entry?: number | undefined;
  /** The item's place within its entry: thinking and text in part order, a result after its call. */
  order?: number | undefined;
  kind: string;
  name?: string | undefined;
  args?: string | undefined;
  output?: string | undefined;
  /** For a result: the stamp line it carries as its first text part, as the model receives it. */
  stamp?: string | undefined;
  text?: string | undefined;
  /** For a result: the row id of the call it answers, so it can take that call's handle. */
  callId?: string | undefined;
  /** The pin the Brain holds for this item, if it is being kept through a collapse. */
  pinned?: "user" | "agent" | undefined;
  /** The text a result carries to a `read`, which is the kind a restore has to make true again. */
  tool?: string | undefined;
  /** The entity a pin on this item records: the call, its tool, and the path a `read` read. */
  payload?: { callId: string; tool?: string | undefined; path?: string | undefined } | undefined;
  /**
   * For a `chat` call: the id of the Chat record the call writes. The record
   * may not exist yet (the call is running, or it failed); the view looks it up
   * in the Brain, and the row acts on the record only when it is there (§3.2).
   */
  chatRecordId?: string | undefined;
}

export interface ContextViewData {
  brain: CartoBrain;
  systemPrompt: string;
  /** The exact frozen projection bytes the model reads in the opening user turn. */
  projectionText?: string | undefined;
  /** Frozen head identities, including items unpinned since the freeze. */
  headEphemera?: ReadonlyMap<string, PinnedEphemeral> | undefined;
  tools: ContextToolItem[];
  transcriptMessages: ContextDialogueMessage[];
  toolWorkItems: ContextWorkItem[];
  /**
   * The prompt's ephemeral handles (§5.4), numbered by `promptHandles` over the
   * same items the transcript numbers — so `X3` is the same item in both views.
   * Absent in a preview with no numbering of its own; the view then numbers its
   * rows itself, which is right for a frame that stands alone.
   */
  handles?: PromptHandles | undefined;
  /**
   * The state blocks and deltas kept in the body. When given, they are rows of
   * the body in their own places and there is no tail: nothing is appended per
   * request, so nothing is "always current". Absent only in a stand-alone frame.
   */
  stateMessages?: ContextStateMessage[] | undefined;
  /** A stand-alone frame's block, shown as a tail when there are no `stateMessages`. */
  stateBlockText?: string | undefined;
  /**
   * The name the agent calls the person. Used only where this view renders a
   * head of its own (no frozen bytes to show), so the words match the agent's.
   */
  person?: string | undefined;
  /** How a head this view renders itself shows the Atlas (config `atlasMode`). Absent: "full". */
  atlasMode?: AtlasMode | undefined;
  /**
   * The handles the tree minted, path to handle (§5.4): a pinned file is named
   * in the head by the handle the tree gave it, and re-deriving the numbering
   * here would let the two disagree.
   */
  treeHandles?: Record<string, string> | undefined;
}

/** What a node can be marked: the part of the product a mark on it would touch. */
export type MarkTarget = {
  part: "atlas" | "ledger" | "chat" | "transcript" | "tool-work" | "tools" | "ephemera" | "files";
  id: string | number;
};

export type NodeKind =
  | "system"
  | "tool"
  | "atlas"
  | "ledger"
  | "chat"
  | "files"
  | "person"
  | "reasoning"
  | "output"
  | "call"
  | "result"
  | "ephemera"
  | "state";

export interface PromptNode {
  /** Stable within a redraw: the fold state is keyed on it. */
  id: string;
  /** The generation-local handle (§5.4): what the agent calls this item. */
  handle: string;
  kind: NodeKind;
  /** The name it goes by: a tool's name, a record's title, `you`, `bash`. */
  label: string;
  /** What a folded entry says instead of its body. */
  summary: string;
  /** The body in the human view. */
  body: string;
  /** Schema-shaped content: the same entry as the model receives it. */
  real?: string;
  /** Where a mark on this node lands. Absent for the parts of the prompt the person cannot remove. */
  target?: MarkTarget;
  /**
   * Where `p` lands when it is not `target`: a `chat` call with no Chat record,
   * which has no pin to offer; or a person's line with no Chat record, whose
   * pin keeps its ephemeral `X`, as the transcript's does (§5.4).
   */
  pinTarget?: MarkTarget;
  /** The marked action already recorded on it, if any. */
  marked?: string;
  /** What a pin on this row records, for an item that came from a tool call. */
  payload?: { callId: string; tool?: string | undefined; path?: string | undefined } | undefined;
  /** Who keeps this entry in the head, for an entry the person pinned. */
  pinned?: "user" | "agent" | undefined;
  /** The handle the pin badge names, when it is not the row's own: a `chat` call row pins its record's `C` (§3.2). */
  pinHandle?: string | undefined;
  /** Estimated token cost of this entry as the model receives it. */
  tokens: number;
}

export interface PromptSection {
  title: string;
  subtitle: string;
  nodes: PromptNode[];
}

export const contextKindInk: Record<NodeKind, (text: string) => string> = {
  system: tokens.muted,
  tool: tokens.tool,
  atlas: tokens.atlas,
  ledger: tokens.ledger,
  chat: tokens.chat,
  files: tokens.pin,
  person: tokens.person,
  reasoning: tokens.reasoning,
  output: tokens.output,
  call: tokens.tool,
  result: tokens.output,
  ephemera: tokens.pin,
  state: tokens.warn,
};

/** Cells the name column takes, so the summaries line up under each other. */
const NAME_COLUMN = 14;
/** The open body's gutter: five spaces and the rule, then one space. */
const BODY_GUTTER = `     ${tokens.rule("│")} ${TEXT_START}`;
/** Its visible width — what the wrap must leave room for. */
const BODY_INSET = 7;

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

const formatTokenCost = (count: number): string => `~${count.toLocaleString("en-US")} tok`;

/** One entry of the frozen head, as the bytes the model reads. */
export interface FrozenEntry {
  /** `A3`, `L1`, `C2`, `X1` for a record; the path for a pinned file. */
  key: string;
  kind: "atlas" | "ledger" | "chat" | "ephemera" | "files";
  /** The entry's own lines, exactly as they sit in the head (a file's or a Chat record's length line included). */
  lines: string[];
  /**
   * The lines after the header, without the length line. For a file and a Chat
   * record that is the text exactly as written; for the other kinds it is as
   * they sit in the head (indented).
   */
  body: string[];
  /** Set when the entry sits under a `<group> — continued` title: a later part of its group (§5.1). */
  continued?: true;
}

/**
 * The frozen projection, as entries. The projection is prefixed to the first
 * user turn on the wire; splitting it back into
 * its entries is a read of those bytes, never a re-render of the Brain. Records
 * are found by their handle. A Chat record and a pinned file are found by their
 * header, then the length line that follows it (`⟂ 4 lines`), then exactly that
 * many lines: their text sits in the head as written, so it can hold any line,
 * and only the count says where it stops. The text is never scanned, so a line
 * in it that looks like a header, a region title, a blank gap or a length line
 * is just text. A head written before the length line existed has none; its text
 * is read as indented lines and the indentation is removed.
 */
export function parseProjection(text: string): FrozenEntry[] {
  const entries: FrozenEntry[] = [];
  let region: FrozenEntry["kind"] | undefined;
  /** Whether the part being read has a `— continued` title. */
  let continued = false;
  let current: FrozenEntry | undefined;
  /** Entries read without a length line: the indent of their text is to be removed. */
  const legacy = new Set<FrozenEntry>();
  const REGIONS: Array<[RegExp, FrozenEntry["kind"]]> = [
    [/^Atlas — what you understand about the project$/, "atlas"],
    // The same part in a head built with `atlasMode: "index"`.
    [new RegExp(`^${ATLAS_INDEX_TITLE}$`), "atlas"],
    [/^Ledger — what you are working on$/, "ledger"],
    [/^Chat — what you and .* have said to each other$/, "chat"],
    [/^Pinned files — read again at this collapse$/, "files"],
    [/^Pinned — what .* kept in front of you$/, "ephemera"],
    // A later part of a kind the head already began (§5.1's stable-first order).
    [/^Atlas — continued$/, "atlas"],
    [/^Ledger — continued$/, "ledger"],
    [/^Chat — continued$/, "chat"],
    [/^Pinned files — continued$/, "files"],
    [/^Pinned — continued$/, "ephemera"],
  ];
  const HEADER: Partial<Record<FrozenEntry["kind"], RegExp>> = {
    atlas: /^(A\d+) /,
    ledger: /^(L\d+) /,
    chat: /^(C\d+) /,
    ephemera: /^([XRS]\d+) /,
  };
  const all = text.split("\n");
  for (let at = 0; at < all.length; at += 1) {
    const line = all[at] ?? "";
    const heading = REGIONS.find(([pattern]) => pattern.test(line));
    if (heading !== undefined) {
      region = heading[1];
      continued = line.endsWith(" — continued");
      current = undefined;
      continue;
    }
    if (region === "files") {
      if (current !== undefined && legacy.has(current) && line.startsWith("  ")) {
        current.lines.push(line);
        continue;
      }
      // Between entries an empty line is the gap between this part and the next.
      if (line === "") {
        region = undefined;
        current = undefined;
        continue;
      }
    } else if (region === "chat") {
      if (HEADER.chat?.exec(line) === null || HEADER.chat?.exec(line) === undefined) {
        current?.lines.push(line);
        continue;
      }
    } else if (region !== undefined) {
      const match = HEADER[region]?.exec(line);
      if (match !== null && match !== undefined && match[1] !== undefined) {
        current = { key: match[1], kind: region, lines: [line], body: [], ...(continued ? { continued: true as const } : {}) };
        entries.push(current);
        continue;
      }
      current?.lines.push(line);
      continue;
    } else {
      continue;
    }
    // A file's header or a Chat record's header: the length line, then that many lines.
    const key = region === "chat" ? HEADER.chat?.exec(line)?.[1] ?? line : /^(?:F\d+ )?(.*) · pinned by /.exec(line)?.[1] ?? line;
    const counted = /^⟂ (\d+) lines?$/.exec(all[at + 1] ?? "");
    const end = counted === null ? -1 : at + 2 + Number(counted[1]);
    if (end >= 0 && end <= all.length) {
      entries.push({ key, kind: region, lines: all.slice(at, end), body: all.slice(at + 2, end), ...(continued ? { continued: true as const } : {}) });
      current = undefined;
      at = end - 1;
    } else {
      current = { key, kind: region, lines: [line], body: [], ...(continued ? { continued: true as const } : {}) };
      legacy.add(current);
      entries.push(current);
    }
  }
  for (const entry of entries) {
    if (!legacy.has(entry) && entry.body.length > 0) continue;
    // The blank line that separates two parts belongs to neither.
    while (entry.lines.length > 1 && entry.lines[entry.lines.length - 1] === "") entry.lines.pop();
    const rest = entry.lines.slice(1);
    entry.body = legacy.has(entry) ? rest.map((line) => (line.startsWith("  ") ? line.slice(2) : line)) : rest;
  }
  return entries;
}

/** The handles of the working items the head holds, read from its Pinned part only. */
export function headEphemeraHandles(text: string): Set<string> {
  return new Set(
    parseProjection(text)
      .filter((entry) => entry.kind === "ephemera" && /^[XRS]\d+ \[(?:toolCall|reasoning|plainText|readResult|toolResult|personMessage)\]/.test(entry.lines[0] ?? ""))
      .map((entry) => entry.key),
  );
}

/** A frozen entry as a person reads it: its header without the handle, its text as written. */
function readable(entry: FrozenEntry): { summary: string; body: string } {
  const [first = ""] = entry.lines;
  const text =
    entry.kind === "chat" || entry.kind === "files"
      ? entry.body
      : entry.body.map((line) => (line.startsWith("  ") ? line.slice(2) : line));
  const header = entry.kind === "files" ? first : first.replace(/^\S+ /, "");
  if (entry.kind === "files") return { summary: header, body: [header, ...text].join("\n") };
  if (entry.kind === "chat") return { summary: oneLine(text.join(" ")) || header, body: [header, ...text].join("\n") };
  return { summary: oneLine(header), body: [header, ...text].join("\n") };
}

export class ContextView implements Component, Focusable {
  focused = false;
  onBack?: () => void;
  /** Fired on `d`: mark the entry for delete, applied at once when `now` is set (§4.1). */
  onDelete?: (partId: string, itemId: string | number, now: boolean) => void;
  /** Fired on `a`: mark the entry for archive, applied at once when `now` is set (§4.1). */
  onArchive?: (partId: string, itemId: string | number, now: boolean) => void;
  onCollapse?: () => void;
  /** Fired on `u` over an entry that names a Brain record: withdraw the mark on it (§4.1). */
  onWithdrawMark?: (partId: string, itemId: string | number) => void;
  /** Fired on `p`: pins an ephemeral item or a Chat record, or unpins a file. Atlas and Ledger have no pin on this layer (§3.2). */
  onTogglePin?: (partId: string, itemId: string | number) => void;
  /**
   * Bring a rendered line range into view. The view lives in a scroll pane, so
   * moving the cursor below the fold would otherwise carry it off screen; the
   * host fills this in with the pane's own `scrollTo`.
   */
  onReveal?: (start: number, end: number) => void;
  /** Called when a click lands inside a split pane, so the host keeps keyboard focus on this view. */
  onFocus?: () => void;

  /** The split's list, mounted in its own scroll view. */
  readonly listPane: Component = {
    invalidate: () => {},
    render: (width) => this.renderListRows(width),
    handleMouse: (event) => this.handleListMouse(event),
  };

  /** The split's detail, mounted in its own scroll view. */
  readonly detailPane: Component = {
    invalidate: () => {},
    render: (width) => this.renderSelectedDetail(width),
    handleMouse: (event) => this.handleDetailMouse(event),
  };

  /** Which pane has the keys in the split. */
  private focusedPane: "list" | "detail" = "list";
  /** Whether the split is what was drawn last: the list pane sets it, the single pane clears it. */
  private split = false;
  /** Cells of the shared columns, measured from the shown rows at each draw. */
  private columns = { handle: 3, cost: 0 };
  private listScroll: ScrollView | undefined;
  private detailScroll: ScrollView | undefined;
  private readonly filterInput = new Input({ prompt: "/" });
  private filtering = false;
  /** Largest first, in place of the prompt's order. */
  private bySize = false;
  /** Sections closed to their heading, by title. */
  private closedSections = new Set<string>();
  private haystacks = new WeakMap<PromptNode, string>();
  private shapes = new WeakMap<PromptNode, { name: string; badge: string; summary: string; history: boolean }>();
  private detailKept: { node: PromptNode; width: number; real: boolean; lines: string[] } | undefined;

  private data: ContextViewData | undefined;
  private sections: PromptSection[] = [];
  /** The flattened order the cursor walks: section boundaries included. */
  private rows: Array<{ section: number } | { node: PromptNode; section: number }> = [];
  private cursor = 0;
  private nowArmed = false;
  /** The first archive press is a confirmation, not a deferred archive mark. */
  private archiveConfirmation: string | undefined;
  private showReal = false;
  private folded = new Map<string, boolean>();
  private hits: Array<{ start: number; end: number; index: number }> = [];

  /** Bind the host's per-pane scroll views, so the keys drive real viewport scrolling. */
  attachScrolls(listScroll: ScrollView, detailScroll: ScrollView): void {
    this.listScroll = listScroll;
    this.detailScroll = detailScroll;
  }

  /** True while `/` is taking text: a command key is a letter of the filter then. */
  isFiltering(): boolean {
    return this.filtering;
  }

  /**
   * True while `esc` has something of this view's to undo before it leaves:
   * the filter being typed, a filter that was kept, or the detail's focus.
   */
  holdsEscape(): boolean {
    return this.filtering || this.filterInput.getValue() !== "" || (this.split && this.focusedPane === "detail");
  }

  setData(data: ContextViewData): void {
    const oldRows = this.rows;
    const oldCursor = this.cursor;
    const previous = oldRows[oldCursor];
    const previousTitle = previous === undefined ? undefined : this.sections[previous.section]?.title;
    this.data = data;
    this.sections = this.build(data);
    this.rows = [];
    this.sections.forEach((section, index) => {
      this.rows.push({ section: index });
      for (const node of section.nodes) this.rows.push({ node, section: index });
    });
    // The cursor stays on the entry it was on, by id, across a refresh. The app
    // refreshes this view on a timer while a run is going; resetting to the top
    // each time is what made the cursor look like it jumped while scrolling.
    // If it disappears, prefer the previous surviving entry, then the next
    // one. Deleting the last entry therefore moves up instead of to the top.
    const findOld = (row: (typeof oldRows)[number] | undefined): number =>
      row !== undefined && "node" in row
        ? this.rows.findIndex((candidate) => "node" in candidate && candidate.node.id === row.node.id)
        : -1;
    let held = findOld(previous);
    if (held < 0 && previous !== undefined && "node" in previous) {
      for (let at = oldCursor - 1; at >= 0 && held < 0; at -= 1) held = findOld(oldRows[at]);
      for (let at = oldCursor + 1; at < oldRows.length && held < 0; at += 1) held = findOld(oldRows[at]);
    }
    // A cursor on a heading stays on that heading.
    if (previous !== undefined && !("node" in previous)) {
      held = this.rows.findIndex((candidate) => !("node" in candidate) && this.sections[candidate.section]?.title === previousTitle);
    }
    this.cursor = held >= 0 ? held : this.firstEntry();
    // A held entry can be one the filter or a closed section no longer shows.
    this.settle();
  }

  /** The ordered prompt used by both the full view and the sidebar map. */
  promptSections(): readonly PromptSection[] {
    return this.sections;
  }

  /** Estimated size of everything the model reads, for the header. */
  private totalTokens(): number {
    if (this.data === undefined) return 0;
    return (
      estimateTokens(this.data.systemPrompt) +
      estimateSerialized(this.data.tools) +
      estimateTokens(this.headText(this.data)) +
      estimateSerialized(this.data.transcriptMessages) +
      estimateSerialized(this.data.toolWorkItems) +
      (this.data.stateMessages === undefined
        ? estimateTokens(this.data.stateBlockText ?? "")
        : this.data.stateMessages.reduce((sum, message) => sum + estimateTokens(message.text), 0))
    );
  }

  /**
   * The bytes of the head's projection section: the frozen file when there is
   * one. When the file is missing the section renders the Brain itself, the same
   * way, so this does too.
   */
  private headText(data: ContextViewData): string {
    return data.projectionText ?? projectContext(data.brain, new Map(), data.person, data.atlasMode === undefined ? {} : { atlasMode: data.atlasMode }).text;
  }

  private build(data: ContextViewData): PromptSection[] {
    const handles = data.brain.handles;
    const frozenText = this.headText(data);
    const frozen = parseProjection(frozenText);
    const frozenKeys = new Set(frozen.map((entry) => entry.key));
    const person = data.person ?? "you";

    // ── head ────────────────────────────────────────────────────────────────
    // The head, in §5.1's order: the system prompt, the tool definitions, then
    // the frozen projection. The tools are declared to the provider alongside
    // the system message; the rest is the message itself.
    const head: PromptNode[] = [];

    // The system prompt, then the tool definitions (§5.1): the instructions are the first section of the system message.
    head.push({
      id: "system",
      handle: "H",
      kind: "system",
      label: "system prompt",
      summary: oneLine(data.systemPrompt),
      body: data.systemPrompt,
      real: data.systemPrompt,
      tokens: estimateTokens(data.systemPrompt),
    });
    data.tools.forEach((tool, index) => {
      head.push({
        id: `tool-${tool.name}`,
        handle: `Y${index + 1}`,
        kind: "tool",
        label: tool.name,
        summary: tool.description,
        body: `${tool.description}\n\n${JSON.stringify(tool.parameters, null, 2)}`,
        real: JSON.stringify({ name: tool.name, description: tool.description, parameters: tool.parameters }, null, 2),
        target: { part: "tools", id: tool.name },
        tokens: estimateSerialized(tool),
      });
    });

    // A row for what the head holds that the Brain no longer does, or holds
    // differently: the head is frozen, so the model still reads it. Nothing here
    // is listed for what the head does NOT hold: this view is the context as it
    // is, so a record or a pin that is waiting for the next collapse has no row in
    // the head. It shows where it really is (a pinned item's body row, the state message).
    const GONE = "gone from the Brain since the freeze · the head holds it until the next collapse";

    const mark = (m: Mark | undefined): { marked: string } | Record<string, never> =>
      m === undefined ? {} : { marked: `${m.action} on collapse · ${m.author === "user" ? person : "agent"}` };

    type Located = { id: string; mark?: Mark | undefined; label?: string; pinned?: "user" | "agent" | undefined } | undefined;
    const locate = (kind: "atlas" | "ledger" | "chat" | "ephemera", handle: string): Located => {
      if (kind === "ephemera") {
        const frozen = data.headEphemera?.get(handle);
        if (frozen !== undefined) {
          const held = data.brain.ephemera.find((candidate) => candidate.id === frozen.id);
          return { id: frozen.id, label: frozen.kind, pinned: held?.pinned };
        }
      }
      const id = handles.entries.find((entry) => entry.kind === kind && entry.handle === handle)?.id;
      if (id === undefined) return undefined;
      if (kind === "atlas") {
        // An Atlas node's pin keeps it whole in an index head (§3.2); the row wears it as a Chat row does.
        const node = data.brain.atlas.find((candidate) => candidate.id === id);
        return node === undefined ? undefined : { id, mark: node.mark, pinned: node.pinned };
      }
      if (kind === "ledger") return data.brain.ledger.find((entry) => entry.id === id) === undefined ? undefined : { id, mark: data.brain.ledger.find((entry) => entry.id === id)?.mark };
      if (kind === "chat") {
        const record = data.brain.chat.find((candidate) => candidate.id === id);
        return record === undefined ? undefined : { id, mark: record.mark, pinned: record.pinned };
      }
      const item = data.brain.ephemera.find((candidate) => candidate.id === id);
      return item === undefined ? undefined : { id, label: item.kind, pinned: item.pinned };
    };

    const deletes = new Set(data.brain.ephemeralDeletes ?? []);
    const frozenRecord = (entry: FrozenEntry & { kind: "atlas" | "ledger" | "chat" | "ephemera" }): PromptNode => {
      const at = locate(entry.kind, entry.key);
      const { summary, body } = readable(entry);
      const real = entry.lines.join("\n");
      const unpinned = entry.kind === "ephemera" && at !== undefined && at.pinned === undefined;
      return {
        id: `${entry.kind}-${at?.id ?? entry.key}`,
        handle: entry.key,
        kind: entry.kind,
        label: entry.kind === "ephemera" ? at?.label ?? /^\S+ \[([^\]]*)\]/.exec(entry.lines[0] ?? "")?.[1] ?? "pinned" : entry.kind,
        summary,
        body,
        real,
        tokens: estimateTokens(real),
        ...(at === undefined ? { marked: GONE } : { target: { part: entry.kind, id: at.id } }),
        ...(at === undefined ? {} : mark(at.mark)),
        ...(unpinned ? { marked: "unpinned since the freeze · leaves the head at the next collapse" } : {}),
        ...(entry.kind === "ephemera" && at !== undefined && deletes.has(at.id) ? { marked: "delete on collapse · you" } : {}),
        ...((entry.kind === "ephemera" || entry.kind === "chat" || entry.kind === "atlas") && at?.pinned !== undefined ? { pinned: at.pinned } : {}),
      };
    };
    // A Chat record is in the context once (§2.3). One in the frozen head is
    // listed here. The person's words said since the freeze are the live body
    // rows below, which act on the record; the agent's own are in the body as
    // their `chat` call. Neither is in the head until the next collapse, so
    // neither is listed here.
    const liveSaid = data.transcriptMessages.filter((message) => message.role === "user");
    const recordOfLine = new Map<number, ChatRecord>();
    for (const chat of data.brain.chat) {
      const handle = handleOf(handles, "chat", chat.id);
      if (chat.author !== "user" || (handle !== undefined && frozenKeys.has(handle))) continue;
      // The live line it was recorded as, matched in the order said.
      const line = liveSaid.findIndex((message, at) => !recordOfLine.has(at) &&
        (message.recordId === chat.id || (message.recordId === undefined && message.text === chat.text)));
      if (line !== -1) recordOfLine.set(line, chat);
    }
    // The head holds a pinned file as the collapse read it: those lines are the
    // row, in both views. A file pinned since then is not in the head and has no
    // row here; the state's pins line says a pin is waiting.
    const pinnedFiles = new Map(data.brain.files.map((file) => [file.path === "" ? "." : file.path, file]));
    const treeHandle = (path: string) => data.treeHandles?.[path === "." ? "" : path] ?? data.treeHandles?.[path] ?? path;
    const shownFiles = new Set<string>();
    const fileRow = (entry: FrozenEntry): PromptNode => {
      shownFiles.add(entry.key);
      const file = pinnedFiles.get(entry.key);
      const { summary, body } = readable(entry);
      const real = entry.lines.join("\n");
      return {
        id: `file-${file?.path ?? entry.key}`,
        handle: treeHandle(entry.key),
        kind: "files",
        label: "file",
        summary,
        body,
        real,
        tokens: estimateTokens(real),
        // A file the head holds is a row you can act on whether or not it is still
        // pinned: `p` unpins it, and on the row that says it is leaving, `p` pins it
        // again, so the head keeps it.
        target: { part: "files" as const, id: file?.path ?? entry.key },
        ...(file === undefined
          ? { marked: "unpinned since the freeze · leaves the head at the next collapse" }
          : { pinned: file.pinned }),
      } satisfies PromptNode;
    };
    // The rows are in the order the head holds its entries, not sorted by kind:
    // a collapse puts unchanged records first, so a group can be split into
    // several parts (§5.1). A row in a later part of its group says so, as the
    // part's `— continued` title does to the model.
    for (const entry of frozen) {
      const node = entry.kind === "files" ? fileRow(entry) : frozenRecord(entry as FrozenEntry & { kind: "atlas" | "ledger" | "chat" | "ephemera" });
      head.push(entry.continued === true ? { ...node, label: `${node.label} — continued` } : node);
    }

    // ── body ────────────────────────────────────────────────────────────────
    // The body is never sorted by kind: the person's messages, the reasoning, the
    // calls and their results sit in the order the model receives them. The app
    // hands two lists; their ids are the context entry numbers, so the merge is
    // by that number and nothing else.
    // Ordered by entry number, then by place within the entry (§5: the body is
    // the order the model receives). A caller that does not supply the fields
    // gets its list's own order, which is already the order it was built in.
    const candidates: Array<{ key: number; order: number; node: PromptNode }> = [];
    let workCount = 0;
    let resultCount = 0;
    const counted = (letter: string, count: number): string => (data.handles === undefined ? `${letter}${count}` : "");
    for (const item of data.toolWorkItems) {
      if (item.kind === "toolResult") resultCount += 1;
      else workCount += 1;
      const key = item.entry ?? Number.MAX_SAFE_INTEGER;
      const suffix = item.order ?? candidates.length;
      if (item.kind === "reasoning") {
        candidates.push({
          key,
          order: suffix,
          node: {
            id: String(item.id),
            handle: counted("X", workCount),
            kind: "reasoning",
            label: "thinking",
            summary: oneLine(item.text ?? ""),
            body: item.text ?? "",
            tokens: estimateTokens(item.text ?? ""),
            target: { part: "tool-work", id: String(item.id) },
            pinned: item.pinned,
          },
        });
      } else if (item.kind === "output") {
        // The model's own plain text: part of what it receives next round.
        candidates.push({
          key,
          order: suffix,
          node: {
            id: String(item.id),
            handle: counted("X", workCount),
            kind: "output",
            label: "text",
            summary: oneLine(item.text ?? ""),
            body: item.text ?? "",
            tokens: estimateTokens(item.text ?? ""),
            target: { part: "tool-work", id: String(item.id) },
            pinned: item.pinned,
          },
        });
      } else if (item.kind === "toolCall") {
        const callText = item.args ? `${item.name ?? ""}\n${item.args}` : (item.name ?? "");
        // The agent's own Chat since the freeze is this call (§2.3). Once the
        // call wrote its Chat record, the row is that record, as the transcript's
        // Chat block is: `p` pins the record, and a/d/u mark it (§3.2). Pinning
        // the call item instead would not hold the words against the agent, and
        // would carry them twice into the next head. Before the record exists,
        // `p` says so rather than pinning the call.
        const chatRecord = item.name === "chat" && item.chatRecordId !== undefined
          ? data.brain.chat.find((record) => record.id === item.chatRecordId)
          : undefined;
        candidates.push({
          key,
          order: suffix,
          node: {
            id: String(item.id),
            handle: counted("X", workCount),
            kind: "call",
            label: item.name ?? "call",
            summary: oneLine(item.args ?? ""),
            body: item.args ?? "",
            tokens: estimateTokens(callText),
            ...(chatRecord !== undefined
              ? { target: { part: "chat" as const, id: chatRecord.id }, pinned: chatRecord.pinned, pinHandle: handleOf(handles, "chat", chatRecord.id), ...mark(chatRecord.mark) }
              : {
                target: { part: "tool-work" as const, id: String(item.id) },
                pinned: item.pinned,
                ...(item.name === "chat" ? { pinTarget: { part: "transcript" as const, id: String(item.id) } } : {}),
              }),
          },
        });
      } else {
        candidates.push({
          key,
          order: suffix,
          node: {
            id: String(item.id),
            // A result is its own item with its own handle (§5.4, §5.5): `R`,
            // or `S` when the shell produced it.
            handle: data.handles?.result(String(item.id)) ?? counted("R", resultCount),
            kind: "result",
            label: "result",
            summary: oneLine(item.output ?? ""),
            body: item.output ?? "",
            ...(item.stamp === undefined ? {} : { real: `${item.stamp}${item.output ?? ""}` }),
            tokens: estimateTokens(`${item.stamp ?? ""}${item.output ?? ""}`),
            target: { part: "tool-work", id: String(item.id) },
            pinned: item.pinned,
            payload: item.payload,
          },
        });
      }
    }
    let personIndex = 0;
    for (const message of data.transcriptMessages) {
      if (message.role !== "user") continue;
      // A mark placed on the live line lands on the record it was.
      const chatRecord = recordOfLine.get(personIndex++);
      const chatMark = chatRecord?.mark;
      candidates.push({
        key: message.entry ?? Number.MAX_SAFE_INTEGER,
        // A person's message precedes the work its entry produced.
        order: message.order ?? -1,
        node: {
          id: `msg-${String(message.id)}`,
          // The person's message is its Chat record: the stamped handle, else the bound record's (an older entry has no stamp).
          handle: message.handle ?? (chatRecord === undefined ? "" : handleOf(handles, "chat", chatRecord.id) ?? ""),
          kind: "person",
          label: "you",
          summary: oneLine(message.text),
          body: message.text,
          ...(message.stamp === undefined ? {} : { real: `${message.stamp}${message.text}` }),
          tokens: estimateTokens(`${message.stamp ?? ""}${message.text}`),
          target: chatRecord === undefined ? { part: "transcript", id: message.targetId ?? message.id } : { part: "chat", id: chatRecord.id },
          ...(chatMark === undefined ? {} : { marked: `${chatMark.action} on collapse · ${chatMark.author === "user" ? (data.person ?? "you") : "agent"}` }),
          ...(chatRecord?.pinned === undefined ? {} : { pinned: chatRecord.pinned }),
          // A line with no Chat record is an ephemeral `X` (§5.4): `p` pins that
          // item, as the transcript does, and the row wears the item's pin.
          ...(chatRecord === undefined && message.targetId !== undefined
            ? {
              pinTarget: { part: "tool-work" as const, id: message.targetId },
              pinned: data.brain.ephemera.find((item) => item.id === message.targetId)?.pinned,
            }
            : {}),
        },
      });
    }
    // A kept block or delta is a row of the body where it sits; the newest one
    // is the current report, older ones are history.
    const states = data.stateMessages ?? [];
    states.forEach((message, index) => {
      const delta = message.text.trimStart().startsWith("<carto-state-delta>");
      candidates.push({
        key: message.entry,
        order: message.order,
        node: {
          id: `state-${String(message.id)}`,
          handle: "B",
          kind: "state",
          // A continuation that carries the plain-text nudge says so: it is part of the row's kept text.
          label: `${message.footer === true ? "state footer" : delta ? "state delta" : "state block"}${carriesPlainTextNudge(message.text) ? " + plain-text nudge" : ""}${index === states.length - 1 ? " · current" : " · history"}`,
          summary: oneLine(message.text),
          body: message.text,
          real: message.text,
          tokens: estimateTokens(message.text),
        },
      });
    });
    const body = candidates.sort((left, right) => left.key - right.key || left.order - right.order).map((entry) => entry.node);
    // A pin placed since the freeze is not in the head, so it has no row there.
    // The item it pins is a body row right now, so that row carries the pin and
    // says it waits for the collapse, the way a row marked for delete says so.
    const pendingPins: PromptNode[] = [];
    for (const node of body) {
      if (node.pinned === undefined || node.target?.part !== "tool-work") continue;
      const item = data.brain.ephemera.find((candidate) => candidate.id === String(node.target?.id));
      const handle = item === undefined ? undefined : handleOf(handles, "ephemera", item.id);
      if (handle !== undefined && frozenKeys.has(handle)) continue;
      node.marked = `pin on collapse · ${node.pinned === "user" ? person : "agent"}`;
      pendingPins.push(node);
    }
    const deletions = new Set(data.brain.ephemeralDeletes ?? []);
    for (const node of body) {
      if (node.target !== undefined && deletions.has(String(node.target.id))) node.marked = "delete on collapse · you";
    }
    // The numbering is the transcript's, when the app supplied it: `X3` names
    // one item, and the two views are two renderings of one prompt (§5.4).
    if (data.handles !== undefined) {
      for (const node of body) {
        const rowId = node.id.replace(/^(work|msg)-/, "");
        const handle = data.handles.ephemeral(rowId);
        if (handle !== undefined) node.handle = handle;
      }
    }

    // ── stand-alone frame's block ───────────────────────────────────────────
    // (Only a frame with no kept state messages has this; a real context has no tail.)
    // The state block lists every pin, so a pin placed since the freeze is in the
    // context right now in exactly one place: its `pins:` line. A file pinned
    // since the freeze has no other row, so the tail carries the highlight for it
    // (and for the items above), and says whose pins are waiting.
    const waiting = [
      ...data.brain.files.filter((file) => !shownFiles.has(file.path === "" ? "." : file.path)).map((file) => treeHandle(file.path === "" ? "." : file.path)),
      ...pendingPins.map((node) => node.handle),
    ];
    const tail: PromptNode[] = data.stateMessages !== undefined ? [] : [
      {
        id: "state-block",
        handle: "B",
        kind: "state",
        label: "state block",
        summary: oneLine(data.stateBlockText ?? ""),
        body: data.stateBlockText ?? "",
        real: data.stateBlockText ?? "",
        tokens: estimateTokens(data.stateBlockText ?? ""),
        ...(waiting.length === 0 ? {} : { marked: `pin on collapse · ${waiting.join(", ")}` }),
      },
    ];

    return [
      { title: "head", subtitle: "frozen · unchanged entries first, for prefix reuse", nodes: head },
      { title: "body", subtitle: "the live context, in the order it occurred", nodes: body },
      ...(data.stateMessages !== undefined ? [] : [{ title: "tail", subtitle: "the state block", nodes: tail }]),
    ];
  }

  /**
   * The whole context on one screen: every entry closed to its one-line summary,
   * or every entry open if any of them was closed. This is the counterpart to
   * the per-row fold, for when the person wants the shape of the prompt back
   * rather than a page of prose.
   */
  toggleAll(): void {
    // The split has no fold on an entry, so there the same act closes every
    // section to its heading, or opens them all.
    if (this.split) {
      const anyShown = this.sections.some((section) => !this.closedSections.has(section.title));
      this.closedSections = new Set(anyShown ? this.sections.map((section) => section.title) : []);
      this.settle();
      this.revealCursor();
      return;
    }
    const nodes = this.sections.flatMap((section) => section.nodes);
    if (nodes.length === 0) return;
    const anyOpen = nodes.some((node) => this.isOpen(node));
    for (const node of nodes) this.folded.set(node.id, !anyOpen);
  }

  /** Full selected entry in the current human/model display mode, even when folded. */
  selectedText(): string | undefined {
    if (this.filtering) return undefined;
    const node = this.selectedNode();
    return node === undefined ? undefined : this.showReal && node.real !== undefined ? node.real : node.body;
  }

  /** Stable identity of the selected row, including the source it acts on. */
  selectedEntry(): PromptNode | undefined {
    // While `/` takes text the keys are letters, so nothing is selected to act on.
    return this.filtering ? undefined : this.selectedNode();
  }

  /** Pin or unpin the row under the cursor, the same act `p` performs. The palette calls this. */
  pinSelected(): void {
    const node = this.selectedNode();
    const target = node?.pinTarget ?? node?.target;
    if (target === undefined || target.part === "tools") return;
    this.onTogglePin?.(target.part, target.id);
  }

  /**
   * Mark the entry under the cursor for archive or for delete (§4.1). The same
   * act the `a` and `d` keys perform, so the palette cannot drift from the key.
   * A mark waits for the collapse unless `!` armed it, and arming is spent by
   * the mark it armed.
   */
  markSelected(action: "archive" | "delete"): void {
    const target = this.selectedNode()?.target;
    if (target === undefined) return;
    const now = this.nowArmed;
    this.nowArmed = false;
    const ephemeral = target.part === "transcript" || target.part === "tool-work" || target.part === "ephemera";
    const key = `${target.part}:${String(target.id)}`;
    if (ephemeral && action === "archive" && !now && this.archiveConfirmation !== key) {
      this.archiveConfirmation = key;
      return;
    }
    this.archiveConfirmation = undefined;
    if (action === "archive") this.onArchive?.(target.part, target.id, ephemeral || now);
    else this.onDelete?.(target.part, target.id, now);
  }

  /** Withdraw the mark on the entry under the cursor (§4.1). The palette calls this. */
  withdrawSelected(): void {
    const target = this.selectedNode()?.target;
    if (target === undefined) return;
    if (this.archiveConfirmation === `${target.part}:${String(target.id)}`) {
      this.archiveConfirmation = undefined;
      return;
    }
    this.onWithdrawMark?.(target.part, target.id);
  }

  /** Arm or disarm apply-now, and say which it is now: the next mark is spent either way. */
  toggleApplyNow(): boolean {
    this.nowArmed = !this.nowArmed;
    return this.nowArmed;
  }

  /** One drawn row, by the part it belongs to and its id: what a pin or a mark acts on. */
  nodeFor(part: MarkTarget["part"], id: string | number): PromptNode | undefined {
    return this.sections
      .flatMap((section) => section.nodes)
      .find((node) => node.target?.part === part && String(node.target.id) === String(id));
  }

  // ── what is on screen ──────────────────────────────────────────────────────

  private nodeAt(index: number): PromptNode | undefined {
    const row = this.rows[index];
    return row !== undefined && "node" in row ? row.node : undefined;
  }

  /** The filter's words, lower case. An entry is shown when it holds every one of them. */
  private terms(): string[] {
    return this.filterInput.getValue().toLowerCase().split(/\s+/).filter((term) => term.length > 0);
  }

  /**
   * Does the entry hold every word of the filter? The match is on plain
   * substrings, not the fuzzy match the books use: an entry can be a whole
   * file, and letters in any order are found in every long text.
   */
  private matches(node: PromptNode, terms: readonly string[]): boolean {
    if (terms.length === 0) return true;
    let text = this.haystacks.get(node);
    if (text === undefined) {
      text = `${node.handle} ${node.kind} ${node.label} ${node.pinned === undefined ? "" : "pinned"} ${node.marked ?? ""} ${node.body}`.toLowerCase();
      this.haystacks.set(node, text);
    }
    const haystack = text;
    return terms.every((term) => haystack.includes(term));
  }

  /**
   * The rows on screen, in the order they are drawn, as indexes into `rows`.
   * A closed section keeps its heading and hides its entries; the filter hides
   * the entries that do not match; the size order drops the headings and puts
   * the largest entry first. None of these changes the prompt (§5.2): they are
   * ways to look at it, and the header says when one is on.
   */
  private shown(): number[] {
    const terms = this.terms();
    const out: number[] = [];
    this.rows.forEach((row, index) => {
      if (!("node" in row)) {
        if (!this.bySize) out.push(index);
        return;
      }
      if (!this.bySize && this.closedSections.has(this.sections[row.section]?.title ?? "")) return;
      if (this.matches(row.node, terms)) out.push(index);
    });
    if (this.bySize) out.sort((left, right) => (this.nodeAt(right)?.tokens ?? 0) - (this.nodeAt(left)?.tokens ?? 0) || left - right);
    return out;
  }

  /** The split list, one line each: a row's index, or `undefined` for the gap above a heading. */
  private listLayout(): Array<number | undefined> {
    const out: Array<number | undefined> = [];
    for (const index of this.shown()) {
      if (this.nodeAt(index) === undefined && out.length > 0) out.push(undefined);
      out.push(index);
    }
    return out;
  }

  /** The next entry in a direction, skipping headings and wrapping at the edge. */
  private step(direction: 1 | -1): number {
    const shown = this.shown();
    for (let at = shown.indexOf(this.cursor) + direction; at >= 0 && at < shown.length; at += direction) {
      const index = shown[at];
      if (index !== undefined && this.nodeAt(index) !== undefined) return index;
    }
    return direction === 1 ? this.firstEntry() : this.lastEntry();
  }

  /** Half a pane of entries in a direction, stopping at the edge. */
  private page(direction: 1 | -1): number {
    const entries = this.shown().filter((index) => this.nodeAt(index) !== undefined);
    if (entries.length === 0) return this.cursor;
    const viewport = this.split ? this.listScroll?.viewportHeight ?? 0 : 0;
    const stride = viewport > 2 ? Math.floor(viewport / 2) : 10;
    let at = entries.indexOf(this.cursor);
    // From a heading, start at the entry under it.
    if (at === -1) at = Math.max(0, entries.findIndex((index) => index > this.cursor));
    return entries[Math.max(0, Math.min(entries.length - 1, at + direction * stride))] ?? this.cursor;
  }

  /** The nearest shown row in a direction that `want` accepts; the cursor's own row when there is none. */
  private seek(direction: 1 | -1, want: (index: number) => boolean): number {
    const shown = this.shown();
    const from = shown.indexOf(this.cursor);
    if (from === -1) return this.cursor;
    for (let at = from + direction; at >= 0 && at < shown.length; at += direction) {
      const index = shown[at];
      if (index !== undefined && want(index)) return index;
    }
    return this.cursor;
  }

  /** Put the cursor on a row and bring it into view. */
  private moveTo(index: number): void {
    this.cursor = index;
    this.revealCursor();
  }

  /** Move to the next or the previous section heading: `]` and `[`. From an entry, `[` is its own heading. */
  jumpSection(direction: 1 | -1): void {
    this.focusedPane = "list";
    this.moveTo(this.seek(direction, (index) => this.nodeAt(index) === undefined));
  }

  /** Move to the next or the previous message of the person: `}` and `{`. */
  jumpPerson(direction: 1 | -1): void {
    this.focusedPane = "list";
    this.moveTo(this.seek(direction, (index) => this.nodeAt(index)?.kind === "person"));
  }

  /** Start taking a `/` filter. Every key is a letter of it until `enter` or `esc`. */
  startFilter(): void {
    this.focusedPane = "list";
    this.filtering = true;
    this.filterInput.setValue("");
    this.settle();
  }

  /** Swap between the prompt's order and largest first. Returns whether the size order is on. */
  toggleSizeOrder(): boolean {
    this.bySize = !this.bySize;
    this.focusedPane = "list";
    // The size order has no headings, so a cursor on one moves to an entry.
    if (this.bySize && this.nodeAt(this.cursor) === undefined) this.cursor = this.firstEntry();
    this.settle();
    this.revealCursor();
    return this.bySize;
  }

  /**
   * Keep the cursor on a row that is drawn. When its section closed it moves to
   * that heading; when the filter hid it, to the first entry that is left.
   */
  private settle(): void {
    const shown = this.shown();
    if (shown.includes(this.cursor)) return;
    const row = this.rows[this.cursor];
    const heading = row === undefined ? -1 : this.rows.findIndex((candidate) => !("node" in candidate) && candidate.section === row.section);
    const closed = row !== undefined && this.closedSections.has(this.sections[row.section]?.title ?? "");
    this.cursor = closed && shown.includes(heading) ? heading : this.firstEntry();
  }

  /**
   * Scroll the cursor's row into view after a move. In the split the list is
   * one line a row, so the line is known without a render, and the detail goes
   * back to its top for the new entry. In the single pane the line offsets come
   * from the last render, which is the only place they exist; a view that has
   * not rendered yet has nothing to reveal, and the next one will.
   */
  private revealCursor(): void {
    if (this.split) {
      this.detailScroll?.scrollToStart();
      const scroll = this.listScroll;
      const line = this.listLayout().indexOf(this.cursor);
      if (scroll === undefined || line < 0) return;
      const viewport = scroll.viewportHeight;
      if (viewport <= 0) return;
      const top = scroll.scrollTop;
      // One row of the list stays in sight either side of the cursor.
      if (line < top + 1) scroll.scrollTo(Math.max(0, line - 1));
      else if (line >= top + viewport - 1) scroll.scrollTo(Math.max(0, line - (viewport - 2)));
      return;
    }
    const range = this.hits.find((hit) => hit.index === this.cursor);
    if (range === undefined) return;
    this.onReveal?.(range.start, range.end);
  }

  private firstEntry(): number {
    const shown = this.shown();
    return shown.find((index) => this.nodeAt(index) !== undefined) ?? shown[0] ?? 0;
  }

  private lastEntry(): number {
    const shown = this.shown();
    return shown.findLast((index) => this.nodeAt(index) !== undefined) ?? shown[0] ?? 0;
  }

  private selectedNode(): PromptNode | undefined {
    return this.nodeAt(this.cursor);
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
        this.settle();
        this.revealCursor();
        return;
      }
      if (matchesKey(data, "enter")) {
        this.filtering = false;
        return;
      }
      if (matchesKey(data, "tab")) return;
      this.filterInput.handleInput(data);
      this.settle();
      this.revealCursor();
      return;
    }

    if (matchesKey(data, "tab") || matchesKey(data, "r")) {
      this.showReal = !this.showReal;
      return;
    }
    const inDetail = this.split && this.focusedPane === "detail";
    // `esc` undoes one thing at a time: the detail's focus, then a kept filter, then the view.
    if (matchesKey(data, "escape") || matchesKey(data, "ctrl+c")) {
      if (inDetail) {
        this.focusedPane = "list";
        return;
      }
      if (this.filterInput.getValue() !== "") {
        this.filterInput.setValue("");
        this.settle();
        this.revealCursor();
        return;
      }
      this.onBack?.();
      return;
    }

    // The marks are the same in both panes, as they are in the books.
    if (matchesKey(data, "!")) {
      this.toggleApplyNow();
      return;
    }
    if (matchesKey(data, "c")) {
      this.onCollapse?.();
      return;
    }
    if (matchesKey(data, "p")) {
      this.pinSelected();
      return;
    }
    if (matchesKey(data, "d")) {
      this.markSelected("delete");
      return;
    }
    if (matchesKey(data, "a")) {
      this.markSelected("archive");
      return;
    }
    if (matchesKey(data, "u")) {
      this.withdrawSelected();
      return;
    }

    if (inDetail) {
      // The detail is the entry in full: these keys read it, and `h` goes back to the list.
      if (matchesKey(data, "h") || matchesKey(data, "left")) this.focusedPane = "list";
      else if (matchesKey(data, "j") || matchesKey(data, "down")) this.detailScroll?.scrollBy(1);
      else if (matchesKey(data, "k") || matchesKey(data, "up")) this.detailScroll?.scrollBy(-1);
      else if (matchesKey(data, "ctrl+d") || matchesKey(data, "pageDown")) this.detailScroll?.scrollBy(this.detailPageStep());
      else if (matchesKey(data, "ctrl+u") || matchesKey(data, "pageUp")) this.detailScroll?.scrollBy(-this.detailPageStep());
      else if (matchesKey(data, "g")) this.detailScroll?.scrollToStart();
      else if (data === "G") this.detailScroll?.scrollToEnd();
      return;
    }

    if (data === "/") {
      this.startFilter();
      return;
    }
    if (matchesKey(data, "s")) {
      this.toggleSizeOrder();
      return;
    }
    // `j` and `k` walk the entries and pass over a heading: a heading is reached
    // with `[`, `]`, `h` or a click, so a walk down the prompt never stops on a
    // row with nothing to mark.
    if (matchesKey(data, "j") || matchesKey(data, "down")) {
      this.moveTo(this.step(1));
      return;
    }
    if (matchesKey(data, "k") || matchesKey(data, "up")) {
      this.moveTo(this.step(-1));
      return;
    }
    if (matchesKey(data, "ctrl+d") || matchesKey(data, "pageDown")) {
      this.moveTo(this.page(1));
      return;
    }
    if (matchesKey(data, "ctrl+u") || matchesKey(data, "pageUp")) {
      this.moveTo(this.page(-1));
      return;
    }
    if (matchesKey(data, "g")) {
      this.moveTo(this.firstEntry());
      return;
    }
    if (data === "G") {
      this.moveTo(this.lastEntry());
      return;
    }
    if (data === "]") {
      this.jumpSection(1);
      return;
    }
    if (data === "[") {
      this.jumpSection(-1);
      return;
    }
    if (data === "}") {
      this.jumpPerson(1);
      return;
    }
    if (data === "{") {
      this.jumpPerson(-1);
      return;
    }

    const row = this.rows[this.cursor];
    if (row === undefined) return;
    const onHeading = !("node" in row);
    const closed = this.closedSections.has(this.sections[row.section]?.title ?? "");
    if (matchesKey(data, "h") || matchesKey(data, "left")) {
      // As in the tree: `h` closes what is open under the cursor, else goes up to the heading.
      if (onHeading) {
        if (!closed) this.toggleSection(row.section);
      } else if (!this.bySize) {
        this.moveTo(this.rows.findIndex((candidate) => !("node" in candidate) && candidate.section === row.section));
      }
      return;
    }
    if (matchesKey(data, "l") || matchesKey(data, "right")) {
      if (onHeading) {
        if (closed) this.toggleSection(row.section);
      } else if (this.split) {
        this.focusDetail();
      } else {
        this.folded.set(row.node.id, true);
      }
      return;
    }
    if (matchesKey(data, "enter") || matchesKey(data, "space")) {
      if (!onHeading && this.split) this.focusDetail();
      else this.toggleAt(this.cursor);
      return;
    }
  }

  private focusDetail(): void {
    this.focusedPane = "detail";
    this.detailScroll?.scrollToStart();
  }

  /** The single pane's mouse: a click lands on a row, and folds it. */
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "wheel") return undefined; // the scroll view owns the wheel
    if (event.type === "press") {
      this.onFocus?.();
      // Not handled: pi-tui starts a text selection from it, and a press that does not move still comes back as a click.
      return undefined;
    }
    if (event.type !== "click") return undefined;
    const hit = this.hits.find((range) => event.y >= range.start && event.y < range.end);
    if (hit === undefined) return undefined;
    this.cursor = hit.index;
    // A click anywhere in an entry folds it, not only on the line it hit.
    this.toggleAt(hit.index);
    return { handled: true, render: true, focus: true };
  }

  /** The split list's mouse: a click selects an entry; on a heading it also folds the section. */
  private handleListMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "press") {
      this.onFocus?.();
      // Not handled: pi-tui starts a text selection from it, and a press that does not move still comes back as a click.
      return undefined;
    }
    if (event.type !== "click") return undefined;
    const index = this.listLayout()[event.y];
    if (index === undefined) return undefined;
    this.focusedPane = "list";
    this.cursor = index;
    if (this.nodeAt(index) === undefined) this.toggleAt(index);
    this.detailScroll?.scrollToStart();
    this.onFocus?.();
    return { handled: true, render: true };
  }

  private handleDetailMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    // Nothing is handled: pi-tui selects text here, by drag, double and triple click.
    if (event.type === "press") {
      this.focusedPane = "detail";
      this.onFocus?.();
    }
    return undefined;
  }

  invalidate(): void {
    // Stateless.
  }

  /** What the list's panel says: how large the prompt is, and which way of looking at it is on. */
  listText(): PanelText {
    let count = "";
    if (this.terms().length > 0) {
      const all = this.rows.filter((row) => "node" in row).length;
      const left = this.rows.filter((row) => "node" in row && this.matches(row.node, this.terms())).length;
      count = ` ${tokens.muted(`${left} of ${all}`)}`;
    }
    const order = this.bySize ? ` ${tokens.warn("largest first")}` : "";
    return {
      title: `${tokens.bold(tokens.text("context"))}${filterText(this.filterInput, this.filtering, this.focused)}${count}${order}`,
      note: tokens.muted(`~${this.totalTokens().toLocaleString("en-US")} tokens`),
      // "Now" is a rebuild in place, not a collapse (§4.1), and the line says so:
      // a key that turns out to be the most expensive operation there is would be
      // worse than no key at all.
      ...(this.nowArmed ? { alert: tokens.danger("next mark applies now, rebuilding in place") } : {}),
      mode: this.showReal ? tokens.warn("as the model receives it") : tokens.faint("as a person reads it"),
    };
  }

  /** What the detail's panel says: the entry under the cursor, or its section on a heading. */
  detailText(): PanelText {
    const row = this.rows[this.cursor];
    if (this.data === undefined || row === undefined) return { title: tokens.muted("entry") };
    if (!("node" in row)) {
      const section = this.sections[row.section];
      return { title: section === undefined ? "" : `${tokens.bold(tokens.accent(section.title.toUpperCase()))} ${tokens.muted(section.subtitle)}` };
    }
    const { node } = row;
    const ink = contextKindInk[node.kind];
    return {
      title: `${node.handle === "" ? "" : `${tokens.bold(ink(node.handle))} `}${tokens.bold(tokens.text(node.label))}`,
      note: tokens.muted(formatTokenCost(node.tokens)),
      ...(node.real !== undefined && node.real !== node.body
        ? { mode: tokens.faint(`${this.showReal ? "as the model receives it" : "as a person reads it"} · ⇥ swaps`) }
        : {}),
    };
  }

  /** What the single panel says: the list's words, and the entry's own way of being read when it has two. */
  foldText(): PanelText {
    const { mode } = this.detailText();
    return { ...this.listText(), ...(mode === undefined ? {} : { mode }) };
  }

  detailHasKeys(): boolean {
    return this.split && this.focusedPane === "detail";
  }

  /** The single pane (a narrow terminal, a stand-alone frame, a test): the list, and each open entry's body under its row. */
  render(width: number): string[] {
    this.split = false;
    const lines: string[] = [];
    this.hits = [];

    if (this.data === undefined) {
      lines.push(canvasLine(` ${tokens.muted("The context has not been read yet.")}`, width));
      return lines;
    }

    this.measureColumns();
    for (const index of this.shown()) {
      const row = this.rows[index];
      if (row === undefined) continue;
      if (!("node" in row) && lines.length > 0) lines.push(canvasLine("", width));
      const start = lines.length;
      if ("node" in row) lines.push(...this.renderNode(row.node, width, index === this.cursor, false));
      else lines.push(canvasLine(this.headingText(row.section, width, index === this.cursor), width));
      this.hits.push({ start, end: lines.length, index });
    }
    return lines;
  }

  /** The split's list: one line a row, and never a body. */
  private renderListRows(width: number): string[] {
    this.split = true;
    if (this.data === undefined) return [canvasLine(` ${tokens.muted("The context has not been read yet.")}`, width)];
    this.measureColumns();
    return this.listLayout().map((index) => {
      if (index === undefined) return canvasLine("", width);
      const row = this.rows[index];
      if (row === undefined) return canvasLine("", width);
      if ("node" in row) return this.renderNode(row.node, width, index === this.cursor, true)[0] ?? "";
      return this.paintListRow(this.headingText(row.section, width, index === this.cursor), width, index === this.cursor);
    });
  }

  /** The columns every shown row shares: a handle's, and a token figure's at the right edge. */
  private measureColumns(): void {
    const nodes = this.shown().flatMap((index) => this.nodeAt(index) ?? []);
    const dearest = nodes.reduce((most, node) => Math.max(most, node.tokens), 0);
    this.columns = { handle: handleColumn(nodes.map((node) => node.handle)), cost: nodes.length === 0 ? 0 : formatTokenCost(dearest).length };
  }

  /** A list row's colour: the page, and the selection's own tint, quieter while the detail has the keys. */
  private paintListRow(text: string, width: number, selected: boolean): string {
    return selected ? selectedLine(text, width, this.focusedPane === "list") : canvasLine(text, width);
  }

  /**
   * A section's heading: its fold, its name, and on the right how many entries
   * it holds and what they cost. What it says about itself is dropped first
   * when the pane is narrow, then the figures.
   */
  private headingText(sectionIndex: number, width: number, selected: boolean): string {
    const section = this.sections[sectionIndex];
    if (section === undefined) return "";
    const terms = this.terms();
    const all = section.nodes.length;
    const cost = section.nodes.reduce((sum, node) => sum + node.tokens, 0);
    const count = terms.length === 0
      ? `${all} ${all === 1 ? "entry" : "entries"}`
      : `${section.nodes.filter((node) => this.matches(node, terms)).length} of ${all}`;
    const figures = tokens.faint(`${count} · ${formatTokenCost(cost)}`);
    const cursor = selected ? tokens.accent("▌") : " ";
    const glyph = tokens.muted(this.closedSections.has(section.title) ? "▸" : "▾");
    const title = selected ? tokens.bold(tokens.text(section.title.toUpperCase())) : tokens.faint(section.title.toUpperCase());
    const name = `${cursor}${glyph} ${title}`;
    for (const left of [`${name} ${tokens.faint(`· ${section.subtitle}`)}`, name]) {
      const gap = width - visibleWidth(left) - visibleWidth(figures) - 1;
      if (gap >= 2) return `${left}${" ".repeat(gap)}${figures}`;
    }
    return name;
  }

  /**
   * Are this entry's contents on screen in the single pane? Nothing starts
   * open, so this is the fold and only the fold: what a click and `enter` act
   * on there. The split has no fold on an entry, because the detail is the body.
   */
  private isOpen(node: PromptNode): boolean {
    return this.folded.get(node.id) === true;
  }

  /**
   * `enter` or a click, on whatever the cursor or the pointer landed on: an
   * entry folds or unfolds; a section heading closes the section to its one
   * line, or opens it, which is how a long head becomes one line again.
   */
  private toggleAt(cursor: number): void {
    const row = this.rows[cursor];
    if (row === undefined) return;
    if ("node" in row) this.folded.set(row.node.id, !this.isOpen(row.node));
    else this.toggleSection(row.section);
  }

  private toggleSection(sectionIndex: number): void {
    const title = this.sections[sectionIndex]?.title;
    if (title === undefined) return;
    if (this.closedSections.has(title)) this.closedSections.delete(title);
    else this.closedSections.add(title);
    this.settle();
  }

  /**
   * One entry's row: handle, name, summary, cost; then its body when it is open
   * in the single pane. In the split's list a row is always its one line, with
   * its mark and pin cut to a word: the detail beside it says them in full.
   */
  private renderNode(node: PromptNode, width: number, selected: boolean, inList: boolean): string[] {
    // The pin badge names who placed it; a view with no person of its own says
    // "you", which is what a stand-alone frame means.
    const who = this.data?.person ?? "you";
    const open = !inList && this.isOpen(node);
    const confirmed = node.target !== undefined && this.archiveConfirmation === `${node.target.part}:${String(node.target.id)}`;
    const shape = this.shapeOf(node);
    const ink = confirmed ? tokens.danger : shape.history ? tokens.faint : contextKindInk[node.kind];
    const paint = inList
      ? (text: string): string => this.paintListRow(text, width, selected)
      : (text: string): string => (selected ? selectedLine(text, width) : raisedLine(text, width));
    const cursor = selected ? (confirmed ? tokens.danger("▌") : tokens.accent("▌")) : " ";
    const glyph = inList ? "" : `${tokens.muted(open ? "▾" : "▸")} `;
    const handle = ink(`${node.handle.padEnd(this.columns.handle)} `);
    const markText = node.marked === undefined ? "" : inList ? (node.marked.split(" ")[0] ?? "") : node.marked;
    const mark = markText === "" ? "" : `${tokens.warn(`◆ ${markText}`)} `;
    // One name column. The handle's prefix already says what kind of thing the
    // entry is, so the column holds its name: `read`, `bash`, `thinking`. An
    // Atlas or Ledger record has no name but its own title, so it has no column
    // and the title starts where a name would.
    let name = "";
    if (shape.name !== "") {
      const clipped = truncateToWidth(selected ? tokens.bold(ink(shape.name)) : ink(shape.name), NAME_COLUMN, "…");
      name = `${clipped}${" ".repeat(Math.max(1, NAME_COLUMN - visibleWidth(clipped)))}`;
    }
    const badge = shape.badge === "" ? "" : `${tokens.warn(shape.badge)} `;
    // A pin is an entry of its own and names itself by what it marks (§5.4),
    // so the row carries `P <handle>` and who placed it.
    const pinned =
      node.pinned === undefined
        ? ""
        : inList
          ? `${tokens.pin("P")} `
          : `${tokens.pin(`P ${(node.pinHandle ?? node.handle).trim()} ${node.pinned === "user" ? who : "agent"}`)} `;
    // Put the pending action before the name and preview so it survives narrow panes.
    const head = `${cursor} ${glyph}${handle}${mark}${name}${badge}${pinned}`;
    // As wide as the dearest, so every preview ends in the same place.
    const costText = formatTokenCost(node.tokens).padStart(this.columns.cost);
    const cost = confirmed ? tokens.danger(costText) : tokens.muted(costText);
    const costWidth = visibleWidth(costText);
    const headWidth = visibleWidth(head);
    const summary = shape.summary.length > 0 ? shape.summary : "(empty)";
    const inkSummary = (text: string): string => (confirmed ? tokens.danger(text) : shape.name === "" && !shape.history ? ink(text) : tokens.faint(text));
    const lines: string[] = [];

    if (!open) {
      // Right-align each entry's token cost so costs can be scanned down a column,
      // leaving room for the preview (and keeping pending marks intact on narrow panes).
      const roomWithCost = width - headWidth - costWidth - 3;
      if (roomWithCost >= 8) {
        const preview = truncateToWidth(summary, roomWithCost, "…");
        const gap = Math.max(2, width - headWidth - visibleWidth(preview) - costWidth - 1);
        lines.push(paint(`${head}${inkSummary(preview)}${" ".repeat(gap)}${cost}`));
        return lines;
      }
      // No room for a preview: the cost needs only its own cells.
      const ownCost = costText.trimStart();
      if (headWidth + ownCost.length + 2 <= width) {
        const gap = width - headWidth - ownCost.length - 1;
        lines.push(paint(`${head}${" ".repeat(gap)}${confirmed ? tokens.danger(ownCost) : tokens.muted(ownCost)}`));
        return lines;
      }
      const room = Math.max(8, width - headWidth - 2);
      lines.push(paint(`${head}${inkSummary(truncateToWidth(summary, room, "…"))}`));
      return lines;
    }

    const openGap = width - headWidth - costWidth - 1;
    lines.push(paint(openGap >= 1 ? `${head}${" ".repeat(openGap)}${cost}` : head));
    lines.push(...this.renderBody(node, width, ink));
    return lines;
  }

  /**
   * What a row says in its one line. The data keeps the label and the summary
   * as they are; this is only how the row spends its cells:
   *
   * - an Atlas or Ledger record shows its title where the name would be, and
   *   not the time it was written, which the detail has;
   * - a state row's name is its form, `current` is a badge, and a row that is
   *   history is drawn faint, so the one report that is current stands out;
   * - a result says how many lines it is before its first line.
   */
  private shapeOf(node: PromptNode): { name: string; badge: string; summary: string; history: boolean } {
    const known = this.shapes.get(node);
    if (known !== undefined) return known;
    let shape = { name: node.label, badge: "", summary: node.summary, history: false };
    if (node.kind === "atlas" || node.kind === "ledger") {
      shape = {
        name: node.label.endsWith(" — continued") ? "continued" : "",
        badge: "",
        summary: node.summary.replace(/ — \d{4}-\d\d-\d\dT[\d:.]+Z$/, ""),
        history: false,
      };
    } else if (node.kind === "state") {
      const [form = node.label, age] = node.label.split(" · ");
      const nudge = form.endsWith(" + plain-text nudge");
      shape = {
        name: nudge ? form.slice(0, -" + plain-text nudge".length) : form,
        badge: [nudge ? "+nudge" : "", age === "current" ? "current" : ""].filter((word) => word !== "").join(" "),
        summary: node.summary,
        history: age === "history",
      };
    } else if (node.kind === "result") {
      const count = node.body.split("\n").length;
      if (count > 1) shape.summary = `${count.toLocaleString("en-US")} lines · ${node.summary}`;
    }
    this.shapes.set(node, shape);
    return shape;
  }

  /**
   * The body of an entry that is on screen: a paragraph, never a preview and
   * never clipped. It wraps to the column, and `BODY_INSET` is the exact
   * visible width of the `│` gutter plus its space, so a wrapped line lands
   * inside the pane instead of one column past it where `padLine` would clip it.
   */
  private renderBody(node: PromptNode, width: number, ink: (text: string) => string): string[] {
    const body = this.showReal && node.real !== undefined ? node.real : node.body;
    if (body.trim().length === 0) return [];
    const lines: string[] = [];
    const bodyWidth = Math.max(8, width - BODY_INSET);
    for (const logical of body.split("\n")) {
      if (logical.trim().length === 0) {
        lines.push(canvasLine("", width));
        continue;
      }
      for (const line of wrapText(logical, bodyWidth)) {
        lines.push(canvasLine(`${BODY_GUTTER}${ink(line)}`, width));
      }
    }
    return lines;
  }

  /** The split's detail: the entry under the cursor in full, or its section's figures on a heading. */
  private renderSelectedDetail(width: number): string[] {
    if (this.data === undefined) return [canvasLine(`  ${tokens.muted("The context has not been read yet.")}`, width)];
    const row = this.rows[this.cursor];
    if (row === undefined) return [canvasLine("", width)];
    if (!("node" in row)) return this.renderSectionDetail(row.section, width);

    const node = row.node;
    const who = this.data.person ?? "you";
    const lines: string[] = [];
    if (node.marked !== undefined) lines.push(canvasLine(` ${tokens.warn(`◆ ${node.marked}`)}`, width));
    if (node.target !== undefined && this.archiveConfirmation === `${node.target.part}:${String(node.target.id)}`) {
      lines.push(canvasLine(` ${tokens.danger("press a again to archive it now · u cancels")}`, width));
    }
    if (node.pinned !== undefined) {
      lines.push(canvasLine(` ${tokens.pin(`P ${(node.pinHandle ?? node.handle).trim()} · placed by ${node.pinned === "user" ? who : "agent"}`)}`, width));
    }
    lines.push(canvasLine("", width));
    lines.push(...this.detailBody(node, width));
    lines.push(canvasLine("", width));
    return lines;
  }

  /** The entry's text, wrapped to the detail. Kept between frames: an entry can be a whole file. */
  private detailBody(node: PromptNode, width: number): string[] {
    const real = this.showReal && node.real !== undefined;
    const kept = this.detailKept;
    if (kept !== undefined && kept.node === node && kept.width === width && kept.real === real) return kept.lines;
    const body = real ? node.real ?? "" : node.body;
    const lines: string[] = [];
    if (body.trim().length === 0) {
      lines.push(canvasLine(`  ${tokens.muted("(empty)")}`, width));
    } else {
      const bodyWidth = Math.max(8, width - 3);
      for (const logical of body.split("\n")) {
        if (logical.trim().length === 0) {
          lines.push(canvasLine("", width));
          continue;
        }
        for (const line of wrapText(logical, bodyWidth)) lines.push(canvasLine(`  ${tokens.text(line)}`, width));
      }
    }
    this.detailKept = { node, width, real, lines };
    return lines;
  }

  /** A heading's detail: what the section costs, which kinds of entry spend it, and the largest entries. */
  private renderSectionDetail(sectionIndex: number, width: number): string[] {
    const section = this.sections[sectionIndex];
    if (section === undefined) return [canvasLine("", width)];
    const cost = section.nodes.reduce((sum, node) => sum + node.tokens, 0);
    const whole = this.sections.reduce((sum, each) => sum + each.nodes.reduce((inner, node) => inner + node.tokens, 0), 0);
    const share = whole === 0 ? 0 : Math.round((cost / whole) * 100);
    const lines: string[] = [];
    lines.push(canvasLine("", width));
    lines.push(canvasLine(` ${tokens.text(`${section.nodes.length} ${section.nodes.length === 1 ? "entry" : "entries"} · ${formatTokenCost(cost)} · ${share}% of the entries' cost`)}`, width));
    lines.push(canvasLine("", width));

    const kinds = new Map<NodeKind, { count: number; tokens: number }>();
    for (const node of section.nodes) {
      const sum = kinds.get(node.kind) ?? { count: 0, tokens: 0 };
      kinds.set(node.kind, { count: sum.count + 1, tokens: sum.tokens + node.tokens });
    }
    lines.push(canvasLine(` ${tokens.faint("by kind")}`, width));
    const kindCost = columnWidth([...kinds.values()].map((sum) => formatTokenCost(sum.tokens)));
    for (const [kind, sum] of [...kinds].sort((left, right) => right[1].tokens - left[1].tokens)) {
      lines.push(canvasLine(`   ${contextKindInk[kind](kind.padEnd(10))} ${tokens.muted(String(sum.count).padStart(4))}  ${tokens.muted(formatTokenCost(sum.tokens).padStart(kindCost))}`, width));
    }
    lines.push(canvasLine("", width));
    lines.push(canvasLine(` ${tokens.faint("largest")}`, width));
    const largest = [...section.nodes].sort((left, right) => right.tokens - left.tokens).slice(0, 5);
    const handleCells = handleColumn(largest.map((node) => node.handle));
    const texts = largest.map((node) => {
      const shape = this.shapeOf(node);
      return truncateToWidth(`${node.handle.padEnd(handleCells)} ${shape.name === "" ? shape.summary : shape.name}`, Math.max(8, width - 20), "…");
    });
    const textCells = columnWidth(texts);
    const costCells = columnWidth(largest.map((node) => formatTokenCost(node.tokens)));
    for (const [index, node] of largest.entries()) {
      lines.push(canvasLine(`   ${contextKindInk[node.kind](padColumn(texts[index] ?? "", textCells))}  ${tokens.muted(formatTokenCost(node.tokens).padStart(costCells))}`, width));
    }
    lines.push(canvasLine("", width));
    return lines;
  }
}
