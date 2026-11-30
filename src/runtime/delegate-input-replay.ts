/** Dormant staging of preserved main inputs before the delegate return is answered. */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { Context } from "@earendil-works/chord/context";
import { defineDoc, InboxDoc, LiveDoc, ROOT_CONVERSATION_ID, type Conversation, type ConversationId, type EntryId, type SubmissionId, type Tx, type UserInput } from "@earendil-works/pi-durable";
import { DelegateInputCheckpointDoc, parseInputCheckpoint, type InputCheckpoint } from "./delegate-inputs.js";
import { DelegateMainBarrierDoc, DelegationDoc, parseReturnedDelegation, returnedDelegationDigest, type DelegationRecord } from "./delegation-record.js";
import type { BrainStore, DelegateChildArchiveReceipt } from "./brain-store.js";

type ReplayReceipt = { handoffId: string | null; digest: string | null; submissions: number[] };
export const DelegateInputReplayDoc = defineDoc<ReplayReceipt>({
  kind: "carto.delegate-input-replay", version: 1, scope: "conversation", history: "latest", fork: "initial",
  initial: () => ({ handoffId: null, digest: null, submissions: [] }), checkpointWhen: () => true,
});

/** Pi-side marker of an archive checked under the Brain writer lock. */
export const DelegateChildArchiveMarkerDoc = defineDoc<{ receipt: DelegateChildArchiveReceipt | null }>({
  kind: "carto.delegate-child-archive-marker", version: 1, scope: "conversation", history: "latest", fork: "initial",
  initial: () => ({ receipt: null }), checkpointWhen: () => true,
});

/** A checked answer is recovery evidence, not permission to clear anything. */
export const DelegateChildReturnAnswerDoc = defineDoc<{
  answer: { receipt: DelegateChildArchiveReceipt; submissionId: number } | null;
  /** Present only after the checkpoint is atomically moved into recovery evidence. */
  checkpointBackup?: InputCheckpoint;
  /** Present only while the returned handoff is held in recovery evidence. */
  handoffBackup?: DelegationRecord;
}>({
  kind: "carto.delegate-child-return-answer", version: 1, scope: "conversation", history: "latest", fork: "initial",
  initial: () => ({ answer: null }), checkpointWhen: () => true,
});

export function clearedChildReturnAnswer(value: unknown): boolean {
  if (value === undefined) return true;
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === 1 && (value as { answer?: unknown }).answer === null;
}

/**
 * Record, but do not consume, a child checkpoint's Brain disposition. This is
 * not authorization by itself to stage, acknowledge, or delete inputs: archive
 * contents can change after the lock is released and must be rechecked.
 * The caller must supply the actual named destination, keep Pi scheduling and
 * admissions sealed, and avoid any Pi work that calls Brain while its lock is
 * held. A Pi commit may survive a subsequent Brain failure; retries compare it.
 */
export async function markDelegateChildArchive(
  brain: BrainStore, main: Conversation, generation: string, id: string, context: Context,
): Promise<void> {
  if (main.id !== ROOT_CONVERSATION_ID) throw new Error("Child archive marker requires main.");
  const checkpoint = await main.commit(async (tx) => {
    const value = await tx.doc(DelegateInputCheckpointDoc, main.id);
    return parseInputCheckpoint(JSON.stringify(value), id);
  }, context);
  await brain.withVerifiedDelegateChildArchive(generation, checkpoint, async (receipt) => {
    await main.commit(async (tx) => {
      const saved = await tx.doc(DelegateInputCheckpointDoc, main.id);
      const handoff = await tx.doc(DelegationDoc, main.id);
      const barrier = await tx.doc(DelegateMainBarrierDoc, main.id);
      const replay = await tx.doc(DelegateInputReplayDoc, main.id);
      const live = await tx.doc(LiveDoc, main.id);
      const inbox = await tx.doc(InboxDoc, main.id);
      const marker = await tx.doc(DelegateChildArchiveMarkerDoc, main.id);
      const answer = await tx.doc(DelegateChildReturnAnswerDoc, main.id);
      const active = parseReturnedDelegation(JSON.stringify(handoff)).active;
      if (!isDeepStrictEqual(saved, checkpoint) || active?.phase !== "returned" || active.input.id !== id ||
          receipt.handoffId !== id || receipt.handoffDigest !== returnedDelegationDigest(JSON.stringify(handoff)) ||
          checkpoint.inputs.some((input) => input.conversationId !== main.id && input.conversationId !== active.conversationId) ||
          Object.keys(barrier).length !== 3 || barrier.sourceId !== null || barrier.admittedId !== null || barrier.submissionId !== null ||
          !clearedInputReplay(replay) || !clearedChildReturnAnswer(answer) || live.run !== undefined || inbox.items.length !== 0) {
        throw new Error("Destination child archive marker conflicts with the checkpoint or handoff; recovery data was preserved.");
      }
      if (Object.keys(marker).length !== 1 || (marker.receipt !== null && !isDeepStrictEqual(marker.receipt, receipt))) {
        throw new Error("Destination child archive marker conflicts with the disposition; recovery data was preserved.");
      }
      marker.receipt = structuredClone(receipt);
    }, context);
  });
}

export function clearedChildArchiveMarker(value: unknown): boolean {
  if (value === undefined) return true;
  return value !== null && typeof value === "object" && !Array.isArray(value) &&
    Object.keys(value).length === 1 && (value as { receipt?: unknown }).receipt === null;
}

export function clearedInputCheckpoint(value: unknown): boolean {
  if (value === undefined) return true;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as InputCheckpoint;
  return Object.keys(value).length === 2 && record.handoffId === null && Array.isArray(record.inputs) && record.inputs.length === 0;
}
export function clearedInputReplay(value: unknown): boolean {
  if (value === undefined) return true;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const record = value as ReplayReceipt;
  return Object.keys(value).length === 3 && record.handoffId === null && record.digest === null && Array.isArray(record.submissions) && record.submissions.length === 0;
}

const digestOf = (checkpoint: InputCheckpoint) => createHash("sha256").update(JSON.stringify(checkpoint)).digest("hex");
const requestId = (digest: string, submissionId: number) => `carto.delegate-replay:${digest}:${submissionId}`;

type VerifiedChildArchive = { checkpoint: InputCheckpoint; disposition: DelegateChildArchiveReceipt; fromBackup?: boolean };

/** Check the receipt against actual committed Pi writes and their user entries. */
async function validateReceipt(tx: Tx, mainId: ConversationId, id: string, child?: VerifiedChildArchive): Promise<{ checkpoint: InputCheckpoint; inputs: InputCheckpoint["inputs"]; receipt: ReplayReceipt; digest: string }> {
  const saved = await tx.doc(DelegateInputCheckpointDoc, mainId);
  const backupAnswer = child?.fromBackup ? await tx.doc(DelegateChildReturnAnswerDoc, mainId) : undefined;
  if (child?.fromBackup && (!clearedInputCheckpoint(saved) || backupAnswer?.checkpointBackup === undefined ||
      Object.keys(backupAnswer).length !== 2)) {
    throw new Error("Delegate checkpoint recovery evidence conflicts; all data was preserved.");
  }
  const checkpoint = child?.fromBackup ? backupAnswer!.checkpointBackup! : saved;
  parseInputCheckpoint(JSON.stringify(checkpoint), id);
  if (child === undefined && checkpoint.inputs.some((input) => input.conversationId !== mainId)) {
    throw new Error("Delegate child inputs cannot be staged as main inputs; the checkpoint was preserved.");
  }
  if (child !== undefined) {
    const marker = await tx.doc(DelegateChildArchiveMarkerDoc, mainId);
    const handoff = await tx.doc(DelegationDoc, mainId);
    const active = parseReturnedDelegation(JSON.stringify(handoff)).active;
    if (mainId !== ROOT_CONVERSATION_ID || !isDeepStrictEqual(checkpoint, child.checkpoint) ||
        Object.keys(marker).length !== 1 || !isDeepStrictEqual(marker.receipt, child.disposition) ||
        child.disposition.handoffId !== id || child.disposition.checkpointDigest !== digestOf(checkpoint) ||
        child.disposition.handoffDigest !== returnedDelegationDigest(JSON.stringify(handoff)) ||
        active?.phase !== "returned" || active.input.id !== id ||
        checkpoint.inputs.some((input) => input.conversationId !== mainId && input.conversationId !== active.conversationId)) {
      throw new Error("Child archive marker conflicts with the checkpoint or handoff; all data was preserved.");
    }
    const answer = await tx.doc(DelegateChildReturnAnswerDoc, mainId);
    if (!clearedChildReturnAnswer(answer)) {
      const barrier = await tx.doc(DelegateMainBarrierDoc, mainId);
      const submission = barrier.submissionId === null ? undefined : await tx.submission(barrier.submissionId as SubmissionId);
      if (Object.keys(answer).length !== (child.fromBackup ? 2 : 1) || Object.keys(barrier).length !== 3 || barrier.sourceId !== null ||
          barrier.admittedId === null || !Number.isSafeInteger(barrier.submissionId) || (barrier.submissionId ?? 0) < 1 ||
          !isDeepStrictEqual(answer.answer, { receipt: child.disposition, submissionId: barrier.submissionId }) ||
          submission?.type !== "input" || submission.conversationId !== mainId || submission.status !== "done") {
        throw new Error("Delegate answer evidence conflicts; all data was preserved.");
      }
    }
  }
  const inputs = child === undefined ? checkpoint.inputs : checkpoint.inputs.filter((input) => input.conversationId === mainId);
  const receipt = await tx.doc(DelegateInputReplayDoc, mainId);
  const digest = digestOf(checkpoint);
  if (Object.keys(receipt).length !== 3 || receipt.handoffId !== id || receipt.digest !== digest || !Array.isArray(receipt.submissions) || receipt.submissions.length > inputs.length) {
    throw new Error("Delegate input staging receipt conflicts with the checkpoint; both were preserved.");
  }
  for (let index = 0; index < receipt.submissions.length; index++) {
    const input = inputs[index]!;
    const recorded = receipt.submissions[index]!;
    if (!Number.isSafeInteger(recorded) || recorded <= 0) throw new Error("Invalid delegate input staging receipt; it was preserved.");
    const submission = await tx.submission(recorded as SubmissionId);
    if (submission?.type !== "write" || submission.conversationId !== mainId || submission.status !== "done" || submission.requestId !== requestId(digest, input.submissionId)) {
      throw new Error("A staged delegate input submission conflicts with its receipt; it was preserved.");
    }
    const entry = await tx.entry(submission.entry);
    const message = entry?.model?.[0];
    if (entry?.conversationId !== mainId || entry.kind !== input.entry.kind || JSON.stringify(entry.data) !== JSON.stringify(input.entry.data) ||
        entry.model?.length !== 1 || message?.role !== "user" || JSON.stringify(message.content) !== JSON.stringify(input.content)) {
      throw new Error("A staged delegate input entry conflicts with its checkpoint; it was preserved.");
    }
  }
  return { checkpoint, inputs, receipt, digest };
}

/** Require a complete, checked staging whenever a checkpoint is present. */
export async function requireStagedDelegateInputs(tx: Tx, mainId: ConversationId, id: string): Promise<boolean> {
  return requireStagedInputs(tx, mainId, id);
}

async function requireStagedInputs(tx: Tx, mainId: ConversationId, id: string, child?: VerifiedChildArchive): Promise<boolean> {
  if (child !== undefined) {
    const checked = await validateReceipt(tx, mainId, id, child);
    if (checked.receipt.submissions.length !== checked.inputs.length) throw new Error("Delegate input staging is incomplete; the checkpoint was preserved.");
    return true;
  }
  if (!clearedChildArchiveMarker(await tx.doc(DelegateChildArchiveMarkerDoc, mainId))) {
    throw new Error("Child archive marker awaits reconciliation; the checkpoint was preserved.");
  }
  if (!clearedChildReturnAnswer(await tx.doc(DelegateChildReturnAnswerDoc, mainId))) {
    throw new Error("Delegate answer evidence awaits reconciliation; all data was preserved.");
  }
  const checkpoint = await tx.doc(DelegateInputCheckpointDoc, mainId);
  const receipt = await tx.doc(DelegateInputReplayDoc, mainId);
  if (clearedInputCheckpoint(checkpoint)) {
    if (!clearedInputReplay(receipt)) throw new Error("Delegate input staging lacks its checkpoint; it was preserved.");
    return false;
  }
  const checked = await validateReceipt(tx, mainId, id);
  if (checked.receipt.submissions.length !== checked.checkpoint.inputs.length) {
    throw new Error("Delegate input staging is incomplete; the checkpoint was preserved.");
  }
  return true;
}

/** Bounds and receipt for a Pi-derived context check; not a writer lock. */
export type StagedDelegateContext = { tail: EntryId | undefined; head: EntryId | undefined; fingerprint: string };

/**
 * Check that every staged input is actually still visible, unedited, in Pi's
 * derived context. A raw entry and a done write submission alone are not proof:
 * a later Pi edit or head reset can omit or replace their contributions. The
 * caller must seal all destination context writers from staging through the
 * answer and acknowledgement, and prevent other request hooks changing it.
 * Bounds and receipt are checked again on the transaction line; they detect
 * changes but cannot lock external writers or prove what the model received.
 */
export async function captureStagedDelegateContext(main: Conversation, id: string, context: Context): Promise<StagedDelegateContext | undefined> {
  return captureStagedContext(main, id, context);
}

async function captureStagedContext(main: Conversation, id: string, context: Context, child?: VerifiedChildArchive): Promise<StagedDelegateContext | undefined> {
  const before = await main.commit(async (tx) => {
    if (!await requireStagedInputs(tx, main.id, id, child)) return undefined;
    const checked = await validateReceipt(tx, main.id, id, child);
    const entries: EntryId[] = [];
    for (const recorded of checked.receipt.submissions) {
      const submission = await tx.submission(recorded as SubmissionId);
      if (submission?.type !== "write" || submission.status !== "done") throw new Error("A staged delegate input is unavailable; it was preserved.");
      entries.push(submission.entry);
    }
    return {
      tail: await tx.latestEntryId(main.id), head: (await tx.latestHeadMarker(main.id))?.id,
      fingerprint: JSON.stringify([checked.checkpoint, checked.receipt]), entries,
      inputs: JSON.parse(JSON.stringify(checked.inputs)) as InputCheckpoint["inputs"],
    };
  }, context);
  if (before === undefined) return undefined;
  const view = await main.context(context, before.tail === undefined ? undefined : { at: before.tail });
  if (view.head?.id !== before.head || view.entries.length !== view.contributions.length) {
    throw new Error("Staged delegate input context changed; it was preserved.");
  }
  for (const [index, entryId] of before.entries.entries()) {
    const positions = view.entries.flatMap((entry, position) => entry.id === entryId ? [position] : []);
    const contribution = positions.length === 1 ? view.contributions[positions[0]!] : undefined;
    const input = before.inputs[index]!;
    if (contribution?.length !== 1 || contribution[0]?.role !== "user" || !isDeepStrictEqual(contribution[0].content, input.content)) {
      throw new Error("A staged delegate input is absent or edited in the active context; it was preserved.");
    }
  }
  const proof = { tail: before.tail, head: before.head, fingerprint: before.fingerprint };
  await main.commit((tx) => requireStagedContext(tx, main.id, id, proof, child), context);
  return proof;
}

/** Recheck the captured Pi context's bounds and receipt on the commit line. */
export async function requireStagedDelegateContext(tx: Tx, mainId: ConversationId, id: string, proof: StagedDelegateContext | undefined): Promise<void> {
  return requireStagedContext(tx, mainId, id, proof);
}

async function requireStagedContext(tx: Tx, mainId: ConversationId, id: string, proof: StagedDelegateContext | undefined, child?: VerifiedChildArchive): Promise<void> {
  if (proof === undefined) {
    if (await requireStagedInputs(tx, mainId, id, child)) throw new Error("Delegate input staging changed; it was preserved.");
    return;
  }
  if (!await requireStagedInputs(tx, mainId, id, child)) throw new Error("Delegate input staging changed; it was preserved.");
  const checked = await validateReceipt(tx, mainId, id, child);
  if (JSON.stringify([checked.checkpoint, checked.receipt]) !== proof.fingerprint ||
      await tx.latestEntryId(mainId) !== proof.tail || (await tx.latestHeadMarker(mainId))?.id !== proof.head) {
    throw new Error("Staged delegate input context changed; it was preserved.");
  }
}

/**
 * Check a complete mixed staging and its Pi-derived context under the Brain
 * archive lock, then run a Pi operation which must call the supplied check on
 * its commit line. The callback and check must not escape or call Brain; the
 * host must seal Pi admissions/context writers and supply the actual store's
 * generation. The check expires on return and does not prove what a model saw.
 */
export async function withStagedMainInputsAndChildArchive<T>(
  brain: BrainStore, main: Conversation, generation: string, id: string, context: Context,
  use: (check: (tx: Tx) => Promise<void>) => Promise<T>,
): Promise<T> {
  if (main.id !== ROOT_CONVERSATION_ID) throw new Error("Delegate input staging requires main.");
  const checkpoint = await main.commit(async (tx) => parseInputCheckpoint(JSON.stringify(await tx.doc(DelegateInputCheckpointDoc, main.id)), id), context);
  return brain.withVerifiedDelegateChildArchive(generation, checkpoint, (disposition) =>
    withCheckedStagedChildContext(main, id, context, checkpoint, disposition, use), { requireNoPendingRestores: true });
}

/**
 * Pi-only part of the mixed context check. Caller must already hold Brain's
 * lock and have verified the supplied checkpoint and disposition there, with
 * no pending restores. It must seal Pi writers and never call Brain from use.
 */
export async function withCheckedStagedChildContext<T>(
  main: Conversation, id: string, context: Context, checkpoint: InputCheckpoint, disposition: DelegateChildArchiveReceipt,
  use: (check: (tx: Tx) => Promise<void>) => Promise<T>, fromBackup = false,
): Promise<T> {
  if (main.id !== ROOT_CONVERSATION_ID) throw new Error("Delegate input staging requires main.");
  const child = { checkpoint, disposition, fromBackup };
  const proof = await captureStagedContext(main, id, context, child);
  if (proof === undefined) throw new Error("Delegate input staging is missing; the checkpoint was preserved.");
  let active = true;
  try {
    return await use(async (tx) => {
      if (!active) throw new Error("Child archive context check has expired; all data was preserved.");
      await requireStagedContext(tx, main.id, id, proof, child);
    });
  } finally { active = false; }
}

/**
 * Stage at most one input. A false result means staging is complete. The host
 * must seal other admission and ensure no work is running while this operates;
 * submit(tx) enables Pi scheduling even though these writes start no run.
 */
export async function stageNextDelegateInput(main: Conversation, id: string, context: Context): Promise<boolean> {
  if (main.id !== ROOT_CONVERSATION_ID) throw new Error("Delegate input staging requires main.");
  return main.commit((tx) => stageNextInput(tx, main, id), context);
}

/**
 * Stage only main inputs from a mixed checkpoint, one durable write per call.
 * The complete checkpoint and child marker stay intact and the Brain verifies
 * the archive under its writer lock on every call. This is not return admission
 * or acknowledgement. The host must seal Pi scheduling, admissions and
 * context writers, and must not invoke Brain from work blocked on this Pi line.
 * The named generation must be the actual store backing `main`.
 */
export async function stageNextMainInputWithChildArchive(
  brain: BrainStore, main: Conversation, generation: string, id: string, context: Context,
): Promise<boolean> {
  if (main.id !== ROOT_CONVERSATION_ID) throw new Error("Delegate input staging requires main.");
  const checkpoint = await main.commit(async (tx) => parseInputCheckpoint(JSON.stringify(await tx.doc(DelegateInputCheckpointDoc, main.id)), id), context);
  return brain.withVerifiedDelegateChildArchive(generation, checkpoint, (disposition) =>
    main.commit((tx) => stageNextInput(tx, main, id, { checkpoint, disposition }), context), { requireNoPendingRestores: true });
}

async function stageNextInput(tx: Tx, main: Conversation, id: string, child?: VerifiedChildArchive): Promise<boolean> {
    const handoff = (await tx.doc(DelegationDoc, main.id)).active;
    const barrier = await tx.doc(DelegateMainBarrierDoc, main.id);
    if (handoff?.phase !== "returned" || handoff.input.id !== id || Object.keys(barrier).length !== 3 || barrier.sourceId !== null || barrier.admittedId !== null || barrier.submissionId !== null) {
      throw new Error("Delegate input staging requires the matching unadmitted destination return.");
    }
    const live = await tx.doc(LiveDoc, main.id);
    const inbox = await tx.doc(InboxDoc, main.id);
    if (live.run !== undefined || inbox.items.length !== 0) throw new Error("Main must be idle with an empty inbox before staging delegate inputs.");
    const checkpoint = await tx.doc(DelegateInputCheckpointDoc, main.id);
    parseInputCheckpoint(JSON.stringify(checkpoint), id);
    if (child === undefined && checkpoint.inputs.some((input) => input.conversationId !== main.id)) {
      throw new Error("Delegate child inputs cannot be staged as main inputs; the checkpoint was preserved.");
    }
    if (child === undefined && !clearedChildArchiveMarker(await tx.doc(DelegateChildArchiveMarkerDoc, main.id))) {
      throw new Error("Child archive marker awaits reconciliation; the checkpoint was preserved.");
    }
    if (child === undefined && !clearedChildReturnAnswer(await tx.doc(DelegateChildReturnAnswerDoc, main.id))) {
      throw new Error("Delegate answer evidence awaits reconciliation; all data was preserved.");
    }
    const receipt = await tx.doc(DelegateInputReplayDoc, main.id);
    const digest = digestOf(checkpoint);
    if (clearedInputReplay(receipt)) {
      receipt.handoffId = id;
      receipt.digest = digest;
    }
    const checked = await validateReceipt(tx, main.id, id, child);
    const input = checked.inputs[checked.receipt.submissions.length];
    if (input === undefined) return false;
    const key = requestId(digest, input.submissionId);
    if (await tx.submissionByRequest(main.id, key) !== undefined) throw new Error("Delegate input request identity is already in use; it was preserved.");
    const submission = await main.submit(tx, {
      type: "write", requestId: key,
      entry: {
        kind: input.entry.kind,
        ...(input.entry.data === undefined ? {} : { data: input.entry.data }),
        model: [{ role: "user", content: input.content as unknown as UserInput, timestamp: Date.now() }],
      },
    });
    receipt.submissions.push(submission);
    return true;
}
