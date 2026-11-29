/** Dormant immediate-end primitives; the host must control scheduling and return collapse. */
import { isDeepStrictEqual } from "node:util";
import type { Context } from "@earendil-works/chord/context";
import { InboxDoc, LiveDoc, ROOT_CONVERSATION_ID, type Conversation, type ConversationId, type Harness, type Storage, type SubmissionId, type TaskId, type Tx } from "@earendil-works/pi-durable";
import { CONTEXT_LIMIT_FAILURE, DelegateMainBarrierDoc, DelegationDoc, finishDelegationEnd, parseReturnedDelegation, requestContextLimitEnd, requestDelegationEnd, type Delegation } from "./delegation-record.js";
import { DelegateLimitDoc, hasDelegateLimitMarker } from "./delegate-limit.js";
import { requireSoleDelegateCall } from "./delegate-round.js";
import { checkpointDelegateInputs, DelegateInputCheckpointDoc, findUnansweredInputs, parseInputCheckpoint, type UnansweredInputScan } from "./delegate-inputs.js";
import { delegateInitialInput } from "./delegate-conversation.js";
import { clearedInputReplay, DelegateInputReplayDoc } from "./delegate-input-replay.js";

/** Verify the actual Pi task and owned child, not just an ID in the document. */
export async function ownedHandoff(tx: Tx, mainId: ConversationId, active: Delegation): Promise<{ ownerId: TaskId; childId: ConversationId | null }> {
  const match = /^delegate:([1-9][0-9]*)$/.exec(active.input.id);
  const number = match === null ? NaN : Number(match[1]);
  if (!Number.isSafeInteger(number)) throw new Error("The delegation owner identity is invalid; it was preserved.");
  const owner = await tx.task(number as TaskId);
  const call = owner?.input;
  if (owner?.kind !== "pi.tool" || owner.conversationId !== mainId || call === null || typeof call !== "object" || Array.isArray(call) || typeof call.callId !== "string") {
    throw new Error("The delegation owner is unavailable; it was preserved.");
  }
  await requireSoleDelegateCall(tx, mainId, owner.id, call.callId, "delegate");
  const children = (await tx.scanConversations({ ownerTaskId: owner.id }, 2)).items;
  const childId = active.phase === "prepared" ? null : active.conversationId;
  if (childId === null) {
    if (children.length !== 0) throw new Error("Unexpected delegate child; the handoff was preserved.");
    return { ownerId: owner.id, childId: null };
  }
  const child = children[0];
  if (children.length !== 1 || child?.id !== childId || child.owner?.conversationId !== mainId || child.owner.taskId !== owner.id) {
    throw new Error("Delegate ownership conflicts with the handoff; it was preserved.");
  }
  return { ownerId: owner.id, childId: child.id };
}

/**
 * Upgrade a pre-provenance checkpoint only while its original handoff is still
 * ending, before any returned-handoff collapse can journal it. The transaction
 * resolves every ID against Pi, checks surviving content and retains withdrawn
 * content as an unverifiable checkpoint copy. The host must seal admissions,
 * withdrawals and other source writers throughout recovery; this is not a lock.
 * A returned or transferred legacy checkpoint requires separate recovery.
 */
export async function upgradeEndingInputCheckpoint(tx: Tx, mainId: ConversationId, id: string): Promise<boolean> {
  if (mainId !== ROOT_CONVERSATION_ID) throw new Error("Input checkpoint upgrade requires main; it was preserved.");
  const active = (await tx.doc(DelegationDoc, mainId)).active;
  const barrier = await tx.doc(DelegateMainBarrierDoc, mainId);
  if (active?.phase !== "ending" || active.input.id !== id || Object.keys(barrier).length !== 3 ||
      barrier.sourceId !== id || barrier.admittedId !== null || barrier.submissionId !== null) {
    throw new Error("Input checkpoint upgrade requires the matching ending source; it was preserved.");
  }
  const saved = await tx.doc(DelegateInputCheckpointDoc, mainId);
  if (saved.handoffId === null) return false;
  const raw: unknown = JSON.parse(JSON.stringify(saved));
  if (raw === null || typeof raw !== "object" || Array.isArray(raw) ||
      Object.keys(raw).length !== 2 || (raw as { handoffId?: unknown }).handoffId !== id ||
      !Array.isArray((raw as { inputs?: unknown }).inputs)) {
    throw new Error("Invalid delegate input checkpoint; it was preserved.");
  }
  const items = (raw as { inputs: unknown[] }).inputs;
  const hasIdentity = (item: unknown) => item !== null && typeof item === "object" && !Array.isArray(item) && Object.hasOwn(item, "conversationId");
  if (items.length === 0 || items.every(hasIdentity)) {
    parseInputCheckpoint(JSON.stringify(raw), id);
    return false;
  }
  if (items.some(hasIdentity) || !clearedInputReplay(await tx.doc(DelegateInputReplayDoc, mainId))) {
    throw new Error("Mixed or staged legacy input checkpoint; it was preserved.");
  }
  const owned = await ownedHandoff(tx, mainId, active);
  const initial = owned.childId === null ? undefined : await delegateInitialInput(tx, owned.childId, owned.ownerId, id);
  const upgraded: Record<string, unknown>[] = [];
  for (const value of items) {
    if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid legacy input checkpoint; it was preserved.");
    const item = value as Record<string, unknown>;
    if (!Number.isSafeInteger(item.submissionId) || (item.submissionId as number) < 1) throw new Error("Invalid legacy input identity; it was preserved.");
    const submission = await tx.submission(item.submissionId as SubmissionId);
    if (submission?.type !== "input" || (submission.conversationId !== mainId && submission.conversationId !== owned.childId) ||
        (submission.conversationId === owned.childId && submission.id === initial)) {
      throw new Error("Legacy input source is missing or conflicts with the handoff; it was preserved.");
    }
    upgraded.push({ ...item, conversationId: submission.conversationId });
  }
  const parsed = parseInputCheckpoint(JSON.stringify({ handoffId: id, inputs: upgraded }), id);
  for (const input of parsed.inputs) {
    const submission = await tx.submission(input.submissionId as SubmissionId);
    if (submission?.type !== "input") throw new Error("Legacy input source disappeared; it was preserved.");
    if (input.placement === "placed") {
      const entry = submission.entry === undefined ? undefined : await tx.entry(submission.entry);
      if (submission.status === "queued" || input.whenBusy !== "followUp" || entry?.conversationId !== submission.conversationId ||
          entry.kind !== input.entry.kind || !isDeepStrictEqual(entry.data, input.entry.data) || entry.model?.length !== 1 ||
          entry.model[0]?.role !== "user" || !isDeepStrictEqual(entry.model[0].content, input.content)) {
        throw new Error("Legacy placed input conflicts with Pi; it was preserved.");
      }
    } else {
      const inbox = await tx.doc(InboxDoc, submission.conversationId);
      const matches = inbox.items.filter((item) => item.id === submission.id);
      if (submission.entry !== undefined || (submission.status !== "queued" && submission.status !== "unanswered")) {
        throw new Error("Legacy queued input conflicts with Pi; it was preserved.");
      }
      if (submission.status === "queued") {
        const item = matches[0];
        const entry = item?.entry === undefined ? { kind: "pi.user" } : { kind: item.entry.kind, ...(item.entry.data === undefined ? {} : { data: item.entry.data }) };
        if (matches.length !== 1 || item === undefined || item.mode === "write" || item.mode !== input.whenBusy ||
            !isDeepStrictEqual(item.content, input.content) || !isDeepStrictEqual(entry, input.entry)) {
          throw new Error("Legacy queued input conflicts with Pi; it was preserved.");
        }
      } else if (matches.length !== 0) throw new Error("Legacy withdrawn input remains queued; it was preserved.");
    }
  }
  saved.inputs = parsed.inputs;
  await checkpointDelegateInputs(tx, mainId, id);
  return true;
}

/** First persist the person's intent. A racing already-committed return wins. */
export async function requestImmediateDelegateEnd(main: Conversation, id: string, reason: string, context: Context): Promise<boolean> {
  return main.commit(async (tx) => {
    const record = await tx.doc(DelegationDoc, main.id);
    const active = record.active;
    if (active === null || active.input.id !== id) throw new Error("No matching active delegation.");
    if (active.phase === "returned") return false;
    await ownedHandoff(tx, main.id, active);
    requestDelegationEnd(record, id, reason);
    return true;
  }, context);
}

type EndCause = "person" | "context-limit";

function matchesEnd(active: Delegation | null, id: string, cause: EndCause): active is Extract<Delegation, { phase: "ending" }> {
  return active?.input.id === id && active.phase === "ending" &&
    (cause === "person" ? active.cause === undefined : active.cause === "context-limit" && active.reason === CONTEXT_LIMIT_FAILURE);
}

async function completeEnd(main: Conversation, id: string, cause: EndCause, context: Context): Promise<void> {
  await main.commit(async (tx) => {
    const record = await tx.doc(DelegationDoc, main.id);
    const active = record.active;
    if (active?.input.id !== id) throw new Error("The ending handoff changed; it was preserved.");
    if (active.phase === "returned" && (cause === "person" ? active.result.kind === "person-ended" :
        active.result.kind === "failure" && active.result.explanation === CONTEXT_LIMIT_FAILURE)) return;
    if (!matchesEnd(active, id, cause)) throw new Error("The ending handoff changed; it was preserved.");
    finishDelegationEnd(record, id);
  }, context);
}

/**
 * The Tx API cannot scan submissions. After checkpointing, inspect Pi's
 * storage outside the Session line, then recheck the handoff, checkpoint and
 * each result on that line. Any earlier unanswered main or child input not
 * already in the checkpoint blocks abort; Pi may have discarded its content.
 * A caller must supply the Harness's own storage and seal new admissions
 * throughout this sequence; this is not a global lock.
 */
async function verifyCheckpointedInputs(
  main: Conversation, storage: Pick<Storage, "scanSubmissions">, id: string,
  accepts: (active: Delegation | null) => boolean, context: Context, scan: UnansweredInputScan = findUnansweredInputs,
): Promise<void> {
  const before = await main.commit(async (tx) => {
    const active = (await tx.doc(DelegationDoc, main.id)).active;
    if (active === null || !accepts(active)) throw new Error("The handoff changed during input verification; it was preserved.");
    const owned = await ownedHandoff(tx, main.id, active);
    const barrier = await tx.doc(DelegateMainBarrierDoc, main.id);
    if (Object.keys(barrier).length !== 3 || barrier.sourceId !== id || barrier.admittedId !== null || barrier.submissionId !== null) {
      throw new Error("The source barrier changed during input verification; it was preserved.");
    }
    const content = JSON.stringify(await tx.doc(DelegateInputCheckpointDoc, main.id));
    parseInputCheckpoint(content, id);
    const initial = owned.childId === null ? undefined : await delegateInitialInput(tx, owned.childId, owned.ownerId, id);
    return { ...owned, initial, content, barrier: JSON.stringify(barrier) };
  }, context);
  const mainUnanswered = await scan(storage, main.id, context);
  const childUnanswered = before.childId === null ? [] : await scan(storage, before.childId, context);
  const unanswered = [...mainUnanswered, ...childUnanswered];
  await main.commit(async (tx) => {
    const active = (await tx.doc(DelegationDoc, main.id)).active;
    if (active === null || !accepts(active)) throw new Error("The handoff changed during input verification; it was preserved.");
    const owned = await ownedHandoff(tx, main.id, active);
    const content = JSON.stringify(await tx.doc(DelegateInputCheckpointDoc, main.id));
    const barrier = JSON.stringify(await tx.doc(DelegateMainBarrierDoc, main.id));
    const initial = owned.childId === null ? undefined : await delegateInitialInput(tx, owned.childId, owned.ownerId, id);
    if (owned.ownerId !== before.ownerId || owned.childId !== before.childId || initial !== before.initial || content !== before.content || barrier !== before.barrier) {
      throw new Error("The delegate input checkpoint, barrier or owner changed during verification; it was preserved.");
    }
    // A storage scan finds already-unanswered submissions, not newly queued or
    // running ones. Recheck Pi's live runs and inboxes on the transaction line
    // before abort so an admission after the saved checkpoint cannot be lost.
    await checkpointDelegateInputs(tx, main.id, id);
    const captured = new Map(parseInputCheckpoint(content, id).inputs.map((input) => [input.submissionId, input]));
    for (const input of captured.values()) {
      const source = await tx.submission(input.submissionId as SubmissionId);
      if (source?.type !== "input" || source.conversationId !== input.conversationId ||
          (source.conversationId !== main.id && source.conversationId !== owned.childId)) {
        throw new Error("A checkpoint input's source conversation changed or disappeared; it was preserved.");
      }
    }
    for (const submission of unanswered) {
      const current = await tx.submission(submission.id);
      if (!isDeepStrictEqual(current, submission)) {
        throw new Error("A delegate submission changed during verification; it was preserved.");
      }
      if (submission.conversationId === owned.childId && submission.id === initial) continue;
      if (!captured.has(submission.id)) {
        const label = submission.conversationId === main.id ? "Main" : "Delegate";
        throw new Error(`${label} input ${submission.id} was unanswered before checkpoint; its content may no longer be available. Recovery must resolve it before abort.`);
      }
    }
  }, context);
}

/**
 * Recheck an existing returned checkpoint against Pi's unanswered submissions.
 * This does not create a checkpoint or abort work. The supplied storage must
 * belong to this Harness, and admissions and withdrawals must remain sealed.
 * A caller may supply a stricter scan that still returns Pi's input records;
 * it must not omit or change results from the actual backing storage.
 */
export async function verifyReturnedDelegateInputs(
  main: Conversation, storage: Pick<Storage, "scanSubmissions">, id: string, context: Context, scan: UnansweredInputScan = findUnansweredInputs,
): Promise<void> {
  if (main.id !== ROOT_CONVERSATION_ID) throw new Error("Return input verification requires main; the handoff was preserved.");
  const expected = await main.commit(async (tx) => {
    const active = (await tx.doc(DelegationDoc, main.id)).active;
    if (active?.phase !== "returned" || active.input.id !== id) throw new Error("No matching returned handoff; it was preserved.");
    const content = JSON.stringify({ active });
    parseReturnedDelegation(content);
    return content;
  }, context);
  await verifyCheckpointedInputs(main, storage, id, (active) => JSON.stringify({ active }) === expected, context, scan);
}

/**
 * Checkpoint a normally returned handoff before the host aborts any held main
 * or child work. This also applies to failure returns. The child report's run
 * must already have settled; a still-running initial instruction is refused by
 * checkpointDelegateInputs. Retry keeps the original checkpoint. A failed scan
 * leaves it intact and does not abort anything. This neither starts nor commits a
 * collapse; the caller must seal all input admissions, withdrawals and source
 * work before capture and keep them sealed until source handling is complete.
 * Pi's Storage scan is not transactionally coupled to the Harness: supply its
 * actual backing storage and do not treat this as a writer lock.
 */
export async function checkpointReturnedDelegateInputs(
  main: Conversation, storage: Pick<Storage, "scanSubmissions">, id: string, context: Context,
): Promise<void> {
  if (main.id !== ROOT_CONVERSATION_ID) throw new Error("Return checkpoint requires main; the handoff was preserved.");
  const expected = await main.commit(async (tx) => {
    const active = (await tx.doc(DelegationDoc, main.id)).active;
    if (active?.phase !== "returned" || active.input.id !== id) throw new Error("No matching returned handoff; it was preserved.");
    const content = JSON.stringify({ active });
    parseReturnedDelegation(content);
    await ownedHandoff(tx, main.id, active);
    const barrier = await tx.doc(DelegateMainBarrierDoc, main.id);
    if (Object.keys(barrier).length !== 3 || barrier.sourceId !== id || barrier.admittedId !== null || barrier.submissionId !== null) {
      throw new Error("Return checkpoint requires the source barrier; the handoff was preserved.");
    }
    await checkpointDelegateInputs(tx, main.id, id);
    return content;
  }, context);
  await verifyCheckpointedInputs(main, storage, id, (active) => JSON.stringify({ active }) === expected, context);
}

/** Seal main and child admission first; a failed checkpoint or abort leaves the intent recoverable. */
export async function endDelegateNow(harness: Harness, main: Conversation, storage: Pick<Storage, "scanSubmissions">, id: string, reason: string, context: Context): Promise<boolean> {
  if (!await requestImmediateDelegateEnd(main, id, reason, context)) return false;
  return stopEndingDelegate(harness, main, storage, id, "person", context);
}

async function stopEndingDelegate(harness: Harness, main: Conversation, storage: Pick<Storage, "scanSubmissions">, id: string, cause: EndCause, context: Context): Promise<boolean> {
  const ending = await main.commit(async (tx) => {
    const active = (await tx.doc(DelegationDoc, main.id)).active;
    if (!matchesEnd(active, id, cause)) throw new Error("The ending handoff changed; it was preserved.");
    const owned = await ownedHandoff(tx, main.id, active);
    await upgradeEndingInputCheckpoint(tx, main.id, id);
    await checkpointDelegateInputs(tx, main.id, id);
    return owned;
  }, context);
  await verifyCheckpointedInputs(main, storage, id, (active) => matchesEnd(active, id, cause), context);
  if (ending.childId !== null) {
    const child = await harness.conversation(ending.childId, context);
    if (child === undefined) throw new Error("The delegate conversation is unavailable; the ending intent was preserved.");
    await child.abort(context); // Do not cross background-task boundaries.
  }
  await completeEnd(main, id, cause, context);
  return true;
}

/**
 * The host must invoke this only for its held-request notification and seal
 * admissions. The transaction checks a later request and a verified marker;
 * it cannot prove that the hook is still holding it or lock outside writers.
 */
export async function requestContextLimitDelegateEnd(main: Conversation, id: string, context: Context): Promise<boolean> {
  return main.commit(async (tx) => {
    const record = await tx.doc(DelegationDoc, main.id);
    const active = record.active;
    if (active?.input.id !== id) throw new Error("No matching active delegation.");
    if (active.phase === "returned" || (active.phase === "ending" && active.cause === undefined)) return false;
    const owned = await ownedHandoff(tx, main.id, active);
    if (owned.childId === null || !await hasDelegateLimitMarker(tx, main.id, owned.childId, owned.ownerId, id)) {
      throw new Error("No verified delegate context boundary; the handoff was preserved.");
    }
    if (active.phase === "ending") {
      if (!matchesEnd(active, id, "context-limit")) throw new Error("Invalid delegation ending intent; it was preserved.");
      return true;
    }
    if (active.phase !== "running") throw new Error("Delegate is not running at the context boundary.");
    const marker = await tx.doc(DelegateLimitDoc, owned.childId);
    const live = await tx.doc(LiveDoc, owned.childId);
    const task = live.run?.taskId === undefined ? undefined : await tx.task(live.run.taskId);
    const checkpoint = task?.state.status === "running" ? task.state.checkpoint : undefined;
    if (task?.kind !== "pi.generation" || task.conversationId !== owned.childId || task.abortRequested ||
        checkpoint === null || typeof checkpoint !== "object" || Array.isArray(checkpoint) || checkpoint.phase !== "request" ||
        !Number.isSafeInteger(checkpoint.cutoff) || (checkpoint.cutoff as number) < 1 ||
        (task.id === marker.taskId && checkpoint.cutoff === marker.cutoff)) {
      throw new Error("The delegate has no later held request; the handoff was preserved.");
    }
    requestContextLimitEnd(record, id);
    return true;
  }, context);
}

/** Seal input admission before invoking; a failed checkpoint or scan never aborts. */
export async function endDelegateAtContextLimit(harness: Harness, main: Conversation, storage: Pick<Storage, "scanSubmissions">, id: string, context: Context): Promise<boolean> {
  if (!await requestContextLimitDelegateEnd(main, id, context)) return false;
  return stopEndingDelegate(harness, main, storage, id, "context-limit", context);
}

/**
 * Recovery must run before any caller enables scheduling, with main and child
 * input admission sealed. Checkpoint their inputs before aborting the main run;
 * the checkpoint still needs transfer and replay. The abort cascades to the owned
 * child and withdraws queued child input. The caller must handle main inputs
 * and collapse before allowing new inference.
 */
export async function recoverImmediateDelegateEnd(harness: Harness, main: Conversation, storage: Pick<Storage, "scanSubmissions">, context: Context): Promise<boolean> {
  return recoverEnd(harness, main, storage, "person", context);
}

/** As for person-end recovery, but retain system-failure provenance. */
export async function recoverContextLimitDelegateEnd(harness: Harness, main: Conversation, storage: Pick<Storage, "scanSubmissions">, context: Context): Promise<boolean> {
  return recoverEnd(harness, main, storage, "context-limit", context);
}

async function recoverEnd(harness: Harness, main: Conversation, storage: Pick<Storage, "scanSubmissions">, cause: EndCause, context: Context): Promise<boolean> {
  if ((await harness.inspect(context)).scheduling !== "paused") throw new Error("Delegate-end recovery requires a paused scheduler.");
  const state = await main.commit(async (tx) => {
    const active = (await tx.doc(DelegationDoc, main.id)).active;
    if (active?.phase !== "ending") return null;
    if (cause === "person" && active.cause === "context-limit") return null;
    if (cause === "context-limit" && active.cause === undefined) return null;
    if ((cause === "person" && active.cause !== undefined) ||
        (cause === "context-limit" && (active.cause !== "context-limit" || active.reason !== CONTEXT_LIMIT_FAILURE))) {
      throw new Error("Invalid delegation ending intent; it was preserved.");
    }
    if (cause === "context-limit") {
      const owned = await ownedHandoff(tx, main.id, active);
      if (owned.childId === null || !await hasDelegateLimitMarker(tx, main.id, owned.childId, owned.ownerId, active.input.id)) {
        throw new Error("No verified delegate context boundary; the handoff was preserved.");
      }
    }
    const owner = await ownedHandoff(tx, main.id, active);
    const ownerTask = await tx.task(owner.ownerId);
    if (ownerTask === undefined) throw new Error("The delegate owner is missing; the ending intent was preserved.");
    const live = await tx.doc(LiveDoc, main.id);
    const runId = live.run?.taskId;
    if (runId === undefined) {
      if (ownerTask.state.status !== "terminal") throw new Error("The owning main run is missing; the ending intent was preserved.");
      await upgradeEndingInputCheckpoint(tx, main.id, active.input.id);
      await checkpointDelegateInputs(tx, main.id, active.input.id);
      return { id: active.input.id, runId: null };
    }
    let task = ownerTask;
    const seen = new Set<number>();
    while (task.id !== runId) {
      if (seen.has(task.id) || task.owner === undefined) throw new Error("The delegate is not owned by the active main run; the ending intent was preserved.");
      seen.add(task.id);
      const parent = await tx.task(task.owner);
      if (parent === undefined || parent.conversationId !== main.id) throw new Error("The delegate ownership chain is incomplete; the ending intent was preserved.");
      task = parent;
    }
    await upgradeEndingInputCheckpoint(tx, main.id, active.input.id);
    await checkpointDelegateInputs(tx, main.id, active.input.id);
    return { id: active.input.id, runId };
  }, context);
  if (state === null) return false;
  await verifyCheckpointedInputs(main, storage, state.id, (active) => matchesEnd(active, state.id, cause), context);
  if (state.runId !== null) {
    await harness.abortTask(state.runId, context); // Does not enable scheduling.
    await harness.waitForTask(state.runId, context); // Enables it after the mark is durable.
  }
  await completeEnd(main, state.id, cause, context);
  return true;
}
