/** Dormant reconciliation of checkpointed inputs with a prospective return sweep. */
import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Context } from "@earendil-works/chord/context";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { ROOT_CONVERSATION_ID, type ConversationId, type DocumentId, type Harness, type Storage, type Tx } from "@earendil-works/pi-durable";
import { userText } from "../domain/chat-identity.js";
import { applyWrite } from "../domain/brain.js";
import { projectContext } from "../domain/projection.js";
import type { Archive, IncomingItem } from "../domain/archive.js";
import type { CartoBrain, ChatRecord, PinnedEphemeral } from "../domain/records.js";
import { ephemeralItemId, generationPaths, prepareCollapseFreshness, prepareCollapsePinRefresh, readStoredDelegation, readStoredMainCheckpoint } from "./collapse.js";
import type { BrainStore, CollapseChange } from "./brain-store.js";
import { DelegateInputCheckpointDoc, findUnansweredInputs, findUnansweredSubmissions, parseInputCheckpoint, validateInputTransfer, validateUnansweredSubmissions, type InputCheckpoint, type UnansweredSubmission } from "./delegate-inputs.js";
import { verifyReturnedDelegateInputs } from "./delegate-control.js";
import { delegateReturnChat, DelegateCaptureDoc, DelegateMainBarrierDoc, DelegationDoc, parseReturnedDelegation } from "./delegation-record.js";
import { inspectReturnSweepInputs, type ReturnSweepInput } from "./delegate-sweep-inputs.js";
import { captureReturnSweepHead, DelegateHeadReceiptDoc } from "./delegate-sweep-head.js";
import { prepareReturnSweepRecords } from "./delegate-sweep-records.js";
import { prepareReturnSweepMarks, verifyReturnSweepFrozenPins, verifyReturnSweepReadPins } from "./delegate-sweep-marks.js";
import { captureReturnSweepViews, requireReturnSweepQuiescence, type ReturnSweepView } from "./delegate-sweep-view.js";
import { captureDelegateSourceSeal, delegateSweepDigest, validateDelegateSourceSeal, withDelegateSourceWriteFence, type DelegateSweepBinding } from "./delegate-source-seal.js";
import { projectionBytesDigest, snapshotBytes } from "./projection-files.js";

/**
 * Prepare, but do not commit, checkpointed child inputs for the task archive.
 * Links must be the matching result of inspectReturnSweepInputs on the sealed
 * source. A queued input has no entry ID: use its submission identity, never
 * invent a Pi entry. The model timestamp is a preparation timestamp, not a
 * claim about when the person sent the input. The caller must still reconcile
 * Chat, archive identities, checkpoint transfer and acknowledgement atomically.
 */
export function prepareChildInputArchive(
  checkpoint: InputCheckpoint, links: readonly ReturnSweepInput[], generation: string, now: number,
): IncomingItem[] {
  const checked = parseInputCheckpoint(JSON.stringify(checkpoint), checkpoint.handoffId ?? "");
  if (!/^gen-[\w-]+$/.test(generation) || !Number.isFinite(now) || links.length !== checked.inputs.length) {
    throw new Error("Invalid child input archive preparation; the source was preserved.");
  }
  const items: IncomingItem[] = [];
  for (const [index, input] of checked.inputs.entries()) {
    const link = links[index]!;
    if (link.submissionId !== input.submissionId || link.conversationId !== input.conversationId || link.placement !== input.placement ||
        typeof link.active !== "boolean" || typeof link.contentVerified !== "boolean" ||
        (link.placement === "queued" ? link.entryId !== null || link.active ||
          (link.status !== "queued" && link.status !== "unanswered") || link.contentVerified !== (link.status === "queued") :
          !Number.isSafeInteger(link.entryId) || (link.entryId as number) < 1 || !link.contentVerified ||
          !["placed", "done", "unanswered"].includes(link.status))) {
      throw new Error("Child input archive provenance conflicts with inspection; the source was preserved.");
    }
    if (input.conversationId === ROOT_CONVERSATION_ID) continue;
    const text = userText(input.content);
    const image = Array.isArray(input.content) && input.content.some((part) => part !== null && typeof part === "object" && !Array.isArray(part) && part.type === "image");
    items.push({
      id: `${generation}:submission:${input.submissionId}:x0`, layer: "ephemeral",
      ephemeral: {
        kind: "personMessage", text: text || (image ? "[image]" : ""),
        model: [{ role: "user", content: structuredClone(input.content), timestamp: now }],
        source: {
          version: 2, generation, conversationId: input.conversationId, submissionId: input.submissionId,
          entryId: link.entryId, entryKind: input.entry.kind,
          ...(input.entry.data === undefined ? {} : { entryData: structuredClone(input.entry.data) }),
          placement: input.placement, whenBusy: input.whenBusy, status: link.status, contentVerified: link.contentVerified,
        },
      },
    });
  }
  return items;
}

/**
 * Make a prospective plan, not a source-deletion permit. The views must come
 * from captureReturnSweepViews on this same source after all writers have
 * stopped. Keep admissions, work, withdrawals and other source and Brain
 * writers sealed while using the result. The Pi bounds checks do not lock them.
 *
 * Replay owns every checkpointed input, including Pi's done inputs; Pi status
 * alone cannot prove the delegation's work was reconciled. A currently active
 * placed input is excluded from the prospective archive by its exact entry ID,
 * not its text. A pin or deletion mark on that source item, or a mark on its
 * Chat record, is an unresolved conflict: preserve the source and checkpoint
 * rather than silently changing the person's action or replaying deleted data.
 * A withdrawn queued input is carried from the checkpoint without claiming its
 * content is independently recoverable from Pi.
 */
export async function prepareReturnSweepWithInputs(
  tx: Tx, mainId: ConversationId, id: string, views: readonly ReturnSweepView[], generation: string,
  brain: CartoBrain, headChatIds: ReadonlySet<string>, mainHeadPinIds: ReadonlySet<string>, now: number,
) {
  const inspected = await inspectReturnSweepInputs(tx, mainId, id, views);
  const checkpoint = parseInputCheckpoint(JSON.stringify(await tx.doc(DelegateInputCheckpointDoc, mainId)), id);
  const pendingChatIds = new Set<string>();
  const pendingEntries = new Set<number>();
  for (let index = 0; index < checkpoint.inputs.length; index++) {
    const input = checkpoint.inputs[index]!;
    const link = inspected[index]!;
    if (input.submissionId !== link.submissionId) throw new Error("Checkpoint input inspection changed; the source was preserved.");
    if (link.entryId !== null) {
      const itemId = ephemeralItemId(generation, link.entryId, "x0");
      if (brain.ephemera.some((pin) => pin.pinned !== undefined && pin.id === itemId) || (brain.ephemeralDeletes ?? []).includes(itemId)) {
        throw new Error("A checkpointed input has a pin or deletion mark; the source was preserved.");
      }
      if (link.active) pendingEntries.add(link.entryId);
    }
    const data = input.entry.data;
    if (input.entry.kind !== "carto.user" || data === null || typeof data !== "object" || Array.isArray(data) || !("chatRecordId" in data)) {
      if (brain.chat.some((record) => record.author === "user" && record.text === userText(input.content))) {
        throw new Error("A checkpointed input has ambiguous Chat identity; the source was preserved.");
      }
      continue;
    }
    const chatId = data.chatRecordId;
    if (typeof chatId !== "string" || chatId.length === 0 || pendingChatIds.has(chatId)) {
      throw new Error("A checkpointed Chat identity is invalid or repeated; the source was preserved.");
    }
    const records = brain.chat.filter((record) => record.id === chatId);
    if (records.length !== 1 || records[0]?.author !== "user" || records[0].text !== userText(input.content) || records[0].mark !== undefined) {
      throw new Error("A checkpointed Chat record conflicts or is marked; the source was preserved.");
    }
    // Do not allow a second active entry to claim the same record. In
    // particular, matching text in another conversation is not identity.
    for (const { view } of views) {
      for (const [position, entry] of view.entries.entries()) {
        const entryData = entry.data;
        if (entry.kind !== "carto.user" || entryData === null || typeof entryData !== "object" || Array.isArray(entryData) ||
            entryData.chatRecordId !== chatId || view.contributions[position]?.length === 0) continue;
        if (entry.id !== link.entryId) throw new Error("A checkpointed Chat identity is claimed by another active entry; the source was preserved.");
      }
    }
    pendingChatIds.add(chatId);
  }
  const plan = prepareReturnSweepMarks(views, generation, brain, headChatIds, mainHeadPinIds, now);
  const pendingItems = plan.incoming.filter((item) => pendingEntries.has(item.ephemeral?.source?.entryId ?? -1));
  for (const item of pendingItems) {
    const source = item.ephemeral?.source;
    if (source === undefined || source.version !== 1 || item.ephemeral?.kind !== "personMessage" || item.id !== ephemeralItemId(generation, source.entryId, "x0")) {
      throw new Error("A checkpointed input has an unexpected archive part; the source was preserved.");
    }
  }
  for (const entryId of pendingEntries) {
    const inputIndex = inspected.findIndex((link) => link.entryId === entryId);
    const content = checkpoint.inputs[inputIndex]!.content;
    const text = userText(content);
    const hasImage = Array.isArray(content) && content.some((part) => part !== null && typeof part === "object" && !Array.isArray(part) && part.type === "image");
    const incoming = pendingItems.filter((item) => item.ephemeral?.source?.entryId === entryId);
    const duplicates = plan.chatDuplicates.filter((duplicate) => duplicate.entryId === entryId);
    if (incoming.length + duplicates.length !== (text.trim() || hasImage ? 1 : 0)) {
      throw new Error("A checkpointed input has ambiguous archive parts; the source was preserved.");
    }
  }
  return {
    ...plan,
    incoming: plan.incoming.filter((item) => !pendingEntries.has(item.ephemeral?.source?.entryId ?? -1)),
    chatDuplicates: plan.chatDuplicates.filter((duplicate) => !pendingEntries.has(duplicate.entryId)),
    checkpointInputs: inspected,
    // Candidates are not part of incoming or the bound sweep: checkpoint
    // transfer and archive acknowledgement must first be integrated together.
    childInputArchive: prepareChildInputArchive(checkpoint, inspected, generation, now),
    pendingItems,
    pendingChatDuplicates: plan.chatDuplicates.filter((duplicate) => pendingEntries.has(duplicate.entryId)),
    pendingChatIds,
  };
}

/**
 * Extend the same prospective plan with ordinary collapse's file and pinned
 * read refresh. `mainHeadPins` must be taken from the verified source sidecar,
 * not inferred from the Brain; path aliases and transient handles that cannot
 * be proved identical are refused. Retained frozen items must match the Brain;
 * an unpinned frozen item blocks until it can be safely archived, unless it
 * has an explicit deletion mark. Seal Pi, Brain, project files, sidecar and
 * settings through planning and commit. These reads are not atomic and do not
 * bind the plan to the source seal, journal or head. This helper neither commits
 * a sweep nor permits source deletion.
 */
export async function prepareReturnSweepWithInputsAndPinRefresh(
  root: string, tx: Tx, mainId: ConversationId, id: string, views: readonly ReturnSweepView[], generation: string,
  brain: CartoBrain, headChatIds: ReadonlySet<string>, mainHeadPins: readonly PinnedEphemeral[], now: number,
) {
  verifyReturnSweepFrozenPins(brain, mainHeadPins);
  const plan = await prepareReturnSweepWithInputs(tx, mainId, id, views, generation, brain, headChatIds, new Set(mainHeadPins.map((pin) => pin.id)), now);
  verifyReturnSweepReadPins(brain, plan.pinned, mainHeadPins);
  const refresh = prepareCollapsePinRefresh(root, brain, now);
  return { ...plan, writes: [...plan.writes, ...refresh.writes], fileTexts: refresh.fileTexts };
}

/**
 * Capture the source head alongside the prospective plan. The returned digest
 * records both projection files, but does not authenticate hidden sidecar IDs
 * or bind the plan to a journal. The host must independently establish their
 * authenticity, seal writers and recheck the bytes before any eventual commit.
 */
export async function prepareReturnSweepWithSourceHead(
  root: string, tx: Tx, mainId: ConversationId, id: string, views: readonly ReturnSweepView[], generation: string,
  brain: CartoBrain, now: number,
) {
  const head = captureReturnSweepHead(root, generation, views);
  const plan = await prepareReturnSweepWithInputsAndPinRefresh(root, tx, mainId, id, views, generation, brain, new Set(head.chatIds), head.pins, now);
  return { ...plan, sourceHeadDigest: head.digest };
}

/**
 * Prepare the required report message or system failure notice. This is a
 * write for the sweep transaction, not an independent delivery or an
 * exactly-once protocol. The generation and handoff together define its ID;
 * an existing Brain or archive Chat identity is a conflict, not permission to
 * overwrite or duplicate it. Person-ended returns do not invent delegate speech.
 */
export function prepareDelegateReturnChat(
  content: string, id: string, generation: string, brain: CartoBrain, archive: Archive, now: number,
): ChatRecord | undefined {
  const record = delegateReturnChat(content, id, generation, now);
  if (record === undefined) return undefined;
  if (brain.chat.some((item) => item.id === record.id) || archive.items.some((item) =>
    item.record?.kind === "chat" && item.record.value.id === record.id)) {
    throw new Error("Delegate return Chat identity already exists; the handoff was preserved.");
  }
  return record;
}

/**
 * Prepare the next head alongside record marks and archive restores, reusing
 * ordinary collapse's Atlas freshness and projection. The original Brain must
 * be used as the expected commit snapshot; freshness is a prospective write,
 * not a separate mutation. Pending checkpoint Chat identities stay out of the
 * head. A delegate report's required main Chat or a system failure notice is
 * prepared as a Brain write in the same plan. No delegate report is fabricated
 * for an early end or failure. The person name must be the one resolved for
 * the destination session.
 * This is not a journalled commit, a writer lock or permission to delete the
 * source; hidden source-head metadata still needs independent authentication,
 * and pending child restores still have no destination.
 */
export async function prepareReturnSweepWithRecords(
  root: string, tx: Tx, mainId: ConversationId, id: string, views: readonly ReturnSweepView[], generation: string,
  brain: CartoBrain, archive: Archive, now: number, person: string,
) {
  const freshness = prepareCollapseFreshness(root, brain, now);
  let refreshed = brain;
  for (const step of freshness) refreshed = applyWrite(refreshed, step.write, step.now);
  const plan = await prepareReturnSweepWithSourceHead(root, tx, mainId, id, views, generation, refreshed, now);
  const returnChat = prepareDelegateReturnChat(JSON.stringify(await tx.doc(DelegationDoc, mainId)), id, generation, brain, archive, now);
  const chatWrite = returnChat === undefined ? [] : [{ write: { kind: "chat.record" as const, record: returnChat }, now }];
  // Match BrainStore.applyCollapse ordering: planned writes precede archive
  // record restores, so the rendered Chat order must do the same.
  const recordSource = returnChat === undefined ? refreshed : applyWrite(refreshed, chatWrite[0]!.write, now);
  const records = prepareReturnSweepRecords(recordSource, archive, plan.incoming, plan.writes, now);
  const chat = new Set(records.nextBrain.chat.filter((record) => !plan.pendingChatIds.has(record.id)).map((record) => record.id));
  const projection = projectContext(records.nextBrain, plan.fileTexts, person, { chat });
  return { ...plan, ...records, writes: [...freshness, ...chatWrite, ...records.writes], returnChat, projection };
}

/**
 * Capture a prospective return plan together with source and Brain snapshots.
 * The host must pass the Harness opened on this exact generation store, stop
 * its work and seal all admissions, withdrawals, context, Brain, archive,
 * projection, settings and project-file writers through eventual handling. The
 * supplied storage must be that Harness's actual backing storage: Pi's scan
 * is not part of its transaction. A fresh Pi document challenge is checked in
 * the named store and through the supplied storage before and after the scan.
 * This detects an accidentally unrelated Harness or storage, but not a copied
 * or replaced database, a malicious relay, or a later path swap. The caller
 * must still ensure the backing-store relationship.
 * Pi inspection rejects unfinished tasks and submissions before and after
 * capture, including background work and queued writes; it is not a lock. Pi's
 * unanswered-input scan is rechecked against the returned checkpoint for main
 * and the owned child; unanswered inputs in other captured conversations also
 * block. Each scan inventories all unanswered types and compares them with
 * the named source's SQLite submission rows; the comparison is point-in-time,
 * not source authentication or a lock. Pi cannot recover content already
 * discarded from an inbox. The Brain can retain terminal records as pending
 * evidence, but Pi placement, resolution and safe source removal remain open.
 * The final source fingerprint is checked under a temporary SQLite write
 * fence, which is released before this function returns. The comparisons do
 * not protect a later commit, detect every ABA change or authenticate arbitrary
 * project-file observations. A
 * creator receipt binds hidden sidecar bytes only if the trusted creator
 * recorded its own projection, rather than reconstructing it from disk, and
 * writers were sealed; copied stores or forged receipts are not ruled out.
 * The returned digest can bind these prospective inputs to an opt-in Brain
 * transaction, but is not a signature and does not authenticate the producer
 * or stop changes after capture. This does not commit, establish a deletion
 * permit, or replace the multi-conversation guard. Recheck inputs at commit.
 */
export async function captureReturnSweepPlan(
  root: string, brain: BrainStore, harness: Harness, storage: Pick<Storage, "scanSubmissions" | "document">,
  generation: string, id: string, now: number, person: string, context: Context,
) {
  if (!/^gen-[\w-]+$/.test(generation)) throw new Error("Invalid return-sweep generation; the source was preserved.");
  const path = generationPaths(root, generation).store;
  await requireReturnSweepQuiescence(harness, context);
  const expected = { brain: await brain.read(), archive: await brain.readArchive() };
  const challenge = { generation, challenge: randomBytes(32).toString("hex") };
  await harness.commit(async (tx) => {
    if (await tx.conversation(ROOT_CONVERSATION_ID) === undefined) throw new Error("Return-sweep Harness has no main conversation; the source was preserved.");
    const marker = await tx.doc(DelegateCaptureDoc, ROOT_CONVERSATION_ID);
    if (Object.keys(marker).length !== 2 ||
        !((marker.generation === null && marker.challenge === null) ||
          (marker.generation === generation && typeof marker.challenge === "string" && /^[0-9a-f]{64}$/.test(marker.challenge)))) {
      throw new Error("Return-sweep capture marker conflicts; the source was preserved.");
    }
    marker.generation = challenge.generation;
    marker.challenge = challenge.challenge;
  }, context);
  const database = await openNodeSqliteDatabase(path, { mode: "read-only" });
  let markerId: DocumentId;
  try {
    const storedMarker = await database.transaction((tx) => readStoredMainCheckpoint(tx, DelegateCaptureDoc.definition.kind, "delegate capture"));
    let value: unknown;
    try { value = storedMarker === undefined ? undefined : JSON.parse(storedMarker.content); } catch { value = undefined; }
    if (storedMarker === undefined || !isDeepStrictEqual(value, challenge)) throw new Error("Return-sweep Harness does not match the named source; both stores were preserved.");
    markerId = storedMarker.documentId as DocumentId;
  } finally {
    await database.close();
  }
  // Check the scanner's own Storage API, not only the Harness. An unrelated
  // Storage can otherwise return an empty unanswered-input scan successfully.
  const requireMatchingStorage = async () => {
    const marker = await storage.document(markerId, "current", context);
    if (marker?.record.id !== markerId || marker.record.kind !== DelegateCaptureDoc.definition.kind ||
        marker.record.scope.kind !== "conversation" || marker.record.scope.conversationId !== ROOT_CONVERSATION_ID ||
        marker.record.history !== "latest" || marker.record.fork !== "initial" || marker.record.key !== undefined ||
        marker.record.retiredAt !== undefined || marker.version !== 1 || marker.deltasSinceBase !== 0 ||
        !isDeepStrictEqual(marker.value, challenge)) {
      throw new Error("Return-sweep scan storage does not match the named source; both stores were preserved.");
    }
  };
  await requireMatchingStorage();
  const sourceSeal = await captureDelegateSourceSeal(path, generation);
  const views = await captureReturnSweepViews(harness, context);
  const initialHead = captureReturnSweepHead(root, generation, views);
  const captured = await harness.commit(async (tx) => {
    if (!isDeepStrictEqual(JSON.parse(JSON.stringify(await tx.doc(DelegateCaptureDoc, ROOT_CONVERSATION_ID))), challenge)) {
      throw new Error("Return-sweep capture marker changed; the source was preserved.");
    }
    const receipt = JSON.parse(JSON.stringify(await tx.doc(DelegateHeadReceiptDoc, ROOT_CONVERSATION_ID))) as unknown;
    if (!isDeepStrictEqual(receipt, { generation, digest: initialHead.digest })) {
      throw new Error("Return-sweep source head lacks a matching creator receipt; the source was preserved.");
    }
    const plan = await prepareReturnSweepWithRecords(root, tx, ROOT_CONVERSATION_ID, id, views, generation, expected.brain, expected.archive, now, person);
    if (plan.sourceHeadDigest !== initialHead.digest) throw new Error("Return-sweep projection changed during capture; the source was preserved.");
    return {
      plan,
      receipt,
      handoff: JSON.stringify(await tx.doc(DelegationDoc, ROOT_CONVERSATION_ID)),
      checkpoint: JSON.stringify(await tx.doc(DelegateInputCheckpointDoc, ROOT_CONVERSATION_ID)),
      barrier: JSON.stringify(await tx.doc(DelegateMainBarrierDoc, ROOT_CONVERSATION_ID)),
    };
  }, context);
  const receiptDatabase = await openNodeSqliteDatabase(path, { mode: "read-only" });
  try {
    const receipt = await receiptDatabase.transaction((tx) => readStoredMainCheckpoint(tx, DelegateHeadReceiptDoc.definition.kind, "delegate head receipt"));
    let value: unknown;
    try { value = receipt === undefined ? undefined : JSON.parse(receipt.content); } catch { value = undefined; }
    if (!isDeepStrictEqual(value, captured.receipt)) throw new Error("Return-sweep head receipt conflicts with the named source; the source was preserved.");
  } finally { await receiptDatabase.close(); }
  const stored = await readStoredDelegation(path, true);
  if (stored?.inputCheckpoint === undefined || !isDeepStrictEqual(JSON.parse(stored.content), JSON.parse(captured.handoff)) ||
      !isDeepStrictEqual(JSON.parse(stored.inputCheckpoint.content), JSON.parse(captured.checkpoint)) ||
      !isDeepStrictEqual(JSON.parse(stored.inputCheckpoint.barrier.content), JSON.parse(captured.barrier))) {
    throw new Error("Return-sweep source documents conflict with the Pi capture; the source was preserved.");
  }
  const head = captureReturnSweepHead(root, generation, views);
  if (head.digest !== captured.plan.sourceHeadDigest) throw new Error("Return-sweep projection changed during capture; the source was preserved.");
  const main = await harness.conversation(ROOT_CONVERSATION_ID, context);
  if (main === undefined) throw new Error("Return-sweep Harness has no main conversation; the source was preserved.");
  // Pi's public Storage scan remains the source of the result. Independently
  // compare it with the named SQLite store: the challenge alone cannot prove
  // that a supplied scanner did not omit a withdrawn input. Pi cannot open its
  // SqliteStorage read-only because open performs migrations, so inspect the
  // installed v2 submission rows without writing or reimplementing its scan.
  const terminal = new Map<number, UnansweredSubmission[]>();
  const conversationIds = new Set(views.map(({ conversation }) => conversation.id));
  const verifiedScan: typeof findUnansweredInputs = async (scanner, conversationId, scanContext) => {
    const actual = await findUnansweredSubmissions(scanner, conversationId, scanContext);
    validateUnansweredSubmissions(actual);
    const db = await openNodeSqliteDatabase(path, { mode: "read-only" });
    try {
      const expected = await db.transaction(async (tx) => {
        const inputs: unknown[] = [];
        let after = 0;
        for (;;) {
          const rows = await tx.all<{ id: number; conversation_id: number; status: string; record: string }>(
            "SELECT id, conversation_id, status, record FROM live_submissions WHERE id > ? ORDER BY id LIMIT 128", after,
          );
          for (const row of rows) {
            let record: unknown;
            try { record = JSON.parse(row.record); } catch { throw new Error("Invalid source submission record; the source was preserved."); }
            if (record === null || typeof record !== "object" || Array.isArray(record)) throw new Error("Invalid source submission record; the source was preserved.");
            const value = record as { id?: unknown; conversationId?: unknown; status?: unknown; type?: unknown };
            if (!Number.isSafeInteger(row.id) || row.id <= after || !Number.isSafeInteger(row.conversation_id) || row.conversation_id < 1 ||
                value.id !== row.id || value.conversationId !== row.conversation_id || value.status !== row.status || !conversationIds.has(row.conversation_id as ConversationId) ||
                !["input", "write", "continue"].includes(String(value.type)) || !["queued", "placed", "done", "unanswered"].includes(row.status)) {
              throw new Error("Inconsistent source submission record; the source was preserved.");
            }
            after = row.id;
            if (row.conversation_id === conversationId && row.status === "unanswered") inputs.push(record);
          }
          if (rows.length < 128) return inputs;
        }
      });
      if (!isDeepStrictEqual(actual, expected)) throw new Error("Return-sweep unanswered input scan conflicts with the named source; the source was preserved.");
      terminal.set(conversationId, actual);
      return actual.filter((submission): submission is Extract<UnansweredSubmission, { type: "input" }> => submission.type === "input");
    } finally { await db.close(); }
  };
  await verifyReturnedDelegateInputs(main, storage, id, context, verifiedScan);
  const returned = parseReturnedDelegation(captured.handoff).active;
  if (returned?.phase !== "returned") throw new Error("Return-sweep handoff is unavailable; the source was preserved.");
  for (const { conversation } of views) {
    if (conversation.id === ROOT_CONVERSATION_ID || conversation.id === returned.conversationId) continue;
    const unanswered = await verifiedScan(storage, conversation.id, context);
    if (unanswered.length !== 0) {
      throw new Error(`Another conversation has unanswered input ${unanswered[0]!.id}; its content may no longer be available. The source was preserved.`);
    }
  }
  if (terminal.size !== views.length) throw new Error("Return-sweep terminal submission inventory is incomplete; the source was preserved.");
  const sourceSubmissions = [...terminal.values()].flat().sort((a, b) => a.id - b.id);
  validateUnansweredSubmissions(sourceSubmissions);
  await requireMatchingStorage();
  const after = { brain: await brain.read(), archive: await brain.readArchive() };
  if (!isDeepStrictEqual(expected, after)) throw new Error("Brain or archive changed during return-sweep capture; the source was preserved.");
  await requireReturnSweepQuiescence(harness, context);
  // Recheck the captured source while SQLite excludes competing database
  // writers, rather than comparing two unlocked snapshots only. The fence
  // ends when this function returns; it does not cover a later Brain commit,
  // source deletion, project files or new host admissions.
  await withDelegateSourceWriteFence(path, sourceSeal, async () => {
    const fenced = { brain: await brain.read(), archive: await brain.readArchive() };
    if (!isDeepStrictEqual(expected, fenced)) throw new Error("Brain or archive changed during return-sweep capture; the source was preserved.");
    if (captureReturnSweepHead(root, generation, views).digest !== captured.plan.sourceHeadDigest) {
      throw new Error("Return-sweep projection changed during capture; the source was preserved.");
    }
  });
  const sourceStored = { documentId: stored.documentId, revision: stored.revision, content: stored.content, inputCheckpoint: stored.inputCheckpoint };
  const sourceSweepDigest = delegateSweepDigest({
    sourceSeal, sourceHeadDigest: captured.plan.sourceHeadDigest, stored: sourceStored,
    sourceSubmissions, expected, writes: captured.plan.writes, incoming: captured.plan.incoming, projection: captured.plan.projection, now,
  });
  return { ...captured.plan, expected, sourceSeal, stored: sourceStored, sourceSubmissions, sourceSweepDigest, now };
}

/**
 * Assemble exactly the captured plan into the existing Brain collapse change.
 * This does not reserve a journal, write destination files, commit the Brain,
 * seal writers or grant permission to remove a generation. The host must hold
 * the missing project-wide lease and recheck the source through cleanup. The
 * returned bytes are the same bytes written by ordinary `writeSnapshot`.
 */
export function prepareBoundReturnSweep(
  captured: DelegateSweepBinding & { sourceSweepDigest: string; returnChat: ChatRecord | undefined }, destination: string,
): { change: CollapseChange; snapshot: { markdown: Buffer; sidecar: Buffer } } {
  const plan = structuredClone(captured);
  const source = plan.sourceSeal.source;
  validateDelegateSourceSeal(plan.sourceSeal, source);
  if (!/^gen-[\w-]+$/.test(source) || !/^gen-[\w-]+$/.test(destination) || source === destination ||
      !Number.isFinite(plan.now) || !/^[0-9a-f]{64}$/.test(plan.sourceHeadDigest) ||
      !/^[0-9a-f]{64}$/.test(plan.sourceSweepDigest)) {
    throw new Error("Invalid bound return sweep; the source was preserved.");
  }
  validateUnansweredSubmissions(plan.sourceSubmissions);
  const active = parseReturnedDelegation(plan.stored.content).active;
  if (active === null) throw new Error("Invalid bound return handoff; the source was preserved.");
  validateInputTransfer(plan.stored.inputCheckpoint, active.input.id);
  const returnChat = delegateReturnChat(plan.stored.content, active.input.id, source, plan.now);
  if (!isDeepStrictEqual(returnChat, plan.returnChat) || delegateSweepDigest(plan) !== plan.sourceSweepDigest) {
    throw new Error("Bound return sweep differs from its captured plan; the source was preserved.");
  }
  const snapshot = snapshotBytes(destination, plan.projection, plan.now);
  const destinationHeadDigest = projectionBytesDigest(snapshot.markdown, snapshot.sidecar);
  return {
    snapshot,
    change: {
      source, generation: destination, now: plan.now, expected: plan.expected, writes: plan.writes, incoming: plan.incoming,
      delegateProjection: plan.projection, destinationHeadDigest,
      delegationTransfer: {
        source, destination, ...plan.stored, sourceSeal: plan.sourceSeal, sourceHeadDigest: plan.sourceHeadDigest,
        sourceSubmissions: [...plan.sourceSubmissions], sourceSweepDigest: plan.sourceSweepDigest, sweepDestinationDigest: destinationHeadDigest,
        ...(returnChat === undefined ? {} : { returnChat }),
      },
    },
  };
}
