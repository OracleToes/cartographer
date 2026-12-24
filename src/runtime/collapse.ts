// -> ADR-0005 -- §1: one store for each generation, and the old one is deleted whole
import { existsSync, readdirSync, readFileSync, statSync, unlinkSync } from "node:fs";
import { resolve } from "node:path";
import { randomBytes } from "node:crypto";

import { staleAtlasNodeIds } from "../domain/freshness.js";
import { projectContext, type AtlasMode, type Projection } from "../domain/projection.js";
import { personName } from "../domain/person.js";
import type { CartoBrain, ChatRecord } from "../domain/records.js";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { createReadTool } from "@earendil-works/pi-durable/tools";
import type { Tool, ToolCall } from "@earendil-works/pi-ai";
import { validateToolArguments } from "@earendil-works/pi-ai/utils/validation";
import { writeBackOf, type BrainStore } from "./brain-store.js";
import { applyArchiveMarks, archivedRecordOf, type Archive, type ArchivedItem, type ArchivedRecord, type EphemeralKind, type IncomingItem } from "../domain/archive.js";
import type { PinnedEphemeral } from "../domain/records.js";
import { isStateBlockText } from "../domain/state-block.js";
import { userText, withoutBlockPart } from "../domain/chat-identity.js";
import { HandleNumbering, advanceBase, baseOf, type HandleBase } from "../domain/item-handles.js";
import { withoutResultFooter } from "../domain/state-footer.js";
import { applyWrite, type BrainWrite } from "../domain/brain.js";
import { assertFileScope, isImageFile, lexicalProjectPath, readProjectSettings, resolvePinnedFile, resolveReadReference } from "./workspace.js";
import { contextDirectory, orderProjection, readGenerationFacts, removeSnapshot, snapshotPaths, writeSnapshot, type SnapshotUnit } from "./projection-files.js";

// -> ADR-0004 -- §12: with no units, the default order is used
/** The units of the previous head; empty when its sidecar has none or cannot be read. */
function snapshotUnitOrder(path: string): SnapshotUnit[] {
  try {
    const sidecar = JSON.parse(readFileSync(path, "utf8")) as { units?: unknown };
    if (!Array.isArray(sidecar.units)) return [];
    return sidecar.units.filter((unit): unit is SnapshotUnit =>
      typeof unit === "object" && unit !== null &&
      ["atlas", "ledger", "chat", "files", "ephemera"].includes(unit.part) &&
      typeof unit.key === "string" &&
      typeof unit.hash === "string" && /^[0-9a-f]{64}$/.test(unit.hash));
  } catch {
    return [];
  }
}

export interface GenerationFiles {
  generation: string;
  store: string;
  markdown: string;
  sidecar: string;
  hasStore: boolean;
  hasMarkdown: boolean;
  hasSidecar: boolean;
  mtimeMs: number;
}

export function generationPaths(root: string, generation: string): { store: string; markdown: string; sidecar: string } {
  const directory = contextDirectory(root);
  const paths = snapshotPaths(root, generation);
  return { store: resolve(directory, `${generation}.sqlite`), markdown: paths.markdown, sidecar: paths.sidecar };
}

export function newGenerationId(now: Date = new Date()): string {
  const stamp = now.toISOString().replace(/[-:]/g, "").replace(/\..+$/, "").replace("T", "T");
  return `gen-${stamp}Z-${randomBytes(3).toString("hex")}`;
}

function candidateGenerationIds(root: string): Set<string> {
  const directory = contextDirectory(root);
  const ids = new Set<string>();
  for (const name of readdirSync(directory)) {
    const match = /^(gen-[\w-]+)\.(sqlite|projection\.md|projection\.json)$/.exec(name);
    if (match !== null && match[1] !== undefined) ids.add(match[1]);
  }
  return ids;
}

export function discoverGenerations(root: string): GenerationFiles[] {
  const generations: GenerationFiles[] = [];
  for (const generation of candidateGenerationIds(root)) {
    const paths = generationPaths(root, generation);
    const storeStat = existsSync(paths.store) ? statSync(paths.store) : undefined;
    const markdownStat = existsSync(paths.markdown) ? statSync(paths.markdown) : undefined;
    const sidecarStat = existsSync(paths.sidecar) ? statSync(paths.sidecar) : undefined;
    const mtimeMs = Math.max(storeStat?.mtimeMs ?? 0, markdownStat?.mtimeMs ?? 0, sidecarStat?.mtimeMs ?? 0);
    generations.push({
      generation,
      store: paths.store,
      markdown: paths.markdown,
      sidecar: paths.sidecar,
      hasStore: storeStat !== undefined,
      hasMarkdown: markdownStat !== undefined,
      hasSidecar: sidecarStat !== undefined,
      mtimeMs,
    });
  }
  // -> ADR-0005 -- §1: a generation's name starts with a timestamp
  return generations.sort((left, right) => (right.mtimeMs - left.mtimeMs) || right.generation.localeCompare(left.generation));
}

export function removeGenerationFiles(root: string, generation: GenerationFiles): void {
  unlinkIfExists(generation.store);
  removeSnapshot({ directory: contextDirectory(root), markdown: generation.markdown, sidecar: generation.sidecar });
}

function unlinkIfExists(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // -> ADR-0005 -- §3: recovery checks afterwards that the files are gone
  }
}

const activeCollapses = new Set<string>();

// -> ADR-0005 -- §3: never infers success from timestamps
/** Finishes or undoes a cut-off collapse, or throws and keeps its journal. `finishing`: the collapse itself calls. */
export async function recoverCollapse(root: string, brain: BrainStore, finishing = false): Promise<void> {
  if (activeCollapses.has(resolve(root)) && !finishing) throw new Error("A collapse is still running for this project.");
  await brain.recoverCollapseJournal(async (journal) => {
    if (!Number.isSafeInteger(journal.ownerPid) || journal.ownerPid <= 0) throw new Error("Invalid collapse owner; all generation files were preserved.");
    if (journal.ownerPid !== process.pid) {
      let alive = true;
      try { process.kill(journal.ownerPid, 0); } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ESRCH") alive = false;
      }
      if (alive) throw new Error("Another process may still be collapsing this project; all generation files were preserved.");
    }
    const valid = (id: string) => /^gen-[\w-]+$/.test(id);
    if (!valid(journal.source) || !valid(journal.destination) || journal.source === journal.destination) {
      throw new Error("Invalid collapse journal; refusing to remove generation files.");
    }
    const keep = generationPaths(root, journal.committed ? journal.destination : journal.source);
    if (!existsSync(keep.store) || !existsSync(keep.markdown) || !existsSync(keep.sidecar)) {
      throw new Error("Collapse recovery cannot find the complete generation to keep; all remaining files were preserved.");
    }
    const keepDatabase = await openNodeSqliteDatabase(keep.store, { mode: "read-only" });
    try {
      const integrity = await keepDatabase.get<{ quick_check: string }>("PRAGMA quick_check");
      if (integrity?.quick_check !== "ok") throw new Error("The generation to keep failed its integrity check.");
    } finally {
      await keepDatabase.close();
    }
    const discardId = journal.committed ? journal.source : journal.destination;
    const discard = generationPaths(root, discardId);
    // -> ADR-0005 -- §3: the old store may go only because the archive has what it held
    unlinkIfExists(discard.store);
    if (existsSync(discard.store)) throw new Error("Collapse recovery could not remove the superseded store; its journal remains for retry.");
    unlinkIfExists(`${discard.store}-wal`);
    unlinkIfExists(`${discard.store}-shm`);
    removeSnapshot({ directory: contextDirectory(root), markdown: discard.markdown, sidecar: discard.sidecar });
    if ([discard.store, `${discard.store}-wal`, `${discard.store}-shm`, discard.markdown, discard.sidecar].some(existsSync)) {
      throw new Error("Collapse recovery could not remove the superseded generation; its journal remains for retry.");
    }
  });
}

/** The live generation, or null when one must be created, and the names of the remainders it removed. */
export async function reconcileGenerations(root: string, brain: BrainStore): Promise<{ live: GenerationFiles | null; removed: string[] }> {
  await recoverCollapse(root, brain);
  const generations = discoverGenerations(root);
  const stores = generations.filter((generation) => generation.hasStore);
  // -> ADR-0005 -- §3: such a store may hold the only copy of live messages
  if (stores.some((generation) => !generation.hasMarkdown || !generation.hasSidecar)) {
    throw new Error("A generation store is missing its snapshot; all generation files were preserved for recovery.");
  }
  if (stores.length > 1) {
    throw new Error("Multiple unjournaled generation stores exist; all were preserved for recovery.");
  }
  const removed: string[] = [];
  for (const incomplete of generations.filter((generation) => !generation.hasStore)) {
    removeGenerationFiles(root, incomplete);
    removed.push(incomplete.generation);
  }
  return { live: stores[0] ?? null, removed };
}

// -> ADR-0005 -- §4: what is taken, and as what
/** The ephemeral items that are still in a store's context. Throws when the store cannot be read. */
export async function readGenerationEphemera(storePath: string, generation: string): Promise<IncomingItem[]> {
  if (!existsSync(storePath)) throw new Error(`Live generation store is missing: ${storePath}`);
  // -> ADR-0005 -- §5: a damaged store read as an empty one would lose the only copy
  const database = await openNodeSqliteDatabase(storePath, { mode: "read-only" });
  try {
    const table = await database.get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'live_entries'",
    );
    if (table === undefined) {
      // -> ADR-0005 -- §5: a new store has no tables until Pi opens it
      const other = await database.get<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1",
      );
      if (other !== undefined) throw new Error(`Live generation has an unrecognized store schema: ${storePath}`);
      return [];
    }
    const rows = await database.all<{ id: string; head: number | null; record: string }>(
      "SELECT id, head, record FROM live_entries ORDER BY id",
    );
    // -> ADR-0005 -- §5: what is before the newest head marker has left the context already
    const newestHead = rows.reduce<number>((latest, row) => (row.head === null ? latest : Math.max(latest, Number(row.id))), 0);
    const tools = new Map<string, { name: string; path?: string }>();
    const callMessages = new Map<string, unknown>();
    const parsed = rows
      .filter((row) => Number(row.id) >= newestHead)
      .map((row) => {
        const entry = JSON.parse(row.record) as StoredEntry;
        return { id: String(row.id), entry, original: entry };
      });
    const removed = removedPartKeys(parsed.map(({ entry }) => entry), generation);
    const changedParts = editedPartValues(parsed.map(({ entry }) => entry), generation);
    // -> ADR-0005 -- §5: an item deleted now must not come back in the archive
    const edits = new Map<string, NonNullable<StoredEntry["edits"]>[number]>();
    for (const { entry } of parsed) {
      for (const edit of entry.edits ?? []) edits.set(String(edit.target), edit);
    }
    for (const item of parsed) {
      const edit = edits.get(item.id);
      if (edit !== undefined) item.entry = { ...item.entry, model: edit.action === "replace" ? (edit.messages ?? []) : [] };
    }
    for (const { original } of parsed) {
      // -> ADR-0005 -- §5: a result needs its call, also when an edit removed the call
      for (const call of toolCallsOf(original)) tools.set(call.id, call);
      for (const message of original.model ?? []) {
        if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
        for (const part of message.content) {
          if (part === null || typeof part !== "object") continue;
          const call = part as { type?: unknown; id?: unknown };
          if (call.type === "toolCall" && typeof call.id === "string") callMessages.set(call.id, { ...message, content: [part] });
        }
      }
    }
    // -> ADR-0005 -- §5: the call as it is in the context now is preferred
    for (const { entry } of parsed) {
      for (const call of toolCallsOf(entry)) tools.set(call.id, call);
      for (const message of entry.model ?? []) {
        if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
        for (const part of message.content) {
          if (part === null || typeof part !== "object") continue;
          const call = part as { type?: unknown; id?: unknown };
          if (call.type === "toolCall" && typeof call.id === "string") callMessages.set(call.id, { ...message, content: [part] });
        }
      }
    }
    const incoming: IncomingItem[] = [];
    for (const { id, entry, original } of parsed) {
      const oldMessage = original.model?.[0];
      const message = entry.model?.[0];
      const keys = oldMessage?.role === "assistant" && message?.role === "assistant"
        ? stablePartKeys(oldMessage.content, message.content, removed.get(id) ?? new Set(), changedParts.get(id))
        : undefined;
      // -> ADR-0005 -- §5: a restore needs the id of the call
      const callId = callIdOf(entry);
      const call = callId === undefined ? undefined : tools.get(callId);
      const tool = call?.name;
      const path = call?.path;
      for (const part of ephemeralPartsOf(entry, tool, keys)) {
        let model: unknown;
        if (message?.role === "assistant" && Array.isArray(message.content)) {
          const index = keys?.indexOf(part.key) ?? -1;
          if (index >= 0) model = [{ ...message, content: [message.content[index]], stopReason: part.value.kind === "toolCall" ? "toolUse" : "stop" }];
        } else if (message?.role === "toolResult" && callId !== undefined) {
          const callMessage = callMessages.get(callId);
          if (callMessage !== undefined) model = [callMessage, withoutResultFooter(message)];
        } else if (message?.role === "user") {
          // -> ADR-0005 -- §5: the state block it once carried is a past state
          model = [{ ...message, content: withoutBlockPart(message.content) }];
        }
        incoming.push({
          id: ephemeralItemId(generation, id, part.key),
          layer: "ephemeral",
          ephemeral: {
            ...part.value,
            ...(model === undefined ? {} : { model }),
            ...(callId === undefined
              ? {}
              : { data: { callId, ...(tool === undefined ? {} : { tool }), ...(path === undefined ? {} : { path }) } }),
          },
        });
      }
    }
    return incoming;
  } finally {
    await database.close().catch(() => undefined);
  }
}

// -> SPEC.md -- §5.4: the next generation numbers above these
/** The last `X`, `R` and `S` numbers a store used, omitted items included; `base` when it holds no entries. */
export async function readGenerationHandleTotals(storePath: string, base: HandleBase): Promise<HandleBase> {
  if (!existsSync(storePath)) throw new Error(`Live generation store is missing: ${storePath}`);
  const database = await openNodeSqliteDatabase(storePath, { mode: "read-only" });
  try {
    const table = await database.get<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'live_entries'");
    if (table === undefined) return base;
    const rows = await database.all<{ id: string; head: number | null; record: string }>("SELECT id, head, record FROM live_entries ORDER BY id");
    const newestHead = rows.reduce<number>((latest, row) => (row.head === null ? latest : Math.max(latest, Number(row.id))), 0);
    const numbering = new HandleNumbering(base);
    for (const row of rows) {
      if (Number(row.id) < newestHead) continue;
      const entry = JSON.parse(row.record) as StoredEntry;
      numbering.feed({ id: row.id, kind: entry.kind, model: entry.model });
    }
    return numbering.totals();
  } finally {
    await database.close().catch(() => undefined);
  }
}

/** One row of the store's `live_entries` table, as far as it is read here. */
interface StoredEntry {
  kind?: string;
  data?: unknown;
  model?: Array<{ role?: string; content?: unknown }>;
  edits?: Array<{ target: string | number; action: "omit" | "replace"; messages?: Array<{ role?: string; content?: unknown }> }>;
}

// -> ADR-0005 -- §6: a guess could delete or pin a different, identical part
/** The original keys of the parts in `current`. Throws when they cannot be told for certain. */
export function stablePartKeys(original: unknown, current: unknown, removed: ReadonlySet<string>, changed?: ReadonlyMap<string, string>): string[] {
  if (!Array.isArray(original) || !Array.isArray(current)) throw new Error("Cannot identify edited context parts safely");
  let thinking = 0;
  let text = 0;
  const candidates = original.map((part: unknown, index: number) => {
    const type = part !== null && typeof part === "object" ? (part as { type?: unknown }).type : undefined;
    const key = type === "thinking" ? `t${thinking++}` : type === "text" ? `x${text++}` : type === "toolCall" ? `c${index}` : `other${index}`;
    return { key, part };
  }).filter(({ key }) => !removed.has(key));
  if (candidates.length !== current.length || candidates.some(({ key, part }, index) => (changed?.get(key) ?? JSON.stringify(part)) !== JSON.stringify(current[index]))) {
    throw new Error("Context parts changed outside Carto; refusing to guess their identities");
  }
  return candidates.map(({ key }) => key);
}

/** The new JSON of each part that Carto edited, by entry id and part key. */
export function editedPartValues(entries: readonly { kind?: string | undefined; data?: unknown }[], generation: string): Map<string, Map<string, string>> {
  const changed = new Map<string, Map<string, string>>();
  for (const entry of entries) {
    if ((entry.kind !== "carto.edit-work" && entry.kind !== "carto.edit-chat") || entry.data === null || typeof entry.data !== "object") continue;
    const data = entry.data as { entry?: unknown; item?: unknown; partJson?: unknown };
    if (typeof data.entry !== "string" || typeof data.item !== "string" || typeof data.partJson !== "string") continue;
    const prefix = `${generation}:${data.entry}:`;
    if (!data.item.startsWith(prefix)) continue;
    const values = changed.get(data.entry) ?? new Map<string, string>();
    values.set(data.item.slice(prefix.length), data.partJson);
    changed.set(data.entry, values);
  }
  return changed;
}

/** The keys of the parts that Carto removed, by entry id. */
export function removedPartKeys(entries: readonly { kind?: string | undefined; data?: unknown }[], generation: string): Map<string, Set<string>> {
  const removed = new Map<string, Set<string>>();
  for (const entry of entries) {
    if (entry.kind !== "carto.apply-now" || entry.data === null || typeof entry.data !== "object") continue;
    const data = entry.data as { entry?: unknown; item?: unknown };
    if (typeof data.entry !== "string" || typeof data.item !== "string") continue;
    const prefix = `${generation}:${data.entry}:`;
    if (!data.item.startsWith(prefix)) continue;
    const keys = removed.get(data.entry) ?? new Set<string>();
    keys.add(data.item.slice(prefix.length));
    removed.set(data.entry, keys);
  }
  return removed;
}

function toolCallsOf(entry: StoredEntry): Array<{ id: string; name: string; path?: string }> {
  const calls: Array<{ id: string; name: string; path?: string }> = [];
  for (const message of entry.model ?? []) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part === null || typeof part !== "object" || (part as { type?: unknown }).type !== "toolCall") continue;
      const call = part as { id?: unknown; name?: unknown; arguments?: unknown };
      if (typeof call.id !== "string" || typeof call.name !== "string") continue;
      // -> ADR-0005 -- §5: only the call says what a `read` was a read of
      const args = call.arguments;
      const path =
        args !== null && typeof args === "object" && typeof (args as { path?: unknown }).path === "string"
          ? (args as { path: string }).path
          : undefined;
      calls.push({ id: call.id, name: call.name, ...(path === undefined ? {} : { path }) });
    }
  }
  return calls;
}

/** The call that a tool result answers; undefined for any other entry. */
function callIdOf(entry: StoredEntry): string | undefined {
  for (const message of entry.model ?? []) {
    const id = (message as { toolCallId?: unknown }).toolCallId;
    if (message.role === "toolResult" && typeof id === "string") return id;
  }
  return undefined;
}

/** The reasoning and the text of an entry, blank parts left out. */
function modelTexts(entry: StoredEntry): { thinking: string[]; text: string[] } {
  const thinking: string[] = [];
  const text: string[] = [];
  for (const rawMessage of entry.model ?? []) {
    // -> ADR-0004 -- §8: the state footer is not part of a result's text
    const message = withoutResultFooter(rawMessage);
    if (!Array.isArray(message.content)) {
      if (typeof message.content === "string" && message.content.trim().length > 0) text.push(message.content);
      continue;
    }
    for (const part of message.content) {
      if (part === null || typeof part !== "object") continue;
      const piece = part as { type?: unknown; thinking?: unknown; text?: unknown };
      if (piece.type === "thinking" && typeof piece.thinking === "string" && piece.thinking.trim().length > 0) {
        thinking.push(piece.thinking);
      } else if (piece.type === "text" && typeof piece.text === "string" && piece.text.trim().length > 0) {
        text.push(piece.text);
      }
    }
  }
  return { thinking, text };
}

// -> ADR-0005 -- §4: a pin is a promise only if it names the thing that is swept
/** The id of an ephemeral item, when it is swept and when it is pinned. */
export function ephemeralItemId(generation: string, entryId: string | number, key: string): string {
  return `${generation}:${entryId}:${key}`;
}

/** The items one entry gives the archive; none for bookkeeping, a `chat` call or a kept state block. */
export function ephemeralPartsOf(entry: StoredEntry, tool: string | undefined, keys?: readonly string[]): Array<{ key: string; value: NonNullable<IncomingItem["ephemeral"]> }> {
  const parts: Array<{ key: string; value: NonNullable<IncomingItem["ephemeral"]> }> = [];
  const role = entry.model?.find((message) => typeof message.role === "string")?.role;
  const { thinking, text } = modelTexts(entry);
  if (role === "assistant") {
    const content = entry.model?.[0]?.content;
    if (!Array.isArray(content)) return parts;
    const stable = keys ?? stablePartKeys(content, content, new Set());
    for (const [index, part] of content.entries()) {
      if (part === null || typeof part !== "object") continue;
      const value = part as { type?: unknown; thinking?: unknown; text?: unknown; name?: unknown; arguments?: unknown };
      const key = stable[index];
      if (key === undefined) throw new Error("Missing stable part key");
      if (value.type === "thinking" && typeof value.thinking === "string" && value.thinking.trim()) {
        parts.push({ key, value: { kind: "reasoning", text: value.thinking } });
      } else if (value.type === "text" && typeof value.text === "string" && value.text.trim()) {
        parts.push({ key, value: { kind: "plainText", text: value.text } });
      } else if (value.type === "toolCall" && value.name !== "chat") {
        parts.push({ key, value: { kind: "toolCall", text: `${String(value.name)} ${JSON.stringify(value.arguments ?? {})}` } });
      }
    }
    return parts;
  }
  for (const [index, value] of thinking.entries()) parts.push({ key: `t${index}`, value: { kind: "reasoning", text: value } });

  if (role === "toolResult") {
    const content = entry.model?.[0]?.content;
    const containsImage = Array.isArray(content) && content.some((part) => part !== null && typeof part === "object" && (part as { type?: unknown }).type === "image");
    const result = [...text, ...(containsImage ? ["[image]"] : [])].join("\n");
    if (result.trim().length === 0) return parts;
    // -> SPEC.md -- §5.5: a collapse reads a pinned `read` again
    const kind: EphemeralKind = tool === "read" ? "readResult" : "toolResult";
    parts.push({ key: "r", value: { kind, text: result } });
    return parts;
  }
  // -> ADR-0005 -- §4: a state block is Carto's own message, not the person's words
  const personText = role === "user" ? userText(entry.model?.find((message) => message.role === "user")?.content) : undefined;
  if (personText !== undefined && isStateBlockText(personText)) return parts;
  const kind: EphemeralKind = role === "user" ? "personMessage" : "plainText";
  // -> ADR-0005 -- §4: a message is one item, however many text blocks it has
  const values = personText !== undefined ? [personText] : text;
  for (const [index, value] of values.entries()) if (value.trim()) parts.push({ key: `x${index}`, value: { kind, text: value } });
  return parts;
}

/** The file as it is now; undefined when it is missing, not readable, not a regular file, or an image. */
function readPinnedFile(root: string, path: string, readResult = false): string | undefined {
  let real: string | null;
  try { real = readResult ? resolveReadReference(root, path, readProjectSettings(root).pathScope) : resolvePinnedFile(root, path); }
  catch { return undefined; }
  if (real === null) return undefined;
  try {
    if (!statSync(real).isFile() || isImageFile(real)) return undefined;
    return readFileSync(real, "utf8");
  } catch {
    return undefined;
  }
}

// -> ADR-0005 -- §7: the limits of pi-durable's own `read`
const READ_MAX_LINES = 2000;
const READ_MAX_BYTES = 50 * 1024;

// -> ADR-0005 -- §7: a copy of pi-durable's `formatSize`, which it does not export
function formatReadSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

// -> ADR-0005 -- §7: the same text as a fresh `read` of that slice
/** The lines and the notes that `read` adds. An offset past the end gives its error text, never a throw. */
export function renderReadSlice(text: string, path: string, offset: number | undefined, limit: number | undefined): string {
  const body = text.startsWith("\uFEFF") ? text.slice(1) : text;
  const lines = body.split("\n");
  const total = lines.length;
  const note = (severity: string, message: string): string => `<harness>\n[${severity}] ${message}\n</harness>`;
  const startLine = offset ? Math.max(0, offset - 1) : 0;
  if (startLine >= total) return note("error", `Offset ${offset} is beyond end of file (${total} lines total)`);
  const start = Math.trunc(startLine);
  const startDisplay = startLine + 1;
  let end = total;
  let userLimited: number | undefined;
  if (limit !== undefined) {
    const endLine = Math.min(startLine + limit, total);
    userLimited = endLine - startLine;
    end = Math.max(start, Math.trunc(endLine) < 0 ? Math.max(total + Math.trunc(endLine), 0) : Math.trunc(endLine)); // a negative end counts from the last line, as `slice` does
  }
  const selected = lines.slice(start, end).join("\n");
  // -> ADR-0005 -- §7: counted as `read` counts, so a last newline adds no line
  const counted = selected === "" ? [] : selected.endsWith("\n") ? selected.split("\n").slice(0, -1) : selected.split("\n");
  const bytes = Buffer.byteLength(selected, "utf8");
  let output = selected;
  let message: { severity: string; text: string } | undefined;
  if (counted.length > READ_MAX_LINES || bytes > READ_MAX_BYTES) {
    const first = counted[0] ?? "";
    const firstBytes = Buffer.byteLength(first, "utf8");
    if (firstBytes > READ_MAX_BYTES) {
      // -> ADR-0005 -- §7: the first line alone is over the byte limit
      let cut = Buffer.from(first, "utf8").subarray(0, READ_MAX_BYTES).toString("utf8");
      if (cut.endsWith("\uFFFD") && !first.startsWith(cut)) cut = cut.slice(0, -1);
      const shown = Buffer.byteLength(cut, "utf8");
      output = cut;
      message = { severity: "warn", text: `Line ${startDisplay} is ${formatReadSize(firstBytes)}, exceeds the ${formatReadSize(READ_MAX_BYTES)} limit; showing its first ${formatReadSize(shown)}. Use bash: sed -n '${startDisplay}p' ${path} | tail -c +${shown + 1}` };
    } else {
      const kept: string[] = [];
      let used = 0;
      let byBytes = false;
      for (let index = 0; index < counted.length && index < READ_MAX_LINES; index++) {
        const lineBytes = Buffer.byteLength(counted[index] ?? "", "utf8") + (index > 0 ? 1 : 0);
        if (used + lineBytes > READ_MAX_BYTES) { byBytes = true; break; }
        kept.push(counted[index] ?? "");
        used += lineBytes;
      }
      if (!byBytes && kept.length >= counted.length) byBytes = true;
      output = kept.join("\n");
      const endDisplay = startDisplay + kept.length - 1;
      message = { severity: "info", text: `Showing lines ${startDisplay}-${endDisplay} of ${total}${byBytes ? ` (${formatReadSize(READ_MAX_BYTES)} limit)` : ""}. Use offset=${endDisplay + 1} to continue.` };
    }
  } else if (userLimited !== undefined && startLine + userLimited < total) {
    message = { severity: "info", text: `${total - (startLine + userLimited)} more lines in file. Use offset=${startLine + userLimited + 1} to continue.` };
  }
  return [output, ...(message === undefined ? [] : [note(message.severity, message.text)])].filter((part) => part !== "").join("\n");
}

/** The parameters of the package's `read` tool; undefined until the first use. */
let readParameters: Tool["parameters"] | undefined;

// -> ADR-0005 -- §7: `"10"` from a small model is the 10 that the read used
/** The `offset` and `limit` of a `read` call, as the tool takes them; `{}` for a whole-file read. */
export function readSliceOf(args: unknown): { offset?: number; limit?: number } {
  if (args === null || typeof args !== "object") return {};
  let coerced: unknown = args;
  try {
    readParameters ??= createReadTool().parameters as Tool["parameters"];
    const tool = { name: "read", description: "", parameters: readParameters } as Tool;
    coerced = validateToolArguments(tool, { type: "toolCall", id: "", name: "read", arguments: args } as ToolCall);
  } catch { /* invalid arguments: as they are */ }
  if (coerced === null || typeof coerced !== "object") return {};
  const { offset, limit } = coerced as { offset?: unknown; limit?: unknown };
  return {
    ...(typeof offset === "number" && Number.isFinite(offset) ? { offset } : {}),
    ...(typeof limit === "number" && Number.isFinite(limit) ? { limit } : {}),
  };
}

// -> ADR-0005 -- §7: the collapse and its forecast must read the same text
/** A pinned `read` read again: its slice, or the whole file if it took none. Undefined when it cannot be read. */
export function readPinnedRead(root: string, entity: NonNullable<PinnedEphemeral["entity"]>): string | undefined {
  if (entity.path === undefined) return undefined;
  const text = readPinnedFile(root, entity.path, true);
  if (text === undefined || (entity.offset === undefined && entity.limit === undefined)) return text;
  return renderReadSlice(text, entity.path, entity.offset, entity.limit);
}

/** The path under the real root; null when it, or where its links lead, is outside the project or in `.brain`. */
function safeResolve(root: string, path: string): string | null {
  try {
    assertFileScope(root, path, "strict");
    return lexicalProjectPath(root, path);
  } catch {
    return null;
  }
}

/** Each pinned file read now, by the path of its pin; undefined when it cannot be read. */
export function pinnedFileTexts(root: string, brain: CartoBrain): Map<string, string | undefined> {
  return new Map(brain.files.map((file) => [file.path, readPinnedFile(root, file.path)]));
}

// -> ADR-0005 -- §7: the head names each file it holds by its handle
/** The `F` handle of each pinned file that could be read, by the path of its pin; a new one if it had none. */
export async function pinnedFileHandleMap(root: string, brain: BrainStore, files: CartoBrain["files"], texts: ReadonlyMap<string, string | undefined>): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  const table = files.length === 0 ? undefined : await brain.treeHandles(root);
  for (const file of files) {
    if (table === undefined || file.path === "" || texts.get(file.path) === undefined) continue;
    try {
      const absolute = resolve(root, file.path);
      if (!statSync(absolute).isFile()) continue;
      const [handle] = await table.assign([absolute], "file");
      if (handle !== undefined) found.set(file.path, handle);
    } catch { /* outside the project or unreadable: named by path */ }
  }
  return found;
}

/** The text of a file with the stat it was read under, by its full path. */
export type PinnedTextCache = Map<string, { mtimeMs: number; size: number; text: string | undefined }>;

// -> ADR-0005 -- §7: for a caller that asks every round
/** The same as `pinnedFileTexts`, but a file with the same time and size is not read again. */
export function pinnedFileTextsCached(root: string, brain: CartoBrain, cache: PinnedTextCache): Map<string, string | undefined> {
  const result = new Map<string, string | undefined>();
  const seen = new Set<string>();
  for (const file of brain.files) {
    let real: string | null = null;
    try { real = resolvePinnedFile(root, file.path); } catch { real = null; }
    let stat: import("node:fs").Stats | undefined;
    if (real !== null) { try { stat = statSync(real); } catch { stat = undefined; } }
    if (real === null || stat === undefined) { result.set(file.path, undefined); continue; }
    seen.add(real);
    const held = cache.get(real);
    if (held !== undefined && held.mtimeMs === stat.mtimeMs && held.size === stat.size) { result.set(file.path, held.text); continue; }
    const text = readPinnedFile(root, file.path);
    cache.set(real, { mtimeMs: stat.mtimeMs, size: stat.size, text });
    result.set(file.path, text);
  }
  for (const key of cache.keys()) if (!seen.has(key)) cache.delete(key);
  return result;
}

function mtimeOf(root: string, path: string): number | null {
  const real = safeResolve(root, path);
  if (real === null) return null;
  try {
    return statSync(real).mtimeMs;
  } catch {
    return null;
  }
}

// -> ADR-0005 -- §2: before the head is rendered, so that the head shows the marks as they are now
/** Sets and clears the stale marks of the Atlas nodes, one write each; returns the Brain after them. */
export async function refreshFreshness(root: string, brain: CartoBrain, apply: BrainStore["apply"], now: number): Promise<CartoBrain> {
  const stale = new Set(staleAtlasNodeIds(brain, (path) => mtimeOf(root, path)));
  let next = brain;
  for (const node of brain.atlas) {
    const shouldBeStale = stale.has(node.id);
    const isStale = node.stale === true;
    if (shouldBeStale === isStale) continue;
    next = await apply({ kind: "atlas.stale", id: node.id, stale: shouldBeStale }, now);
  }
  return next;
}

/** The Brain writes that a collapse shares with its forecast, and what they rest on. */
interface CollapseWritePlan {
  leaving: LeavingRecord[];
  /** Ids of the pinned items, which the sweep leaves. */
  pins: Set<string>;
  /** Ids of the items the person marked for deletion, pinned ones included. */
  deletions: Set<string>;
  /** The writes before the handle counters advance: the ephemeral deletions. */
  first: { write: BrainWrite; now: number }[];
  /** The writes after: the marked records leave, pinned files get stale marks, pinned reads get their new text. */
  rest: { write: BrainWrite; now: number }[];
  /** Each pinned file as the collapse reads it. */
  fileTexts: Map<string, string | undefined>;
}

// -> ADR-0005 -- §10: the collapse and its forecast cannot disagree on what leaves
function planCollapseWrites(root: string, refreshed: CartoBrain, now: number, texts?: Map<string, string | undefined>): CollapseWritePlan {
  // -> SPEC.md -- §4.1: an applied mark is gone, and so is the record from the Brain
  const leaving = markedForCollapse(refreshed);
  // -> ADR-0005 -- §4: a pinned item is in the Brain, and the new head is built from the Brain
  const pins = new Set(refreshed.ephemera.filter((item) => item.pinned !== undefined).map((item) => item.id));
  const deletions = new Set(refreshed.ephemeralDeletes ?? []);
  const first: { write: BrainWrite; now: number }[] = [];
  for (const id of deletions) {
    first.push({ write: { kind: "ephemeral.delete-mark", id, marked: false }, now });
    if (pins.has(id)) first.push({ write: { kind: "ephemeral.unpin", id, drop: true }, now });
  }
  const rest: { write: BrainWrite; now: number }[] = [];
  for (const record of leaving) {
    rest.push({ write: { kind: "mark.clear", target: record.kind, id: record.id }, now });
    rest.push({ write: { kind: "delete", target: record.kind, id: record.id }, now });
  }
  // -> ADR-0005 -- §7: a pin that kept the old bytes would be a stale quotation
  const fileTexts = texts ?? pinnedFileTexts(root, refreshed);
  for (const file of refreshed.files) {
    const text = fileTexts.get(file.path);
    const stale = text === undefined;
    const already = file.stale === true;
    if (stale !== already) rest.push({ write: { kind: "file.stale", path: file.path, stale }, now });
  }
  for (const item of refreshed.ephemera) {
    if (item.pinned === undefined || deletions.has(item.id)) continue;
    const entity = item.kind === "readResult" ? item.entity : undefined;
    if (entity?.path === undefined) continue;
    const text = readPinnedRead(root, entity);
    if (text === undefined) continue;
    const refreshedItem: PinnedEphemeral = { ...item, text };
    rest.push({ write: { kind: "ephemeral.pin", item: refreshedItem }, now });
  }
  return { leaving, pins, deletions, first, rest, fileTexts };
}

/** What a collapse would build now, without collapsing. */
export interface CollapseForecast {
  /** The Brain after the collapse's writes. */
  brain: CartoBrain;
  /** Each pinned file as the collapse would read it. */
  fileTexts: Map<string, string | undefined>;
  /** The head the collapse would freeze, in the default order. */
  projection: Projection;
}

// -> ADR-0005 -- §10: who uses it, and what it leaves out
/** Writes nothing. With `archive`, the Brain records marked for restore are counted too. */
export function forecastCollapse(
  root: string,
  brain: CartoBrain,
  person: string,
  options: { archive?: Archive; fileTexts?: Map<string, string | undefined>; now?: number; atlasMode?: AtlasMode } = {},
): CollapseForecast {
  const now = options.now ?? Date.now();
  const plan = planCollapseWrites(root, brain, now, options.fileTexts);
  let next = brain;
  for (const step of [...plan.first, ...plan.rest]) next = applyWrite(next, step.write, step.now);
  if (options.archive !== undefined) {
    for (const item of applyArchiveMarks(options.archive).restored) {
      const write = writeBackOf(item);
      if (write !== undefined) next = applyWrite(next, write, now);
    }
  }
  // -> ADR-0005 -- §10: an index head is far smaller than a full one
  const choices = options.atlasMode === undefined ? {} : { atlasMode: options.atlasMode };
  return { brain: next, fileTexts: plan.fileTexts, projection: projectContext(next, plan.fileTexts, person, choices) };
}

export interface CollapseOptions {
  /** The collapse's own clock. Absent: the system's. */
  now?: () => number;
  // -> ADR-0004 -- §11: the head must name somebody either way
  /** The name the agent calls the person. Absent: the account that launched Carto. */
  person?: string;
  /** How the new head shows the Atlas. Absent: `full`. */
  atlasMode?: AtlasMode;
  // -> SPEC.md -- §3.1: each of them is read once, as the first turn
  /** Texts of the person's messages that start the new generation; their Chat records stay out of the head. */
  carriedTexts?: readonly string[];
  /** The same messages by the ids of their Chat records, when known. */
  carriedChatIds?: readonly string[];
  // -> ADR-0005 -- §8: the item's own messages left with their store
  /** The model stamped on an item that is archived from its pin. Absent: `unknown`. */
  model?: { api: string; provider: string; model: string };
  // -> SPEC.md -- §4: a failed collapse must leave the agent's pins as they were
  /** A lean rebuild: the agent's pins on items and files go, and `chat` is the record that tells the agent. */
  lean?: { chat: ChatRecord };
}

const UNKNOWN_MODEL = { api: "unknown", provider: "unknown", model: "unknown" } as const;

/** The writes that remove the agent's pins on items and files. Its pins on Atlas nodes stay. */
export function agentPinRemovals(brain: CartoBrain): BrainWrite[] {
  return [
    ...brain.ephemera.filter((item) => item.pinned === "agent").map((item): BrainWrite => ({ kind: "ephemeral.unpin", id: item.id, author: "agent" })),
    ...brain.files.filter((file) => file.pinned === "agent").map((file): BrainWrite => ({ kind: "file.pin", path: file.path, pinned: null })),
  ];
}

// -> ADR-0005 -- §8: only the Brain holds it, so its messages are made again
/** A pinned item as the archive takes it: its call and result, or its one message, with zero usage. */
export function archivedPinOf(item: PinnedEphemeral, model: { api: string; provider: string; model: string }): IncomingItem {
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const callId = item.entity?.callId ?? `call_pin_${item.id.replace(/[^A-Za-z0-9_-]/g, "_").slice(-40)}`;
  const tool = item.entity?.tool ?? (item.kind === "readResult" ? "read" : "bash");
  // -> ADR-0005 -- §8: a pinned call's text holds its arguments, a result's command is nowhere
  let args: Record<string, unknown> = {};
  if (item.kind === "toolCall" && item.text.startsWith(`${tool} `)) {
    try {
      const parsed: unknown = JSON.parse(item.text.slice(tool.length + 1));
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) args = { ...(parsed as Record<string, unknown>) };
    } catch {
      // -> ADR-0005 -- §8: then the pin's entity is all there is
    }
  }
  if (item.entity?.path !== undefined) args.path = item.entity.path;
  if (item.entity?.offset !== undefined) args.offset = item.entity.offset;
  if (item.entity?.limit !== undefined) args.limit = item.entity.limit;
  const assistant = (content: unknown[], stopReason: string) => ({ role: "assistant", content, ...model, usage, stopReason, timestamp: item.createdAt });
  let messages: unknown[];
  if (item.kind === "readResult" || item.kind === "toolResult") {
    messages = [
      assistant([{ type: "toolCall", id: callId, name: tool, arguments: args }], "toolUse"),
      { role: "toolResult", toolCallId: callId, toolName: tool, content: [{ type: "text", text: item.text }], isError: false, timestamp: item.createdAt },
    ];
  } else if (item.kind === "toolCall") {
    messages = [assistant([{ type: "toolCall", id: callId, name: tool, arguments: args }], "toolUse")];
  } else if (item.kind === "reasoning") {
    messages = [assistant([{ type: "thinking", thinking: item.text }], "stop")];
  } else if (item.kind === "plainText") {
    messages = [assistant([{ type: "text", text: item.text }], "stop")];
  } else {
    messages = [{ role: "user", content: item.text, timestamp: item.createdAt }];
  }
  return {
    id: item.id,
    layer: "ephemeral",
    ephemeral: {
      kind: item.kind,
      text: item.text,
      model: messages,
      ...(item.entity === undefined
        ? {}
        : {
            data: {
              callId,
              tool,
              ...(item.entity.path === undefined ? {} : { path: item.entity.path }),
              ...(item.entity.offset === undefined ? {} : { offset: item.entity.offset }),
              ...(item.entity.limit === undefined ? {} : { limit: item.entity.limit }),
            },
          }),
    },
  };
}

export interface CollapseReport {
  /** The new generation; its head is on disk. */
  generation: string;
  /** The generation whose store was swept and deleted. */
  swept: string;
  /** Ids of the archive items whose grace ran out. */
  dropped: readonly string[];
  /** Ids of the Brain records that moved into the archive. */
  archived: readonly string[];
  // -> ADR-0005 -- §2: an ephemeral item is placed when the new generation opens
  /** What a restore mark brought back; the Brain records are in the Brain already. */
  restored: readonly ArchivedItem[];
  /** Ids of the archive items that a mark deleted for good. */
  deleted: readonly string[];
}

// -> ADR-0005 -- §2: the steps, and why they are in this order
/** The caller closes the live session before, and opens the new generation after. */
export async function collapse(root: string, brain: BrainStore, options: CollapseOptions = {}): Promise<CollapseReport> {
  const key = resolve(root);
  if (activeCollapses.has(key)) throw new Error("A collapse is already running for this project.");
  activeCollapses.add(key);
  try {
    return await performCollapse(root, brain, options);
  } finally {
    activeCollapses.delete(key);
  }
}

async function performCollapse(root: string, brain: BrainStore, options: CollapseOptions): Promise<CollapseReport> {
  if (await brain.readPendingEdit() !== undefined) throw new Error("A context edit is awaiting recovery; reopen the session before collapsing.");
  await recoverCollapse(root, brain, true);
  const now = options.now?.() ?? Date.now();
  const refreshed = await refreshFreshness(root, await brain.read(), brain.apply.bind(brain), now);
  const archive = await brain.readArchive();

  const discovered = discoverGenerations(root).filter((candidate) => candidate.hasStore);
  if (discovered.length > 1) throw new Error("Multiple unjournaled generation stores exist; all were preserved for recovery.");
  const live = discovered[0];
  if (live === undefined) throw new Error("No live generation exists to collapse.");
  if (!live.hasMarkdown || !live.hasSidecar) throw new Error("The live generation is missing its snapshot; all files were preserved.");
  const generation = newGenerationId(new Date(now));
  // -> ADR-0005 -- §2: a bad settings file stops the collapse here
  const facts = { sleep: readProjectSettings(root).sleep };

  // -> ADR-0005 -- §8: planned without those pins, so what is removed is swept like the rest
  const leanWrites: { write: BrainWrite; now: number }[] = options.lean === undefined
    ? []
    : [...agentPinRemovals(refreshed), { kind: "chat.record", record: options.lean.chat } as BrainWrite].map((write) => ({ write, now }));
  let planned = refreshed;
  for (const step of leanWrites) planned = applyWrite(planned, step.write, step.now);

  // -> ADR-0005 -- §10: one plan, shared with the forecast
  const plan = planCollapseWrites(root, planned, now);
  const { leaving, pins, deletions, fileTexts } = plan;
  // -> ADR-0005 -- §4: a message is swept as its Chat record, and not a second time as a line
  const recorded = new Map<string, number>();
  for (const record of refreshed.chat) if (record.author === "user") recorded.set(record.text, (recorded.get(record.text) ?? 0) + 1);
  const isRecordedPerson = (item: IncomingItem): boolean => {
    if (item.ephemeral?.kind !== "personMessage") return false;
    const left = recorded.get(item.ephemeral.text) ?? 0;
    if (left === 0) return false;
    recorded.set(item.ephemeral.text, left - 1);
    return true;
  };
  const stored = await readGenerationEphemera(live.store, live.generation);
  const swept = stored.filter(
    (item) => !pins.has(item.id) && !deletions.has(item.id) && !isRecordedPerson(item),
  );
  // -> ADR-0005 -- §8: an item that this store does not hold is archived from its pin, once
  const inStore = new Set(stored.map((item) => item.id));
  const released = planned.releasedEphemera ?? [];
  for (const item of released) {
    if (inStore.has(item.id) || deletions.has(item.id) || pins.has(item.id)) continue;
    const incoming = archivedPinOf(item, options.model ?? UNKNOWN_MODEL);
    // -> ADR-0005 -- §4: its Chat record already holds the words
    if (!isRecordedPerson(incoming)) swept.push(incoming);
  }

  // -> ADR-0005 -- §2: what is rendered and what is committed are the same Brain
  const writes: { write: BrainWrite; now: number }[] = [...leanWrites, ...plan.first];
  if (released.length > 0) writes.push({ write: { kind: "ephemeral.released-swept" }, now });
  // -> SPEC.md -- §5.4: a number is never given twice
  const used = await readGenerationHandleTotals(live.store, baseOf(refreshed.handles.counters));
  writes.push({ write: { kind: "handles.advance", counters: advanceBase(used, refreshed.ephemera.flatMap((item) => (item.handle === undefined ? [] : [item.handle]))) }, now });
  writes.push(...plan.rest);

  let next = refreshed;
  for (const step of writes) next = applyWrite(next, step.write, step.now);
  // -> ADR-0005 -- §2: a restored record must be in the frozen head already
  for (const item of applyArchiveMarks(archive).restored) {
    const write = writeBackOf(item);
    if (write !== undefined) next = applyWrite(next, write, now);
  }
  // -> ADR-0005 -- §2: a handed-on message is in the body, so not also in the head
  const handedOn = new Set<string>(options.carriedChatIds ?? []);
  for (const text of options.carriedTexts ?? []) {
    const record = [...next.chat].reverse().find((candidate) => candidate.author === "user" && candidate.text === text && !handedOn.has(candidate.id));
    if (record !== undefined) handedOn.add(record.id);
  }
  const fileHandles = await pinnedFileHandleMap(root, brain, next.files, fileTexts);
  const projection = orderProjection(projectContext(next, fileTexts, options.person ?? personName(), {
    chat: new Set(next.chat.filter((record) => !handedOn.has(record.id)).map((record) => record.id)),
    fileHandles,
    ...(options.atlasMode === undefined ? {} : { atlasMode: options.atlasMode }),
  }), snapshotUnitOrder(live.sidecar));

  // -> ADR-0005 -- §3: the journal is written before any file of the new generation
  const destination = generationPaths(root, generation);
  if (existsSync(destination.store) || existsSync(destination.markdown) || existsSync(destination.sidecar)) {
    throw new Error("New collapse generation already exists; refusing to overwrite it.");
  }
  await brain.beginCollapse(live.generation, generation, () => {
    const stores = discoverGenerations(root).filter((candidate) => candidate.hasStore);
    if (stores.length !== 1 || stores[0]?.generation !== live.generation || !stores[0].hasMarkdown || !stores[0].hasSidecar) {
      throw new Error("The live generation changed during collapse; all files were preserved.");
    }
    if (existsSync(destination.store) || existsSync(destination.markdown) || existsSync(destination.sidecar)) {
      throw new Error("New collapse generation already exists; refusing to overwrite it.");
    }
  });
  // -> ADR-0005 -- §2: no store exists until the head is frozen on disk
  writeSnapshot(root, generation, projection, now, facts);
  // -> ADR-0005 -- §2: recovery keeps a committed generation only when its store is there
  const created = await openNodeSqliteDatabase(generationPaths(root, generation).store);
  await created.close();
  // -> ADR-0005 -- §2: the Brain, the sweep and the expiry are one transaction
  const applied = await brain.applyCollapse({
    writes,
    generation,
    source: live.generation,
    expected: { brain: refreshed, archive },
    incoming: [
      ...leaving.flatMap((record) => (record.incoming === undefined ? [] : [record.incoming])),
      ...swept,
    ],
    now,
  });
  // -> ADR-0005 -- §3: the journal is committed, so recovery deletes the old store
  await recoverCollapse(root, brain, true);
  return {
    generation,
    swept: live.generation,
    dropped: applied.dropped,
    archived: leaving.filter((record) => record.action === "archive").map((record) => record.id),
    restored: applied.restored,
    deleted: applied.deleted,
  };
}

// -> ADR-0005 -- §9: the one exception to a frozen head
/** Freezes the head of the live generation again, in place. Nothing is swept, and no grace is spent. */
export function rewriteHeadSnapshot(root: string, generation: string, brain: CartoBrain, person: string, now: number, atlasMode?: AtlasMode): void {
  const fileTexts = pinnedFileTexts(root, brain);
  // -> ADR-0004 -- §13: Chat said since the freeze is in the body already
  let held: ReadonlySet<string> | undefined;
  // -> ADR-0004 -- §13: it stays in the head, as frozen, until the collapse archives it
  let released: Array<{ handle: string; item: PinnedEphemeral }> = [];
  try {
    const sidecar = JSON.parse(readFileSync(snapshotPaths(root, generation).sidecar, "utf8")) as { chat?: unknown; ephemeralItems?: unknown };
    held = new Set(Array.isArray(sidecar.chat) ? sidecar.chat.filter((id): id is string => typeof id === "string") : []);
    const frozen = Array.isArray(sidecar.ephemeralItems) ? sidecar.ephemeralItems as Array<{ handle?: unknown; item?: PinnedEphemeral }> : [];
    const waiting = new Set((brain.releasedEphemera ?? []).map((item) => item.id));
    released = frozen.flatMap((entry) => (typeof entry.handle === "string" && entry.item !== undefined && waiting.has(entry.item.id) ? [{ handle: entry.handle, item: entry.item }] : []));
  } catch {
    held = undefined;
  }
  const paths = snapshotPaths(root, generation);
  // -> ADR-0005 -- §9: the handles that the head already shows, not looked up again
  const fileHandles = new Map<string, string>();
  const previous = readFileSync(paths.markdown, "utf8");
  for (const file of brain.files) {
    const shown = file.path === "" ? "." : file.path;
    const row = previous.split("\n").find((line) => /^F\d+ /.test(line) && line.slice(line.indexOf(" ") + 1).startsWith(`${shown} · pinned by `));
    const handle = row === undefined ? undefined : row.slice(0, row.indexOf(" "));
    if (handle !== undefined && fileTexts.get(file.path) !== undefined) fileHandles.set(file.path, handle);
  }
  const projection = projectContext(brain, fileTexts, person, {
    ...(held === undefined ? {} : { chat: held }),
    fileHandles,
    released,
    // -> ADR-0005 -- §9: the session's mode, which can differ from the frozen head's
    ...(atlasMode === undefined ? {} : { atlasMode }),
  });
  // -> ADR-0004 -- §13: the same generation keeps its facts
  writeSnapshot(root, generation, orderProjection(projection, snapshotUnitOrder(paths.sidecar)), now, readGenerationFacts(paths.sidecar));
}

/** A marked Brain record, and the archive row it becomes; a deleted one has no `incoming`. */
interface LeavingRecord {
  kind: "chat" | "ledger" | "atlas";
  id: string;
  action: "archive" | "delete";
  incoming?: IncomingItem;
}

/** Every Brain record with an archive or delete mark. */
function markedForCollapse(brain: CartoBrain): LeavingRecord[] {
  const out: LeavingRecord[] = [];
  const take = (kind: "chat" | "ledger" | "atlas", record: { id: string; mark?: { action: string }; pinned?: "user" | "agent" }): void => {
    const action = record.mark?.action;
    if (action !== "archive" && action !== "delete") return;
    // -> archivedRecordOf -- without its mark, and the person's pin moves to the archived item
    const archived = archivedRecordOf(record);
    out.push({
      kind,
      id: record.id,
      action,
      ...(action === "archive"
        ? {
            incoming: {
              id: `record:${kind}:${record.id}`,
              layer: "record" as const,
              record: { kind, value: archived.value as ArchivedRecord },
              ...(archived.pinned === undefined ? {} : { pinned: archived.pinned }),
            },
          }
        : {}),
    });
  };
  for (const record of brain.chat) take("chat", record);
  for (const entry of brain.ledger) take("ledger", entry);
  for (const node of brain.atlas) take("atlas", node);
  return out;
}
