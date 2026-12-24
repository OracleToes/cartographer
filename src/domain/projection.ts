// -> ADR-0004 -- §9: the head holds everything, with no budget and no list of what was left out
import { handleOf } from "./handles.js";
import { personName } from "./person.js";
import { estimateTokens } from "./estimate.js";
import type { AtlasNode, CartoBrain, PinnedEphemeral } from "./records.js";

// -> SPEC.md -- §4: updated in place at every collapse, so it keeps its handle
/** The id of the one Ledger record that `collapse`'s `next` owns. */
export const NEXT_LEDGER_ID = "ledger:collapse-next";

export type ProjectionPartId = "atlas" | "ledger" | "chat" | "files" | "ephemera";

export interface ProjectionPart {
  id: ProjectionPartId;
  label: string;
  text: string;
  tokens: number;
}

// -> ADR-0004 -- §10: what a collapse compares with the previous head and moves
/** One record as the head renders it: an Atlas note, a Ledger or Chat record, a pinned file or item. */
export interface ProjectionUnit {
  part: ProjectionPartId;
  /** The record's storage id, which the model never sees, or a pinned file's path. */
  key: string;
  /** The unit's own lines, without the title line of its part. */
  text: string;
}

export interface Projection {
  /** The head as the model reads it. */
  text: string;
  parts: ProjectionPart[];
  /** The parts' estimated tokens added up; the head limit is checked with it. */
  total: number;
  /** Estimated tokens by kind, for the refusal of a `collapse` above the head limit. */
  sizes: Record<ProjectionPartId, number>;
  // -> ADR-0004 -- §13: a rebuild inside the generation keeps to these
  /** The ids of the Chat records in this head, in its order: a reader pairs them by position. */
  chatIds: string[];
  /** The pinned items by the handle the head shows, so that one can be pinned again after a restart. */
  ephemeralItems?: Array<{ handle: string; item: PinnedEphemeral }>;
  /** In the order the text holds them. */
  units: ProjectionUnit[];
  /** The title line of the first part of each kind; a later part has `continuedTitle`. */
  titles: Record<ProjectionPartId, string>;
}

const LABELS: Record<ProjectionPartId, string> = {
  atlas: "Atlas",
  ledger: "Ledger",
  chat: "Chat",
  files: "Pinned files",
  ephemera: "Pinned",
};

/** The title line of a second or later part of one kind. */
export const continuedTitle = (id: ProjectionPartId): string => `${LABELS[id]} — continued`;

const EMPTY_HEAD =
  "(the Brain is empty: nothing recorded yet. Write what you learn about the project, and the plan you are working to.)";

// -> ADR-0004 -- §10: the same units in the same order give the same bytes
/** The head made of these units, in this order; consecutive units of one kind are one part. */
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
    chatIds: units.filter((unit) => unit.part === "chat").map((unit) => unit.key),
    ...(base.ephemeralItems === undefined ? {} : { ephemeralItems: base.ephemeralItems }),
    units: [...units],
    titles: base.titles,
  };
}

// -> SPEC.md -- §2.1: an index leaves room for work in a small context
/** `full`: each node whole. `index`: its header, first line and size; the rest is read by handle. */
export type AtlasMode = "full" | "index";

/** The title of the Atlas part in index mode; it tells the agent how to get a node's text. */
export const ATLAS_INDEX_TITLE = "Atlas — index of what you understand about the project; read a node by its handle for its text";

/** An index entry cuts the first line of a node's text at this many characters. */
export const ATLAS_INDEX_LINE_LIMIT = 200;

export interface ProjectionChoices {
  /** Absent means `full`. */
  atlasMode?: AtlasMode;
  /** The ids of the Chat records that go in, the others being in the body; absent means all. */
  chat?: ReadonlySet<string>;
  // -> ADR-0004 -- §11: the caller looks them up, because this module does no I/O
  /** The `F` handle of a pinned file by its path; a file with none here is named by its path alone. */
  fileHandles?: ReadonlyMap<string, string>;
  // -> ADR-0004 -- §13: they leave the head at the collapse, which archives them
  /** Items unpinned since this head was frozen, each with the handle it has in it. */
  released?: ReadonlyArray<{ handle: string; item: PinnedEphemeral }>;
}

const tokens = estimateTokens;

const iso = (ms: number): string => new Date(ms).toISOString();

function resolveHandle(brain: CartoBrain, id: string): string {
  const hit = brain.handles.entries.find((entry) => entry.id === id);
  return hit === undefined ? "(gone)" : hit.handle;
}

// -> SPEC.md -- §5.1: the reader takes that many lines and never scans the text
/** The line after a pinned file's or a Chat record's header: how many lines of text come next. */
export function lengthLine(text: string): string {
  const count = text.split("\n").length;
  return `⟂ ${count} ${count === 1 ? "line" : "lines"}`;
}

function makePart(id: ProjectionPartId, label: string, lines: string[]): ProjectionPart {
  const text = lines.join("\n");
  return { id, label, text, tokens: tokens(text) };
}

// -> ADR-0004 -- §11: a pin that quietly vanishes looks like the file did
/** Text by pin path, read by the caller; undefined when the file could not be read. */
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

/** The node with its whole text: what a `full` head holds, and what a read of it returns in either mode. */
export function atlasNodeLines(brain: CartoBrain, node: AtlasNode): string[] {
  return [atlasHeader(brain, node), `  ${node.text}`, ...atlasTail(brain, node)];
}

/** Whether the mode or a pin holds the node whole; false for a short node that its index entry shows whole. */
export function atlasShownWhole(node: AtlasNode, mode: AtlasMode): boolean {
  return mode === "full" || node.pinned !== undefined;
}

// -> SPEC.md -- §5.1: what an entry holds, and why it leaves out what is `(gone)`
/** The node as an index entry; a text of one short line gives the same lines as `atlasNodeLines`. */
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
  // -> ADR-0004 -- §11: outside a session, the launching account is still the honest answer
  person: string = personName(),
  choices: ProjectionChoices = {},
): Projection {
  const handles = brain.handles;
  const partOf = (kind: Parameters<typeof handleOf>[1], id: string) =>
    handleOf(handles, kind, id) ?? "?";

  // -> ADR-0004 -- §10: a unit holds no count, position or fill, so that only its record changes it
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

  const held = brain.chat.filter((record) => choices.chat === undefined || choices.chat.has(record.id));
  for (const record of held) {
    const speaker = record.author === "user" ? person : record.author === "system" ? "system" : "you";
    // -> SPEC.md -- §3.2: the person's pin is not in these bytes, or every later unit would move
    unit("chat", record.id, [`${partOf("chat", record.id)} [${speaker}] — ${iso(record.createdAt)}`, lengthLine(record.text), record.text]);
  }

  for (const file of brain.files) {
    const text = fileTexts.get(file.path);
    const path = file.path === "" ? "." : file.path;
    // -> ADR-0004 -- §11: a stale pin has no live handle, so it keeps the bare path
    const handle = file.stale === true ? undefined : choices.fileHandles?.get(file.path);
    const name = handle === undefined ? path : `${handle} ${path}`;
    const stale = file.stale === true ? " · [stale: the file is gone or has changed since this pin]" : "";
    const lines = [`${name} · pinned by ${file.pinned === "user" ? person : "you"}${stale}`];
    if (text === undefined) lines.push("  (this file could not be read at the collapse)");
    else lines.push(lengthLine(text), text);
    unit("files", file.path, lines);
  }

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
