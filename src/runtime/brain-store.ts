/**
 * The Brain store (§2, §3.3, §4.2).
 *
 * One database per project, under `.brain/`: the Brain document and the
 * archive's rows, so a move between them is one transaction. One document per
 * project, current state only — the Brain has no audit trail of old values. Reads return a fresh value; `apply` runs inside a
 * single transaction and cannot leave a half-written Brain behind. Deletion
 * is a single step.
 *
 * Storage is pi's SQLite machinery: chord's `openNodeSqliteDatabase`
 * (`@earendil-works/chord/sqlite/node`), the same facade pi-durable's own
 * adapters sit on — node:sqlite over a file, WAL, synchronous=NORMAL, a
 * busy timeout, atomic transactions with rollback, a prepared-statement
 * cache, and a WAL checkpoint(TRUNCATE) at close. `secure_delete` is asked
 * for here because the Brain asks for it and pi does not (§4.2). A WAL
 * checkpoint with truncation and `VACUUM` on demand are the Brain's
 * best-effort local cleanup, not a guarantee against wear levelling or
 * backups.
 *
 * pi's document layer was considered and not used. pi-durable singleton
 * documents keep every revision, and its `retireDoc` is a tombstone:
 * history accumulates by construction, while the Brain keeps none and its
 * deletion is single-step. chord's `store` (tables stamped with commit
 * seqs, an outbox, row history) is Durable's commit substrate — the same
 * story one layer down. What stays hand-rolled is the Brain's own: one row,
 * overwritten in place, no audit trail.
 *
 * `history: "latest"` is honoured by construction: one row, one document,
 * overwritten in place.
 */
import { createHash } from "node:crypto";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { delegateReturnChat, parseReturnedDelegation, returnedDelegationDigest, type DelegationRecord, type DelegationTransfer } from "./delegation-record.js";
import { parseInputCheckpoint, validateInputTransfer, validateUnansweredSubmissions, type InputCheckpoint, type UnansweredSubmission } from "./delegate-inputs.js";
import { delegateSweepDigest, validateDelegateSourceSeal } from "./delegate-source-seal.js";
import { archiveRowsDigest, childInputArchiveDigest, childInputArchiveIds, requireChildInputArchive } from "./delegate-input-archive.js";
import { projectionBytesDigest, snapshotBytes } from "./projection-files.js";
import type { SqliteDatabase, SqliteExecutor } from "@earendil-works/chord/sqlite";
import type { Message } from "@earendil-works/pi-ai";
import type { Projection } from "../domain/projection.js";
import { ROOT_CONVERSATION_ID, type EntryId } from "@earendil-works/pi-durable";

import { reconcileHandles } from "../domain/handles.js";
import { parseEditedRecord, type EditableRecord } from "../domain/record-editor.js";
import { editArchivedEphemeral as updateArchivedEphemeral } from "../domain/archive-editor.js";
import { applyWrite, type BrainWrite } from "../domain/brain.js";
import { emptyBrain, type AtlasNode, type CartoBrain, type ChatRecord, type LedgerEntry, type PinnedEphemeral } from "../domain/records.js";
import {
  applyArchiveMarks,
  dropExpired,
  emptyArchive,
  restore,
  setArchiveMark,
  setArchivePin,
  sweep,
  withoutMark,
  type ArchivedItem,
  type ArchivedRecord,
  type Archive,
  type IncomingItem,
} from "../domain/archive.js";

export interface BrainStore {
  /** The current Brain, handles reconciled. Never undefined. */
  read(): Promise<CartoBrain>;
  /** Apply one write inside one transaction; returns the next Brain. */
  apply(write: BrainWrite, now: number): Promise<CartoBrain>;
  /** Validate and replace a Brain record only if it has not changed while being edited. */
  editBookRecord(original: EditableRecord, text: string, now: number): Promise<CartoBrain>;
  /** Replace a pin's text only if the original pin is still current. */
  editPinnedEphemeral(original: PinnedEphemeral, text: string): Promise<CartoBrain>;
  /** A cross-store edit is recoverable until its Pi write is acknowledged. */
  readPendingEdit(): Promise<ContextEditJournal | undefined>;
  beginChatEdit(journal: ContextEditJournal, original: ChatRecord, editedJson: string, now: number, pin?: PinnedEphemeral): Promise<void>;
  beginWorkEdit(journal: ContextEditJournal, pin: PinnedEphemeral | undefined, text: string): Promise<void>;
  finishPendingEdit(operation: string): Promise<void>;
  /** Edit an archived record without changing its archive identity or marks. */
  editArchivedRecord(original: ArchivedItem, text: string, now: number): Promise<Archive>;
  /** Edit the stored content and restore payload of an archived ephemeral item. */
  editArchivedEphemeral(original: ArchivedItem, text: string): Promise<Archive>;
  /** The archive as it stands. The agent never sees it (§3.3). */
  readArchive(): Promise<Archive>;
  /** Sidebar counts without loading or parsing archived content. */
  readArchiveCounts(): Promise<{ total: number; pinned: number }>;
  /** Durable cross-store collapse intent and commit status, if cleanup is pending. */
  readCollapseJournal(): Promise<CollapseJournal | undefined>;
  /** Creator's digest of the most recently committed collapse destination head, if available. */
  readCollapseHead(): Promise<{ generation: string; digest: string } | undefined>;
  /** Reserve a transition before creating the next generation's files. */
  beginCollapse(source: string, destination: string, validate?: () => void): Promise<void>;
  /** Serialize filesystem recovery with other journal writers, clearing only after success. */
  recoverCollapseJournal(recover: (journal: CollapseJournal, transfer: DelegationTransfer | undefined) => Promise<void>): Promise<void>;
  /** Inspect generation files against pending evidence while excluding Brain writers. */
  reconcileGenerationFiles<T>(reconcile: (evidence: readonly DelegateSubmissionEvidence[], childReceipts: readonly DelegateChildArchiveReceipt[]) => T): Promise<T>;
  /** Returned handoff retained across a committed collapse until placement. */
  readDelegationTransfer(): Promise<DelegationTransfer | undefined>;
  acknowledgeDelegationTransfer(expected: DelegationTransfer): Promise<void>;
  /** Pending terminal Pi records, retained separately from temporary transfers. */
  readDelegateSubmissionEvidence(): Promise<DelegateSubmissionEvidence[]>;
  /** Child archive dispositions retained after a transfer is placed. */
  readDelegateChildArchiveReceipts(): Promise<DelegateChildArchiveReceipt[]>;
  /** Check a destination checkpoint against its disposition and current archive. */
  verifyDelegateChildArchive(destination: string, checkpoint: InputCheckpoint): Promise<DelegateChildArchiveReceipt>;
  /** Hold the Brain write lock while placing a marker in the separate Pi store. Do not call Brain from the callback. */
  withVerifiedDelegateChildArchive<T>(destination: string, checkpoint: InputCheckpoint, place: (receipt: DelegateChildArchiveReceipt) => Promise<T>, options?: { requireNoPendingRestores: boolean }): Promise<T>;
  /** Retain checked Pi answer evidence under the Brain lock; the callback must not call Brain. */
  recordDelegateChildAnswer(destination: string, checkpoint: InputCheckpoint, submissionId: number, check: (receipt: DelegateChildArchiveReceipt) => Promise<void>): Promise<boolean>;
  /** Hold the Brain lock over a Pi transition after requiring recorded answer evidence. */
  withVerifiedDelegateChildAnswer<T>(destination: string, checkpoint: InputCheckpoint, submissionId: number, use: (receipt: DelegateChildArchiveReceipt) => Promise<T>): Promise<T>;
  /** Retain a checked Pi recovery copy under the disposition; callback must not call Brain. */
  recordDelegateChildRecovery(destination: string, checkpoint: InputCheckpoint, submissionId: number, capture: (receipt: DelegateChildArchiveReceipt) => Promise<DelegateChildRecovery>): Promise<boolean>;
  /** Read the protected recovery copy, including person content; not model context. */
  readDelegateChildRecovery(destination: string): Promise<DelegateChildRecovery | undefined>;
  /** Hold the Brain lock while using a checked recovery copy; callback must not call Brain. */
  withDelegateChildRecovery<T>(destination: string, handoffId: string, submissionId: number, use: (receipt: DelegateChildArchiveReceipt, recovery: DelegateChildRecovery) => Promise<T>): Promise<T>;
  /** Check archive, answer and recovery together under the Brain lock; callback must not call Brain. */
  withVerifiedDelegateChildRecovery<T>(destination: string, checkpoint: InputCheckpoint, submissionId: number, use: (receipt: DelegateChildArchiveReceipt, recovery: DelegateChildRecovery) => Promise<T>): Promise<T>;
  /**
   * Every Chat record that still exists anywhere, in the Brain or the archive.
   * This is a storage query, not the agent's context: archived Chat must not be
   * used to populate the live transcript.
   */
  readChat(): Promise<ChatRecord[]>;
  /**
   * One collapse's worth of Brain and archive change, in one transaction: the
   * writes apply to the Brain, what `sweep` says moves into the archive, and
   * what the archive drops is gone. Nothing half-done survives a crash at a
   * collapse (§2).
   */
  applyCollapse(change: CollapseChange): Promise<{
    brain: CartoBrain;
    archive: Archive;
    dropped: string[];
    /** Ephemera a mark returned to the live context; the caller writes them back (§3.3). */
    restored: ArchivedItem[];
    /** Archive items a mark deleted for good. */
    deleted: string[];
  }>;
  /** Replace the archive wholesale, for the person's pin and restore operations. */
  applyArchive(write: ArchiveWrite): Promise<{ archive: Archive; item?: ArchivedItem; refused: boolean }>;
  /** Copy an ephemeral into the archive before removing it from the live store. */
  archiveEphemeral(item: IncomingItem, generation: string, now: number): Promise<void>;
  /**
   * Apply one Brain record's archive or delete mark now (§4.1), in one
   * transaction: an archived record leaves the Brain and enters the archive
   * here, a deleted one leaves the Brain and goes nowhere. The collapse counter
   * does not move and no grace is spent, because this is not a collapse.
   */
  applyRecordAction(change: RecordActionChange): Promise<{ brain: CartoBrain; archive: Archive; found: boolean }>;
  /** Secure-delete the old pages: WAL checkpoint and VACUUM. */
  compact(): Promise<void>;
  close(): Promise<void>;
}

const TABLE =
  "CREATE TABLE IF NOT EXISTS brain_document (id INTEGER PRIMARY KEY CHECK (id = 1), document TEXT NOT NULL)";
/**
 * The archive is rows, not one document: an item has to be deletable on its
 * own when its grace runs (§3.3), and a single blob would make every drop a
 * rewrite of everything. `swept_at_generation` is what grace is counted from.
 */
const ARCHIVE_TABLE =
  "CREATE TABLE IF NOT EXISTS archive_item (id TEXT PRIMARY KEY, swept_at_collapse INTEGER NOT NULL, swept_at_generation TEXT NOT NULL, pinned TEXT, document TEXT NOT NULL)";
/** The collapse counters, so grace can be counted and the archive survives a restart. */
const COUNTER_TABLE = "CREATE TABLE IF NOT EXISTS archive_counter (id INTEGER PRIMARY KEY CHECK (id = 1), collapses INTEGER NOT NULL)";
const COLLAPSE_JOURNAL_TABLE = "CREATE TABLE IF NOT EXISTS collapse_journal (id INTEGER PRIMARY KEY CHECK (id = 1), source TEXT NOT NULL, destination TEXT NOT NULL, owner_pid INTEGER NOT NULL, committed INTEGER NOT NULL CHECK (committed IN (0, 1)))";
const COLLAPSE_HEAD_TABLE = "CREATE TABLE IF NOT EXISTS collapse_head (id INTEGER PRIMARY KEY CHECK (id = 1), generation TEXT NOT NULL, digest TEXT NOT NULL)";
const CHAT_EDIT_TABLE = "CREATE TABLE IF NOT EXISTS chat_edit_journal (id INTEGER PRIMARY KEY CHECK (id = 1), document TEXT NOT NULL)";
const DELEGATION_TRANSFER_TABLE = "CREATE TABLE IF NOT EXISTS delegation_transfer (id INTEGER PRIMARY KEY CHECK (id = 1), document TEXT NOT NULL)";
/** Pending operational evidence, not Brain context or archive grace. */
const DELEGATE_SUBMISSION_EVIDENCE_TABLE = "CREATE TABLE IF NOT EXISTS delegate_submission_evidence (source TEXT PRIMARY KEY, document TEXT NOT NULL)";
/** Pending dispositions are payload-free; a separate nullable column holds private recovery data. */
const DELEGATE_CHILD_ARCHIVE_RECEIPT_TABLE = "CREATE TABLE IF NOT EXISTS delegate_child_archive_receipt (source TEXT PRIMARY KEY, destination TEXT NOT NULL UNIQUE, document TEXT NOT NULL, recovery TEXT)";
const ARCHIVE_INSERT =
  "INSERT INTO archive_item (id, swept_at_collapse, swept_at_generation, pinned, document) VALUES (?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET swept_at_collapse = excluded.swept_at_collapse, swept_at_generation = excluded.swept_at_generation, pinned = excluded.pinned, document = excluded.document";
const ARCHIVE_SELECT = "SELECT document FROM archive_item ORDER BY rowid";
const ARCHIVE_DELETE = "DELETE FROM archive_item WHERE id = ?";
const UPSERT =
  "INSERT INTO brain_document (id, document) VALUES (1, ?) ON CONFLICT(id) DO UPDATE SET document = excluded.document";
const DOCUMENT = "SELECT document FROM brain_document WHERE id = 1";

/** The Brain write that puts an archived record back as the type it was. */
export function writeBackOf(item: ArchivedItem): BrainWrite | undefined {
  const record = item.record;
  // An ephemeral item goes back to the live context, which is not the Brain:
  // it is a write to the session's own store, and the caller has the session
  // (§3.3). There is nothing for the Brain to do with it, and it is not pinned,
  // because restoring does not also pin.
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
  /** Absent for pinned work; old Chat journals have no explicit kind. */
  kind?: "chat" | "work";
  recordId?: string;
  before: string;
  messages: Message[];
  partJson?: string;
}

/** Exact source records kept until an explicit future resolution can handle them. */
export interface DelegateSubmissionEvidence {
  source: string;
  handoffId: string;
  sourceSweepDigest: string;
  submissions: UnansweredSubmission[];
}

/** Content hashes retained until a future cross-store checkpoint resolution. */
export type DelegateChildArchiveReceipt = {
  source: string;
  destination: string;
  handoffId: string;
  sourceSweepDigest: string;
  checkpointDigest: string;
  childArchiveDigest: string;
  /** Older dispositions lack row identities and protect their entire sweep. */
  archiveIds?: string[];
  /** Brain-side answer evidence; it is not a permit to release this disposition. */
  answerSubmissionId?: number;
  /** Older dispositions did not bind the returned handoff and cannot authorize a marker. */
  handoffDigest?: string;
  /** Digest of the separate Brain recovery copy, not part of the Pi marker. */
  recoveryDigest?: string;
};

/** Sensitive recovery data, never sent to main and never exposed by receipt inspection. */
export type DelegateChildRecovery = {
  checkpoint: InputCheckpoint;
  handoff: DelegationRecord;
  replay: { handoffId: string | null; digest: string | null; submissions: number[] };
};

export interface CollapseJournal {
  source: string;
  destination: string;
  ownerPid: number;
  committed: boolean;
}

/** Everything one collapse changes, applied as one transaction. */
export interface CollapseChange {
  /** Brain writes to apply, in order, before anything is swept. */
  writes: readonly { write: BrainWrite; now: number }[];
  /** The new generation used to stamp the sweep. */
  generation: string;
  /** Its source generation; the pair must match the reserved journal. */
  source: string;
  /** Source handoff to retain in the sweep transaction, if present. */
  delegationTransfer?: DelegationTransfer;
  /** Destination bytes as rendered by the snapshot creator, committed with the sweep. */
  destinationHeadDigest?: string;
  /** Captured return projection, required when binding a source sweep digest. */
  delegateProjection?: Projection;
  /** State used to build the snapshot; reject concurrent edits rather than commit a stale head. */
  expected: { brain: CartoBrain; archive: Archive };

  /** Items leaving the Brain and the generation's store, on their way in. */
  incoming: readonly IncomingItem[];
  now: number;
}

/** What a collapse did to the archive, beyond taking items in. */
export interface ArchiveApplied {
  /** Items a mark returned to where they came from, in the order they were marked. */
  restored: ArchivedItem[];
  /** Items a mark deleted for good. */
  deleted: string[];
}

/**
 * One archive operation (§3.3, §4.1). Nothing here is reachable from a tool.
 *
 * Marking is the default and the collapse applies it. `restore` and `drop` are
 * the same actions applied now, which §4.1 allows for either party: they go
 * through the mark first so there is one rule, and then the store applies it
 * immediately instead of waiting.
 */
export type ArchiveWrite =
  | { kind: "pin"; id: string; pinned: "user" | "agent" | null }
  | { kind: "mark"; id: string; action: "restore" | "delete" | null; author: "user" | "agent" }
  | { kind: "restore"; id: string }
  /** A restored ephemeral was placed from this exact archive snapshot. */
  | { kind: "restore-complete"; id: string; expected: ArchivedItem }
  | { kind: "drop"; id: string };

/**
 * One Brain record's mark, applied now rather than at the next collapse
 * (§4.1). The action is the mark's own: `archive` moves the record into the
 * archive, `delete` removes it for good.
 */
export interface RecordActionChange {
  kind: "atlas" | "ledger" | "chat";
  id: string;
  action: "archive" | "delete";
  /** The generation whose head is rebuilt from the change; the archive stamps it on an archived record. */
  generation: string;
  now: number;
}

/** One Brain record by kind and id, or undefined when it is not in the Brain. */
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

/** Read validated pending evidence using the same decoder as the live Brain. */
async function readEvidenceFrom(source: SqliteExecutor, generation?: string): Promise<DelegateSubmissionEvidence[]> {
  const rows = generation === undefined
    ? await source.all<{ source: string; document: string }>("SELECT source, document FROM delegate_submission_evidence ORDER BY rowid")
    : await source.all<{ source: string; document: string }>("SELECT source, document FROM delegate_submission_evidence WHERE source = ?", generation);
  return rows.map((row) => {
    const value: unknown = JSON.parse(row.document);
    if (value === null || typeof value !== "object" || Array.isArray(value) ||
        Object.keys(value).length !== 4 || !Object.hasOwn(value, "submissions")) {
      throw new Error("Invalid delegate submission evidence; recovery data was preserved.");
    }
    const item = value as DelegateSubmissionEvidence;
    if (item.source !== row.source || !/^gen-[\w-]+$/.test(item.source) || typeof item.handoffId !== "string" || item.handoffId.length === 0 ||
        typeof item.sourceSweepDigest !== "string" || !/^[0-9a-f]{64}$/.test(item.sourceSweepDigest)) {
      throw new Error("Invalid delegate submission evidence; recovery data was preserved.");
    }
    validateUnansweredSubmissions(item.submissions);
    if (item.submissions.length === 0) throw new Error("Invalid empty delegate submission evidence; recovery data was preserved.");
    return item;
  });
}

const checkpointDigest = (checkpoint: InputCheckpoint): string => createHash("sha256").update(JSON.stringify(checkpoint)).digest("hex");

/** Pi markers bind the immutable disposition, not its later Brain-side status. */
function childReceiptForPi(receipt: DelegateChildArchiveReceipt): DelegateChildArchiveReceipt {
  const { answerSubmissionId: _answer, recoveryDigest: _recovery, ...base } = receipt;
  return base;
}

/** Validate every disposition, including its indexed generation identities. */
async function readChildReceiptsFrom(source: SqliteExecutor): Promise<DelegateChildArchiveReceipt[]> {
  const rows = await source.all<{ source: string; destination: string; document: string }>("SELECT source, destination, document FROM delegate_child_archive_receipt ORDER BY rowid");
  return rows.map((row) => {
    const value: unknown = JSON.parse(row.document);
    if (value === null || typeof value !== "object" || Array.isArray(value) ||
        Object.keys(value).length < 6 || Object.keys(value).length > 10 ||
        Object.keys(value).some((key) => !["source", "destination", "handoffId", "sourceSweepDigest", "checkpointDigest", "childArchiveDigest", "handoffDigest", "archiveIds", "answerSubmissionId", "recoveryDigest"].includes(key))) {
      throw new Error("Invalid child archive disposition; recovery data was preserved.");
    }
    const receipt = value as DelegateChildArchiveReceipt;
    if (receipt.source !== row.source || receipt.destination !== row.destination || receipt.source === receipt.destination ||
        !/^gen-[\w-]+$/.test(receipt.source) || !/^gen-[\w-]+$/.test(receipt.destination) ||
        typeof receipt.handoffId !== "string" || receipt.handoffId.length === 0 ||
        (receipt.handoffDigest !== undefined && (typeof receipt.handoffDigest !== "string" || !/^[0-9a-f]{64}$/.test(receipt.handoffDigest))) ||
        (receipt.answerSubmissionId !== undefined && (!Number.isSafeInteger(receipt.answerSubmissionId) || receipt.answerSubmissionId < 1)) ||
        (receipt.recoveryDigest !== undefined && (receipt.answerSubmissionId === undefined || typeof receipt.recoveryDigest !== "string" || !/^[0-9a-f]{64}$/.test(receipt.recoveryDigest))) ||
        (receipt.archiveIds !== undefined && (!Array.isArray(receipt.archiveIds) || receipt.archiveIds.length === 0 ||
          receipt.archiveIds.some((id, index) => typeof id !== "string" || id.length === 0 || (index > 0 && receipt.archiveIds![index - 1]! >= id)))) ||
        ![receipt.sourceSweepDigest, receipt.checkpointDigest, receipt.childArchiveDigest].every((digest) => typeof digest === "string" && /^[0-9a-f]{64}$/.test(digest))) {
      throw new Error("Invalid child archive disposition; recovery data was preserved.");
    }
    return receipt;
  });
}

/** Check the private recovery copy against the immutable, payload-free disposition. */
function parseChildRecovery(content: string, receipt: DelegateChildArchiveReceipt): DelegateChildRecovery {
  const error = () => new Error("Delegate child recovery copy conflicts; all data was preserved.");
  if (receipt.recoveryDigest !== createHash("sha256").update(content).digest("hex")) throw error();
  const value: unknown = JSON.parse(content);
  if (value === null || typeof value !== "object" || Array.isArray(value) || Object.keys(value).length !== 3 ||
      !Object.hasOwn(value, "checkpoint") || !Object.hasOwn(value, "handoff") || !Object.hasOwn(value, "replay")) throw error();
  const copy = value as DelegateChildRecovery;
  const checkpoint = parseInputCheckpoint(JSON.stringify(copy.checkpoint), receipt.handoffId);
  const handoff = parseReturnedDelegation(JSON.stringify(copy.handoff));
  const active = handoff.active;
  const replay = copy.replay;
  if (active?.phase !== "returned" || active.input.id !== receipt.handoffId ||
      returnedDelegationDigest(JSON.stringify(handoff)) !== receipt.handoffDigest || checkpointDigest(checkpoint) !== receipt.checkpointDigest ||
      !checkpoint.inputs.some((input) => input.conversationId !== ROOT_CONVERSATION_ID) ||
      checkpoint.inputs.some((input) => input.conversationId !== ROOT_CONVERSATION_ID && input.conversationId !== active.conversationId) ||
      replay === null || typeof replay !== "object" || Array.isArray(replay) || Object.keys(replay).length !== 3 ||
      replay.handoffId !== receipt.handoffId || replay.digest !== receipt.checkpointDigest || !Array.isArray(replay.submissions) ||
      replay.submissions.length !== checkpoint.inputs.filter((input) => input.conversationId === ROOT_CONVERSATION_ID).length ||
      replay.submissions.some((submission) => !Number.isSafeInteger(submission) || submission < 1) ||
      new Set(replay.submissions).size !== replay.submissions.length) throw error();
  return copy;
}

async function readChildRecoveryFrom(source: SqliteExecutor, receipt: DelegateChildArchiveReceipt): Promise<DelegateChildRecovery | undefined> {
  const row = await source.get<{ recovery: string | null }>("SELECT recovery FROM delegate_child_archive_receipt WHERE source = ? AND destination = ?", receipt.source, receipt.destination);
  if (row === undefined || (row.recovery === null) !== (receipt.recoveryDigest === undefined)) {
    throw new Error("Delegate child recovery copy conflicts; all data was preserved.");
  }
  return row.recovery === null ? undefined : parseChildRecovery(row.recovery, receipt);
}

/** Inspect an existing Brain without migrations, recovery, or opening a session. */
export async function inspectDelegateSubmissionEvidence(databasePath: string): Promise<DelegateSubmissionEvidence[]> {
  const database = await openNodeSqliteDatabase(databasePath, { mode: "read-only" });
  try {
    return await database.transaction(async (tx) => readEvidenceFrom(tx));
  } finally {
    await database.close();
  }
}

/** Inspect child dispositions without creating a table in an older Brain. */
export async function inspectDelegateChildArchiveReceipts(databasePath: string): Promise<DelegateChildArchiveReceipt[]> {
  const database = await openNodeSqliteDatabase(databasePath, { mode: "read-only" });
  try {
    return await database.transaction(async (tx) => {
      const table = await tx.get<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'delegate_child_archive_receipt'");
      return table === undefined ? [] : readChildReceiptsFrom(tx);
    });
  } finally { await database.close(); }
}

export async function openBrain(databasePath: string): Promise<BrainStore> {
  // pi defaults to WAL + synchronous=NORMAL + a 5,000 ms busy timeout and
  // checkpoints the WAL at close; the Brain keeps that and adds secure_delete.
  const database = await openNodeSqliteDatabase(databasePath);
  await database.exec("PRAGMA secure_delete = ON");
  await database.exec(TABLE);
  await database.exec(ARCHIVE_TABLE);
  await database.exec(COUNTER_TABLE);
  await database.exec(COLLAPSE_JOURNAL_TABLE);
  await database.exec(COLLAPSE_HEAD_TABLE);
  await database.exec(CHAT_EDIT_TABLE);
  await database.exec(DELEGATION_TRANSFER_TABLE);
  await database.exec(DELEGATE_SUBMISSION_EVIDENCE_TABLE);
  await database.exec(DELEGATE_CHILD_ARCHIVE_RECEIPT_TABLE);
  // An in-memory Brain was just created above. Upgrade persistent legacy
  // Brains while serializing competing cooperating openers.
  if (databasePath !== ":memory:") {
    const columns = await database.all<{ name: string }>("PRAGMA table_info(delegate_child_archive_receipt)");
    if (!columns.some((column) => column.name === "recovery")) await database.transaction(async (tx) => {
      const current = await tx.all<{ name: string }>("PRAGMA table_info(delegate_child_archive_receipt)");
      if (!current.some((column) => column.name === "recovery")) await tx.exec("ALTER TABLE delegate_child_archive_receipt ADD COLUMN recovery TEXT");
    });
  }
  await database.exec("INSERT OR IGNORE INTO archive_counter (id, collapses) VALUES (1, 0)");

  const decode = (document: string): CartoBrain => {
    // A corrupt Brain throws. It must never silently read as an empty Brain —
    // that would overwrite the person's memory with nothing.
    const parsed = JSON.parse(document) as CartoBrain;
    if (parsed === null || typeof parsed !== "object" || parsed.version !== 1) {
      throw new Error(`The Brain at ${databasePath} is not a Carto Brain document.`);
    }
    for (const key of ["chat", "ledger", "atlas"] as const) {
      if (!Array.isArray(parsed[key])) {
        throw new Error(`The Brain at ${databasePath} is missing its ${key} records.`);
      }
    }
    // A Brain written before pinned ephemera existed has none; absence is the
    // earlier shape of the same document, not corruption, so it reads as empty.
    if (parsed.ephemera === undefined) parsed.ephemera = [];
    if (!Array.isArray(parsed.ephemera)) {
      throw new Error(`The Brain at ${databasePath} has malformed pinned ephemera.`);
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

  /** Write the archive's rows to match a value: insert or update what is there, delete what is not. */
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

  const readTransferFrom = async (source: SqliteExecutor): Promise<DelegationTransfer | undefined> => {
    const row = await source.get<{ document: string }>("SELECT document FROM delegation_transfer WHERE id = 1");
    if (row === undefined) return undefined;
    const value = JSON.parse(row.document) as DelegationTransfer;
    if (value === null || typeof value !== "object" || typeof value.source !== "string" || typeof value.destination !== "string" ||
        !Number.isSafeInteger(value.documentId) || value.documentId < 1 || !Number.isSafeInteger(value.revision) || value.revision < 1 || typeof value.content !== "string") {
      throw new Error("Invalid delegation transfer; recovery data was preserved.");
    }
    const active = parseReturnedDelegation(value.content).active;
    if (value.returnChat !== undefined) {
      if (active === null || value.returnChat === null || typeof value.returnChat !== "object" ||
          JSON.stringify(delegateReturnChat(value.content, active.input.id, value.source, value.returnChat.createdAt)) !== JSON.stringify(value.returnChat)) {
        throw new Error("Invalid delegation return Chat; recovery data was preserved.");
      }
    }
    if (value.sourceSeal !== undefined) validateDelegateSourceSeal(value.sourceSeal, value.source);
    if (value.sourceHeadDigest !== undefined && (value.sourceSeal === undefined || typeof value.sourceHeadDigest !== "string" || !/^[0-9a-f]{64}$/.test(value.sourceHeadDigest))) {
      throw new Error("Invalid delegate source head digest; recovery data was preserved.");
    }
    if ((value.sourceSweepDigest === undefined) !== (value.sweepDestinationDigest === undefined) ||
        (value.sourceSweepDigest !== undefined && (value.sourceSeal === undefined || value.sourceHeadDigest === undefined ||
        value.inputCheckpoint === undefined || value.sourceSubmissions === undefined || typeof value.sourceSweepDigest !== "string" || !/^[0-9a-f]{64}$/.test(value.sourceSweepDigest) ||
        typeof value.sweepDestinationDigest !== "string" || !/^[0-9a-f]{64}$/.test(value.sweepDestinationDigest))) ||
        (value.sourceSweepDigest === undefined && value.sourceSubmissions !== undefined)) {
      throw new Error("Invalid delegate sweep binding; recovery data was preserved.");
    }
    if (value.sourceSweepDigest !== undefined && active?.phase === "returned" && active.result.kind !== "person-ended" && value.returnChat === undefined) {
      throw new Error("Bound delegate return Chat is missing; recovery data was preserved.");
    }
    if (value.sourceSubmissions !== undefined) validateUnansweredSubmissions(value.sourceSubmissions);
    if (value.childArchiveDigest !== undefined && (value.sourceSweepDigest === undefined || value.inputCheckpoint === undefined ||
        typeof value.childArchiveDigest !== "string" || !/^[0-9a-f]{64}$/.test(value.childArchiveDigest))) {
      throw new Error("Invalid child input archive receipt; recovery data was preserved.");
    }
    if (value.inputCheckpoint !== undefined) {
      if (active === null || value.inputCheckpoint === null || value.inputCheckpoint.documentId === value.documentId || value.inputCheckpoint.barrier?.documentId === value.documentId) {
        throw new Error("Invalid delegate input transfer; recovery data was preserved.");
      }
      validateInputTransfer(value.inputCheckpoint, active.input.id);
    }
    return value;
  };

  const evidenceOf = (transfer: DelegationTransfer): DelegateSubmissionEvidence | undefined => {
    if (transfer.sourceSubmissions === undefined || transfer.sourceSubmissions.length === 0) return undefined;
    validateUnansweredSubmissions(transfer.sourceSubmissions);
    const active = parseReturnedDelegation(transfer.content).active;
    if (!/^gen-[\w-]+$/.test(transfer.source) || active === null ||
        typeof transfer.sourceSweepDigest !== "string" || !/^[0-9a-f]{64}$/.test(transfer.sourceSweepDigest)) {
      throw new Error("Invalid delegate submission evidence; recovery data was preserved.");
    }
    return { source: transfer.source, handoffId: active.input.id, sourceSweepDigest: transfer.sourceSweepDigest, submissions: transfer.sourceSubmissions };
  };

  const requireEvidence = async (source: SqliteExecutor, transfer: DelegationTransfer): Promise<void> => {
    const expected = evidenceOf(transfer);
    if (expected === undefined) return;
    const actual = await readEvidenceFrom(source, transfer.source);
    if (actual.length !== 1 || JSON.stringify(actual[0]) !== JSON.stringify(expected)) {
      throw new Error("Delegate submission evidence is missing or changed; recovery data was preserved.");
    }
  };

  const requireChildArchive = async (source: SqliteExecutor, transfer: DelegationTransfer): Promise<void> => {
    if (transfer.inputCheckpoint === undefined) return;
    const active = parseReturnedDelegation(transfer.content).active;
    if (active === null) throw new Error("Invalid delegation transfer; recovery data was preserved.");
    const checkpoint = validateInputTransfer(transfer.inputCheckpoint, active.input.id);
    const hasChild = checkpoint.inputs.some((input) => input.conversationId !== ROOT_CONVERSATION_ID);
    if (hasChild && transfer.childArchiveDigest === undefined) {
      throw new Error("Child input archive receipt is missing; recovery data was preserved.");
    }
    const digest = childInputArchiveDigest(checkpoint, transfer.source, (await readArchiveFrom(source)).items);
    if (digest !== transfer.childArchiveDigest) throw new Error("Child input archive changed; recovery data was preserved.");
  };

  const verifiedChildArchive = async (source: SqliteExecutor, destination: string, checkpoint: InputCheckpoint): Promise<DelegateChildArchiveReceipt> => {
    const checked = parseInputCheckpoint(JSON.stringify(checkpoint), checkpoint.handoffId ?? "");
    const matches = (await readChildReceiptsFrom(source)).filter((item) => item.destination === destination);
    const receipt = matches[0];
    if (matches.length !== 1 || receipt === undefined || checked.handoffId !== receipt.handoffId ||
        checkpointDigest(checked) !== receipt.checkpointDigest ||
        !checked.inputs.some((input) => input.conversationId !== ROOT_CONVERSATION_ID)) {
      throw new Error("Child archive disposition conflicts with the checkpoint; recovery data was preserved.");
    }
    if ((receipt.archiveIds !== undefined && JSON.stringify(receipt.archiveIds) !== JSON.stringify(childInputArchiveIds(checked, receipt.source))) ||
        childInputArchiveDigest(checked, receipt.source, (await readArchiveFrom(source)).items) !== receipt.childArchiveDigest) {
      throw new Error("Child input archive changed; recovery data was preserved.");
    }
    return receipt;
  };

  // Pending transfers and legacy dispositions protect their whole sweep. New
  // dispositions also retain row identities; validate their selected contents
  // against the existing digest before using those identities to narrow a guard.
  // This excludes cooperating writers only, not older or external writers.
  const protectedChildSweeps = async (source: SqliteExecutor): Promise<Set<string>> => {
    const protectedGenerations = new Set((await readChildReceiptsFrom(source)).map((item) => item.destination));
    const transfer = await readTransferFrom(source);
    if (transfer?.inputCheckpoint !== undefined) {
      const active = parseReturnedDelegation(transfer.content).active;
      if (active === null) throw new Error("Invalid delegation transfer; recovery data was preserved.");
      const checkpoint = validateInputTransfer(transfer.inputCheckpoint, active.input.id);
      if (checkpoint.inputs.some((input) => input.conversationId !== ROOT_CONVERSATION_ID)) protectedGenerations.add(transfer.destination);
    }
    return protectedGenerations;
  };
  const requireUnprotectedArchiveItem = async (source: SqliteExecutor, item: ArchivedItem, adding = false): Promise<void> => {
    const receipts = await readChildReceiptsFrom(source);
    const archive = await readArchiveFrom(source);
    for (const receipt of receipts) {
      if (receipt.archiveIds === undefined) {
        // Without identities, a new row might replace missing evidence even if
        // its supplied sweep stamp names an unrelated generation.
        if (adding || receipt.destination === item.sweptAtGeneration) throw new Error("A child archive disposition protects this sweep; archive content was preserved.");
      } else {
        if (archiveRowsDigest(receipt.archiveIds, archive.items) !== receipt.childArchiveDigest) {
          throw new Error("Child input archive changed; recovery data was preserved.");
        }
        if (receipt.archiveIds.includes(item.id)) throw new Error("A child archive disposition protects this sweep; archive content was preserved.");
      }
    }
    const transfer = await readTransferFrom(source);
    if (transfer?.inputCheckpoint !== undefined) {
      const active = parseReturnedDelegation(transfer.content).active;
      if (active === null) throw new Error("Invalid delegation transfer; recovery data was preserved.");
      const checkpoint = validateInputTransfer(transfer.inputCheckpoint, active.input.id);
      const ids = childInputArchiveIds(checkpoint, transfer.source);
      if (ids.length !== 0 && (transfer.destination === item.sweptAtGeneration || ids.includes(item.id))) {
        throw new Error("A child archive disposition protects this sweep; archive content was preserved.");
      }
    }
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
    readCollapseHead: async () => {
      const row = await database.get<{ generation: string; digest: string }>("SELECT generation, digest FROM collapse_head WHERE id = 1");
      if (row !== undefined && (!/^gen-[\w-]+$/.test(row.generation) || !/^[0-9a-f]{64}$/.test(row.digest))) {
        throw new Error("Invalid collapse head receipt; recovery data was preserved.");
      }
      return row === undefined ? undefined : { generation: row.generation, digest: row.digest };
    },
    beginCollapse: (source, destination, validate) => database.transaction(async (tx) => {
      await requireNoPendingEdit(tx);
      if (await readJournalFrom(tx) !== undefined) throw new Error("A collapse is already in progress or awaiting recovery.");
      if (await readTransferFrom(tx) !== undefined) throw new Error("A delegation transfer is awaiting placement; reopen the session before collapsing.");
      // Neither end may reuse a generation with unresolved evidence: a source
      // can be removed at commit, and an uncommitted destination on recovery.
      if ((await readEvidenceFrom(tx, source)).length !== 0 || (await readEvidenceFrom(tx, destination)).length !== 0) {
        throw new Error("Delegate submission evidence already exists for a collapse generation; all recovery data was preserved.");
      }
      if ((await readChildReceiptsFrom(tx)).some((item) => [source, destination].includes(item.source) || [source, destination].includes(item.destination))) {
        throw new Error("A child archive disposition protects a collapse generation; all recovery data was preserved.");
      }
      // Even an unrelated collapse can apply archive marks or expire the rows
      // needed to verify a disposition. Do not reserve one until resolution.
      if ((await protectedChildSweeps(tx)).size !== 0) throw new Error("A child archive disposition protects the archive from collapse; all recovery data was preserved.");
      validate?.();
      await tx.run("INSERT INTO collapse_journal (id, source, destination, owner_pid, committed) VALUES (1, ?, ?, ?, 0)", source, destination, process.pid);
    }),
    recoverCollapseJournal: (recover) => database.transaction(async (tx) => {
      const journal = await readJournalFrom(tx);
      if (journal === undefined) return;
      // Hold SQLite's write lock while reconciling files: two recoveries must
      // not delete files after either has cleared and replaced the journal.
      const transfer = await readTransferFrom(tx);
      if (journal.committed && transfer !== undefined) {
        await requireEvidence(tx, transfer);
        await requireChildArchive(tx, transfer);
      }
      // Older or externally altered journals can name a protected generation
      // even without a transfer. Do not invoke a cleanup callback for it.
      const discard = journal.committed ? journal.source : journal.destination;
      if ((await readEvidenceFrom(tx, discard)).length !== 0) {
        throw new Error("Delegate submission evidence requires generation preservation; all recovery data was preserved.");
      }
      if ((await readChildReceiptsFrom(tx)).some((item) => item.source === discard || item.destination === discard)) {
        throw new Error("A child archive disposition requires generation preservation; all recovery data was preserved.");
      }
      if (journal.committed && transfer?.sourceSweepDigest !== undefined) {
        const head = await tx.get<{ generation: string; digest: string }>("SELECT generation, digest FROM collapse_head WHERE id = 1");
        if (transfer.source !== journal.source || transfer.destination !== journal.destination ||
            head?.generation !== journal.destination || head.digest !== transfer.sweepDestinationDigest) {
          throw new Error("Committed delegate sweep and destination receipt conflict; recovery data was preserved.");
        }
      }
      if (journal.committed && transfer?.returnChat !== undefined) {
        const matches = (await readFrom(tx)).chat.filter((record) => record.id === transfer.returnChat!.id);
        if (matches.length !== 1 || JSON.stringify(matches[0]) !== JSON.stringify(transfer.returnChat)) {
          throw new Error("Committed delegate return Chat changed; recovery data was preserved.");
        }
      }
      await recover(journal, transfer);
      await tx.run("DELETE FROM collapse_journal WHERE id = 1");
    }),
    reconcileGenerationFiles: (reconcile) => database.transaction(async (tx) => {
      // The prior recovery can be followed by another process reserving a
      // journal. Do not reconcile files against an already stale Brain view.
      if (await readJournalFrom(tx) !== undefined) throw new Error("A collapse is in progress or awaiting recovery; generation files were preserved.");
      return reconcile(await readEvidenceFrom(tx), await readChildReceiptsFrom(tx));
    }),
    readDelegationTransfer: () => readTransferFrom(database),
    acknowledgeDelegationTransfer: (expected) => database.transaction(async (tx) => {
      const current = await readTransferFrom(tx);
      if (current === undefined) return;
      if (JSON.stringify(current) !== JSON.stringify(expected)) throw new Error("Delegation transfer changed; it was preserved.");
      if (await readJournalFrom(tx) !== undefined) throw new Error("Collapse recovery must finish before acknowledging a delegation transfer.");
      await requireEvidence(tx, current);
      await requireChildArchive(tx, current);
      if (current.childArchiveDigest !== undefined && current.inputCheckpoint !== undefined && current.sourceSweepDigest !== undefined) {
        const active = parseReturnedDelegation(current.content).active;
        if (active === null) throw new Error("Invalid delegation transfer; recovery data was preserved.");
        const checkpoint = validateInputTransfer(current.inputCheckpoint, active.input.id);
        if (!/^gen-[\w-]+$/.test(current.source) || !/^gen-[\w-]+$/.test(current.destination) || current.source === current.destination) {
          throw new Error("Invalid child archive disposition generations; the transfer was preserved.");
        }
        const receipt: DelegateChildArchiveReceipt = {
          source: current.source, destination: current.destination, handoffId: active.input.id,
          sourceSweepDigest: current.sourceSweepDigest, checkpointDigest: checkpointDigest(checkpoint), childArchiveDigest: current.childArchiveDigest,
          archiveIds: childInputArchiveIds(checkpoint, current.source), handoffDigest: returnedDelegationDigest(current.content),
        };
        if ((await readChildReceiptsFrom(tx)).some((item) => item.source === receipt.source || item.destination === receipt.destination ||
            item.source === receipt.destination || item.destination === receipt.source)) {
          throw new Error("A child archive disposition already protects a generation; the transfer was preserved.");
        }
        await tx.run("INSERT INTO delegate_child_archive_receipt (source, destination, document) VALUES (?, ?, ?)", receipt.source, receipt.destination, JSON.stringify(receipt));
      }
      await tx.run("DELETE FROM delegation_transfer WHERE id = 1");
    }),
    readDelegateSubmissionEvidence: () => readEvidenceFrom(database),
    readDelegateChildArchiveReceipts: () => readChildReceiptsFrom(database),
    verifyDelegateChildArchive: (destination, checkpoint) => database.transaction((tx) => verifiedChildArchive(tx, destination, checkpoint)),
    withVerifiedDelegateChildArchive: (destination, checkpoint, place, options) => database.transaction(async (tx) => {
      if (await readJournalFrom(tx) !== undefined || await readTransferFrom(tx) !== undefined) {
        throw new Error("Collapse or delegation transfer is still pending; the child archive disposition was preserved.");
      }
      const receipt = await verifiedChildArchive(tx, destination, checkpoint);
      if (receipt.handoffDigest === undefined) throw new Error("Child archive disposition lacks a handoff binding; recovery data was preserved.");
      if (options?.requireNoPendingRestores && (await readArchiveFrom(tx)).items.some((item) => item.restorePending === true)) {
        throw new Error("Pending archive restores must be placed before delegate input staging; recovery data was preserved.");
      }
      // Chord takes BEGIN IMMEDIATE for this transaction. Pi is a separate
      // database: its commit can survive a later Brain transaction failure, so
      // the callback must be idempotent and no Brain method may be called in it.
      return place(childReceiptForPi(receipt));
    }),
    withVerifiedDelegateChildAnswer: (destination, checkpoint, submissionId, use) => database.transaction(async (tx) => {
      if (!Number.isSafeInteger(submissionId) || submissionId < 1) throw new Error("Invalid delegate answer submission; recovery data was preserved.");
      if (await readJournalFrom(tx) !== undefined || await readTransferFrom(tx) !== undefined) {
        throw new Error("Collapse or delegation transfer is still pending; the child archive disposition was preserved.");
      }
      const receipt = await verifiedChildArchive(tx, destination, checkpoint);
      if (receipt.handoffDigest === undefined || receipt.answerSubmissionId !== submissionId) {
        throw new Error("Brain delegate answer evidence is missing or conflicts; all data was preserved.");
      }
      if ((await readArchiveFrom(tx)).items.some((item) => item.restorePending === true)) {
        throw new Error("Pending archive restores must be placed before delegate answer acknowledgement; recovery data was preserved.");
      }
      // The callback may commit Pi but must never call Brain. A Pi commit may
      // survive a later Brain failure; callers must retain retry evidence.
      return use(childReceiptForPi(receipt));
    }),
    readDelegateChildRecovery: (destination) => database.transaction(async (tx) => {
      const receipt = (await readChildReceiptsFrom(tx)).find((item) => item.destination === destination);
      return receipt === undefined ? undefined : readChildRecoveryFrom(tx, receipt);
    }),
    withDelegateChildRecovery: (destination, handoffId, submissionId, use) => database.transaction(async (tx) => {
      if (!/^gen-[\w-]+$/.test(destination) || !handoffId || !Number.isSafeInteger(submissionId) || submissionId < 1) {
        throw new Error("Invalid delegate child recovery identity; all data was preserved.");
      }
      const receipt = (await readChildReceiptsFrom(tx)).find((item) => item.destination === destination);
      if (receipt === undefined || receipt.handoffId !== handoffId || receipt.answerSubmissionId !== submissionId) {
        throw new Error("Delegate child recovery disposition conflicts; all data was preserved.");
      }
      const copy = await readChildRecoveryFrom(tx, receipt);
      if (copy === undefined) throw new Error("Delegate child recovery copy is missing; all data was preserved.");
      // Recovery deliberately does not require archive availability, an empty
      // restore queue or an unchanged context. Pi is a separate database and
      // its commit can survive a Brain failure; callbacks must not call Brain.
      return use(childReceiptForPi(receipt), copy);
    }),
    withVerifiedDelegateChildRecovery: (destination, checkpoint, submissionId, use) => database.transaction(async (tx) => {
      if (!Number.isSafeInteger(submissionId) || submissionId < 1) throw new Error("Invalid delegate answer submission; recovery data was preserved.");
      if (await readJournalFrom(tx) !== undefined || await readTransferFrom(tx) !== undefined) {
        throw new Error("Collapse or delegation transfer is still pending; the child archive disposition was preserved.");
      }
      const receipt = await verifiedChildArchive(tx, destination, checkpoint);
      if (receipt.handoffDigest === undefined || receipt.answerSubmissionId !== submissionId) {
        throw new Error("Brain delegate answer evidence is missing or conflicts; all data was preserved.");
      }
      if ((await readArchiveFrom(tx)).items.some((item) => item.restorePending === true)) {
        throw new Error("Pending archive restores must be placed before delegate recovery verification; all data was preserved.");
      }
      const copy = await readChildRecoveryFrom(tx, receipt);
      if (copy === undefined) throw new Error("Delegate child recovery copy is missing; all data was preserved.");
      // Pi and Brain commit separately. The callback must not call Brain and
      // any future mutation must tolerate a Pi commit followed by Brain failure.
      return use(childReceiptForPi(receipt), copy);
    }),
    recordDelegateChildRecovery: (destination, checkpoint, submissionId, capture) => database.transaction(async (tx) => {
      if (!Number.isSafeInteger(submissionId) || submissionId < 1) throw new Error("Invalid delegate answer submission; recovery data was preserved.");
      if (await readJournalFrom(tx) !== undefined || await readTransferFrom(tx) !== undefined) {
        throw new Error("Collapse or delegation transfer is still pending; the child archive disposition was preserved.");
      }
      const receipt = await verifiedChildArchive(tx, destination, checkpoint);
      if (receipt.handoffDigest === undefined || receipt.answerSubmissionId !== submissionId) {
        throw new Error("Brain delegate answer evidence is missing or conflicts; all data was preserved.");
      }
      if ((await readArchiveFrom(tx)).items.some((item) => item.restorePending === true)) {
        throw new Error("Pending archive restores must be placed before retaining delegate recovery data.");
      }
      // Pi and Brain have independent commits. Capture must not call Brain;
      // the callback checks Pi again even when a copy already exists.
      const content = JSON.stringify(await capture(childReceiptForPi(receipt)));
      const digest = createHash("sha256").update(content).digest("hex");
      parseChildRecovery(content, { ...receipt, recoveryDigest: digest });
      const row = await tx.get<{ recovery: string | null }>("SELECT recovery FROM delegate_child_archive_receipt WHERE source = ? AND destination = ?", receipt.source, destination);
      if (row === undefined || (row.recovery === null) !== (receipt.recoveryDigest === undefined)) {
        throw new Error("Delegate child recovery copy conflicts; all data was preserved.");
      }
      if (row.recovery !== null) {
        parseChildRecovery(row.recovery, receipt);
        if (row.recovery !== content) throw new Error("Delegate child recovery copy conflicts; all data was preserved.");
        return false;
      }
      await tx.run("UPDATE delegate_child_archive_receipt SET document = ?, recovery = ? WHERE source = ? AND destination = ?",
        JSON.stringify({ ...receipt, recoveryDigest: digest }), content, receipt.source, destination);
      return true;
    }),
    recordDelegateChildAnswer: (destination, checkpoint, submissionId, check) => database.transaction(async (tx) => {
      if (!Number.isSafeInteger(submissionId) || submissionId < 1) throw new Error("Invalid delegate answer submission; recovery data was preserved.");
      if (await readJournalFrom(tx) !== undefined || await readTransferFrom(tx) !== undefined) {
        throw new Error("Collapse or delegation transfer is still pending; the child archive disposition was preserved.");
      }
      const receipt = await verifiedChildArchive(tx, destination, checkpoint);
      if (receipt.handoffDigest === undefined) throw new Error("Child archive disposition lacks a handoff binding; recovery data was preserved.");
      if (receipt.answerSubmissionId !== undefined && receipt.answerSubmissionId !== submissionId) {
        throw new Error("Brain delegate answer evidence conflicts; all data was preserved.");
      }
      if ((await readArchiveFrom(tx)).items.some((item) => item.restorePending === true)) {
        throw new Error("Pending archive restores must be placed before recording delegate answer evidence; recovery data was preserved.");
      }
      // Pi is a separate database. The check may read Pi but must not call
      // Brain; recheck it even on retry. Neither this status nor the callback
      // releases the disposition, checkpoint, archive rows or generations.
      await check(childReceiptForPi(receipt));
      if (receipt.answerSubmissionId !== undefined) return false;
      await tx.run("UPDATE delegate_child_archive_receipt SET document = ? WHERE source = ?", JSON.stringify({ ...receipt, answerSubmissionId: submissionId }), receipt.source);
      return true;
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
      await requireUnprotectedArchiveItem(tx, found);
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
      await requireUnprotectedArchiveItem(tx, found);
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
      // Both places a Chat record can be: the Brain, and the archive —
      // archived records keep their id, so a swept record is the same record,
      // and the transcript shows it once either way.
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
        if ((await readEvidenceFrom(tx, change.source)).length !== 0 || (await readEvidenceFrom(tx, change.generation)).length !== 0) {
          throw new Error("Delegate submission evidence already exists for a collapse generation; the sweep was not committed.");
        }
        if ((await readChildReceiptsFrom(tx)).some((item) => [change.source, change.generation].includes(item.source) ||
            [change.source, change.generation].includes(item.destination))) {
          throw new Error("A child archive disposition protects a collapse generation; the sweep was not committed.");
        }
        if ((await protectedChildSweeps(tx)).size !== 0) throw new Error("A child archive disposition protects the archive from collapse; the sweep was not committed.");
        let brain = await readFrom(tx);
        const archive = await readArchiveFrom(tx);
        if (JSON.stringify(brain) !== JSON.stringify(change.expected.brain) || JSON.stringify(archive) !== JSON.stringify(change.expected.archive)) {
          throw new Error("Brain or archive changed during collapse; refusing to commit a stale snapshot.");
        }
        const binding = change.delegationTransfer;
        // This receipt is computed by Brain from the validated sweep, never
        // accepted from a caller as evidence of its own archive contents.
        if (binding?.childArchiveDigest !== undefined) throw new Error("Child input archive receipt must be computed by Brain.");
        if (binding?.sourceSweepDigest !== undefined) {
          if (binding.sourceSeal === undefined || binding.sourceHeadDigest === undefined || binding.inputCheckpoint === undefined || binding.sourceSubmissions === undefined ||
              change.delegateProjection === undefined || change.destinationHeadDigest === undefined ||
              binding.sweepDestinationDigest !== change.destinationHeadDigest || !/^[0-9a-f]{64}$/.test(binding.sourceSweepDigest)) {
            throw new Error("Incomplete delegate sweep binding; the sweep was not committed.");
          }
          validateUnansweredSubmissions(binding.sourceSubmissions);
          const active = parseReturnedDelegation(binding.content).active;
          if (active?.phase !== "returned") throw new Error("Invalid delegate sweep handoff; the sweep was not committed.");
          const checkpoint = validateInputTransfer(binding.inputCheckpoint, active.input.id);
          requireChildInputArchive(checkpoint, active.conversationId, change.source, change.now, binding.sourceSubmissions,
            change.expected, change.incoming, change.writes, change.delegateProjection);
          const requiredChat = delegateReturnChat(binding.content, active.input.id, change.source, change.now);
          if (JSON.stringify(requiredChat) !== JSON.stringify(binding.returnChat)) {
            throw new Error("Delegate sweep return Chat is missing or conflicts; the sweep was not committed.");
          }
          const bytes = snapshotBytes(change.generation, change.delegateProjection, change.now);
          if (projectionBytesDigest(bytes.markdown, bytes.sidecar) !== change.destinationHeadDigest ||
              delegateSweepDigest({
                sourceSeal: binding.sourceSeal, sourceHeadDigest: binding.sourceHeadDigest,
                stored: { documentId: binding.documentId, revision: binding.revision, content: binding.content, inputCheckpoint: binding.inputCheckpoint },
                sourceSubmissions: binding.sourceSubmissions, expected: change.expected, writes: change.writes, incoming: change.incoming, projection: change.delegateProjection, now: change.now,
              }) !== binding.sourceSweepDigest) {
            throw new Error("Delegate sweep differs from its captured plan; the sweep was not committed.");
          }
        } else if (change.delegateProjection !== undefined || binding?.sweepDestinationDigest !== undefined || binding?.sourceSubmissions !== undefined) {
          throw new Error("Delegate projection has no captured sweep binding; the sweep was not committed.");
        }
        const transferChat = change.delegationTransfer?.returnChat;
        if (transferChat !== undefined) {
          const transfer = change.delegationTransfer!;
          const active = parseReturnedDelegation(transfer.content).active;
          const expectedChat = active === null ? undefined : delegateReturnChat(transfer.content, active.input.id, change.source, change.now);
          if (expectedChat === undefined || JSON.stringify(expectedChat) !== JSON.stringify(transferChat) ||
              brain.chat.some((item) => item.id === expectedChat.id) ||
              [...archive.items, ...change.incoming].some((item) => item.record?.kind === "chat" && item.record.value.id === expectedChat.id)) {
            throw new Error("Delegate return Chat conflicts with the handoff or existing records; the sweep was not committed.");
          }
          const touching = change.writes.filter(({ write }) => {
            if (write.kind === "chat.record") return write.record.id === expectedChat.id;
            if (write.kind === "chat.update") return write.id === expectedChat.id;
            if ((write.kind === "delete" || write.kind === "mark.set" || write.kind === "mark.clear") && write.target === "chat") return write.id === expectedChat.id;
            return false;
          });
          if (touching.length !== 1 || touching[0]?.write.kind !== "chat.record" ||
              JSON.stringify(touching[0].write.record) !== JSON.stringify(expectedChat) || touching[0].now !== change.now) {
            throw new Error("Delegate return Chat write is missing or conflicts; the sweep was not committed.");
          }
        }
        for (const step of change.writes) brain = applyWrite(brain, step.write, step.now);
        // A record marked for archive leaves the Brain here (§4.1): the mark is
        // what puts it in `incoming`, and the Brain it is written back to has no
        // archived state to hold.
        const counter = await tx.get<{ collapses: number }>("SELECT collapses FROM archive_counter WHERE id = 1");
        const collapse = (counter?.collapses ?? 0) + 1;
        await tx.run("UPDATE archive_counter SET collapses = ? WHERE id = 1", collapse);
        // The marks the archive is carrying are applied here, with the Brain's
        // own (§4.1, §4 step 3-4): a restore puts an item back where it came
        // from, a delete removes it for good, and then grace is counted, so an
        // item marked this time is not also dropped this time.
        const swept = sweep(archive, change.generation, collapse, change.now, change.incoming);
        const applied = applyArchiveMarks(swept);
        for (const item of applied.restored) {
          // A restored Brain record goes back into the Brain it left, in this
          // same transaction: there is no moment where it is in neither place.
          const back = writeBackOf(item);
          if (back !== undefined) brain = applyWrite(brain, back, change.now);
        }
        // The live context is a different database. Keep each ephemeral source
        // until the destination confirms it has durably accepted the item.
        const pending = swept.items
          .filter((item) => item.layer === "ephemeral" && item.mark?.action === "restore")
          .map((item) => ({ ...item, restorePending: true }));
        const { archive: nextArchive, dropped } = dropExpired(
          { ...applied.archive, items: [...applied.archive.items, ...pending] }, collapse,
        );
        await tx.run(UPSERT, JSON.stringify(brain));
        await writeArchiveRows(tx, nextArchive);
        if (change.delegationTransfer !== undefined) {
          const transfer = change.delegationTransfer;
          if (transfer.source !== change.source || transfer.destination !== change.generation ||
              !Number.isSafeInteger(transfer.documentId) || transfer.documentId < 1 ||
              !Number.isSafeInteger(transfer.revision) || transfer.revision < 1 || await readTransferFrom(tx) !== undefined) {
            throw new Error("Invalid or conflicting delegation transfer; the sweep was not committed.");
          }
          const active = parseReturnedDelegation(transfer.content).active;
          if (transfer.sourceSeal !== undefined) validateDelegateSourceSeal(transfer.sourceSeal, transfer.source);
          if (transfer.sourceHeadDigest !== undefined && (transfer.sourceSeal === undefined || typeof transfer.sourceHeadDigest !== "string" || !/^[0-9a-f]{64}$/.test(transfer.sourceHeadDigest))) {
            throw new Error("Invalid delegate source head digest; the sweep was not committed.");
          }
          if (transfer.inputCheckpoint !== undefined) {
            if (active === null || transfer.inputCheckpoint.documentId === transfer.documentId || transfer.inputCheckpoint.barrier?.documentId === transfer.documentId) {
              throw new Error("Invalid delegate input transfer; the sweep was not committed.");
            }
            validateInputTransfer(transfer.inputCheckpoint, active.input.id);
          }
          let committedTransfer = transfer;
          if (transfer.sourceSweepDigest !== undefined && transfer.inputCheckpoint !== undefined && active !== null) {
            const checkpoint = validateInputTransfer(transfer.inputCheckpoint, active.input.id);
            const digest = childInputArchiveDigest(checkpoint, transfer.source, nextArchive.items);
            if (digest !== undefined) committedTransfer = { ...transfer, childArchiveDigest: digest };
          }
          const evidence = evidenceOf(committedTransfer);
          if (evidence !== undefined) {
            if ((await readEvidenceFrom(tx, transfer.source)).length !== 0) {
              throw new Error("Delegate submission evidence already exists for this source; the sweep was not committed.");
            }
            await tx.run("INSERT INTO delegate_submission_evidence (source, document) VALUES (?, ?)", evidence.source, JSON.stringify(evidence));
          }
          await tx.run("INSERT INTO delegation_transfer (id, document) VALUES (1, ?)", JSON.stringify(committedTransfer));
        }
        // The creator's destination head digest is committed with the sweep,
        // never inferred from a later read of the files. Legacy callers leave
        // no receipt; the previous generation's digest is no longer applicable.
        if (change.destinationHeadDigest !== undefined &&
            (!/^gen-[\w-]+$/.test(change.generation) || !/^[0-9a-f]{64}$/.test(change.destinationHeadDigest))) {
          throw new Error("Invalid collapse destination head receipt; the sweep was not committed.");
        }
        await tx.run("DELETE FROM collapse_head WHERE id = 1");
        if (change.destinationHeadDigest !== undefined) {
          await tx.run("INSERT INTO collapse_head (id, generation, digest) VALUES (1, ?, ?)", change.generation, change.destinationHeadDigest);
        }
        // Commit the handoff in the same transaction as the sweep. Recovery can
        // now prove whether the old store was archived before removing it.
        await tx.run("UPDATE collapse_journal SET committed = 1 WHERE id = 1");
        // Every item a mark restored is reported, whoever's business it is to
        // put it back: a Brain record went back above, and an ephemeral item has
        // no home in the Brain, so the caller puts it into the live context.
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
          // A mark changes nothing now: it is a decision the next collapse
          // applies (§4.1). The one thing it can do is be refused, when the
          // agent tries to withdraw a mark the person placed.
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
        await requireUnprotectedArchiveItem(tx, item);
        if (write.kind === "restore" && item.layer === "ephemeral") {
          // The caller must place it in the live store before acknowledging it.
          return { archive: current, item, refused: false };
        }
        if (write.kind === "restore-complete" && (item.layer !== "ephemeral" ||
            write.expected.id !== write.id || JSON.stringify(item) !== JSON.stringify(write.expected))) {
          // The live write and Brain acknowledgement are separate commits. An
          // edit, pin or withdrawn mark in between must not be deleted by a
          // stale acknowledgement, even if the archive ID is unchanged.
          return { archive: current, item, refused: true };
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
        // Retrying after interruption must not reset its grace or overwrite a pin.
        if (current.items.some((candidate) => candidate.id === item.id)) return;
        const counter = await tx.get<{ collapses: number }>("SELECT collapses FROM archive_counter WHERE id = 1");
        const added = sweep(emptyArchive(), generation, counter?.collapses ?? 0, now, [item]).items[0];
        if (added !== undefined) {
          await requireUnprotectedArchiveItem(tx, added, true);
          await writeArchiveItem(tx, added);
        }
      }),

    applyRecordAction: (change) =>
      database.transaction(async (tx) => {
        await requireNoPendingEdit(tx);
        const current = await readFrom(tx);
        const record = recordOf(current, change.kind, change.id);
        // A record that is not in the Brain is not an error: the person may
        // have applied it in another window a moment ago. Nothing is written.
        if (record === undefined) return { brain: current, archive: await readArchiveFrom(tx), found: false };
        // The mark is spent by being applied, and the record leaves with it:
        // an archived record is a record, not a record carrying a mark.
        let next = applyWrite(current, { kind: "mark.clear", target: change.kind, id: change.id }, change.now);
        next = applyWrite(next, { kind: "delete", target: change.kind, id: change.id }, change.now);
        let archive = await readArchiveFrom(tx);
        if (change.action === "archive") {
          // Stamped with the last collapse, so an item archived between
          // collapses is dropped at the next one unless pinned or restored.
          const counter = await tx.get<{ collapses: number }>("SELECT collapses FROM archive_counter WHERE id = 1");
          const item: ArchivedItem = {
            id: `record:${change.kind}:${change.id}`,
            layer: "record",
            record: { kind: change.kind, value: withoutMark(record) as ArchivedRecord },
            sweptAtGeneration: change.generation,
            sweptAtCollapse: counter?.collapses ?? 0,
            sweptAt: change.now,
          };
          const replaced = archive.items.find((candidate) => candidate.id === item.id);
          await requireUnprotectedArchiveItem(tx, replaced ?? item, replaced === undefined);
          archive = { ...archive, items: [...archive.items.filter((candidate) => candidate.id !== item.id), item] };
        }
        await tx.run(UPSERT, JSON.stringify(next));
        await writeArchiveRows(tx, archive);
        return { brain: next, archive, found: true };
      }),

    async compact() {
      await database.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      await database.exec("VACUUM");
    },

    close: () => database.close(),
  };
}
