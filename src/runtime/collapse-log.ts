// -> ADR-0005 -- §12: for diagnosis, outside the Brain and the model's context
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";

import type { Archive } from "../domain/archive.js";
import { flattenEntry, truncateDumpText, type ContextDumpEntry } from "../domain/dump.js";
import type { CartoBrain } from "../domain/records.js";
import { isStateBlockText } from "../domain/state-block.js";
import { withoutBlockPart } from "../domain/chat-identity.js";

export type CollapseTrigger = "agent" | "automatic" | "person";

export interface CollapseBrainCounts {
  atlas: number;
  ledger: number;
  chat: number;
  files: number;
  ephemera: number;
}

/** One unit of a head as the log names it: a removed pin, or an item left in the head at a stop. */
export interface CollapseLogItem {
  /** The handle (and path, for a file). */
  name: string;
  /** What it is: `Atlas`, `pinned file`, … */
  kind: string;
  /** Absent when the forecast could not count it. */
  tokens?: number;
  pinnedByPerson?: true;
}

export interface CollapseLogEntry {
  // -> SPEC.md -- §4: a lean rebuild follows an automatic one that got nowhere
  /** Absent, or `collapse`: an ordinary collapse. `lean`: a rebuild without the agent's pins on items and files. */
  kind?: "collapse" | "lean";
  /** Only for a lean rebuild: the pins it removed. */
  removedPins?: CollapseLogItem[];
  at: string;
  fromGeneration: string;
  toGeneration: string;
  trigger: CollapseTrigger;
  reason: string;
  model: string;
  contextWindow: number;
  lastReportedInput: number | null;
  /** The output of that report; absent in entries written before it was logged. */
  lastReportedOutput?: number;
  /** Tool work that arrived after the report; absent in entries written before it was logged. */
  toolWorkSince?: number;
  // -> ADR-0005 -- §12: added to the input, it made 133% of a window that was 80% full
  /** The baseline: tool work the reported input already holds. Never added to it. */
  toolWorkAtLastReport: number;
  /** (input + output + toolWorkSince) / window, as in the state; null when unknown. Too high in old entries. */
  fillPercent: number | null;
  work: {
    requests: number;
    steps: number;
    startFill: number | null;
  };
  pendingWrites: number;
  brainBefore: CollapseBrainCounts;
  brainAfter: CollapseBrainCounts;
  swept: string | null;
  archivedCount: number;
  droppedCount: number;
  carried: number;
  resumed: boolean;
  lastStateBlock: string | null;
  bodyEntries: ContextDumpEntry[];
}

// -> SPEC.md -- §4: after a lean rebuild, or when the agent had no pin to remove
/** Carto did not collapse again, because the last rebuild got nowhere. No generation was built. */
export interface CollapseStopLogEntry {
  kind: "stop";
  at: string;
  /** The generation that got nowhere and stays live. */
  fromGeneration: string;
  trigger: CollapseTrigger;
  reason: string;
  /** The generation was itself a lean rebuild. */
  afterLean: boolean;
  model: string;
  contextWindow: number;
  lastReportedInput: number | null;
  lastReportedOutput?: number;
  toolWorkSince?: number;
  toolWorkAtLastReport: number;
  fillPercent: number | null;
  work: {
    requests: number;
    steps: number;
    startFill: number | null;
  };
  /** The largest items left in the head, largest first. */
  largest: CollapseLogItem[];
  /** What the person was shown. */
  explanation: string;
}

/** A collapse that threw, perhaps after it had committed: then the next open keeps the new generation. */
export interface CollapseFailedLogEntry {
  kind: "failed";
  at: string;
  fromGeneration: string;
  trigger: CollapseTrigger;
  reason: string;
  /** The failed collapse was a lean rebuild. */
  lean: boolean;
  error: string;
}

/** One line of the collapse log. */
export type CollapseLogRecord = CollapseLogEntry | CollapseStopLogEntry | CollapseFailedLogEntry;

const isStop = (entry: CollapseLogRecord): entry is CollapseStopLogEntry => entry.kind === "stop";
const isFailed = (entry: CollapseLogRecord): entry is CollapseFailedLogEntry => entry.kind === "failed";

/** How many entries are collapses that happened (lean ones too), stops, and failed collapses. */
export function countCollapseLog(entries: readonly CollapseLogRecord[]): { collapses: number; stops: number; failed: number } {
  const stops = entries.filter(isStop).length;
  const failed = entries.filter(isFailed).length;
  return { collapses: entries.length - stops - failed, stops, failed };
}

const DEFAULT_MAX_LOG_ENTRIES = 20;
const MAX_TOOL_RESULT_CHARS = 2_500;
const MAX_GENERIC_ENTRY_CHARS = 6_000;

export const collapseLogPath = (root: string): string => resolve(root, ".brain", "collapse-log.jsonl");

export function brainCountsOf(brain: CartoBrain): CollapseBrainCounts {
  return {
    atlas: brain.atlas.length,
    ledger: brain.ledger.length,
    chat: brain.chat.length,
    files: brain.files.length,
    ephemera: brain.ephemera.filter((item) => item.pinned !== undefined).length,
  };
}

/** A generation's body for the log: no system message, no kept state block, and long text cut. */
export function collectCollapseBodyEntries(entries: readonly unknown[]): ContextDumpEntry[] {
  const out: ContextDumpEntry[] = [];
  for (const raw of entries) {
    // -> ADR-0005 -- §12: the block a person's message carried is Carto's
    const entry = raw as { kind?: string; id?: number; model?: unknown };
    const first = Array.isArray(entry.model) ? (entry.model[0] as { role?: unknown; content?: unknown } | undefined) : undefined;
    const flat = flattenEntry(first?.role === "user" && withoutBlockPart(first.content) !== first.content
      ? { ...entry, model: [{ ...first, content: withoutBlockPart(first.content) }] }
      : entry);
    if (flat === undefined) continue;
    if (flat.role === "system") continue;
    if (flat.role === "user" && isStateBlockText(flat.body)) continue;
    const cap = flat.role === "toolResult" || flat.role === "tool" ? MAX_TOOL_RESULT_CHARS : MAX_GENERIC_ENTRY_CHARS;
    out.push({ ...flat, body: truncateDumpText(flat.body, cap) });
  }
  return out;
}

/** The entries that can be read, oldest first; empty when the file is absent or unreadable. */
export function readCollapseLog(root: string): CollapseLogRecord[] {
  const path = collapseLogPath(root);
  if (!existsSync(path)) return [];
  try {
    const raw = readFileSync(path, "utf8");
    const entries: CollapseLogRecord[] = [];
    for (const line of raw.split("\n")) {
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      try {
        const parsed = JSON.parse(trimmed) as CollapseLogRecord;
        if (typeof parsed === "object" && parsed !== null && typeof parsed.fromGeneration === "string") {
          entries.push(parsed);
        }
      } catch {
        // -> ADR-0005 -- §12: a bad line must never block a dump
      }
    }
    return entries;
  } catch {
    return [];
  }
}

/** Keeps the newest `maxEntries` entries of every kind. Does nothing without a `.brain` folder; never throws. */
export function appendCollapseLog(root: string, entry: CollapseLogRecord, maxEntries = DEFAULT_MAX_LOG_ENTRIES): void {
  const path = collapseLogPath(root);
  if (!existsSync(dirname(path))) return;
  try {
    const existing = readCollapseLog(root);
    const next = [...existing, entry].slice(-Math.max(1, maxEntries));
    writeFileSync(path, `${next.map((item) => JSON.stringify(item)).join("\n")}\n`, "utf8");
  } catch {
    // -> ADR-0005 -- §12: the log must never get in the way of a collapse
  }
}

const fmtDelta = (before: number, after: number): string => (before === after ? String(after) : `${before}→${after}`);

const fmtItem = (item: CollapseLogItem): string =>
  `- ${item.name} · ${item.kind} · ${item.tokens === undefined ? "size unknown" : `~${item.tokens.toLocaleString("en-US")} tokens`}${item.pinnedByPerson === true ? " (pinned by the person)" : ""}`;

// -> ADR-0005 -- §12: the stored `fillPercent` of old entries is wrong, so it is not read
const fmtFill = (entry: Pick<CollapseLogEntry, "lastReportedInput" | "lastReportedOutput" | "toolWorkSince" | "contextWindow">): string => {
  if (entry.lastReportedInput === null) return "no provider report";
  const output = entry.lastReportedOutput ?? 0;
  const since = entry.toolWorkSince ?? 0;
  const parts = `${entry.lastReportedInput.toLocaleString("en-US")} input +${output.toLocaleString("en-US")} output +${since.toLocaleString("en-US")} tool work since`;
  return entry.contextWindow > 0
    ? `${Math.round(((entry.lastReportedInput + output + since) / entry.contextWindow) * 100)}% (${parts} / ${entry.contextWindow.toLocaleString("en-US")})`
    : `${parts} (window unknown)`;
};

/** The log as text for `/copy-session`: collapses, lean rebuilds, stops and failures. */
export function formatCollapseHistory(entries: readonly CollapseLogRecord[]): string {
  if (entries.length === 0) return "(no collapses recorded yet)";
  const lines: string[] = [];
  let collapses = 0;
  entries.forEach((record, index) => {
    if (isFailed(record)) {
      lines.push(
        `### collapse failed${record.lean ? " (lean rebuild)" : ""} · ${record.at}`,
        `${record.fromGeneration} · trigger: ${record.trigger} · reason: ${record.reason}`,
        `error: ${record.error}`,
      );
      if (index < entries.length - 1) lines.push("");
      return;
    }
    if (isStop(record)) {
      const startFill = record.work.startFill === null ? "?" : `${record.work.startFill}%`;
      lines.push(
        `### collapse stopped · ${record.at}`,
        `${record.fromGeneration} stays live · trigger: ${record.trigger} · reason: ${record.reason} · after a lean rebuild: ${record.afterLean ? "yes" : "no"}`,
        `model: ${record.model} · fill: ${fmtFill(record)} · work: ${record.work.steps} step(s), ${record.work.requests} req(s) (start ${startFill})`,
      );
      if (record.largest.length > 0) lines.push("largest items left in the head:", ...record.largest.map(fmtItem));
      if (index < entries.length - 1) lines.push("");
      return;
    }
    const entry = record;
    collapses += 1;
    const fill = fmtFill(entry);
    const startFill = entry.work.startFill === null ? "?" : `${entry.work.startFill}%`;
    const lean = entry.kind === "lean";
    lines.push(
      `### collapse #${collapses}${lean ? " (lean rebuild: the agent's pins removed)" : ""} · ${entry.at}`,
      `${entry.fromGeneration} → ${entry.toGeneration} · trigger: ${entry.trigger} · reason: ${entry.reason}`,
      `model: ${entry.model} · fill: ${fill} · work: ${entry.work.steps} step(s), ${entry.work.requests} req(s) (start ${startFill}) · pending writes: ${entry.pendingWrites}`,
      `brain: atlas ${fmtDelta(entry.brainBefore.atlas, entry.brainAfter.atlas)} · ledger ${fmtDelta(entry.brainBefore.ledger, entry.brainAfter.ledger)} · chat ${fmtDelta(entry.brainBefore.chat, entry.brainAfter.chat)} · pinned files ${fmtDelta(entry.brainBefore.files, entry.brainAfter.files)} · pinned ephemera ${fmtDelta(entry.brainBefore.ephemera, entry.brainAfter.ephemera)}`,
      `sweep: ${entry.swept ?? "none"} · archived ${entry.archivedCount} · dropped ${entry.droppedCount} · carried ${entry.carried} · resumed ${entry.resumed}`,
    );
    if (lean) {
      const removed = entry.removedPins ?? [];
      lines.push(removed.length > 0 ? "pins removed:" : "pins removed: none", ...removed.map(fmtItem));
    }
    if (entry.lastStateBlock !== null && entry.lastStateBlock.trim().length > 0) {
      lines.push("", "#### last <carto-state> before collapse", entry.lastStateBlock);
    }
    if (entry.bodyEntries.length > 0) {
      lines.push("", `#### collapsed generation body (${entry.bodyEntries.length} entries)`);
      for (const item of entry.bodyEntries) {
        const ts = item.timestamp === undefined ? "?" : new Date(item.timestamp).toISOString();
        lines.push("", `#${item.id} ${item.kind} · role ${item.role} · ${ts}`, item.body);
      }
    }
    if (index < entries.length - 1) lines.push("");
  });
  return lines.join("\n");
}

/** The archive as text for `/copy-session`: one line for each item, its text cut. */
export function formatArchiveSummary(archive: Archive): string {
  if (archive.items.length === 0) return "(archive is empty)";
  const lines: string[] = [`${archive.items.length} item(s) in archive:`];
  for (const item of archive.items) {
    const kind =
      item.layer === "record"
        ? `record:${item.record?.kind ?? "?"}`
        : `ephemeral:${item.ephemeral?.kind ?? "?"}`;
    const flags: string[] = [];
    if (item.pinned !== undefined) flags.push(`pinned(${item.pinned})`);
    if (item.mark !== undefined) flags.push(`mark:${item.mark.action}(${item.mark.author})`);
    if (item.restorePending === true) flags.push("restore-pending");
    const rawPreview =
      item.layer === "record"
        ? item.record?.kind === "atlas"
          ? `${(item.record.value as { title?: string }).title ?? ""}: ${(item.record.value as { text?: string }).text ?? ""}`
          : String((item.record?.value as { text?: string } | undefined)?.text ?? "")
        : String(item.ephemeral?.text ?? "");
    const preview = rawPreview.replace(/\s+/g, " ").trim().slice(0, 120);
    const meta = flags.length > 0 ? ` [${flags.join(", ")}]` : "";
    lines.push(`- ${kind} (gen ${item.sweptAtGeneration}, collapse #${item.sweptAtCollapse})${meta}: ${preview}`);
  }
  return lines.join("\n");
}
