// -> ADR-0003 -- §1: values only; the transformations are in brain.ts and handles.ts

export type RecordId = string;

// -> ADR-0003 -- §4: the file may not exist yet; the stale mark is what notices
/** What an Atlas node is attached to: a file, by its path as it was given, or any other Brain record, by id. */
export type Attachment =
  | { kind: "file"; path: string }
  | { kind: "record"; id: RecordId };

// -> ADR-0003 -- §2: a mark is not a state; applying it changes the Brain
/** What the next collapse does with an entry; `restore` is only for one in the archive. */
export type MarkAction = "archive" | "delete" | "restore";

// -> ADR-0003 -- §2: the person may withdraw any mark or pin, the agent only its own
/** Who placed a mark or a pin: the person (`user`) or the agent. */
export type Author = "user" | "agent";

/** Who wrote a Chat record; `system` is Carto's own notice, such as that of an automatic collapse. */
export type ChatAuthor = Author | "system";

/** A pending action on one entry; gone once it is applied or withdrawn. */
export interface Mark {
  action: MarkAction;
  author: Author;
}

export interface ChatRecord {
  id: RecordId;
  author: ChatAuthor;
  text: string;
  mark?: Mark;
  // -> SPEC.md -- §3.2: what the person's pin holds back
  /** Only the person places or removes it. Absent when not pinned, never `undefined`. */
  pinned?: "user";
  createdAt: number;
  updatedAt: number;
}

export type LedgerKind = "goal" | "note" | "question" | "instruction" | "progress";
export type LedgerStatus = "open" | "answered" | "closed";

export interface LedgerAnswer {
  text: string;
}

export interface LedgerEntry {
  id: RecordId;
  kind: LedgerKind;
  text: string;
  status: LedgerStatus;
  /** The answer, or the outcome of a closed entry; null until one is given. */
  answer: LedgerAnswer | null;
  mark?: Mark;
  createdAt: number;
  updatedAt: number;
}

// -> SPEC.md -- §2.1: a node may float free, and nothing checks that it connects
export interface AtlasNode {
  id: RecordId;
  title: string;
  text: string;
  /** Ids of other Atlas nodes; one may name a node that is gone. */
  links: RecordId[];
  attachments: Attachment[];
  // -> ADR-0003 -- §4: the live check does not read this mark
  /** Set at a collapse: an attached file is missing, or newer than the node. Absent when not. */
  stale?: boolean;
  mark?: Mark;
  // -> SPEC.md -- §3.2: what the pin does depends on who placed it
  /** Who pinned it. Absent when not pinned, never `undefined`. */
  pinned?: Author;
  createdAt: number;
  updatedAt: number;
}

export type HandleKind = "ledger" | "chat" | "atlas" | "ephemera";

// -> ADR-0003 -- §7: kept through every collapse; `id` is never shown to the agent
export interface RecordHandle {
  kind: HandleKind;
  id: RecordId;
  handle: string;
  timestamp: number;
}

export interface HandleTable {
  counters: Record<string, number>;
  entries: RecordHandle[];
}

// -> ADR-0003 -- §5: kept in front of the agent, and no Brain record
/** One ephemeral item as a pin holds it. A live or a released item has this shape too. */
export interface PinnedEphemeral {
  id: RecordId;
  text: string;
  kind: "toolCall" | "reasoning" | "plainText" | "readResult" | "toolResult" | "personMessage";
  // -> ADR-0003 -- §5: a pinned read is read again at the collapse, a slice as that slice
  /** The call it is or answers; a result has that call's path too, and a `read` its `offset` and `limit`. */
  entity?: { callId: string; tool?: string | undefined; path?: string | undefined; offset?: number | undefined; limit?: number | undefined } | undefined;
  /** The result holds an image. A pin is text only, so such an item is not pinned. */
  containsImage?: boolean;
  createdAt: number;
  /** Who pinned it, or who had, for a released item. Means nothing on an item nobody pinned. */
  pinned: Author;
  // -> ADR-0003 -- §5: the number it landed with goes into the head, and is never given again
  /** Such as `X7`, `R3` or `S2`; absent on a pin from before handles were stable. */
  handle?: string | undefined;
}

// -> ADR-0003 -- §6: the pin on a file, not a record of the file
export interface PinnedFile {
  /** The path as the pin was made, today a full one; readers resolve it against the project root. */
  path: string;
  pinned: Author;
  createdAt: number;
  /** Set at a collapse that could not read the file. A file that only changed does not set it. */
  stale?: boolean;
}

export interface CartoBrain {
  version: 1;
  chat: ChatRecord[];
  ledger: LedgerEntry[];
  atlas: AtlasNode[];
  /** The pinned items only: a collapse carries them into the head and does not sweep them. */
  ephemera: PinnedEphemeral[];
  /** Ids of ephemeral items that the person marked for deletion at the next collapse. */
  ephemeralDeletes?: string[];
  // -> ADR-0003 -- §5: an item from an earlier generation is only here once it is unpinned
  /** Items unpinned since the last collapse, as they stood then; absent when there are none. */
  releasedEphemera?: PinnedEphemeral[];
  /** The pinned files only; every collapse reads them again. */
  files: PinnedFile[];
  handles: HandleTable;
}

export function emptyBrain(): CartoBrain {
  return {
    version: 1,
    chat: [],
    ledger: [],
    atlas: [],
    ephemera: [],
    files: [],
    handles: { counters: {}, entries: [] },
  };
}
