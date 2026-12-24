// -> ADR-0012 -- §1: the prompt itself, not a browser for the Brain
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
import { canvasLine, columnWidth, handleColumn, padColumn, plainText, raisedLine, selectedLine, tokens } from "./tokens.js";
import type { PromptHandles } from "./prompt-handles.js";

export interface ContextToolItem {
  name: string;
  description: string;
  parameters: unknown;
}

/** A kept state message of the body: a full block, a delta or a footer, where it sits in the context. */
export interface ContextStateMessage {
  id: string | number;
  entry: number;
  /** Its place within its entry: a block carried by a person's message precedes that message. */
  order: number;
  text: string;
  /** True for the footer a tool result carries: a row of its own directly under that result. */
  footer?: boolean | undefined;
}

export interface ContextDialogueMessage {
  id: string | number;
  /** The sweep's id of a live person message. */
  targetId?: string | undefined;
  /** Its Chat record; null when it cannot be matched safely, undefined when it is to be matched by its text. */
  recordId?: string | null | undefined;
  /** The Chat handle it was stamped with; undefined when it carries no stamp. */
  handle?: string | undefined;
  /** The stamp line itself, as the model receives it ahead of the words. */
  stamp?: string | undefined;
  // -> ADR-0012 -- §7: the order is never parsed from an id
  /** The context entry this message is, by its place in the context. */
  entry?: number | undefined;
  order?: number | undefined;
  role: string;
  text: string;
  timestamp?: number | undefined;
}

export interface ContextWorkItem {
  /** Also the id of a pin on it: the sweep names the item the same way. */
  id: string | number;
  // -> ADR-0012 -- §7: the order is never parsed from an id
  /** The context entry it belongs to: the body is ordered by entry, then by `order`. */
  entry?: number | undefined;
  /** Its place within its entry: a part's index; a result is last, and only its footer sorts after it. */
  order?: number | undefined;
  kind: string;
  name?: string | undefined;
  args?: string | undefined;
  output?: string | undefined;
  /** For a result: the stamp line that is its first text part, as the model receives it. */
  stamp?: string | undefined;
  text?: string | undefined;
  /** For a result: the row id of the call it answers. */
  callId?: string | undefined;
  /** Who placed the pin the Brain holds for this item; undefined when it has none. */
  pinned?: "user" | "agent" | undefined;
  /** For a result: the tool that produced it. */
  tool?: string | undefined;
  /** For a result: the call it answers, its tool, and the path that call was given. */
  payload?: { callId: string; tool?: string | undefined; path?: string | undefined } | undefined;
  // -> ADR-0012 -- §12: the row acts on the record only when it is there
  /** For a `chat` call: the id of the Chat record it writes, which the Brain may not hold (yet running, failed, gone). */
  chatRecordId?: string | undefined;
}

export interface ContextViewData {
  brain: CartoBrain;
  systemPrompt: string;
  // -> ADR-0012 -- §5: the head is these bytes, never a render of today's Brain
  /** The exact frozen projection the model reads; when undefined, the view renders the Brain instead. */
  projectionText?: string | undefined;
  /** The items in the frozen head, by handle, including those unpinned since the freeze. */
  headEphemera?: ReadonlyMap<string, PinnedEphemeral> | undefined;
  tools: ContextToolItem[];
  transcriptMessages: ContextDialogueMessage[];
  toolWorkItems: ContextWorkItem[];
  // -> ADR-0012 -- §2: `X3` is the same item in both views
  /** The numbering from `promptHandles`; when undefined, the view numbers its rows itself. */
  handles?: PromptHandles | undefined;
  // -> ADR-0012 -- §7: with these there is no tail
  /** The state blocks, deltas and footers kept in the body; undefined only in a stand-alone frame. */
  stateMessages?: ContextStateMessage[] | undefined;
  /** A stand-alone frame's block, shown as a tail when there are no `stateMessages`. */
  stateBlockText?: string | undefined;
  /** The name the agent calls the person; when undefined, the view says "you". */
  person?: string | undefined;
  /** How a head this view renders itself shows the Atlas (config `atlasMode`); undefined is "full". */
  atlasMode?: AtlasMode | undefined;
  // -> ADR-0012 -- §6: numbering files here again would let the two disagree
  /** The handles the project's table gave files, by path. */
  treeHandles?: Record<string, string> | undefined;
}

/** What a mark or a pin on a row acts on: a part of the product, and the id in it. */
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
  /** The same across refreshes: the fold and the cursor are kept by it. */
  id: string;
  /** What the agent calls this item; a file with no handle has its path, a message with none has "". */
  handle: string;
  kind: NodeKind;
  /** The name it goes by: a tool's name, a record's kind, `you`, `thinking`. */
  label: string;
  /** What a folded entry says instead of its body. */
  summary: string;
  /** The body as a person reads it. */
  body: string;
  /** The same entry as the model receives it; undefined when the view has only the one form. */
  real?: string;
  /** Where a mark lands; undefined for the instructions, a state row, and a record gone from the Brain. */
  target?: MarkTarget;
  // -> ADR-0012 -- §12: a `chat` call, or a person's line, with no Chat record
  /** Where `p` lands when that is not `target`. */
  pinTarget?: MarkTarget;
  /** What is pending on it, in the words the row shows: a mark, a waiting pin, or that it leaves the head. */
  marked?: string;
  /** For a result: the call it answers, its tool, and the path that call was given. */
  payload?: { callId: string; tool?: string | undefined; path?: string | undefined } | undefined;
  /** Who placed the pin that keeps this entry; undefined when it has none. */
  pinned?: "user" | "agent" | undefined;
  /** The handle the pin badge names, when not the row's own: a `chat` call's row pins its record's `C`. */
  pinHandle?: string | undefined;
  /** Estimated token cost of the entry as the model receives it. */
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

/** Cells the name column takes, so that the summaries line up under each other. */
const NAME_COLUMN = 14;
const BODY_GUTTER = `     ${tokens.rule("│")} ${TEXT_START}`;
/** The visible width of `BODY_GUTTER`: what the wrap must leave room for. */
const BODY_INSET = 7;

const oneLine = (text: string): string => plainText(text).replace(/\s+/g, " ").trim();

const formatTokenCost = (count: number): string => `~${count.toLocaleString("en-US")} tok`;

/** One entry of the frozen head, as the bytes the model reads. */
export interface FrozenEntry {
  /** `A3`, `L1`, `C2` or `X1` for a record or an item; the path for a pinned file. */
  key: string;
  kind: "atlas" | "ledger" | "chat" | "ephemera" | "files";
  /** Its own lines, exactly as they sit in the head (a file's or a Chat record's length line included). */
  lines: string[];
  /** The lines after the header and the length line: as written for a file and a Chat record, else still indented. */
  body: string[];
  /** Set when it sits under a `<group> — continued` title: a later part of its group. */
  continued?: true;
}

// -> ADR-0012 -- §5: a read of the frozen bytes; a counted text is never scanned
/** The frozen projection, split back into its entries, in the head's order. */
export function parseProjection(text: string): FrozenEntry[] {
  const entries: FrozenEntry[] = [];
  let region: FrozenEntry["kind"] | undefined;
  let continued = false;
  let current: FrozenEntry | undefined;
  // -> ADR-0012 -- §5: a head from before the length line has an indent to remove
  const legacy = new Set<FrozenEntry>();
  const REGIONS: Array<[RegExp, FrozenEntry["kind"]]> = [
    [/^Atlas — what you understand about the project$/, "atlas"],
    [new RegExp(`^${ATLAS_INDEX_TITLE}$`), "atlas"],
    [/^Ledger — what you are working on$/, "ledger"],
    [/^Chat — what you and .* have said to each other$/, "chat"],
    [/^Pinned files — read again at this collapse$/, "files"],
    [/^Pinned — what .* kept in front of you$/, "ephemera"],
    // -> SPEC.md -- §5.1: a later part of a kind the head already began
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
      // -> ADR-0012 -- §5: between entries an empty line is the gap before the next part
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
    // -> ADR-0012 -- §5: the header, the length line, then exactly that many lines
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
    // -> ADR-0012 -- §5: the blank line between two parts belongs to neither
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

/** A frozen entry as a person reads it: no handle in its header (a file keeps it), no indent on its text. */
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
  /** `d`: mark the entry for delete; `now` applies it at once. */
  onDelete?: (partId: string, itemId: string | number, now: boolean) => void;
  /** `a`: mark the entry for archive; `now` archives it at once, and is always set for an ephemeral item. */
  onArchive?: (partId: string, itemId: string | number, now: boolean) => void;
  onCollapse?: () => void;
  /** `u`: withdraw the mark on the entry, the delete mark on an ephemeral item included. */
  onWithdrawMark?: (partId: string, itemId: string | number) => void;
  /** `p`: pin or unpin the entry; also called for one that can carry no pin, and the host then says why. */
  onTogglePin?: (partId: string, itemId: string | number) => void;
  // -> ADR-0012 -- §9: only the pane can scroll
  /** Bring these rendered lines into view; called in the single pane only. */
  onReveal?: (start: number, end: number) => void;
  /** A press landed in this view: the host gives it the keyboard focus. */
  onFocus?: () => void;

  /** The split's list, mounted by the host in its own scroll view. */
  readonly listPane: Component = {
    invalidate: () => {},
    render: (width) => this.renderListRows(width),
    handleMouse: (event) => this.handleListMouse(event),
  };

  /** The split's detail, mounted by the host in its own scroll view. */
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
  /** The titles of the sections closed to their heading. */
  private closedSections = new Set<string>();
  private haystacks = new WeakMap<PromptNode, string>();
  private shapes = new WeakMap<PromptNode, { name: string; badge: string; summary: string; history: boolean }>();
  private detailKept: { node: PromptNode; width: number; real: boolean; lines: string[] } | undefined;

  private data: ContextViewData | undefined;
  private sections: PromptSection[] = [];
  /** Headings and entries in one list, in the prompt's order; the cursor is an index into it. */
  private rows: Array<{ section: number } | { node: PromptNode; section: number }> = [];
  private cursor = 0;
  private nowArmed = false;
  /** The target whose first `a` waits for a second one; this is no archive mark. */
  private archiveConfirmation: string | undefined;
  private showReal = false;
  private folded = new Map<string, boolean>();
  private hits: Array<{ start: number; end: number; index: number }> = [];

  /** Bind the host's scroll view of each pane, so that the keys scroll it. */
  attachScrolls(listScroll: ScrollView, detailScroll: ScrollView): void {
    this.listScroll = listScroll;
    this.detailScroll = detailScroll;
  }

  /** True while `/` is taking text: a command key is a letter of the filter then. */
  isFiltering(): boolean {
    return this.filtering;
  }

  /** True while `esc` has something here to undo first: the filter, typed or kept, or the detail's focus. */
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
    // -> ADR-0012 -- §9: a refresh keeps the cursor on its entry, or near it
    const findOld = (row: (typeof oldRows)[number] | undefined): number =>
      row !== undefined && "node" in row
        ? this.rows.findIndex((candidate) => "node" in candidate && candidate.node.id === row.node.id)
        : -1;
    let held = findOld(previous);
    if (held < 0 && previous !== undefined && "node" in previous) {
      for (let at = oldCursor - 1; at >= 0 && held < 0; at -= 1) held = findOld(oldRows[at]);
      for (let at = oldCursor + 1; at < oldRows.length && held < 0; at += 1) held = findOld(oldRows[at]);
    }
    if (previous !== undefined && !("node" in previous)) {
      held = this.rows.findIndex((candidate) => !("node" in candidate) && this.sections[candidate.section]?.title === previousTitle);
    }
    this.cursor = held >= 0 ? held : this.firstEntry();
    // -> ADR-0012 -- §9: the held entry can be one that is not shown any more
    this.settle();
  }

  /** The prompt in its order; the sidebar's map draws it too. */
  promptSections(): readonly PromptSection[] {
    return this.sections;
  }

  /** Estimated size of everything the model reads. */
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

  // -> ADR-0012 -- §5: only a frame with no frozen bytes renders the Brain
  private headText(data: ContextViewData): string {
    return data.projectionText ?? projectContext(data.brain, new Map(), data.person, data.atlasMode === undefined ? {} : { atlasMode: data.atlasMode }).text;
  }

  private build(data: ContextViewData): PromptSection[] {
    const handles = data.brain.handles;
    const frozenText = this.headText(data);
    const frozen = parseProjection(frozenText);
    const frozenKeys = new Set(frozen.map((entry) => entry.key));
    const person = data.person ?? "you";

    // -> SPEC.md -- §5.1: the order of the head
    const head: PromptNode[] = [];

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

    // -> ADR-0012 -- §6: a row for what the head holds, and none for what it does not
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
        // -> SPEC.md -- §3.2: a node's pin keeps it whole in an index head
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
    // -> ADR-0012 -- §7: a Chat record is listed once
    const liveSaid = data.transcriptMessages.filter((message) => message.role === "user");
    const recordOfLine = new Map<number, ChatRecord>();
    for (const chat of data.brain.chat) {
      const handle = handleOf(handles, "chat", chat.id);
      if (chat.author !== "user" || (handle !== undefined && frozenKeys.has(handle))) continue;
      // -> ADR-0012 -- §7: matched in the order said
      const line = liveSaid.findIndex((message, at) => !recordOfLine.has(at) &&
        (message.recordId === chat.id || (message.recordId === undefined && message.text === chat.text)));
      if (line !== -1) recordOfLine.set(line, chat);
    }
    // -> ADR-0012 -- §6: a file pinned since the freeze has no row here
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
        // -> ADR-0012 -- §6: it can be acted on whether or not it is still pinned
        target: { part: "files" as const, id: file?.path ?? entry.key },
        ...(file === undefined
          ? { marked: "unpinned since the freeze · leaves the head at the next collapse" }
          : { pinned: file.pinned }),
      } satisfies PromptNode;
    };
    // -> SPEC.md -- §5.1: the head's own order, so a group can come in several parts
    for (const entry of frozen) {
      const node = entry.kind === "files" ? fileRow(entry) : frozenRecord(entry as FrozenEntry & { kind: "atlas" | "ledger" | "chat" | "ephemera" });
      head.push(entry.continued === true ? { ...node, label: `${node.label} — continued` } : node);
    }

    // -> ADR-0012 -- §7: by entry, then by place in the entry, never by kind
    const candidates: Array<{ key: number; order: number; node: PromptNode }> = [];
    let workCount = 0;
    let resultCount = 0;
    // -> ADR-0012 -- §2: with a numbering given, a row that has no handle shows none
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
        // -> ADR-0012 -- §12: a pin on the call would not hold the words against the agent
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
      // -> ADR-0012 -- §12: a mark on the live line lands on its record
      const chatRecord = recordOfLine.get(personIndex++);
      const chatMark = chatRecord?.mark;
      candidates.push({
        key: message.entry ?? Number.MAX_SAFE_INTEGER,
        // -> ADR-0012 -- §7: a person's message precedes the work its entry produced
        order: message.order ?? -1,
        node: {
          id: `msg-${String(message.id)}`,
          // -> ADR-0012 -- §2: an older entry has no stamp, so its record names it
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
          // -> ADR-0012 -- §12: with no Chat record the line is an ephemeral `X`
          ...(chatRecord === undefined && message.targetId !== undefined
            ? {
              pinTarget: { part: "tool-work" as const, id: message.targetId },
              pinned: data.brain.ephemera.find((item) => item.id === message.targetId)?.pinned,
            }
            : {}),
        },
      });
    }
    // -> ADR-0012 -- §7: a row where it sits, and only the newest one is current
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
          // -> ADR-0012 -- §7: the nudge is part of the row's kept text
          label: `${message.footer === true ? "state footer" : delta ? "state delta" : "state block"}${carriesPlainTextNudge(message.text) ? " + plain-text nudge" : ""}${index === states.length - 1 ? " · current" : " · history"}`,
          summary: oneLine(message.text),
          body: message.text,
          real: message.text,
          tokens: estimateTokens(message.text),
        },
      });
    });
    const body = candidates.sort((left, right) => left.key - right.key || left.order - right.order).map((entry) => entry.node);
    // -> ADR-0012 -- §7: a waiting pin shows on the body row it pins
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
    // -> ADR-0012 -- §2: the given numbers replace the view's own count
    if (data.handles !== undefined) {
      for (const node of body) {
        const rowId = node.id.replace(/^(work|msg)-/, "");
        const handle = data.handles.ephemeral(rowId);
        if (handle !== undefined) node.handle = handle;
      }
    }

    // -> ADR-0012 -- §7: only a stand-alone frame has a tail, and it names the waiting pins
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

  // -> ADR-0012 -- §8: the counterpart to the fold of one row
  /** Closes every entry, or opens them all when none is open; in the split it does so with the sections. */
  toggleAll(): void {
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

  /** The whole selected entry in the current display mode, even when folded; undefined while `/` takes text. */
  selectedText(): string | undefined {
    if (this.filtering) return undefined;
    const node = this.selectedNode();
    return node === undefined ? undefined : this.showReal && node.real !== undefined ? node.real : node.body;
  }

  /** The row the keys act on; undefined on a heading, and while `/` takes text. */
  selectedEntry(): PromptNode | undefined {
    return this.filtering ? undefined : this.selectedNode();
  }

  /** Pin or unpin the row under the cursor; `p` and the palette both call this. */
  pinSelected(): void {
    const node = this.selectedNode();
    const target = node?.pinTarget ?? node?.target;
    if (target === undefined || target.part === "tools") return;
    this.onTogglePin?.(target.part, target.id);
  }

  // -> ADR-0012 -- §12: one act for the key and the palette, so they cannot drift
  /** Mark the row under the cursor. The mark waits for the collapse unless `!` armed it, and spends the arming. */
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

  /** Withdraw the mark on the row under the cursor, or the first `a` that waits for a second one. */
  withdrawSelected(): void {
    const target = this.selectedNode()?.target;
    if (target === undefined) return;
    if (this.archiveConfirmation === `${target.part}:${String(target.id)}`) {
      this.archiveConfirmation = undefined;
      return;
    }
    this.onWithdrawMark?.(target.part, target.id);
  }

  /** Arm or disarm apply-now, and return which it is now; the next mark spends it. */
  toggleApplyNow(): boolean {
    this.nowArmed = !this.nowArmed;
    return this.nowArmed;
  }

  /** The row whose mark lands on this part and id. */
  nodeFor(part: MarkTarget["part"], id: string | number): PromptNode | undefined {
    return this.sections
      .flatMap((section) => section.nodes)
      .find((node) => node.target?.part === part && String(node.target.id) === String(id));
  }

  private nodeAt(index: number): PromptNode | undefined {
    const row = this.rows[index];
    return row !== undefined && "node" in row ? row.node : undefined;
  }

  /** The filter's words, in lower case. */
  private terms(): string[] {
    return this.filterInput.getValue().toLowerCase().split(/\s+/).filter((term) => term.length > 0);
  }

  // -> ADR-0012 -- §10: plain substrings: a fuzzy match is found in every long text
  /** Whether the entry holds every word of the filter. */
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

  // -> ADR-0012 -- §10: ways to look at the prompt; none of them changes it
  /** The rows on screen, in the order they are drawn, as indexes into `rows`. */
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

  /** The split list, one line each: a row's index, or undefined for the gap above a heading. */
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

  /** Half a pane of entries in a direction; ten in the single pane or when the height is unknown. Stops at the edge. */
  private page(direction: 1 | -1): number {
    const entries = this.shown().filter((index) => this.nodeAt(index) !== undefined);
    if (entries.length === 0) return this.cursor;
    const viewport = this.split ? this.listScroll?.viewportHeight ?? 0 : 0;
    const stride = viewport > 2 ? Math.floor(viewport / 2) : 10;
    let at = entries.indexOf(this.cursor);
    // -> ADR-0012 -- §9: from a heading, count from the entry under it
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

  private moveTo(index: number): void {
    this.cursor = index;
    this.revealCursor();
  }

  /** Move to the next or the previous heading: `]` and `[`. From an entry, `[` is its own heading. */
  jumpSection(direction: 1 | -1): void {
    this.focusedPane = "list";
    this.moveTo(this.seek(direction, (index) => this.nodeAt(index) === undefined));
  }

  /** Move to the next or the previous message of the person: `}` and `{`. */
  jumpPerson(direction: 1 | -1): void {
    this.focusedPane = "list";
    this.moveTo(this.seek(direction, (index) => this.nodeAt(index)?.kind === "person"));
  }

  /** Start taking a `/` filter: every key is a letter of it until `enter` keeps it or `esc` clears it. */
  startFilter(): void {
    this.focusedPane = "list";
    this.filtering = true;
    this.filterInput.setValue("");
    this.settle();
  }

  /** Swap between the prompt's order and largest first; returns whether largest first is on. */
  toggleSizeOrder(): boolean {
    this.bySize = !this.bySize;
    this.focusedPane = "list";
    // -> ADR-0012 -- §10: the size order has no headings
    if (this.bySize && this.nodeAt(this.cursor) === undefined) this.cursor = this.firstEntry();
    this.settle();
    this.revealCursor();
    return this.bySize;
  }

  /** Keep the cursor on a drawn row: its section's heading when that closed, else the first entry left. */
  private settle(): void {
    const shown = this.shown();
    if (shown.includes(this.cursor)) return;
    const row = this.rows[this.cursor];
    const heading = row === undefined ? -1 : this.rows.findIndex((candidate) => !("node" in candidate) && candidate.section === row.section);
    const closed = row !== undefined && this.closedSections.has(this.sections[row.section]?.title ?? "");
    this.cursor = closed && shown.includes(heading) ? heading : this.firstEntry();
  }

  // -> ADR-0012 -- §9: in the single pane the lines are known only from the last render
  /** Scroll the cursor's row into view after a move; in the split the detail goes back to its top. */
  private revealCursor(): void {
    if (this.split) {
      this.detailScroll?.scrollToStart();
      const scroll = this.listScroll;
      const line = this.listLayout().indexOf(this.cursor);
      if (scroll === undefined || line < 0) return;
      const viewport = scroll.viewportHeight;
      if (viewport <= 0) return;
      const top = scroll.scrollTop;
      // -> ADR-0012 -- §9: one row stays in sight either side of the cursor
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
    // -> ADR-0012 -- §9: `esc` undoes one thing at a time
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

    // -> ADR-0012 -- §12: the marks are the same in both panes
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
    // -> ADR-0012 -- §9: a walk never stops on a row with nothing to mark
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
      // -> ADR-0012 -- §8: from an entry to its heading, then the section closes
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

  /** The single pane's mouse: a click anywhere in an entry, or on a heading, folds it. */
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "wheel") return undefined; // the scroll view owns the wheel
    if (event.type === "press") {
      this.onFocus?.();
      // -> ADR-0012 -- §15: a press must stay unhandled, or no text can be selected
      return undefined;
    }
    if (event.type !== "click") return undefined;
    const hit = this.hits.find((range) => event.y >= range.start && event.y < range.end);
    if (hit === undefined) return undefined;
    this.cursor = hit.index;
    this.toggleAt(hit.index);
    return { handled: true, render: true, focus: true };
  }

  /** The split list's mouse: a click selects an entry; on a heading it also folds the section. */
  private handleListMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type === "press") {
      this.onFocus?.();
      // -> ADR-0012 -- §15: a press must stay unhandled, or no text can be selected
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
    // -> ADR-0012 -- §15: nothing is handled, so pi-tui selects text here
    if (event.type === "press") {
      this.focusedPane = "detail";
      this.onFocus?.();
    }
    return undefined;
  }

  invalidate(): void {
    // -> ADR-0012 -- §11: what is kept is keyed by the entry, so nothing is dropped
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
      // -> ADR-0012 -- §12: "now" is the most expensive act there is, so the border says it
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

  /** The single pane (a narrow terminal, a stand-alone frame, a test): the list, with each open entry's body. */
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

  /** Measure the columns every shown row shares: the handle's, and the token figure's at the right edge. */
  private measureColumns(): void {
    const nodes = this.shown().flatMap((index) => this.nodeAt(index) ?? []);
    const dearest = nodes.reduce((most, node) => Math.max(most, node.tokens), 0);
    this.columns = { handle: handleColumn(nodes.map((node) => node.handle)), cost: nodes.length === 0 ? 0 : formatTokenCost(dearest).length };
  }

  /** A list row on the page's colour, or on the selection's, quieter while the detail has the keys. */
  private paintListRow(text: string, width: number, selected: boolean): string {
    return selected ? selectedLine(text, width, this.focusedPane === "list") : canvasLine(text, width);
  }

  /** A heading's row: fold, name, count and cost. A narrow pane drops the subtitle first, then the figures. */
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

  // -> ADR-0012 -- §8: the split has no fold on an entry
  /** Whether the entry's body is shown in the single pane; none starts open. */
  private isOpen(node: PromptNode): boolean {
    return this.folded.get(node.id) === true;
  }

  /** Fold or unfold the entry; on a heading, close or open its section. */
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

  // -> ADR-0012 -- §11: in the split's list a mark and a pin are cut to a word
  /** One entry's row, then its body when it is open; in the split's list always the one line. */
  private renderNode(node: PromptNode, width: number, selected: boolean, inList: boolean): string[] {
    // -> ADR-0012 -- §11: a view with no person of its own says "you"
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
    // -> ADR-0012 -- §11: the handle's letter already says the kind
    let name = "";
    if (shape.name !== "") {
      const clipped = truncateToWidth(selected ? tokens.bold(ink(shape.name)) : ink(shape.name), NAME_COLUMN, "…");
      name = `${clipped}${" ".repeat(Math.max(1, NAME_COLUMN - visibleWidth(clipped)))}`;
    }
    const badge = shape.badge === "" ? "" : `${tokens.warn(shape.badge)} `;
    // -> ADR-0012 -- §2: a pin is named by the entry it marks
    const pinned =
      node.pinned === undefined
        ? ""
        : inList
          ? `${tokens.pin("P")} `
          : `${tokens.pin(`P ${(node.pinHandle ?? node.handle).trim()} ${node.pinned === "user" ? who : "agent"}`)} `;
    // -> ADR-0012 -- §11: the pending action comes first, so it survives a narrow pane
    const head = `${cursor} ${glyph}${handle}${mark}${name}${badge}${pinned}`;
    // -> ADR-0012 -- §11: as wide as the dearest, so every preview ends in one place
    const costText = formatTokenCost(node.tokens).padStart(this.columns.cost);
    const cost = confirmed ? tokens.danger(costText) : tokens.muted(costText);
    const costWidth = visibleWidth(costText);
    const headWidth = visibleWidth(head);
    const summary = shape.summary.length > 0 ? shape.summary : "(empty)";
    const inkSummary = (text: string): string => (confirmed ? tokens.danger(text) : shape.name === "" && !shape.history ? ink(text) : tokens.faint(text));
    const lines: string[] = [];

    if (!open) {
      // -> ADR-0012 -- §11: costs are scanned down a column at the right edge
      const roomWithCost = width - headWidth - costWidth - 3;
      if (roomWithCost >= 8) {
        const preview = truncateToWidth(summary, roomWithCost, "…");
        const gap = Math.max(2, width - headWidth - visibleWidth(preview) - costWidth - 1);
        lines.push(paint(`${head}${inkSummary(preview)}${" ".repeat(gap)}${cost}`));
        return lines;
      }
      // -> ADR-0012 -- §11: with no preview the cost takes only its own cells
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

  // -> ADR-0012 -- §11: how a row spends its cells
  /** What a row says in its one line; the entry's own label and summary stay as they are. */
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

  // -> ADR-0012 -- §11: a wrapped line must land inside the pane
  /** An open entry's body in full, wrapped to the pane; no lines when it is empty. */
  private renderBody(node: PromptNode, width: number, ink: (text: string) => string): string[] {
    const body = this.showReal && node.real !== undefined ? node.real : node.body;
    if (body.trim().length === 0) return [];
    const lines: string[] = [];
    const bodyWidth = Math.max(8, width - BODY_INSET);
    for (const logical of plainText(body).split("\n")) {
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

  // -> ADR-0012 -- §11: kept between frames, because an entry can be a whole file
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
      for (const logical of plainText(body).split("\n")) {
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

  /** A heading's detail: what the section costs, which kinds of entry spend it, and the five largest entries. */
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
