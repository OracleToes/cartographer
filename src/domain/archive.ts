// -> ADR-0003 -- §12: the person's store of swept items, which the agent cannot reach
import type { AtlasNode, Author, ChatRecord, LedgerEntry } from "./records.js";

/** The type an archived record had, and has again when it is restored. */
export type ArchivedKind = "atlas" | "ledger" | "chat";

/** The kind an item had in the live context, and has again when it is restored. */
export type EphemeralKind =
  | "toolCall"
  | "reasoning"
  | "plainText"
  | "readResult"
  | "toolResult"
  | "personMessage";

/** A Brain record as it stood when it was archived, without its mark and its pin. */
export type ArchivedRecord = AtlasNode | LedgerEntry | ChatRecord;

/** What the next collapse does with an archived item, and who decided it. */
export interface ArchiveMark {
  action: "restore" | "delete";
  author: Author;
}

export interface ArchivedItem {
  /** The id in storage; the agent never sees it. */
  id: string;
  /** Which of the two it is: `record` is set for a Brain record, `ephemeral` for an ephemeral item. */
  layer: "record" | "ephemeral";
  record?: { kind: ArchivedKind; value: ArchivedRecord };
  ephemeral?: { kind: EphemeralKind; text: string; data?: unknown; model?: unknown };
  /** For the person to read: the generation a collapse built, or the live one for an item archived in between. */
  sweptAtGeneration: string;
  /** The number of the collapse that swept it in, or of the last one before it was archived. Grace counts from it. */
  sweptAtCollapse: number;
  /** Who pinned it; its grace does not run out then. */
  pinned?: Author;
  /** What the next collapse does with the item; without a mark, only its grace counts. */
  mark?: ArchiveMark;
  // -> ADR-0003 -- §14: the live context is another database, so a restore has two steps
  /** A collapse committed the restore, but the live store has not confirmed that it holds the item. */
  restorePending?: boolean;
  /** When it was archived, by the clock of the collapse or of the act, in milliseconds. */
  sweptAt: number;
}

export interface Archive {
  version: 1;
  items: ArchivedItem[];
}

export function emptyArchive(): Archive {
  return { version: 1, items: [] };
}

// -> ADR-0003 -- §12: the mark is what is being applied, and the key goes with it
export function withoutMark<T extends { mark?: unknown }>(record: T): Omit<T, "mark"> {
  const copy: Record<string, unknown> = { ...record };
  delete copy.mark;
  return copy as Omit<T, "mark">;
}

// -> ADR-0003 -- §12: the person's pin moves to the archived item, the agent's pin ends
/** The record without its mark and pin; `pinned` is there when the person had pinned it. */
export function archivedRecordOf<T extends { mark?: unknown; pinned?: Author }>(record: T): { value: Omit<T, "mark" | "pinned">; pinned?: Author } {
  const copy: Record<string, unknown> = { ...withoutMark(record) };
  delete copy.pinned;
  return { value: copy as Omit<T, "mark" | "pinned">, ...(record.pinned === "user" ? { pinned: record.pinned } : {}) };
}

/** An item before the sweep stamps it with its collapse. */
export type IncomingItem = Omit<ArchivedItem, "sweptAtGeneration" | "sweptAtCollapse" | "sweptAt">;

// -> ADR-0003 -- §12: a move: the old store is deleted after this is committed
export function sweep(
  archive: Archive,
  generation: string,
  collapse: number,
  now: number,
  incoming: readonly IncomingItem[],
): Archive {
  const items = incoming.map((item) => ({ ...item, sweptAtGeneration: generation, sweptAtCollapse: collapse, sweptAt: now }));
  return { ...archive, items: [...archive.items, ...items] };
}

// -> ADR-0003 -- §12: the one place that decides which grace has run out
/** `collapse` is the number of the one now running; what that one swept in stays. */
export function dropExpired(archive: Archive, collapse: number): { archive: Archive; dropped: string[] } {
  const dropped: string[] = [];
  const items = archive.items.filter((item) => {
    if (item.pinned !== undefined) return true;
    // -> ADR-0003 -- §12: the person's words and the agent's stay until the person deletes them
    if (item.layer === "record" && item.record?.kind === "chat") return true;
    // -> ADR-0003 -- §12: grace does not run on an item that somebody decided about
    if (item.mark !== undefined) return true;
    if (item.sweptAtCollapse >= collapse) return true;
    dropped.push(item.id);
    return false;
  });
  return { archive: { ...archive, items }, dropped };
}

// -> ADR-0003 -- §14: after the sweep, and before grace is counted
/** `restored` items have left the archive, so the caller must put each one back. */
export function applyArchiveMarks(archive: Archive): {
  archive: Archive;
  restored: ArchivedItem[];
  deleted: string[];
} {
  const restored: ArchivedItem[] = [];
  const deleted: string[] = [];
  const items: ArchivedItem[] = [];
  for (const item of archive.items) {
    if (item.mark === undefined) {
      items.push(item);
      continue;
    }
    // -> ADR-0003 -- §12: the mark has done its work, and `mark: undefined` would be a mark that lies
    const bare: Record<string, unknown> = { ...item };
    delete bare.mark;
    if (item.mark.action === "restore") {
      restored.push(bare as unknown as ArchivedItem);
      continue;
    }
    deleted.push(item.id);
  }
  return { archive: { ...archive, items }, restored, deleted };
}

// -> ADR-0003 -- §12: an unknown id is no error: another window may have restored it
/** `refused` when the agent tries to withdraw the person's mark; an unknown id changes nothing. */
export function setArchiveMark(
  archive: Archive,
  id: string,
  mark: ArchiveMark | null,
  by: Author,
): { archive: Archive; refused: boolean } {
  const item = archive.items.find((candidate) => candidate.id === id);
  if (item === undefined) return { archive, refused: false };
  if (mark === null && by === "agent" && item.mark?.author === "user") {
    return { archive, refused: true };
  }
  const items = archive.items.map((candidate) => {
    if (candidate.id !== id) return candidate;
    if (mark === null) {
      const copy: Record<string, unknown> = { ...candidate };
      delete copy.mark;
      return copy as unknown as ArchivedItem;
    }
    return { ...candidate, mark };
  });
  return { archive: { ...archive, items }, refused: false };
}

export function setArchivePin(archive: Archive, id: string, pinned: Author | null): Archive {
  return {
    ...archive,
    items: archive.items.map((item) => {
      if (item.id !== id) return item;
      if (pinned === null) {
        const copy: Record<string, unknown> = { ...item };
        delete copy.pinned;
        return copy as unknown as ArchivedItem;
      }
      return { ...item, pinned };
    }),
  };
}

/** Takes the item out of the archive. The caller puts it back; undefined when it is not there. */
export function restore(archive: Archive, id: string): { archive: Archive; item: ArchivedItem | undefined } {
  const item = archive.items.find((candidate) => candidate.id === id);
  if (item === undefined) return { archive, item: undefined };
  return { archive: { ...archive, items: archive.items.filter((candidate) => candidate.id !== id) }, item };
}
