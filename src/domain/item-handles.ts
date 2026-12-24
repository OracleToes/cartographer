// -> ADR-0003 -- §8: a number is given once, from the log and its base, with no table of its own
import { isStateBlockText, userText } from "./chat-identity.js";

/** The last number used for each letter. As a base: what the generations before this one reached. */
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

/** What the numbering reads of one log entry. */
export interface NumberedEntry {
  id?: unknown;
  kind?: string | undefined;
  model?: unknown;
  // -> ADR-0003 -- §8: an edit never moves a number
  /** The entry's original model; given when `model` may hold an edit. */
  rawModel?: unknown;
}

const object = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === "object";

/** A key for each part, spelled the way the sweep spells it: `t0`, `x0`, `c3`, or `other2`. */
export function partKeysOf(content: unknown): string[] {
  if (!Array.isArray(content)) return [];
  let thinking = 0;
  let text = 0;
  return content.map((part: unknown, index: number) => {
    const type = object(part) ? part.type : undefined;
    return type === "thinking" ? `t${thinking++}` : type === "text" ? `x${text++}` : type === "toolCall" ? `c${index}` : `other${index}`;
  });
}

/** Whether a part of an assistant message gets a handle: reasoning, text or a well-formed call. */
export function isItemPart(part: unknown): boolean {
  return object(part) && (
    (part.type === "thinking" && typeof part.thinking === "string") ||
    (part.type === "text" && typeof part.text === "string") ||
    (part.type === "toolCall" && typeof part.id === "string" && typeof part.name === "string"));
}

// -> ADR-0003 -- §8: a result's handle is known before the result exists
export interface CallHandles {
  /** The call's own `X`. */
  x: string;
  /** The result's `R`, or `S` for `bash`. */
  result: string;
  tool: string;
}

interface EntryHandles {
  /** Handle by part key, for the parts that are items. */
  parts: Map<string, string>;
  calls: Map<string, CallHandles>;
  /** The `X` of a restored or skill message. */
  own?: string;
}

const messageOf = (entry: NumberedEntry): Record<string, unknown> | undefined => {
  const model = entry.rawModel ?? entry.model;
  const message: unknown = Array.isArray(model) ? model[0] : undefined;
  return object(message) ? message : undefined;
};

/** Whether a user message takes an `X`: a restored one or a skill's page, which is no Chat record. */
export const isNumberedUserEntry = (kind: string | undefined): boolean => kind === "carto.restored" || kind === "carto.skill";

// -> ADR-0003 -- §8: the log is append-only, so a number is never taken back
/** The numbers of one generation. Feed its entries in log order; one that is fed twice is ignored. */
export class HandleNumbering {
  readonly #byEntry = new Map<string, EntryHandles>();
  readonly #last: HandleBase;
  #lastId: string | undefined;

  constructor(base: HandleBase = EMPTY_BASE) {
    this.#last = { ...base };
  }

  /** The id of the newest entry fed. */
  get lastId(): string | undefined {
    return this.#lastId;
  }

  /** The last number each letter has used so far: the next item continues from it. */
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
      // -> ADR-0003 -- §8: in call order, whichever call finishes first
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

  /** The `X` of one part; undefined for a part that is no item, or an entry that was not fed. */
  partHandle(entryId: unknown, key: string): string | undefined {
    return this.#byEntry.get(String(entryId))?.parts.get(key);
  }

  callHandles(entryId: unknown, callId: string): CallHandles | undefined {
    return this.#byEntry.get(String(entryId))?.calls.get(callId);
  }

  /** The `X` of the newest call with this id; undefined when no entry fed has it. */
  newestCall(callId: string): string | undefined {
    let x: string | undefined;
    for (const entry of this.#byEntry.values()) x = entry.calls.get(callId)?.x ?? x;
    return x;
  }

  // -> ADR-0012 -- §2: counted as it will land, and nothing is fed, because it has not landed
  /** The handles that the parts of a reply will have when it lands next, in the order of its content. */
  ahead(message: unknown): Array<string | undefined> {
    const next = new HandleNumbering(this.#last);
    next.feed({ id: "ahead", model: [message] });
    return partKeysOf(object(message) ? message.content : undefined).map((key) => next.partHandle("ahead", key));
  }

  /** The `X` of a restored or skill message. */
  ownHandle(entryId: unknown): string | undefined {
    return this.#byEntry.get(String(entryId))?.own;
  }
}

/** `R12` gives 12; 0 when no number follows the letter. */
export const handleNumber = (handle: string): number => Number(handle.slice(1)) || 0;

/** Each letter's highest number among `base` and these handles; other letters are ignored. */
export function advanceBase(base: HandleBase, handles: Iterable<string>): HandleBase {
  const next = { ...base };
  for (const handle of handles) {
    const letter = handle[0];
    if (letter === "X" || letter === "R" || letter === "S") next[letter] = Math.max(next[letter], handleNumber(handle));
  }
  return next;
}

const RESULT_STAMP = /^([RS]\d+) \[([^\]\n]*)\] — answers call (X\d+)\n$/;

// -> ADR-0003 -- §9: stored once and never rendered again; the newline keeps the body on its own line
/** `R3 [read] — answers call X9` and a newline. */
export function resultStamp(handle: string, tool: string, callHandle: string): string {
  return `${handle} [${tool}] — answers call ${callHandle}\n`;
}

/** Undefined when the text is not a stamp. */
export function parseResultStamp(text: string): { handle: string; tool: string; call: string } | undefined {
  const [, handle, tool, call] = RESULT_STAMP.exec(text) ?? [];
  return handle === undefined || tool === undefined || call === undefined ? undefined : { handle, tool, call };
}

// -> ADR-0003 -- §9: text that only looks like a stamp is not taken off
/** The key in a result's details that holds the exact text of its stamp. */
export const STAMP_DETAILS_KEY = "cartoStamp";

export function carriesStamp(details: unknown): boolean {
  return object(details) && !Array.isArray(details) && typeof details[STAMP_DETAILS_KEY] === "string";
}

const isTextPart = (part: unknown): part is { type: "text"; text: string } =>
  object(part) && part.type === "text" && typeof part.text === "string";

/** The stamp a result carries; undefined without one, as in an older session. */
export function stampOfResult(content: unknown, details: unknown): { handle: string; tool: string; call: string } | undefined {
  if (!carriesStamp(details) || !Array.isArray(content)) return undefined;
  const first = content.find(isTextPart);
  if (first === undefined || first.text !== (details as Record<string, unknown>)[STAMP_DETAILS_KEY]) return undefined;
  return parseResultStamp(first.text);
}

/** The content without its stamp part; the same reference when it carries no stamp. */
export function stripStampParts<T>(content: T, details: unknown): T {
  if (stampOfResult(content, details) === undefined) return content;
  const list = content as unknown as unknown[];
  const index = list.findIndex(isTextPart);
  return list.filter((_, at) => at !== index) as unknown as T;
}
