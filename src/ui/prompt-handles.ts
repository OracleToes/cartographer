/**
 * The prompt's ephemeral handles (§5.4), the same in both views.
 *
 * Brain records are handled by the Brain's own table (`A`, `L`, `C`). Everything
 * else in the prompt is ephemeral — reasoning, the agent's plain text, tool
 * calls, their results — and has no record to hold a handle, so it is numbered
 * once, when it lands, from the generation's log (`HandleNumbering`): `X` is one
 * ephemeral item and `R` is a tool call's result, with `S` for the shell,
 * because a bash result is quoted far more than it is cited. A number is never
 * moved or reused: removing an item leaves every other handle where it was, so a
 * handle means the same thing in the transcript, in the Context view and in the
 * agent's own prompt, where a result carries its handle as a stamp.
 *
 * The person's message is its Chat record, so its handle is that record's `C`:
 * it is stamped on the message when it is admitted and read back from there.
 * Only a message that is not a Chat record (a restored item, a skill's page) is
 * an ephemeral item and takes an `X`.
 *
 * A result is its own item and its own handle: it arrives in the prefill as a
 * message of its own (§5.2), and pinning it pins the result rather than the call
 * that asked for it (§5.5).
 */

/** One item the prompt holds, in prompt order. */
import { stampHandleOf, userText } from "../domain/chat-identity.js";
import { EMPTY_BASE, HandleNumbering, advanceBase, partKeysOf, stampOfResult, type HandleBase } from "../domain/item-handles.js";
import { footerOfParts, stripFooterParts } from "../domain/state-footer.js";
import type { PinnedEphemeral } from "../domain/records.js";
import { isStateBlockText } from "../domain/state-block.js";
import { ephemeralItemId, readSliceOf } from "../runtime/collapse.js";
import type { ContextStateMessage, ContextWorkItem } from "./context-view.js";

export interface PromptItem {
  kind: "person" | "call" | "result" | "reasoning" | "text";
  /** The view's own row id, which is what a handle is looked up by. */
  key: string;
  /**
   * The item's stable handle: a person's message's `C` (when it carries one), a
   * landed item's `X`, `R` or `S`. Undefined only for an orphan with no call.
   */
  handle?: string | undefined;
  /** For a call: the handle its result has (or will have). */
  answer?: string | undefined;
  /** For a result: the `X` of the call it answers. */
  of?: string | undefined;
  /** For a person's message that is no Chat record (restored, a skill's page): it counts as `X`. */
  numbered?: boolean | undefined;
  /** Stable sweep identity and content, when this is a landed item. */
  item?: PinnedEphemeral | undefined;
  /** For a result: the tool that produced it. `bash` takes `S`; everything else `R`. */
  tool?: string | undefined;
}

export interface PromptContextEntry {
  id?: number | undefined;
  kind?: string | undefined;
  model?: unknown;
  /** The entry's original model, when `model` is its (possibly edited) contribution; the numbering reads this one. */
  rawModel?: unknown;
  partKeys?: readonly string[] | undefined;
}

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object";

const MISSING_RESULT_TEXT = "Tool result unavailable: history ends before this call completed.";

/**
 * The entries in the order the request sends them. pi-durable's own
 * `orderToolResults` decides that order but is not exported, so it is mirrored
 * here: an entry's first message stands for it, an entry with none (an omitted
 * result) is left out, each assistant message's results are taken from
 * anywhere before the next assistant message and put directly after it in call
 * order, a call with no result gets the synthesized "unavailable" result (a
 * stand-in entry with a negative id), and a duplicate or unmatched result is
 * dropped. Handles, the Context view and its payload all read this order.
 */
export function wireOrdered<T extends PromptContextEntry>(entries: readonly T[]): T[] {
  const messageOf = (entry: T): Record<string, unknown> | undefined => {
    const model = entry.model;
    const message: unknown = Array.isArray(model) ? model[0] : undefined;
    return object(message) ? message : undefined;
  };
  const out: T[] = [];
  let stand = 0;
  for (const [index, entry] of entries.entries()) {
    const message = messageOf(entry);
    if (message === undefined) { if (!Array.isArray(entry.model)) out.push(entry); continue; }
    if (message.role === "toolResult") continue;
    out.push(entry);
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    const calls = message.content.filter((part: unknown): part is { id: string; name?: unknown } => object(part) && part.type === "toolCall" && typeof part.id === "string");
    if (calls.length === 0) continue;
    const found = new Map<string, T>();
    for (let next = index + 1; next < entries.length; next += 1) {
      const candidate = entries[next];
      if (candidate === undefined) break;
      const m = messageOf(candidate);
      if (m?.role === "assistant") break;
      if (m?.role === "toolResult" && typeof m.toolCallId === "string" && !found.has(m.toolCallId)) found.set(m.toolCallId, candidate);
    }
    for (const call of calls) {
      stand -= found.has(call.id) ? 0 : 1;
      out.push(found.get(call.id) ?? ({
        id: stand,
        kind: "pi.tool-result",
        model: [{ role: "toolResult", toolCallId: call.id, toolName: call.name, content: [{ type: "text", text: MISSING_RESULT_TEXT }], isError: true, details: { reason: "missing_result" }, timestamp: message.timestamp }],
      } as unknown as T));
    }
  }
  return out;
}

/** Landed items in prompt order, with the same identities the collapse sweep uses. */
export function promptItemsOf(given: readonly PromptContextEntry[], generation: string, base: HandleBase = EMPTY_BASE): PromptItem[] {
  // Numbered in log order over every entry, an omitted one included: its numbers stay taken.
  const numbering = new HandleNumbering(base);
  for (const entry of given) numbering.feed(entry);
  // A result that is in the log but whose contribution was omitted is gone, not
  // pending: the stand-in the prompt writes for it is no item and has no handle.
  const landed = new Set<string>();
  for (const entry of given) {
    const raw = Array.isArray(entry.rawModel ?? entry.model) ? (entry.rawModel ?? entry.model) as unknown[] : [];
    const first = raw[0];
    if (object(first) && first.role === "toolResult" && typeof first.toolCallId === "string") landed.add(first.toolCallId);
  }
  const entries = wireOrdered(given);
  const callHandles = new Map<string, { x: string; result: string }>();
  const calls = new Map<string, { name: string; path?: string | undefined; offset?: number; limit?: number }>();
  for (const entry of entries) {
    const message = Array.isArray(entry.model) ? entry.model[0] : undefined;
    if (!object(message) || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (!object(part) || part.type !== "toolCall" || typeof part.id !== "string" || typeof part.name !== "string") continue;
      const path = object(part.arguments) && typeof part.arguments.path === "string" ? part.arguments.path : undefined;
      calls.set(part.id, { name: part.name, path, ...(part.name === "read" ? readSliceOf(part.arguments) : {}) });
    }
  }
  const items: PromptItem[] = [];
  for (const entry of entries) {
    const message = Array.isArray(entry.model) ? entry.model[0] : undefined;
    if (!object(message)) continue;
    const id = entry.id ?? 0;
    const createdAt = typeof message.timestamp === "number" ? message.timestamp : 0;
    const make = (key: string, kind: PinnedEphemeral["kind"], text: string, entity?: PinnedEphemeral["entity"]): PinnedEphemeral => ({
      id: ephemeralItemId(generation, id, key), kind, text, createdAt, pinned: "agent", ...(entity === undefined ? {} : { entity }),
    });
    if (message.role === "user") {
      const text = userText(message.content);
      if (!text.trim() || isStateBlockText(text)) continue;
      // A restored item or a skill's page is not a Chat record, so it is an ephemeral item like any other.
      const numbered = entry.kind === "carto.restored" || entry.kind === "carto.skill";
      const stamped = stampHandleOf(message.content);
      const handle = numbered ? numbering.ownHandle(entry.id) : stamped;
      const personItem = make("x0", "personMessage", text);
      items.push({ kind: "person", key: String(id), item: numbered && handle !== undefined ? { ...personItem, handle } : personItem, ...(handle === undefined ? {} : { handle }), ...(numbered ? { numbered } : {}) });
    } else if (message.role === "assistant" && Array.isArray(message.content)) {
      const keys = entry.partKeys ?? partKeysOf(message.content);
      message.content.forEach((part: unknown, index: number) => {
        if (!object(part)) return;
        const stable = entry.partKeys?.[index];
        const key = `${id}-${index}`;
        const handle = numbering.partHandle(entry.id, keys[index] ?? "");
        const named = handle === undefined ? {} : { handle };
        // The handle rides on the item, so a pin made from it keeps the number it landed with.
        const held = (value: PinnedEphemeral): PinnedEphemeral => (handle === undefined ? value : { ...value, handle });
        if (part.type === "thinking" && typeof part.thinking === "string") {
          items.push({ kind: "reasoning", key, ...named, ...(stable === undefined ? {} : { item: held(make(stable, "reasoning", part.thinking)) }) });
        } else if (part.type === "text" && typeof part.text === "string") {
          items.push({ kind: "text", key, ...named, ...(stable === undefined ? {} : { item: held(make(stable, "plainText", part.text)) }) });
        } else if (part.type === "toolCall" && typeof part.id === "string" && typeof part.name === "string") {
          const text = `${part.name} ${JSON.stringify(part.arguments ?? {})}`;
          const reserved = numbering.callHandles(entry.id, part.id);
          if (reserved !== undefined) callHandles.set(part.id, reserved);
          items.push({ kind: "call", key, ...named, ...(reserved === undefined ? {} : { answer: reserved.result }), ...(stable === undefined ? {} : { item: held(make(stable, "toolCall", text, { callId: part.id, tool: part.name })) }) });
        }
      });
    } else if (message.role === "toolResult") {
      const callId = typeof message.toolCallId === "string" ? message.toolCallId : undefined;
      if (typeof id === "number" && id < 0 && callId !== undefined && landed.has(callId)) continue;
      const call = callId === undefined ? undefined : calls.get(callId);
      const text = Array.isArray(message.content) ? (stripFooterParts(message.content, { details: message.details }) as unknown[]).flatMap((part: unknown) => object(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : []).join("\n") : typeof message.content === "string" ? stripFooterParts(message.content, { details: message.details }) : "";
      // A sliced `read` keeps its slice, so a pin on it is re-read as that slice (§5.5).
      const slice = call === undefined ? {} : { ...(call.offset === undefined ? {} : { offset: call.offset }), ...(call.limit === undefined ? {} : { limit: call.limit }) };
      const entity = callId === undefined ? undefined : { callId, tool: call?.name, path: call?.path, ...slice };
      const containsImage = Array.isArray(message.content) && message.content.some((part: unknown) => object(part) && part.type === "image");
      // The stamp the result carries is what the agent was shown; the reservation is the same number for a result that has none.
      const stamp = stampOfResult(message.content, message.details);
      const reserved = callId === undefined ? undefined : callHandles.get(callId);
      const handle = stamp?.handle ?? reserved?.result;
      const item = make("r", call?.name === "read" ? "readResult" : "toolResult", containsImage ? [text, "[image]"].filter(Boolean).join("\n") : text, entity);
      const kept = handle === undefined ? item : { ...item, handle };
      const of = stamp?.call ?? reserved?.x;
      items.push({ kind: "result", key: String(id), tool: call?.name, ...(handle === undefined ? {} : { handle }), ...(of === undefined ? {} : { of }), item: containsImage ? { ...kept, containsImage: true } : kept });
    }
  }
  return items;
}

export interface PromptHandles {
  /** `X1`, `X2`… for one ephemeral item, by its row id. */
  ephemeral: (key: string) => string | undefined;
  /** `R1` for a tool result, `S1` for a shell result, by the result's row id. */
  result: (key: string) => string | undefined;
  /**
   * `P A3` for a pin, by the handle of the entry it marks (§5.4).
   *
   * A pin is named by what it marks, not by a number of its own: it is the same
   * pin whether it is read in the block, in the head, or over an archived item,
   * and `P A3` says which entry without a second table to look it up in.
   */
  pin: (entryHandle: string) => string;
}

/**
 * A pin's handle: the pin's letter and the handle of the entry it marks (§5.4).
 * One function, because the block, the transcript and the Context view all show
 * the same pin and must show the same name for it.
 */
export function pinHandle(entryHandle: string): string {
  return `P ${entryHandle}`;
}

/** A completed transcript tool row names its result; an unfinished call names itself. */
export function toolRowHandle(handles: PromptHandles, callKey: string, resultKey?: string): string | undefined {
  return (resultKey === undefined ? undefined : handles.result(resultKey)) ?? handles.ephemeral(callKey);
}

/**
 * The handles of landed items, by row key and by sweep identity. Each item's
 * own handle was given by the generation's numbering, so this only reads it:
 * nothing here counts, and nothing moves when an item goes.
 */
export function promptHandles(items: readonly PromptItem[]): PromptHandles {
  const ephemeral = new Map<string, string>();
  const results = new Map<string, string>();
  for (const item of items) {
    // A person's message is a Chat record and holds its `C`, not a number here.
    if (item.kind === "person" && item.numbered !== true) continue;
    if (item.handle === undefined) continue;
    const into = item.kind === "result" ? results : ephemeral;
    into.set(item.key, item.handle);
    if (item.item !== undefined) into.set(item.item.id, item.handle);
  }
  return {
    ephemeral: (key) => ephemeral.get(key),
    result: (key) => results.get(key),
    pin: pinHandle,
  };
}

/** What the Context view shows of a log: the entries as the request sends them, and the handles of the whole log. */
export function contextPrompt<T extends PromptContextEntry>(log: readonly T[], generation: string, base?: HandleBase): { entries: T[]; handles: PromptHandles } {
  return { entries: wireOrdered(log), handles: promptHandles(promptItemsOf(log, generation, base)) };
}

/**
 * The last number each letter has used, over these items and the base: what an
 * item not landed yet (a streaming card) continues from.
 */
export function lastNumbers(items: readonly PromptItem[], base: HandleBase = EMPTY_BASE): HandleBase {
  return advanceBase(base, items.flatMap((item) => (item.handle === undefined || (item.kind === "person" && item.numbered !== true) ? [] : [item.handle])));
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A tool result's text for the Context view: its text parts joined by newlines (the state footer left off), then `[image]`. */
export function contextResultText(content: unknown, details: unknown): string {
  const parts = Array.isArray(content) ? (stripFooterParts(content, { details }) as unknown[]) : [];
  const texts = parts.flatMap((part) => (isObject(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : []));
  return [...texts, ...(parts.some((part) => isObject(part) && part.type === "image") ? ["[image]"] : [])].join("\n");
}

/** The state footer a tool result carries, for its own Context row under the result; undefined when its details hold no `cartoFooter`. */
export function contextResultFooter(content: unknown, details: unknown): string | undefined {
  return footerOfParts(content, { details });
}

/**
 * The Context view's rows for one tool result: the result itself (text without
 * its footer) and, when its details carry `cartoFooter`, the footer as a row of
 * its own that sorts directly under the result.
 */
export function contextResultRows(
  message: Record<string, unknown>,
  at: { generation: string; id: string | number; entry: number; callNames: ReadonlyMap<string, { name: string; path?: string }> },
): { item: ContextWorkItem; footer: ContextStateMessage | undefined } {
  // One result is one item: its text parts are one message to the model.
  const footerText = contextResultFooter(message.content, message.details);
  // A result names the call it answers, and the call names the tool
  // and what it was pointed at: that is how the sweep, and a pin, know
  // a result is a `read`'s and of what file (§5.5).
  const callId = typeof message.toolCallId === "string" ? message.toolCallId : undefined;
  const call = callId === undefined ? undefined : at.callNames.get(callId);
  const item: ContextWorkItem = {
    id: ephemeralItemId(at.generation, at.id, "r"),
    entry: at.entry,
    // A result answers the call that precedes it, so it sits after every part of the entry it answers.
    order: Number.MAX_SAFE_INTEGER,
    kind: "toolResult",
    output: contextResultText(message.content, message.details),
    ...(stampOfResult(message.content, message.details) === undefined ? {} : { stamp: ((message.details as Record<string, unknown>).cartoStamp as string) }),
    tool: call?.name,
    ...(callId === undefined || call === undefined
      ? {}
      : { payload: { callId, ...(call.name === undefined ? {} : { tool: call.name }), ...(call.path === undefined ? {} : { path: call.path }) } }),
  };
  // The footer rides on this result and the model receives it: its own row right under the result.
  const footer = footerText === undefined ? undefined : { id: `${String(at.id)}-footer`, entry: at.entry, order: Number.MAX_SAFE_INTEGER + 1, text: footerText, footer: true };
  return { item, footer };
}

/** A tool result's output as the transcript card shows it: text parts concatenated (the state footer left off), `[image]` on its own line. */
export function transcriptResultText(content: unknown, details: unknown): string {
  let out = "";
  if (Array.isArray(content)) {
    for (const p of stripFooterParts(content as unknown[], { details })) {
      if (isObject(p) && typeof p.text === "string") out += p.text;
      else if (isObject(p) && p.type === "image") out += `${out ? "\n" : ""}[image]`;
    }
  } else if (typeof content === "string") {
    out = stripFooterParts(content, { details });
  }
  return out;
}
