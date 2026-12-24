// -> ADR-0012 -- §2: the handles of what has no record of its own

import { stampHandleOf, userText } from "../domain/chat-identity.js";
import { EMPTY_BASE, HandleNumbering, advanceBase, partKeysOf, stampOfResult, type HandleBase } from "../domain/item-handles.js";
import { footerOfParts, stripFooterParts } from "../domain/state-footer.js";
import type { PinnedEphemeral } from "../domain/records.js";
import { isStateBlockText } from "../domain/state-block.js";
import { ephemeralItemId, readSliceOf } from "../runtime/collapse.js";
import type { ContextStateMessage, ContextWorkItem } from "./context-view.js";

/** One item the prompt holds; `promptItemsOf` gives them in prompt order. */
export interface PromptItem {
  kind: "person" | "call" | "result" | "reasoning" | "text";
  /** `<entry id>`, or `<entry id>-<part index>` for a part; in flight `live-<index>` or the call's id. */
  key: string;
  /** `C`, `X`, `R` or `S`; undefined for a message with no stamp, or an item the numbering does not know. */
  handle?: string | undefined;
  /** For a call: the handle its result has, or will have. */
  answer?: string | undefined;
  /** For a result: the `X` of the call it answers. */
  of?: string | undefined;
  /** True for a person's message that is no Chat record (restored, a skill's page): it has an `X`. */
  numbered?: boolean | undefined;
  /** The item as the sweep and a pin name it; undefined when it has not landed or its part has no key. */
  item?: PinnedEphemeral | undefined;
  /** For a result: the tool that produced it; undefined when its call is not in the context. */
  tool?: string | undefined;
}

export interface PromptContextEntry {
  id?: number | undefined;
  kind?: string | undefined;
  model?: unknown;
  /** The entry's original model, when `model` is its (possibly edited) contribution; the numbering reads this. */
  rawModel?: unknown;
  partKeys?: readonly string[] | undefined;
}

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object";

const MISSING_RESULT_TEXT = "Tool result unavailable: history ends before this call completed.";

// -> ADR-0012 -- §3: pi-durable's own order, mirrored because it is not exported
/** The entries in the order the request sends them; a call with no result gets a stand-in with a negative id. */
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

/** Landed items in prompt order, with the sweep's identities; `given` must be the log, omitted entries included. */
export function promptItemsOf(given: readonly PromptContextEntry[], generation: string, base: HandleBase = EMPTY_BASE): PromptItem[] {
  // -> ADR-0012 -- §2: an omitted entry is fed too, so its numbers stay taken
  const numbering = new HandleNumbering(base);
  for (const entry of given) numbering.feed(entry);
  // -> ADR-0012 -- §3: the stand-in for an omitted result is no item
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
      // -> ADR-0012 -- §2: neither of these is a Chat record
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
        // -> ADR-0012 -- §2: a pin made from the item keeps the number it landed with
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
      // -> SPEC.md -- §5.5: a pinned slice is read again as that slice
      const slice = call === undefined ? {} : { ...(call.offset === undefined ? {} : { offset: call.offset }), ...(call.limit === undefined ? {} : { limit: call.limit }) };
      const entity = callId === undefined ? undefined : { callId, tool: call?.name, path: call?.path, ...slice };
      const containsImage = Array.isArray(message.content) && message.content.some((part: unknown) => object(part) && part.type === "image");
      // -> ADR-0012 -- §4: the stamp is what the agent was shown; the reserved number is the same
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
  /** An item's `X`, by its row key or its sweep id. */
  ephemeral: (key: string) => string | undefined;
  /** A tool result's `R` or `S`, by the result's row key or its sweep id. */
  result: (key: string) => string | undefined;
  // -> ADR-0012 -- §2: a pin has no number of its own
  /** The name of the pin on the entry with this handle: `P A3`. */
  pin: (entryHandle: string) => string;
}

// -> ADR-0012 -- §2: one pin has one name wherever it is shown
export function pinHandle(entryHandle: string): string {
  return `P ${entryHandle}`;
}

/** A tool row's handle: its result's, or the call's own while there is no result. */
export function toolRowHandle(handles: PromptHandles, callKey: string, resultKey?: string): string | undefined {
  return (resultKey === undefined ? undefined : handles.result(resultKey)) ?? handles.ephemeral(callKey);
}

// -> ADR-0012 -- §2: it only reads the numbers and counts nothing
/** The handles of these items, by row key and by sweep id. */
export function promptHandles(items: readonly PromptItem[]): PromptHandles {
  const ephemeral = new Map<string, string>();
  const results = new Map<string, string>();
  for (const item of items) {
    // -> ADR-0012 -- §2: a Chat record's message holds its `C`, not a number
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

// -> ADR-0012 -- §2: rows and handles from one log, so the two cannot come apart
/** The entries as the request sends them, and their handles, numbered over the whole log. */
export function contextPrompt<T extends PromptContextEntry>(log: readonly T[], generation: string, base?: HandleBase): { entries: T[]; handles: PromptHandles } {
  return { entries: wireOrdered(log), handles: promptHandles(promptItemsOf(log, generation, base)) };
}

/** The last number each letter has used, over these items and `base`: an item not landed yet continues from it. */
export function lastNumbers(items: readonly PromptItem[], base: HandleBase = EMPTY_BASE): HandleBase {
  return advanceBase(base, items.flatMap((item) => (item.handle === undefined || (item.kind === "person" && item.numbered !== true) ? [] : [item.handle])));
}

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** A result's text for the Context view: text parts joined by newlines, no stamp or footer, then `[image]`. */
export function contextResultText(content: unknown, details: unknown): string {
  const parts = Array.isArray(content) ? (stripFooterParts(content, { details }) as unknown[]) : [];
  const texts = parts.flatMap((part) => (isObject(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : []));
  return [...texts, ...(parts.some((part) => isObject(part) && part.type === "image") ? ["[image]"] : [])].join("\n");
}

/** The state footer a tool result carries; undefined when its details hold no `cartoFooter`. */
export function contextResultFooter(content: unknown, details: unknown): string | undefined {
  return footerOfParts(content, { details });
}

// -> ADR-0012 -- §4: one result is one item, and its footer is a row of its own
/** The Context view's rows for one tool result: its text without the footer, and the footer if it carries one. */
export function contextResultRows(
  message: Record<string, unknown>,
  at: { generation: string; id: string | number; entry: number; callNames: ReadonlyMap<string, { name: string; path?: string }> },
): { item: ContextWorkItem; footer: ContextStateMessage | undefined } {
  const footerText = contextResultFooter(message.content, message.details);
  // -> ADR-0012 -- §4: only the call names the tool and the file
  const callId = typeof message.toolCallId === "string" ? message.toolCallId : undefined;
  const call = callId === undefined ? undefined : at.callNames.get(callId);
  const item: ContextWorkItem = {
    id: ephemeralItemId(at.generation, at.id, "r"),
    entry: at.entry,
    // -> ADR-0012 -- §4: last in its entry; only the footer sorts after it
    order: Number.MAX_SAFE_INTEGER,
    kind: "toolResult",
    output: contextResultText(message.content, message.details),
    ...(stampOfResult(message.content, message.details) === undefined ? {} : { stamp: ((message.details as Record<string, unknown>).cartoStamp as string) }),
    tool: call?.name,
    ...(callId === undefined || call === undefined
      ? {}
      : { payload: { callId, ...(call.name === undefined ? {} : { tool: call.name }), ...(call.path === undefined ? {} : { path: call.path }) } }),
  };
  const footer = footerText === undefined ? undefined : { id: `${String(at.id)}-footer`, entry: at.entry, order: Number.MAX_SAFE_INTEGER + 1, text: footerText, footer: true };
  return { item, footer };
}

/** A result's text for the transcript card: text parts concatenated, no stamp or footer, `[image]` on its own line. */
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
