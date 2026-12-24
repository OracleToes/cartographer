/**
 * Stable handles for the ephemeral items of one generation (§5.4).
 *
 * An item gets its number once, when it lands, and keeps it: `X` for the
 * agent's own output parts (reasoning, plain text, tool calls) and for a
 * restored or skill message, `R` for a tool result, `S` for a `bash` result.
 * Numbers only grow, so a removal never shifts the ones after it, and a
 * collapse hands the next generation a base (`HandleBase`) above every number
 * this one used.
 *
 * The numbers are not stored anywhere of their own: they are a pure function
 * of the generation's raw, append-only log and its base. An entry's parts are
 * numbered the moment it lands, and so are the results of its calls, in call
 * order and not in finish order, so a result's handle is known before the
 * result exists (it is "reserved"). A live session, a reopened one and the
 * collapse's count therefore agree by construction. Omitting an item (the
 * person's edit) never touches the raw log, so it never moves a number.
 *
 * A result also carries its handle on itself, as a stamp written once when the
 * result is stored (the way a person's message carries its `C`): the agent sees
 * it with the result, in the round it arrived in.
 */
import { isStateBlockText, userText } from "./chat-identity.js";

/** The last number each letter had used before this generation began. */
export interface HandleBase {
  X: number;
  R: number;
  S: number;
}

export const EMPTY_BASE: HandleBase = { X: 0, R: 0, S: 0 };

export const baseOf = (counters: Readonly<Record<string, number>> | undefined): HandleBase => ({
  X: counters?.X ?? 0,
  R: counters?.R ?? 0,
  S: counters?.S ?? 0,
});

/** What the numbering reads of one log entry: the raw model contribution, never the edited one. */
export interface NumberedEntry {
  id?: unknown;
  kind?: string | undefined;
  model?: unknown;
  /** The entry's original model, when `model` is a context contribution that edits may have changed. */
  rawModel?: unknown;
}

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object";

/** Part keys the way the sweep spells them (`t0`, `x0`, `c3`): one identity on every side. */
export function partKeysOf(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  let thinking = 0;
  let text = 0;
  return content.map((part: unknown, index: number) => {
    const type = object(part) ? part.type : undefined;
    return type === "thinking" ? `t${thinking++}` : type === "text" ? `x${text++}` : type === "toolCall" ? `c${index}` : `other${index}`;
  });
}

/** Whether a part of an assistant message is an item with a handle: reasoning, text or a well-formed call. */
export function isItemPart(part: unknown): boolean {
  return object(part) && (
    (part.type === "thinking" && typeof part.thinking === "string") ||
    (part.type === "text" && typeof part.text === "string") ||
    (part.type === "toolCall" && typeof part.id === "string" && typeof part.name === "string"));
}

/** What the numbering gave one call: the handle of the call part and of its (future) result. */
export interface CallHandles {
  /** The call's own `X`. */
  x: string;
  /** The result's `R`, or `S` for bash. */
  result: string;
  tool: string;
}

interface EntryHandles {
  /** Handle by part key, for the parts that are items. */
  parts: Map<string, string>;
  calls: Map<string, CallHandles>;
  /** A restored or skill message's own `X`. */
  own?: string;
}

const messageOf = (entry: NumberedEntry): Record<string, unknown> | undefined => {
  const model = entry.rawModel ?? entry.model;
  const message: unknown = Array.isArray(model) ? model[0] : undefined;
  return object(message) ? message : undefined;
};

/** A message a numbering gives an `X` of its own: restored or a skill's page, not a Chat record. */
export const isNumberedUserEntry = (kind: string | undefined): boolean => kind === "carto.restored" || kind === "carto.skill";

/**
 * The numbering of one generation's log, fed entry by entry in log order.
 * Feeding an entry twice, or out of order past the newest, is ignored: the
 * log is append-only, so a number given is never taken back.
 */
export class HandleNumbering {
  readonly #byEntry = new Map<string, EntryHandles>();
  readonly #last: HandleBase;
  #lastId: string | undefined;

  constructor(base: HandleBase = EMPTY_BASE) {
    this.#last = { ...base };
  }

  /** The id of the newest entry fed, for resuming a scan from there. */
  get lastId(): string | undefined {
    return this.#lastId;
  }

  /** The last number each letter has used so far: the base the next item continues from. */
  totals(): HandleBase {
    return { ...this.#last };
  }

  has(entryId: unknown): boolean {
    return this.#byEntry.has(String(entryId));
  }

  feed(entry: NumberedEntry): void {
    const id = String(entry.id ?? "");
    if (id === "" || this.#byEntry.has(id)) return;
    const message = messageOf(entry);
    const handles: EntryHandles = { parts: new Map(), calls: new Map() };
    this.#byEntry.set(id, handles);
    this.#lastId = id;
    if (message === undefined) return;
    if (message.role === "assistant" && Array.isArray(message.content)) {
      const calls: Array<{ id: string; name: string; x: string }> = [];
      for (const [index, key] of partKeysOf(message.content).entries()) {
        const part: unknown = message.content[index];
        if (!object(part) || !isItemPart(part)) continue;
        this.#last.X += 1;
        const x = `X${this.#last.X}`;
        handles.parts.set(key, x);
        if (part.type === "toolCall") calls.push({ id: part.id as string, name: part.name as string, x });
      }
      // The results are reserved in call order, whenever they finish.
      for (const call of calls) {
        const shell = call.name === "bash";
        this.#last[shell ? "S" : "R"] += 1;
        handles.calls.set(call.id, { x: call.x, result: `${shell ? "S" : "R"}${this.#last[shell ? "S" : "R"]}`, tool: call.name });
      }
    } else if (message.role === "user" && isNumberedUserEntry(entry.kind)) {
      const text = userText(message.content);
      if (text.trim() !== "" && !isStateBlockText(text)) {
        this.#last.X += 1;
        handles.own = `X${this.#last.X}`;
      }
    }
  }

  /** The handle of one part of an assistant entry, by its part key. */
  partHandle(entryId: unknown, key: string): string | undefined {
    return this.#byEntry.get(String(entryId))?.parts.get(key);
  }

  /** The handles of one call (and its result) in an assistant entry. */
  callHandles(entryId: unknown, callId: string): CallHandles | undefined {
    return this.#byEntry.get(String(entryId))?.calls.get(callId);
  }

  /** A restored or skill message's `X`. */
  ownHandle(entryId: unknown): string | undefined {
    return this.#byEntry.get(String(entryId))?.own;
  }
}

/** The number in a handle (`R12` is 12), or 0. */
export const handleNumber = (handle: string): number => Number(handle.slice(1)) || 0;

/** The base after these handles: each letter's highest number, and never below `base`. */
export function advanceBase(base: HandleBase, handles: Iterable<string>): HandleBase {
  const next = { ...base };
  for (const handle of handles) {
    const letter = handle[0];
    if (letter === "X" || letter === "R" || letter === "S") next[letter] = Math.max(next[letter], handleNumber(handle));
  }
  return next;
}

// ── the result's stamp ──────────────────────────────────────────────────────

const RESULT_STAMP = /^([RS]\d+) \[([^\]\n]*)\] — answers call (X\d+)\n$/;

/**
 * The stamp a tool result carries as its first text part: its own handle, the
 * tool, and the `X` of the call it answers (`R3 [read] — answers call X9`).
 * Written once when the result is stored and never re-rendered, so every later
 * request repeats the same bytes. It ends in a newline so a provider that joins
 * a result's text parts still reads the body on its own line.
 */
export function resultStamp(handle: string, tool: string, callHandle: string): string {
  return `${handle} [${tool}] — answers call ${callHandle}\n`;
}

/** The parts of a stamp, or undefined when the text is not one. */
export function parseResultStamp(text: string): { handle: string; tool: string; call: string } | undefined {
  const [, handle, tool, call] = RESULT_STAMP.exec(text) ?? [];
  return handle === undefined || tool === undefined || call === undefined ? undefined : { handle, tool, call };
}

/** The key a stamped result's details carry the exact stamp text under, which is what gates stripping it. */
export const STAMP_DETAILS_KEY = "cartoStamp";

export function carriesStamp(details: unknown): boolean {
  return object(details) && !Array.isArray(details) && typeof details[STAMP_DETAILS_KEY] === "string";
}

const isTextPart = (part: unknown): part is { type: "text"; text: string } =>
  object(part) && part.type === "text" && typeof part.text === "string";

/**
 * The handle a result was stamped with: the first text part, when the result's
 * details say it holds a stamp and that part is exactly it. A result without
 * one (an older session) answers undefined.
 */
export function stampOfResult(content: unknown, details: unknown): { handle: string; tool: string; call: string } | undefined {
  if (!carriesStamp(details) || !Array.isArray(content)) return undefined;
  const first = content.find(isTextPart);
  if (first === undefined || first.text !== (details as Record<string, unknown>)[STAMP_DETAILS_KEY]) return undefined;
  return parseResultStamp(first.text);
}

/** The content without its leading stamp part, gated on the details exactly as the footer is. Same reference when there is none. */
export function stripStampParts<T>(content: T, details: unknown): T {
  if (stampOfResult(content, details) === undefined) return content;
  const list = content as unknown as unknown[];
  const index = list.findIndex(isTextPart);
  return list.filter((_, at) => at !== index) as unknown as T;
}
