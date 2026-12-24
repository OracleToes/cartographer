import type { ChatRecord } from "./records.js";

// -> ADR-0004 -- §1: the short marker is what an older store holds
/** Whether text is Carto's own state (a full block, a delta or the marker), so not the person's words. */
export function isStateBlockText(text: string): boolean {
  const trimmed = text.trim();
  return trimmed === "<carto-state/>" || trimmed.startsWith("<carto-state>") || trimmed.startsWith("<carto-state-delta>");
}

const partText = (part: unknown): string | undefined =>
  part !== null && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string"
    ? (part as { text: string }).text
    : undefined;

// -> ADR-0003 -- §10: block and message are one entry, so they can never be placed apart
/** The block or delta ahead of the person's words; undefined when there is none, or nothing after it. */
export function leadingBlockPart(content: unknown): string | undefined {
  if (!Array.isArray(content) || content.length < 2) return undefined;
  const text = partText(content[0]);
  return text !== undefined && isStateBlockText(text) ? text : undefined;
}

const STAMP = /^(C\d+) \[[^\n]*\] — \d{4}-\d\d-\d\dT[\d:.]+Z\n$/;

// -> SPEC.md -- §2.3: written once, at admission, with the header the head uses
/** `C3 [Momo] — <ISO>` and a newline; `at` is when the record was made, in milliseconds. */
export function personStamp(handle: string, person: string, at: number): string {
  return `${handle} [${person}] — ${new Date(at).toISOString()}\n`;
}

/** The `C` handle a message was stamped with; undefined without a stamp, as in an older session. */
export function stampHandleOf(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const at = leadingBlockPart(content) === undefined ? 0 : 1;
  if (content.length < at + 2) return undefined;
  const text = partText(content[at]);
  return text === undefined ? undefined : STAMP.exec(text)?.[1];
}

/** The stamp as it was sent, with its newline; undefined when the message has none. */
export function stampTextOf(content: unknown): string | undefined {
  if (stampHandleOf(content) === undefined) return undefined;
  return partText((content as unknown[])[leadingBlockPart(content) === undefined ? 0 : 1]);
}

/** The content without a leading block or delta, and without the stamp: what is left is the person's. */
export function withoutBlockPart<T>(content: T): T {
  let out: unknown = content;
  if (leadingBlockPart(out) !== undefined) out = (out as unknown[]).slice(1);
  if (stampHandleOf(out) !== undefined) out = (out as unknown[]).slice(1);
  return out as T;
}

/** The person's words: a string as it is, or the text parts joined, without block and stamp. No images. */
export function userText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  content = withoutBlockPart(content);
  return (content as unknown[]).flatMap((part: unknown) => {
    if (part === null || typeof part !== "object") return [];
    const value = part as { type?: unknown; text?: unknown };
    return value.type === "text" && typeof value.text === "string" ? [value.text] : [];
  }).join("");
}

export interface ChatBodyEntry {
  id?: number | undefined;
  data?: unknown;
  model?: unknown;
}

// -> ADR-0003 -- §10: repeated text cannot prove an order, so it is not guessed at
/** Entry id to Chat record id, for the live person's messages that name their record or fit only one. */
export function personChatBindings(entries: readonly ChatBodyEntry[], records: readonly ChatRecord[], headIds: ReadonlySet<string>): Map<number, string> {
  const result = new Map<number, string>();
  const used = new Set<string>(headIds);
  const legacy = new Map<string, number[]>();
  for (const entry of entries) {
    if (entry.id === undefined || !Array.isArray(entry.model)) continue;
    const message = entry.model[0] as { role?: unknown; content?: unknown } | undefined;
    if (message?.role !== "user") continue;
    const data = entry.data as { chatRecordId?: unknown } | undefined;
    if (typeof data?.chatRecordId === "string") {
      used.add(data.chatRecordId);
      if (records.some((record) => record.id === data.chatRecordId && record.author === "user")) result.set(entry.id, data.chatRecordId);
      continue;
    }
    const text = userText(message.content);
    if (text.trim()) legacy.set(text, [...(legacy.get(text) ?? []), entry.id]);
  }
  for (const [text, ids] of legacy) {
    const matches = records.filter((record) => record.author === "user" && record.text === text && !used.has(record.id));
    if (matches.length !== 1 || ids.length !== 1) continue;
    ids.forEach((id, index) => { const record = matches[index]; if (record !== undefined) result.set(id, record.id); });
  }
  return result;
}
