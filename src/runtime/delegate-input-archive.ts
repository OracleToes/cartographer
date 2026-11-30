/** Child checkpoint input archive preparation and bound-sweep checks. */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { ROOT_CONVERSATION_ID } from "@earendil-works/pi-durable";
import { userText } from "../domain/chat-identity.js";
import type { Archive, ArchivedItem, IncomingItem } from "../domain/archive.js";
import type { BrainWrite } from "../domain/brain.js";
import type { CartoBrain } from "../domain/records.js";
import type { Projection } from "../domain/projection.js";
import { parseInputCheckpoint, type InputCheckpoint, type UnansweredSubmission } from "./delegate-inputs.js";
import type { ReturnSweepInput } from "./delegate-sweep-inputs.js";

/** Archive identities named by a checked child checkpoint, in digest order. */
export function childInputArchiveIds(checkpoint: InputCheckpoint, generation: string): string[] {
  const checked = parseInputCheckpoint(JSON.stringify(checkpoint), checkpoint.handoffId ?? "");
  const child = checked.inputs.filter((input) => input.conversationId !== ROOT_CONVERSATION_ID);
  const ids = new Set<string>();
  for (const input of child) {
    ids.add(`${generation}:submission:${input.submissionId}:x0`);
    const data = input.entry.data;
    if (input.entry.kind === "carto.user" && data !== null && typeof data === "object" && !Array.isArray(data) && "chatRecordId" in data && typeof data.chatRecordId === "string") {
      ids.add(`record:chat:${data.chatRecordId}`);
    }
  }
  return [...ids].sort();
}

/** Hash the selected archive contents, not mutable pin, mark or grace metadata. */
export function archiveRowsDigest(ids: readonly string[], items: readonly (IncomingItem | ArchivedItem)[]): string {
  const selected = ids.map((id) => {
    const matches = items.filter((item) => item.id === id);
    if (matches.length !== 1) throw new Error("Child input archive receipt is missing or ambiguous; recovery data was preserved.");
    // Archive metadata is assigned by Brain after the bound sweep is checked.
    const { id: itemId, layer, ephemeral, record } = matches[0]!;
    return { id: itemId, layer, ...(ephemeral === undefined ? {} : { ephemeral }), ...(record === undefined ? {} : { record }) };
  });
  return createHash("sha256").update(JSON.stringify(selected)).digest("hex");
}

/** Hash only the archive rows selected by this checkpoint, in deterministic order. */
export function childInputArchiveDigest(checkpoint: InputCheckpoint, generation: string, items: readonly (IncomingItem | ArchivedItem)[]): string | undefined {
  const ids = childInputArchiveIds(checkpoint, generation);
  return ids.length === 0 ? undefined : archiveRowsDigest(ids, items);
}

/** Prepare candidates from inspected inputs; this does not commit or seal the source. */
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
 * Check that a bound sweep retains every child input and moves its identified
 * Chat record out of main. This checks the committed values, not source
 * authenticity or a writer seal. The terminal inventory is Pi's checked scan.
 */
export function requireChildInputArchive(
  checkpoint: InputCheckpoint, childId: number | null, generation: string, now: number,
  terminals: readonly UnansweredSubmission[], expected: { brain: CartoBrain; archive: Archive },
  incoming: readonly IncomingItem[], writes: readonly { write: BrainWrite; now: number }[], projection: Projection,
): void {
  const checked = parseInputCheckpoint(JSON.stringify(checkpoint), checkpoint.handoffId ?? "");
  const child = checked.inputs.filter((input) => input.conversationId !== ROOT_CONVERSATION_ID);
  const candidates = incoming.filter((item) => item.ephemeral?.source?.version === 2);
  if (child.some((input) => input.conversationId !== childId) || candidates.length !== child.length) {
    throw new Error("Child input archive is incomplete or belongs to another task; the sweep was not committed.");
  }
  const chatIds = new Set<string>();
  for (const input of child) {
    const matches = candidates.filter((item) => item.ephemeral?.source?.version === 2 && item.ephemeral.source.submissionId === input.submissionId);
    const item = matches[0];
    const source = item?.ephemeral?.source;
    if (matches.length !== 1 || source?.version !== 2) throw new Error("Child input archive identity conflicts; the sweep was not committed.");
    const terminal = terminals.filter((record) => record.id === input.submissionId);
    if (source.status === "unanswered") {
      const record = terminal[0];
      if (terminal.length !== 1 || record?.type !== "input" || record.conversationId !== input.conversationId ||
          (source.entryId === null ? record.entry !== undefined : record.entry !== source.entryId)) {
        throw new Error("Child input archive conflicts with terminal evidence; the sweep was not committed.");
      }
    } else if (terminal.length !== 0) throw new Error("Child input archive conflicts with terminal evidence; the sweep was not committed.");
    const single: InputCheckpoint = { handoffId: checked.handoffId, inputs: [input] };
    const link: ReturnSweepInput = { submissionId: input.submissionId, conversationId: input.conversationId,
      placement: input.placement, status: source.status, entryId: source.entryId, active: false, contentVerified: source.contentVerified };
    const rebuilt = prepareChildInputArchive(single, [link], generation, now)[0];
    if (!isDeepStrictEqual(item, rebuilt)) throw new Error("Child input archive differs from its checkpoint; the sweep was not committed.");
    const data = input.entry.data;
    if (input.entry.kind !== "carto.user" || data === null || typeof data !== "object" || Array.isArray(data) || !("chatRecordId" in data)) continue;
    const id = data.chatRecordId;
    if (typeof id !== "string" || !id || chatIds.has(id)) throw new Error("Child input Chat identity is invalid or repeated; the sweep was not committed.");
    chatIds.add(id);
    const records = expected.brain.chat.filter((record) => record.id === id);
    const archived = incoming.filter((candidate) => candidate.id === `record:chat:${id}`);
    const record = records[0];
    const touching = writes.filter(({ write }) =>
      (write.kind === "chat.record" && write.record.id === id) || (write.kind === "chat.update" && write.id === id) ||
      ((write.kind === "delete" || write.kind === "mark.set" || write.kind === "mark.clear") && write.target === "chat" && write.id === id));
    if (records.length !== 1 || record?.author !== "user" || record.text !== userText(input.content) || record.mark !== undefined ||
        expected.archive.items.some((candidate) => candidate.record?.kind === "chat" && candidate.record.value.id === id) ||
        archived.length !== 1 || !isDeepStrictEqual(archived[0], { id: `record:chat:${id}`, layer: "record", record: { kind: "chat", value: record } }) ||
        touching.length !== 1 || touching[0]?.now !== now || !isDeepStrictEqual(touching[0].write, { kind: "delete", target: "chat", id }) ||
        projection.chatIds.includes(id)) {
      throw new Error("Child input Chat archive conflicts; the sweep was not committed.");
    }
  }
}
