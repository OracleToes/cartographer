/**
 * The frozen projection (§5.1).
 *
 * Rebuilt only at collapse; never patched between collapses. It carries
 * structure, handles, and state, and every Chat record the Brain holds, the
 * person's and the agent's (§3.2 step 4, §5.1). While a generation lives, a
 * Chat record is in the body where it was said; a collapse ends that body, so
 * the record reaches the head here, once, and the conversation goes on across
 * the collapse. There is no context budget and no omission list: the person
 * never confirmed one, and a limit the agent cannot measure is worse than no
 * limit (§2.3's logic, applied to the projection).
 *
 * Every durable ID line carries an ISO 8601 UTC timestamp (§6). Links and
 * attachments that name a record which no longer exists render as `(gone)` —
 * the agent tends its graph; the projection never hides a dead reference
 * (§2.1, §2.3).
 */
import { handleOf } from "./handles.js";
import { personName } from "./person.js";
import { estimateTokens } from "./estimate.js";
import type { AtlasNode, CartoBrain, PinnedEphemeral } from "./records.js";

/**
 * The one Ledger record `collapse`'s `next` owns. The id never changes, so
 * the record keeps one L handle, and every collapse updates it in place.
 */
export const NEXT_LEDGER_ID = "ledger:collapse-next";

export type ProjectionPartId = "atlas" | "ledger" | "chat" | "files" | "ephemera";

export interface ProjectionPart {
  id: ProjectionPartId;
  label: string;
  text: string;
  tokens: number;
}

/**
 * One record of the head, as it is rendered: an Atlas note, a Ledger record, a
 * Chat record, a pinned file or a pinned item. It is the unit a collapse
 * compares with the previous head and moves (§5.1): a unit whose bytes did not
 * change stays in the stable region at the front. A part is a run of units of
 * one kind under one title line.
 */
export interface ProjectionUnit {
  part: ProjectionPartId;
  /** The record's storage id (a pinned file's path). It is never shown to the model. */
  key: string;
  /** The unit's own lines, joined by newlines, without the part's title line. */
  text: string;
}

export interface Projection {
  /** Stable, human-readable snapshot of the Brain at the freeze. */
  text: string;
  parts: ProjectionPart[];
  /** Sum of the parts' estimated tokens; informational, never enforced. */
  total: number;
  /** Sizes by part, for the state block's space accounting (§5.3). */
  sizes: Record<ProjectionPartId, number>;
  /**
   * The Chat records this head holds, by id. A head is frozen, so a record
   * written after it is not in it, and the host needs the list to rebuild the
   * head without gathering in what the live body already shows (§2.3).
   */
  chatIds: string[];
  /** Frozen identities allow a head item to be re-pinned after unpinning and restart. */
  ephemeralItems?: Array<{ handle: string; item: PinnedEphemeral }>;
  /** The head's units, in the order the text holds them. */
  units: ProjectionUnit[];
  /** The title line of the first part of each kind. A later part of the same kind has `<label> — continued`. */
  titles: Record<ProjectionPartId, string>;
}

const LABELS: Record<ProjectionPartId, string> = {
  atlas: "Atlas",
  ledger: "Ledger",
  chat: "Chat",
  files: "Pinned files",
  ephemera: "Pinned",
};

/** The title line of a second or later part of one kind (§5.1). */
export const continuedTitle = (id: ProjectionPartId): string => `${LABELS[id]} — continued`;

const EMPTY_HEAD =
  "(the Brain is empty: nothing recorded yet. Write what you learn about the project, and the plan you are working to.)";

/**
 * Render the head from its units, in the order given. Consecutive units of one
 * kind make one part. The first part of a kind has the kind's title; a later
 * part has the continued title. Units join with one newline, parts with a blank
 * line. A unit's bytes never depend on its position, and a title depends only
 * on whether an earlier part of the same kind exists, so the same units in the
 * same order give the same bytes at every collapse (§5.1).
 */
export function assembleProjection(base: Pick<Projection, "titles" | "ephemeralItems">, units: readonly ProjectionUnit[]): Projection {
  const parts: ProjectionPart[] = [];
  const seen = new Set<ProjectionPartId>();
  let run: ProjectionUnit[] = [];
  const flush = () => {
    const first = run[0];
    if (first === undefined) return;
    const title = seen.has(first.part) ? continuedTitle(first.part) : base.titles[first.part];
    seen.add(first.part);
    parts.push(makePart(first.part, LABELS[first.part], [title, ...run.map((unit) => unit.text)]));
    run = [];
  };
  for (const unit of units) {
    if (run[0] !== undefined && run[0].part !== unit.part) flush();
    run.push(unit);
  }
  flush();
  const sizes: Record<ProjectionPartId, number> = { atlas: 0, ledger: 0, chat: 0, files: 0, ephemera: 0 };
  for (const part of parts) sizes[part.id] += part.tokens;
  return {
    text: parts.length === 0 ? EMPTY_HEAD : parts.map((part) => part.text).join("\n\n"),
    parts,
    total: parts.reduce((sum, part) => sum + part.tokens, 0),
    sizes,
    // In the order the head holds them: a reader pairs the head's Chat entries with these by position.
    chatIds: units.filter((unit) => unit.part === "chat").map((unit) => unit.key),
    ...(base.ephemeralItems === undefined ? {} : { ephemeralItems: base.ephemeralItems }),
    units: [...units],
    titles: base.titles,
  };
}

/**
 * How the head holds the Atlas. `full`: every node with its whole text.
 * `index`: every node with its header, the first line of its text, and how much
 * was left out; the agent reads a node by its handle when it needs the text.
 */
export type AtlasMode = "full" | "index";

/** The title of the Atlas part of a head built in index mode: it says how to get a node's text. */
export const ATLAS_INDEX_TITLE = "Atlas — index of what you understand about the project; read a node by its handle for its text";

/** The first line of a node's text is cut at this many characters in an index entry. */
export const ATLAS_INDEX_LINE_LIMIT = 200;

/** What a caller may choose about the head it is building. */
export interface ProjectionChoices {
  /** How the Atlas is held. Absent: `full`. */
  atlasMode?: AtlasMode;
  /** Only these Chat records go in: the rest are in the body, said since the freeze. Absent: all of them. */
  chat?: ReadonlySet<string>;
  /**
   * The project-stable `F` handle of each pinned file, by pin path, looked up
   * (and assigned) by the caller because this module does no I/O. A pinned
   * file absent from the map (stale, or outside the project) is named by its
   * path alone.
   */
  fileHandles?: ReadonlyMap<string, string>;
  /**
   * Items unpinned since this head was frozen, each with the handle it has in
   * that head. A rebuild in the middle of a generation keeps them where they
   * were: they leave the head at the collapse, which archives them (§3.1).
   */
  released?: ReadonlyArray<{ handle: string; item: PinnedEphemeral }>;
}

const tokens = estimateTokens;

const iso = (ms: number): string => new Date(ms).toISOString();

function resolveHandle(brain: CartoBrain, id: string): string {
  const hit = brain.handles.entries.find((entry) => entry.id === id);
  return hit === undefined ? "(gone)" : hit.handle;
}

/**
 * The line that follows the header of a pinned file or a Chat record in the
 * head and says how many lines of text come next (`⟂ 1 line`, `⟂ 4 lines`). The text itself sits there
 * exactly as written, so nothing in it can say where it stops; this line does,
 * by count, and the reader (`parseProjection`) takes exactly that many lines
 * and never scans the text, so no line inside it can be mistaken for a header,
 * a region title, a blank gap or this line.
 */
export function lengthLine(text: string): string {
  const count = text.split("\n").length;
  return `⟂ ${count} ${count === 1 ? "line" : "lines"}`;
}

function makePart(id: ProjectionPartId, label: string, lines: string[]): ProjectionPart {
  const text = lines.join("\n");
  return { id, label, text, tokens: tokens(text) };
}

/**
 * The read text of a pinned file, supplied by the caller.
 *
 * The projection is a pure transformation (§11) and cannot read a file, so the
 * collapse reads each pinned file and hands the bytes in. `undefined` means the
 * file could not be read, and the head says so in its place rather than quietly
 * dropping the pin: a pin that vanishes looks like the file did.
 */
export type PinnedFileText = ReadonlyMap<string, string | undefined>;

function atlasHeader(brain: CartoBrain, node: AtlasNode): string {
  const handle = handleOf(brain.handles, "atlas", node.id) ?? "?";
  return `${handle} ${node.title} — ${iso(node.updatedAt)}${node.stale ? " · [stale: the file changed after this note]" : ""}`;
}

function atlasTail(brain: CartoBrain, node: AtlasNode): string[] {
  const lines: string[] = [];
  for (const link of node.links) lines.push(`  link: ${resolveHandle(brain, link)}`);
  for (const attachment of node.attachments) {
    lines.push(
      attachment.kind === "file"
        ? `  attach: ${attachment.path}`
        : `  attach: ${resolveHandle(brain, attachment.id)}`,
    );
  }
  return lines;
}

/**
 * The lines of one Atlas node with its whole text: the unit a `full` head
 * holds, and what a read of the node by its handle returns in either mode.
 */
export function atlasNodeLines(brain: CartoBrain, node: AtlasNode): string[] {
  return [atlasHeader(brain, node), `  ${node.text}`, ...atlasTail(brain, node)];
}

/** Whether a head in this mode holds the node's whole text: every node in `full`, a pinned one in `index`. */
export function atlasShownWhole(node: AtlasNode, mode: AtlasMode): boolean {
  return mode === "full" || node.pinned !== undefined;
}

/**
 * The lines of one Atlas node as an index entry: the header, the first line of
 * the text (cut at `ATLAS_INDEX_LINE_LIMIT` characters), one line that says how
 * much the node holds and how to read it when anything was left out, then the
 * links and attachments that still name something: a `(gone)` line tells the
 * reader of an index nothing it can follow, and a read of the node still shows
 * it. A node whose text is one short line is shown whole, with the same bytes
 * as in a `full` head. The bytes depend only on the node.
 */
export function atlasIndexLines(brain: CartoBrain, node: AtlasNode): string[] {
  const textLines = node.text.split("\n");
  const first = [...(textLines[0] ?? "")];
  const cut = first.length > ATLAS_INDEX_LINE_LIMIT;
  if (!cut && textLines.length === 1) return atlasNodeLines(brain, node);
  const handle = handleOf(brain.handles, "atlas", node.id) ?? "?";
  const shown = cut ? `${first.slice(0, ATLAS_INDEX_LINE_LIMIT).join("")} …` : first.join("");
  const count = textLines.length;
  return [
    atlasHeader(brain, node),
    `  ${shown}`,
    `  … ${count} ${count === 1 ? "line" : "lines"}, ~${tokens(node.text).toLocaleString("en-US")} tokens in all: read ${handle}`,
    ...atlasTail(brain, node).filter((line) => !line.endsWith(": (gone)")),
  ];
}

export function projectContext(
  brain: CartoBrain,
  fileTexts: PinnedFileText = new Map(),
  /**
   * The name the agent calls the person: the session's resolved name. Absent
   * when a caller renders a head outside a session (a test, a preview), where
   * the launching account is still the honest answer.
   */
  person: string = personName(),
  choices: ProjectionChoices = {},
): Projection {
  const handles = brain.handles;
  const partOf = (kind: Parameters<typeof handleOf>[1], id: string) =>
    handleOf(handles, kind, id) ?? "?";

  // Each record is one unit (§5.1): its lines, under its handle, never the
  // part's title. A unit holds nothing that changes from one collapse to the
  // next unless the record itself changed: no count, no position, no fill.
  const units: ProjectionUnit[] = [];
  const unit = (part: ProjectionPartId, key: string, lines: string[]) => units.push({ part, key, text: lines.join("\n") });

  const atlasMode: AtlasMode = choices.atlasMode ?? "full";
  for (const node of brain.atlas) {
    unit("atlas", node.id, atlasShownWhole(node, atlasMode) ? atlasNodeLines(brain, node) : atlasIndexLines(brain, node));
  }

  for (const entry of brain.ledger) {
    const label = entry.id === NEXT_LEDGER_ID ? "next (set by collapse)" : `${entry.kind} · ${entry.status}`;
    const lines = [`${partOf("ledger", entry.id)} [${label}] ${entry.text} — ${iso(entry.updatedAt)}`];
    if (entry.answer !== null) lines.push(`  → answered: ${entry.answer.text}`);
    unit("ledger", entry.id, lines);
  }

  // Chat is the conversation (§2.3), and the head holds all of it (§5.1): the
  // person's words and the agent's own, in the order they were said, each under
  // its handle. A record the person or the agent deleted is not here, and one
  // marked for archive left the Brain before this was built.
  const held = brain.chat.filter((record) => choices.chat === undefined || choices.chat.has(record.id));
  for (const record of held) {
    const speaker = record.author === "user" ? person : record.author === "system" ? "system" : "you";
    // The person's pin is not in these bytes (§3.2): the head keeps Chat in
    // conversation order, so a pin here would change every later unit. The
    // agent learns of the pin from the state, and from the tool's error.
    unit("chat", record.id, [`${partOf("chat", record.id)} [${speaker}] — ${iso(record.createdAt)}`, lengthLine(record.text), record.text]);
  }

  // Pinned files sit between Chat and pinned ephemera (§5.1), each under the
  // handle the tree gave it: a pin does not rename a file (§5.4). The text is
  // what the file held when the collapse read it, which is why this region
  // changes at a collapse and never in between (§5.5).
  for (const file of brain.files) {
    const text = fileTexts.get(file.path);
    const path = file.path === "" ? "." : file.path;
    // `F12 src/a.ts`: the same handle the tree shows, the path beside it (§5.4).
    // A stale pin has no live handle, so it keeps the bare path.
    const handle = file.stale === true ? undefined : choices.fileHandles?.get(file.path);
    const name = handle === undefined ? path : `${handle} ${path}`;
    const stale = file.stale === true ? " · [stale: the file is gone or has changed since this pin]" : "";
    const lines = [`${name} · pinned by ${file.pinned === "user" ? person : "you"}${stale}`];
    if (text === undefined) lines.push("  (this file could not be read at the collapse)");
    else lines.push(lengthLine(text), text);
    unit("files", file.path, lines);
  }

  // Pinned ephemera come last in the head (§5.1): what the person kept in
  // front of the agent, each item under its own handle. They are not Brain
  // records, so they are not part of the Atlas or the Ledger part; they are the
  // whole content of their own part, and their size is reported as `ephemera`.
  const pinned = brain.ephemera.filter((item) => item.pinned !== undefined);
  for (const item of pinned) unit("ephemera", item.id, [`${partOf("ephemera", item.id)} [${item.kind}] ${item.text}`]);
  const pinnedIds = new Set(pinned.map((item) => item.id));
  const released = (choices.released ?? []).filter(({ item }) => !pinnedIds.has(item.id));
  for (const { handle, item } of released) unit("ephemera", item.id, [`${handle} [${item.kind}] ${item.text}`]);

  const titles: Record<ProjectionPartId, string> = {
    atlas: atlasMode === "index" ? ATLAS_INDEX_TITLE : "Atlas — what you understand about the project",
    ledger: "Ledger — what you are working on",
    chat: `Chat — what you and ${person} have said to each other`,
    files: "Pinned files — read again at this collapse",
    ephemera: `Pinned — what ${person} kept in front of you`,
  };
  const ephemeralItems = [
    ...pinned.flatMap((item) => { const handle = handleOf(handles, "ephemera", item.id); return handle === undefined ? [] : [{ handle, item }]; }),
    ...released,
  ];
  return assembleProjection({ titles, ephemeralItems }, units);
}
