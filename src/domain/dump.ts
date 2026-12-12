/**
 * Plain-text flattening of persisted context entries (diagnostic dumps &
 * cross-collapse logs). Pure transformation: no I/O, no UI dependencies.
 */

import { footerOfParts, stripFooterParts } from "./state-footer.js";

/** Plain-text dump of one context entry as far as the session shows it. */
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

/** Flatten one persisted entry to plain text; `undefined` when there is nothing person/agent-visible. */
export function flattenEntry(entry: { kind?: string; id?: number; model?: unknown }): ContextDumpEntry | undefined {
  if (!Array.isArray(entry.model) || entry.model.length === 0) return undefined;
  const message = entry.model[0] as Record<string, unknown>;
  const role = typeof message.role === "string" ? message.role : "?";
  const timestamp = typeof message.timestamp === "number" ? message.timestamp : undefined;
  const kind = typeof entry.kind === "string" ? entry.kind : "?";
  const id = typeof entry.id === "number" ? entry.id : -1;
  // A tool result is dumped as the tool returned it; the footer the model also saw is named, not repeated.
  const footed = role === "toolResult" && footerOfParts(message.content, { details: message.details }) !== undefined;
  const content = role === "toolResult" ? stripFooterParts(message.content, { details: message.details }) : message.content;
  let body: string;
  if (role === "system") {
    // The frozen projection: dump it verbatim — it is the bytes the model sees.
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

/**
 * Cap a single oversized diagnostic entry (such as a huge raw file read in a
 * collapsed generation's history) by keeping its head and tail so the collapse
 * log stays compact and clipboard-friendly without losing structure or errors.
 */
export function truncateDumpText(text: string, maxChars: number): string {
  if (maxChars <= 0 || text.length <= maxChars) return text;
  const head = Math.floor(maxChars * 0.65);
  const tail = Math.max(0, maxChars - head);
  const omitted = text.length - head - tail;
  return `${text.slice(0, head)}\n…[${omitted.toLocaleString("en-US")} chars omitted]…\n${text.slice(text.length - tail)}`;
}
