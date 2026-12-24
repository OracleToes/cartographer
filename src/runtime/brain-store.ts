// -> ADR-0003 -- §13: one database for the Brain and the archive, so a move is one transaction
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import type { SqliteExecutor } from "@earendil-works/chord/sqlite";
import type { Message } from "@earendil-works/pi-ai";
import type { EntryId } from "@earendil-works/pi-durable";

import { reconcileHandles } from "../domain/handles.js";
import { createTreeHandles, type ProjectHandles } from "./tree-handles.js";
import { parseEditedRecord, type EditableRecord } from "../domain/record-editor.js";
import { editArchivedEphemeral as updateArchivedEphemeral } from "../domain/archive-editor.js";
import { applyWrite, type BrainWrite } from "../domain/brain.js";
import { emptyBrain, type AtlasNode, type CartoBrain, type ChatRecord, type LedgerEntry, type PinnedEphemeral } from "../domain/records.js";
import {
  applyArchiveMarks,
  dropExpired,
  emptyArchive,
  setArchiveMark,
  setArchivePin,
  sweep,
  archivedRecordOf,
  type ArchivedItem,
  type ArchivedRecord,
  type Archive,
  type IncomingItem,
} from "../domain/archive.js";

export interface BrainStore {
  /** An empty Brain when none was written yet; throws on a damaged one. */
  read(): Promise<CartoBrain>;
  /** Applies one write in one transaction and gives the next Brain. Throws while a context edit is pending. */
  apply(write: BrainWrite, now: number): Promise<CartoBrain>;
  /** Throws and changes nothing when the record is not as it was in `original` any more, or `text` is invalid. */
  editBookRecord(original: EditableRecord, text: string, now: number): Promise<CartoBrain>;
  /** Throws and changes nothing when the pin is not as it was in `original` any more. */
  editPinnedEphemeral(original: PinnedEphemeral, text: string): Promise<CartoBrain>;
  // -> ADR-0003 -- §15: the edit can be recovered until the live store has it
  /** The edit that the live store has not confirmed yet; undefined when there is none. */
  readPendingEdit(): Promise<ContextEditJournal | undefined>;
  beginChatEdit(journal: ContextEditJournal, original: ChatRecord, editedJson: string, now: number, pin?: PinnedEphemeral): Promise<void>;
  beginWorkEdit(journal: ContextEditJournal, pin: PinnedEphemeral | undefined, text: string): Promise<void>;
  finishPendingEdit(operation: string): Promise<void>;
  /** Changes the record only: the archive id, pin, mark and stamps of its item stay. */
  editArchivedRecord(original: ArchivedItem, text: string, now: number): Promise<Archive>;
  /** Changes both the item's text and the messages a restore uses. */
  editArchivedEphemeral(original: ArchivedItem, text: string): Promise<Archive>;
  // -> SPEC.md -- §3.3: the agent never sees the archive
  readArchive(): Promise<Archive>;
  /** Counts for the sidebar; no archived content is loaded or parsed. */
  readArchiveCounts(): Promise<{ total: number; pinned: number }>;
  /** The collapse that is under way or needs recovery, and whether it was committed; else undefined. */
  readCollapseJournal(): Promise<CollapseJournal | undefined>;
  // -> ADR-0003 -- §15: written before any file of the next generation exists
  /** `validate` runs before the journal is written, under the write lock; a throw stops the collapse. */
  beginCollapse(source: string, destination: string, validate?: () => void): Promise<void>;
  // -> ADR-0003 -- §15: under the write lock, so that two recoveries cannot cross
  /** Clears the journal only when `recover` succeeds; without a journal it does nothing. */
  recoverCollapseJournal(recover: (journal: CollapseJournal) => Promise<void>): Promise<void>;
  /** Every Chat record, in the Brain or the archive. Archived Chat must not fill the live transcript. */
  readChat(): Promise<ChatRecord[]>;
  // -> ADR-0003 -- §14: one transaction, so a crash leaves nothing half done
  applyCollapse(change: CollapseChange): Promise<{
    brain: CartoBrain;
    archive: Archive;
    dropped: string[];
    /** Every item a restore mark named, Brain records too; the ephemeral ones still have to be written back. */
    restored: ArchivedItem[];
    /** Ids of the items that a delete mark removed for good. */
    deleted: string[];
  }>;
  /** The person's act on one archived item; an unknown id changes nothing and is not refused. */
  applyArchive(write: ArchiveWrite): Promise<{ archive: Archive; item?: ArchivedItem; refused: boolean }>;
  // -> ADR-0003 -- §14: copied first, and only then removed from the live store
  /** Does nothing when the archive already has an item with this id. */
  archiveEphemeral(item: IncomingItem, generation: string, now: number): Promise<void>;
  // -> ADR-0003 -- §14: not a collapse: no grace is spent and the count does not move
  /** `found` is false, and nothing changes, when the record is not in the Brain. */
  applyRecordAction(change: RecordActionChange): Promise<{ brain: CartoBrain; archive: Archive; found: boolean }>;
  // -> ADR-0009 -- §6: its tables are in this database, on the same connection
  treeHandles(root: string): Promise<ProjectHandles>;
  // -> ADR-0003 -- §13: a best effort, not a guarantee against backups or wear levelling
  compact(): Promise<void>;
  close(): Promise<void>;
}

const TABLE =
  "CREATE TABLE IF NOT EXISTS brain_document (id INTEGER PRIMARY KEY CHECK (id = 1), document TEXT NOT NULL)";
// -> ADR-0003 -- §13: rows, so that one item can be deleted on its own
const ARCHIVE_TABLE =
  "CREATE TABLE IF NOT EXISTS archive_item (id TEXT PRIMARY KEY, swept_at_collapse INTEGER NOT NULL, swept_at_generation TEXT NOT NULL, pinned TEXT, document TEXT NOT NULL)";
/** Counts the collapses. Grace is counted in them, so the number must survive a restart. */
const COUNTER_TABLE = "CREATE TABLE IF NOT EXISTS archive_counter (id INTEGER PRIMARY KEY CHECK (id = 1), collapses INTEGER NOT NULL)";
const COLLAPSE_JOURNAL_TABLE = "CREATE TABLE IF NOT EXISTS collapse_journal (id INTEGER PRIMARY KEY CHECK (id = 1), source TEXT NOT NULL, destination TEXT NOT NULL, owner_pid INTEGER NOT NULL, committed INTEGER NOT NULL CHECK (committed IN (0, 1)))";
const CHAT_EDIT_TABLE = "CREATE TABLE IF NOT EXISTS chat_edit_journal (id INTEGER PRIMARY KEY CHECK (id = 1), document TEXT NOT NULL)";
const ARCHIVE_INSERT =
  "INSERT INTO archive_item (id, swept_at_collapse, swept_at_generation, pinned, document) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET swept_at_collapse = excluded.swept_at_collapse, swept_at_generation = excluded.swept_at_generation, pinned = excluded.pinned, document = excluded.document";
const ARCHIVE_SELECT = "SELECT document FROM archive_item ORDER BY rowid";
const ARCHIVE_DELETE = "DELETE FROM archive_item WHERE id = ?";
const UPSERT =
  "INSERT INTO brain_document (id, document) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET document = excluded.document";
const DOCUMENT = "SELECT document FROM brain_document WHERE id = 1";

/** The write that makes an archived record a Brain record again; undefined for an ephemeral item. */
export function writeBackOf(item: ArchivedItem): BrainWrite | undefined {
  const record = item.record;
  // -> ADR-0003 -- §14: an ephemeral item goes back to the live store, which only the caller has
  if (record === undefined) return undefined;
  switch (record.kind) {
    case "chat":
      return { kind: "chat.record", record: record.value as ChatRecord };
    case "ledger":
      return { kind: "ledger.upsert", entry: record.value as LedgerEntry };
    case "atlas":
      return { kind: "atlas.upsert", node: record.value as AtlasNode };
  }
}

export interface ContextEditJournal {
  operation: string;
  generation: string;
  entryId: EntryId;
  itemId: string;
  /** Absent for a Chat edit; a work edit always says `work`. */
  kind?: "chat" | "work";
  recordId?: string;
  before: string;
  messages: Message[];
  partJson?: string;
}

export interface CollapseJournal {
  source: string;
  destination: string;
  ownerPid: number;
  committed: boolean;
}

export interface CollapseChange {
  /** Applied in this order, before anything is swept. */
  writes: readonly { write: BrainWrite; now: number }[];
  /** The new generation; the sweep is stamped with it. */
  generation: string;
  /** The generation that ends; the two must be those of the journal. */
  source: string;
  // -> ADR-0003 -- §14: a head built from an older state must not be committed
  /** What the new head was built from. The collapse throws when the store holds something else by now. */
  expected: { brain: CartoBrain; archive: Archive };

  /** What leaves the Brain and the old store for the archive. */
  incoming: readonly IncomingItem[];
  now: number;
}

export interface ArchiveApplied {
  restored: ArchivedItem[];
  deleted: string[];
}

// -> ADR-0003 -- §14: a mark waits for the collapse; `restore` and `drop` act now
export type ArchiveWrite =
  | { kind: "pin"; id: string; pinned: "user" | "agent" | null }
  | { kind: "mark"; id: string; action: "restore" | "delete" | null; author: "user" | "agent" }
  | { kind: "restore"; id: string }
  /** The live store holds the restored item now, so the archive lets it go. */
  | { kind: "restore-complete"; id: string }
  | { kind: "drop"; id: string };

// -> SPEC.md -- §4.1: the mark's own action, applied now
export interface RecordActionChange {
  kind: "atlas" | "ledger" | "chat";
  id: string;
  action: "archive" | "delete";
  /** The live generation; an archived record is stamped with it. */
  generation: string;
  now: number;
}

/** Undefined when the record is not in the Brain. */
function recordOf(brain: CartoBrain, kind: "atlas" | "ledger" | "chat", id: string): ArchivedRecord | undefined {
  if (kind === "chat") return brain.chat.find((record) => record.id === id);
  if (kind === "ledger") return brain.ledger.find((entry) => entry.id === id);
  return brain.atlas.find((node) => node.id === id);
}

function editedPinText(original: PinnedEphemeral, text: string): string {
  if (original.kind === "readResult" && original.entity?.path !== undefined) throw new Error("A pinned read result is refreshed from its source file at collapse.");
  if (original.kind !== "toolCall") return text;
  const separator = original.text.indexOf(" ");
  if (separator < 1) throw new Error("The pinned tool call has no identifiable arguments.");
  const args: unknown = JSON.parse(text);
  if (args === null || typeof args !== "object" || Array.isArray(args)) throw new Error("Tool arguments must be a JSON object.");
  return `${original.text.slice(0, separator)} ${JSON.stringify(args)}`;
}

export async function openBrain(databasePath: string): Promise<BrainStore> {
  // -> ADR-0003 -- §13: pi sets WAL and the rest; `secure_delete` is added here
  const database = await openNodeSqliteDatabase(databasePath);
  await database.exec("PRAGMA secure_delete = ON");
  await database.exec(TABLE);
  await database.exec(ARCHIVE_TABLE);
  await database.exec(COUNTER_TABLE);
  await database.exec(COLLAPSE_JOURNAL_TABLE);
  await database.exec(CHAT_EDIT_TABLE);
  await database.exec("INSERT OR IGNORE INTO archive_counter (id, collapses) VALUES (1, 0)");

  const decode = (document: string): CartoBrain => {
    // -> ADR-0003 -- §13: a damaged Brain must never read as an empty one
    const parsed = JSON.parse(document) as CartoBrain;
    if (parsed === null || typeof parsed !== "object" || parsed.version !== 1) {
      throw new Error(`The Brain at ${databasePath} is not a Carto Brain document.`);
    }
    for (const key of ["chat", "ledger", "atlas"] as const) {
      if (!Array.isArray(parsed[key])) {
        throw new Error(`The Brain at ${databasePath} is missing its ${key} records.`);
      }
    }
    // -> ADR-0003 -- §13: an older Brain has no such list, and that is no damage
    if (parsed.ephemera === undefined) parsed.ephemera = [];
    if (!Array.isArray(parsed.ephemera)) {
      throw new Error(`The Brain at ${databasePath} has malformed pinned ephemera.`);
    }
    // -> ADR-0003 -- §13: the same: absent in an older Brain
    if (parsed.releasedEphemera !== undefined && !Array.isArray(parsed.releasedEphemera)) {
      throw new Error(`The Brain at ${databasePath} has malformed released ephemera.`);
    }
    return reconcileHandles(parsed);
  };

  const readFrom = async (source: SqliteExecutor): Promise<CartoBrain> => {
    const row = await source.get<{ document: string }>(DOCUMENT);
    return row === undefined ? emptyBrain() : decode(row.document);
  };

  const readArchiveFrom = async (source: SqliteExecutor): Promise<Archive> => {
    const rows = await source.all<{ document: string }>(ARCHIVE_SELECT);
    if (rows.length === 0) return emptyArchive();
    const items = rows.map((row) => JSON.parse(row.document) as ArchivedItem);
    return { version: 1, items };
  };

  const writeArchiveItem = async (source: SqliteExecutor, item: ArchivedItem): Promise<void> => {
    await source.run(ARCHIVE_INSERT, item.id, item.sweptAtCollapse, item.sweptAtGeneration, item.pinned ?? null, JSON.stringify(item));
  };

  /** Makes the rows match `archive`: writes every item, and deletes the row of one that is not in it. */
  const writeArchiveRows = async (source: SqliteExecutor, archive: Archive): Promise<void> => {
    const existing = await source.all<{ id: string }>("SELECT id FROM archive_item");
    const keep = new Set(archive.items.map((item) => item.id));
    for (const row of existing) {
      if (!keep.has(row.id)) await source.run(ARCHIVE_DELETE, row.id);
    }
    for (const item of archive.items) {
      await source.run(
        ARCHIVE_INSERT,
        item.id,
        item.sweptAtCollapse,
        item.sweptAtGeneration,
        item.pinned ?? null,
        JSON.stringify(item),
      );
    }
  };

  const readJournalFrom = async (source: SqliteExecutor): Promise<CollapseJournal | undefined> => {
    const row = await source.get<{ source: string; destination: string; owner_pid: number; committed: number }>("SELECT source, destination, owner_pid, committed FROM collapse_journal WHERE id = 1");
    return row === undefined ? undefined : { source: row.source, destination: row.destination, ownerPid: row.owner_pid, committed: row.committed === 1 };
  };

  const readChatEditFrom = async (source: SqliteExecutor): Promise<ContextEditJournal | undefined> => {
    const row = await source.get<{ document: string }>("SELECT document FROM chat_edit_journal WHERE id = 1");
    return row === undefined ? undefined : JSON.parse(row.document) as ContextEditJournal;
  };
  const requireNoPendingEdit = async (source: SqliteExecutor): Promise<void> => {
    if (await readChatEditFrom(source) !== undefined) throw new Error("A context edit is awaiting recovery; reopen the session before changing the Brain.");
  };

  return {
    read: () => readFrom(database),
    readPendingEdit: () => readChatEditFrom(database),
    beginChatEdit: (journal, original, editedJson, now, pin) => database.transaction(async (tx) => {
      await requireNoPendingEdit(tx);
      if (await readJournalFrom(tx) !== undefined) throw new Error("A collapse is in progress.");
      const edited = parseEditedRecord({ kind: "chat", value: original }, editedJson, now);
      if (edited.kind !== "chat" || journal.kind === "work" || journal.recordId !== original.id) throw new Error("Invalid Chat edit identity.");
      const current = await readFrom(tx);
      const record = current.chat.find((item) => item.id === original.id);
      if (record === undefined || JSON.stringify(record) !== JSON.stringify(original)) throw new Error("The Chat record changed while the editor was open.");
      const held = current.ephemera.find((item) => item.id === journal.itemId);
      if (JSON.stringify(held ?? null) !== JSON.stringify(pin ?? null)) throw new Error("The item's pin changed while the editor was open.");
      let next = applyWrite(current, { kind: "chat.update", id: original.id, text: edited.value.text, updatedAt: now }, now);
      if (held !== undefined) {
        let text = edited.value.text;
        if (original.author === "agent") {
          const message = journal.messages[0];
          const call = message?.role === "assistant" ? message.content.find((part) => part.type === "toolCall" && part.id === held.entity?.callId && part.name === "chat") : undefined;
          if (call?.type !== "toolCall") throw new Error("The Chat pin does not match the edited call.");
          text = `chat ${JSON.stringify(call.arguments)}`;
        }
        next = { ...next, ephemera: next.ephemera.map((item) => item.id === held.id ? { ...item, text } : item) };
      }
      await tx.run(UPSERT, JSON.stringify(next));
      await tx.run("INSERT INTO chat_edit_journal (id, document) VALUES (1, ?)", JSON.stringify(journal));
    }),
    beginWorkEdit: (journal, original, text) => database.transaction(async (tx) => {
      await requireNoPendingEdit(tx);
      if (await readJournalFrom(tx) !== undefined) throw new Error("A collapse is in progress.");
      if (journal.kind !== "work" || (original !== undefined && journal.itemId !== original.id)) throw new Error("Invalid work edit identity.");
      const current = await readFrom(tx);
      const pin = current.ephemera.find((item) => item.id === journal.itemId);
      if (JSON.stringify(pin ?? null) !== JSON.stringify(original ?? null)) throw new Error("The pin changed while the editor was open.");
      if (original !== undefined) {
        const value = editedPinText(original, text);
        const next = { ...current, ephemera: current.ephemera.map((item) => item.id === original.id ? { ...item, text: value } : item) };
        await tx.run(UPSERT, JSON.stringify(next));
      }
      await tx.run("INSERT INTO chat_edit_journal (id, document) VALUES (1, ?)", JSON.stringify(journal));
    }),
    finishPendingEdit: (operation) => database.transaction(async (tx) => {
      const pending = await readChatEditFrom(tx);
      if (pending === undefined) return;
      if (pending.operation !== operation) throw new Error("A different context edit is awaiting recovery.");
      await tx.run("DELETE FROM chat_edit_journal WHERE id = 1");
    }),
    readCollapseJournal: () => readJournalFrom(database),
    beginCollapse: (source, destination, validate) => database.transaction(async (tx) => {
      await requireNoPendingEdit(tx);
      if (await readJournalFrom(tx) !== undefined) throw new Error("A collapse is already in progress or awaiting recovery.");
      validate?.();
      await tx.run("INSERT INTO collapse_journal (id, source, destination, owner_pid, committed) VALUES (1, ?, ?, ?, 0)", source, destination, process.pid);
    }),
    recoverCollapseJournal: (recover) => database.transaction(async (tx) => {
      const journal = await readJournalFrom(tx);
      if (journal === undefined) return;
      // -> ADR-0003 -- §15: two recoveries must not delete files after either has replaced the journal
      await recover(journal);
      await tx.run("DELETE FROM collapse_journal WHERE id = 1");
    }),

    apply: (writeToApply, now) =>
      database.transaction(async (tx) => {
        await requireNoPendingEdit(tx);
        const current = await readFrom(tx);
        const next = applyWrite(current, writeToApply, now);
        await tx.run(UPSERT, JSON.stringify(next));
        return next;
      }),

    editBookRecord: (original, text, now) => database.transaction(async (tx) => {
      await requireNoPendingEdit(tx);
      const edited = parseEditedRecord(original, text, now);
      const current = await readFrom(tx);
      const record = recordOf(current, original.kind, original.value.id);
      if (record === undefined || JSON.stringify(record) !== JSON.stringify(original.value)) {
        throw new Error("The record changed or disappeared while the editor was open; no changes were applied.");
      }
      const write: BrainWrite = edited.kind === "atlas"
        ? { kind: "atlas.upsert", node: edited.value }
        : edited.kind === "ledger"
          ? { kind: "ledger.upsert", entry: edited.value }
          : { kind: "chat.update", id: edited.value.id, text: edited.value.text, updatedAt: now };
      const next = applyWrite(current, write, now);
      await tx.run(UPSERT, JSON.stringify(next));
      return next;
    }),

    editPinnedEphemeral: (original, text) => database.transaction(async (tx) => {
      await requireNoPendingEdit(tx);
      const value = editedPinText(original, text);
      const current = await readFrom(tx);
      const pin = current.ephemera.find((item) => item.id === original.id);
      if (pin === undefined || JSON.stringify(pin) !== JSON.stringify(original)) throw new Error("The pin changed or disappeared while the editor was open; no changes were applied.");
      const next = { ...current, ephemera: current.ephemera.map((item) => item.id === original.id ? { ...item, text: value } : item) };
      await tx.run(UPSERT, JSON.stringify(next));
      return next;
    }),

    editArchivedRecord: (original, text, now) => database.transaction(async (tx) => {
      if (original.record === undefined || original.restorePending) throw new Error("That archive item cannot be edited as a record.");
      const editable = original.record as EditableRecord;
      const edited = parseEditedRecord(editable, text, now);
      const current = await readArchiveFrom(tx);
      const found = current.items.find((item) => item.id === original.id);
      if (found === undefined || JSON.stringify(found) !== JSON.stringify(original)) {
        throw new Error("The archived item changed or disappeared while the editor was open; no changes were applied.");
      }
      const item: ArchivedItem = { ...found, record: { kind: edited.kind, value: edited.value } };
      await writeArchiveItem(tx, item);
      return { ...current, items: current.items.map((candidate) => candidate.id === item.id ? item : candidate) };
    }),

    editArchivedEphemeral: (original, text) => database.transaction(async (tx) => {
      const changed = updateArchivedEphemeral(original, text);
      const current = await readArchiveFrom(tx);
      const found = current.items.find((item) => item.id === original.id);
      if (found === undefined || JSON.stringify(found) !== JSON.stringify(original)) {
        throw new Error("The archived item changed or disappeared while the editor was open; no changes were applied.");
      }
      await writeArchiveItem(tx, changed);
      return { ...current, items: current.items.map((item) => item.id === changed.id ? changed : item) };
    }),

    readArchive: () => readArchiveFrom(database),
    readArchiveCounts: async () => {
      const row = await database.get<{ total: number; pinned: number }>(
        "SELECT COUNT(*) AS total, COUNT(pinned) AS pinned FROM archive_item",
      );
      return { total: row?.total ?? 0, pinned: row?.pinned ?? 0 };
    },

    readChat: async () => {
      // -> ADR-0003 -- §12: an archived record keeps its id, so it is shown once
      const brainRecords = (await readFrom(database)).chat;
      const archived = (await readArchiveFrom(database)).items
        .filter((item) => item.layer === "record" && item.record?.kind === "chat")
        .map((item) => item.record?.value as ChatRecord | undefined)
        .filter((record): record is ChatRecord => record !== undefined);
      const seen = new Set(brainRecords.map((record) => record.id));
      return [...brainRecords, ...archived.filter((record) => !seen.has(record.id))].sort(
        (left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id),
      );
    },

    applyCollapse: (change) =>
      database.transaction(async (tx) => {
        const journal = await readJournalFrom(tx);
        if (journal === undefined || journal.committed || journal.source !== change.source || journal.destination !== change.generation) {
          throw new Error("Collapse has no matching uncommitted journal.");
        }
        let brain = await readFrom(tx);
        const archive = await readArchiveFrom(tx);
        if (JSON.stringify(brain) !== JSON.stringify(change.expected.brain) || JSON.stringify(archive) !== JSON.stringify(change.expected.archive)) {
          throw new Error("Brain or archive changed during collapse; refusing to commit a stale snapshot.");
        }
        for (const step of change.writes) brain = applyWrite(brain, step.write, step.now);
        const counter = await tx.get<{ collapses: number }>("SELECT collapses FROM archive_counter WHERE id = 1");
        const collapse = (counter?.collapses ?? 0) + 1;
        await tx.run("UPDATE archive_counter SET collapses = ? WHERE id = 1", collapse);
        // -> ADR-0003 -- §14: sweep, marks, then grace: an item marked now is not also dropped now
        const swept = sweep(archive, change.generation, collapse, change.now, change.incoming);
        const applied = applyArchiveMarks(swept);
        for (const item of applied.restored) {
          // -> ADR-0003 -- §14: the same transaction, so the record is never in neither place
          const back = writeBackOf(item);
          if (back !== undefined) brain = applyWrite(brain, back, change.now);
        }
        // -> ADR-0003 -- §14: the archive keeps the item until the live store confirms it
        const pending = swept.items
          .filter((item) => item.layer === "ephemeral" && item.mark?.action === "restore")
          .map((item) => ({ ...item, restorePending: true }));
        const { archive: nextArchive, dropped } = dropExpired(
          { ...applied.archive, items: [...applied.archive.items, ...pending] }, collapse,
        );
        await tx.run(UPSERT, JSON.stringify(brain));
        await writeArchiveRows(tx, nextArchive);
        // -> ADR-0003 -- §15: so recovery can prove that the old store was archived
        await tx.run("UPDATE collapse_journal SET committed = 1 WHERE id = 1");
        return { brain, archive: nextArchive, dropped, restored: applied.restored, deleted: applied.deleted };
      }),

    applyArchive: (write) =>
      database.transaction(async (tx) => {
        await requireNoPendingEdit(tx);
        const current = await readArchiveFrom(tx);
        const now = Date.now();
        if (write.kind === "pin") {
          const next = setArchivePin(current, write.id, write.pinned);
          const changed = next.items.find((item) => item.id === write.id);
          if (changed !== undefined) await writeArchiveItem(tx, changed);
          return { archive: next, refused: false };
        }
        if (write.kind === "mark") {
          const marked = setArchiveMark(current, write.id, write.action === null ? null : { action: write.action, author: write.author }, write.author);
          if (marked.refused) return { archive: current, refused: true };
          const archive = write.action === "restore" ? marked.archive : {
            ...marked.archive,
            items: marked.archive.items.map((item) => {
              if (item.id !== write.id || item.restorePending !== true) return item;
              const { restorePending: _pending, ...rest } = item;
              return rest;
            }),
          };
          const changed = archive.items.find((item) => item.id === write.id);
          if (changed !== undefined) await writeArchiveItem(tx, changed);
          return { archive, refused: false };
        }
        const item = current.items.find((candidate) => candidate.id === write.id);
        if (item === undefined) return { archive: current, refused: false };
        if (write.kind === "restore" && item.layer === "ephemeral") {
          // -> ADR-0003 -- §14: the caller places it in the live store first, then says `restore-complete`
          return { archive: current, item, refused: false };
        }
        if (write.kind === "restore-complete" && item.layer !== "ephemeral") {
          return { archive: current, refused: true };
        }
        const archive = { ...current, items: current.items.filter((candidate) => candidate.id !== item.id) };
        if (write.kind === "restore") {
          const back = writeBackOf(item);
          if (back === undefined) return { archive: current, item, refused: true };
          const brain = applyWrite(await readFrom(tx), back, now);
          await tx.run(UPSERT, JSON.stringify(brain));
        }
        await tx.run(ARCHIVE_DELETE, item.id);
        return { archive, item, refused: false };
      }),

    archiveEphemeral: (item, generation, now) =>
      database.transaction(async (tx) => {
        if (item.layer !== "ephemeral" || item.ephemeral === undefined) throw new Error("Not an ephemeral item");
        const current = await readArchiveFrom(tx);
        // -> ADR-0003 -- §14: a retry must not start its grace again or overwrite a pin
        if (current.items.some((candidate) => candidate.id === item.id)) return;
        const counter = await tx.get<{ collapses: number }>("SELECT collapses FROM archive_counter WHERE id = 1");
        const added = sweep(emptyArchive(), generation, counter?.collapses ?? 0, now, [item]).items[0];
        if (added !== undefined) await writeArchiveItem(tx, added);
      }),

    applyRecordAction: (change) =>
      database.transaction(async (tx) => {
        await requireNoPendingEdit(tx);
        const current = await readFrom(tx);
        const record = recordOf(current, change.kind, change.id);
        if (record === undefined) return { brain: current, archive: await readArchiveFrom(tx), found: false };
        // -> ADR-0003 -- §14: the mark is spent by being applied
        let next = applyWrite(current, { kind: "mark.clear", target: change.kind, id: change.id }, change.now);
        next = applyWrite(next, { kind: "delete", target: change.kind, id: change.id }, change.now);
        let archive = await readArchiveFrom(tx);
        if (change.action === "archive") {
          // -> ADR-0003 -- §12: stamped with the last collapse, so its grace ends at the next one
          const counter = await tx.get<{ collapses: number }>("SELECT collapses FROM archive_counter WHERE id = 1");
          // -> SPEC.md -- §3.2: the person's pin goes into the archive with the record
          const archived = archivedRecordOf(record as { mark?: unknown; pinned?: "user" | "agent" });
          const item: ArchivedItem = {
            id: `record:${change.kind}:${change.id}`,
            layer: "record",
            record: { kind: change.kind, value: archived.value as ArchivedRecord },
            ...(archived.pinned === undefined ? {} : { pinned: archived.pinned }),
            sweptAtGeneration: change.generation,
            sweptAtCollapse: counter?.collapses ?? 0,
            sweptAt: change.now,
          };
          archive = { ...archive, items: [...archive.items.filter((candidate) => candidate.id !== item.id), item] };
        }
        await tx.run(UPSERT, JSON.stringify(next));
        await writeArchiveRows(tx, archive);
        return { brain: next, archive, found: true };
      }),

    treeHandles: (root) => createTreeHandles(database, root),

    async compact() {
      await database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      await database.exec("VACUUM");
    },

    close: () => database.close(),
  };
}
