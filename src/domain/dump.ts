// -> ADR-0003 -- §17: plain text for the session dump and the collapse log

import { footerOfParts, stripFooterParts } from "./state-footer.js";

/** One context entry as plain text; `id` is -1, and `kind` or `role` is `?`, when the entry has none. */
export interface ContextDumpEntry {
  id: number;
  kind: string;
  role: string;
  timestamp?: number;
  body: string;
}

function partText(part: unknown): string {
  if (part === null || typeof part !== "object") return String(part);
  const value = part as Record<string, unknown>;
  if (value.type === "text" && typeof value.text === "string") return value.text;
  if (value.type === "thinking" && typeof value.thinking === "string") return `[thinking] ${value.thinking}`;
  if (value.type === "toolCall") {
    const name = typeof value.name === "string" ? value.name : "tool";
    return `→ ${name}(${JSON.stringify(value.arguments ?? {})})`;
  }
  if (value.type === "image") return "[image]";
  return JSON.stringify(value);
}

/** Reads the first message of the entry; undefined when it has none. */
export function flattenEntry(entry: { kind?: string; id?: number; model?: unknown }): ContextDumpEntry | undefined {
  if (!Array.isArray(entry.model) || entry.model.length === 0) return undefined;
  const message = entry.model[0] as Record<string, unknown>;
  const role = typeof message.role === "string" ? message.role : "?";
  const timestamp = typeof message.timestamp === "number" ? message.timestamp : undefined;
  const kind = typeof entry.kind === "string" ? entry.kind : "?";
  const id = typeof entry.id === "number" ? entry.id : -1;
  // -> ADR-0003 -- §17: the result as the tool returned it; the footer is named, not repeated
  const footed = role === "toolResult" && footerOfParts(message.content, { details: message.details }) !== undefined;
  const content = role === "toolResult" ? stripFooterParts(message.content, { details: message.details }) : message.content;
  let body: string;
  if (role === "system") {
    // -> ADR-0003 -- §17: the sections of the system message, the frozen head among them, word for word
    const sections = message.sections;
    body = sections !== null && typeof sections === "object"
      ? Object.entries(sections as Record<string, unknown>).map(([name, text]) => `[${name}]\n${String(text)}`).join("\n\n")
      : String(content ?? "");
  } else if (typeof content === "string") {
    body = content;
  } else if (Array.isArray(content)) {
    body = content.map(partText).join("\n");
  } else {
    body = JSON.stringify(content);
  }
  if (footed) body = `${body}${body === "" ? "" : "\n"}[state footer omitted]`;
  const stopReason = typeof message.stopReason === "string" ? message.stopReason : undefined;
  if (role === "assistant" && stopReason !== undefined) body = `stopped: ${stopReason}\n${body}`;
  return { id, kind, role, ...(timestamp === undefined ? {} : { timestamp }), body };
}

// -> ADR-0003 -- §17: head and tail stay, so the structure and an error at the end are kept
/** Cuts the middle out of a text over `maxChars`, and says how much. 0 or less is no limit. */
export function truncateDumpText(text: string, maxChars: number): string {
  if (maxChars <= 0 || text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.65);
  const tail = Math.max(0, maxChars - head);
  const omitted = text.length - head - tail;
  return `${text.slice(0, head)}\n…[${omitted.toLocaleString("en-US")} chars omitted]…\n${text.slice(text.length - tail)}`;
}
