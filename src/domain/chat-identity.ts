import type { ChatRecord } from "./records.js";

/**
 * Whether text is Carto's own state message: a full block, a compact delta, or
 * the legacy byte-sized marker an older store holds. Never the person's words.
 */
export function isStateBlockText(text: string): boolean {
  const trimmed = text.trim();
  return trimmed === "<carto-state/>" || trimmed.startsWith("<carto-state>") || trimmed.startsWith("<carto-state-delta>");
}

const partText = (part: unknown): string | undefined =>
  part !== null && typeof part === "object" && (part as { type?: unknown }).type === "text" && typeof (part as { text?: unknown }).text === "string"
    ? (part as { text: string }).text
    : undefined;

/**
 * A person's message may carry the block that started its run as a separate
 * leading text part, so the two can never be placed apart. That part is
 * Carto's, not the person's: every reading of the person's words skips it.
 * A message that is only a block (one part, or a string) is a block message.
 */
export function leadingBlockPart(content: unknown): string | undefined {
  if (!Array.isArray(content) || content.length < 2) return undefined;
  const text = partText(content[0]);
  return text !== undefined && isStateBlockText(text) ? text : undefined;
}

const STAMP = /^(C\d+) \[[^\n]*\] — \d{4}-\d\d-\d\dT[\d:.]+Z\n$/;

/**
 * The stamp a person's message carries (§5.4): its Chat record's handle and the
 * header the head uses for that record (`C3 [Momo] — <ISO>`), as a separate text
 * part ahead of the person's words. Written once, at admission, and never
 * re-rendered, so every later request repeats the same bytes.
 */
export function personStamp(handle: string, person: string, at: number): string {
  return `${handle} [${person}] — ${new Date(at).toISOString()}\n`;
}

/**
 * The Chat handle a person's message was stamped with, or undefined for a
 * message with no stamp (an older session, or a restored or skill entry). The
 * stamp is the leading text part after an optional block part.
 */
export function stampHandleOf(content: unknown): string | undefined {
  if (!Array.isArray(content)) return undefined;
  const at = leadingBlockPart(content) === undefined ? 0 : 1;
  if (content.length < at + 2) return undefined;
  const text = partText(content[at]);
  return text === undefined ? undefined : STAMP.exec(text)?.[1];
}

/** The stamp line a person's message carries, as sent, or undefined when it has none. */
export function stampTextOf(content: unknown): string | undefined {
  if (stampHandleOf(content) === undefined) return undefined;
  return partText((content as unknown[])[leadingBlockPart(content) === undefined ? 0 : 1]);
}

/**
 * The content without Carto's own leading parts: the block or delta, then the
 * handle stamp, whichever the message carries. What is left is the person's.
 */
export function withoutBlockPart<T>(content: T): T {
  let out: unknown = content;
  if (leadingBlockPart(out) !== undefined) out = (out as unknown[]).slice(1);
  if (stampHandleOf(out) !== undefined) out = (out as unknown[]).slice(1);
  return out as T;
}

/** Text from either form of a Pi user message, without a leading block part or handle stamp. Non-text attachments remain in Pi. */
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

/** Bind live person entries to records. New inputs carry identity on the entry;
 * legacy entries can only be paired when the text has a single live candidate
 * and a single available record. Repeated text cannot prove an ordering. */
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
