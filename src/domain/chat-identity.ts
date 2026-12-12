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

/** The content without its leading block part, if it has one. */
export function withoutBlockPart<T>(content: T): T {
  return leadingBlockPart(content) === undefined ? content : (content as unknown as unknown[]).slice(1) as unknown as T;
}

/** Text from either form of a Pi user message, without a leading block part. Non-text attachments remain in Pi. */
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
