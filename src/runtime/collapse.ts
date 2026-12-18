/**
 * The collapse (§4) and the archive (§3.3, §4.1).
 *
 * One Pi store per generation. A collapse ends the live context, creates a
 * fresh store for the new generation, and moves what is leaving into the
 * archive — Carto's own database under `.brain/`, not the old store. The old
 * store is then deleted whole, which is what makes the sweep a real deletion
 * of the previous context rather than of a copy (§3.4); the archive's rows are
 * the record of what survived it.
 *
 * The sweep and the Brain's writes for the collapse land in one transaction
 * (§2): a crash during a collapse cannot leave a Brain that lost a record to a
 * sweep the archive never took, or an archive holding something the Brain
 * still has.
 *
 * The frozen projection snapshot for a generation is written once, at
 * creation, and is immutable until purge.
 *
 * Recovery uses a journal committed with the Brain and archive. A transition
 * that did not commit keeps its original store; one that committed keeps its
 * destination. Unjournaled stores whose history is ambiguous are preserved.
 */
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

/** The previous head's units. A sidecar written before units existed has none: the default order, once. */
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
  const directory = contextDirectory(root);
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
  // Newest first. Ties fall back to the generation name, which starts with a timestamp.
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
    // already gone
  }
}

const activeCollapses = new Set<string>();

/**
 * Resolve an interrupted cross-database collapse before the ordinary generation
 * cleanup runs. The Brain journal is written before any destination file and is
 * committed atomically with the sweep. Never infer success from timestamps.
 */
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
    // A partially written destination is disposable only before the Brain commit;
    // after commit, the old source is disposable only because the archive owns it.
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

/**
 * Bring the generations in line with the rules at open. Returns the live
 * generation, or null when none is valid and one must be created.
 */
export async function reconcileGenerations(root: string, brain: BrainStore): Promise<{ live: GenerationFiles | null; removed: string[] }> {
  await recoverCollapse(root, brain);
  const generations = discoverGenerations(root);
  const stores = generations.filter((generation) => generation.hasStore);
  // Legacy unjournaled crash remainders are ambiguous: a newer store may have
  // been created before the sweep committed. Also, a store whose snapshot has
  // gone missing may still hold the only copy of live messages. Never guess.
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

/**
 * The ephemeral items a generation's store held, as the archive takes them.
 *
 * Read from the store's own entries table (`entries`, under the `live_`
 * prefix, one JSON `record` per row), before the store is deleted whole — what
 * a sweep moves out of a store, it moves out of a store that is then gone
 * (§3.4). Each item is kept as what it was, so a restore can put it back as
 * that thing (§3.3), and the entity a result came from is derived the same way
 * the prompt derives it (§5.4): the call it answers already carries the handle.
 *
 * Only what §3.1 calls ephemeral is taken. A Brain record or a Chat record is
 * not in the store's body and is not swept here; a record leaves the Brain by
 * its own mark (§4.1).
 */
export async function readGenerationEphemera(storePath: string, generation: string): Promise<IncomingItem[]> {
  if (!existsSync(storePath)) throw new Error(`Live generation store is missing: ${storePath}`);
  // Failure to read the old store must abort collapse before the store is
  // removed. Treating a damaged database as an empty one destroys its only copy.
  const database = await openNodeSqliteDatabase(storePath, { mode: "read-only" });
  try {
    const table = await database.get<{ name: string }>(
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'live_entries'",
    );
    if (table === undefined) {
      // A freshly created generation has an empty SQLite file before Pi opens
      // it. A database with other tables but no entries is not that state.
      const other = await database.get<{ name: string }>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 1",
      );
      if (other !== undefined) throw new Error(`Live generation has an unrecognized store schema: ${storePath}`);
      return [];
    }
    const rows = await database.all<{ id: string; head: number | null; record: string }>(
      "SELECT id, head, record FROM live_entries ORDER BY id",
    );
    // Only what is still in the context is swept. A head marker starts a new
    // context — a reset — and everything before it is already out of the model's
    // view, so sweeping it would put text in the archive that the collapse did
    // not take out of the context. Compaction is declined here and a collapse
    // builds a new store rather than cutting, so the newest head is the whole of
    // it; there is no second, later cut to walk.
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
    // Pi's context edits supersede the raw model contribution. A delete applied
    // now must not reappear in the archive when the old store is swept.
    const edits = new Map<string, NonNullable<StoredEntry["edits"]>[number]>();
    for (const { entry } of parsed) {
      for (const edit of entry.edits ?? []) edits.set(String(edit.target), edit);
    }
    for (const item of parsed) {
      const edit = edits.get(item.id);
      if (edit !== undefined) item.entry = { ...item.entry, model: edit.action === "replace" ? (edit.messages ?? []) : [] };
    }
    for (const { original } of parsed) {
      // Keep pairing metadata even when an edit removed the call. The result's
      // original bytes must still be recoverable rather than silently discarded.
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
    // Prefer the call actually in the context when saving a result's restore
    // payload, but retain the original as a fallback for an omitted call.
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
      // The entity is what a restore needs to put the item back where it was:
      // the tool call's own id, and for a result the call it answers.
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
          // Restored without the block the message once carried: that was a past state.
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

/**
 * The last `X`/`R`/`S` number a generation's store used (§5.4): its base plus
 * every item its log numbered, an omitted one included. The next generation's
 * numbering starts above this, so a number is never given twice, whatever was
 * swept or pinned. A missing or empty store used nothing.
 */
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

/** One row of the store's entries table, as far as the sweep reads it. */
interface StoredEntry {
  kind?: string;
  data?: unknown;
  model?: Array<{ role?: string; content?: unknown }>;
  edits?: Array<{ target: string | number; action: "omit" | "replace"; messages?: Array<{ role?: string; content?: unknown }> }>;
}

/**
 * Keep a part's original key after Carto edits a sibling. The original entry
 * remains in Pi's append-only log, and each edit records the exact removed key.
 * Never guess if another writer changed the contribution or an old edit cannot
 * be reconciled: guessing could delete or pin a different, identical sibling.
 */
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

/** Exact edited values, recorded with Pi's context edit so identities are never guessed. */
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

/** Carto's persisted part removals, keyed by original entry id. */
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

/** A tool call in one entry, by the id the model issued and the tool's name. */
function toolCallsOf(entry: StoredEntry): Array<{ id: string; name: string; path?: string }> {
  const calls: Array<{ id: string; name: string; path?: string }> = [];
  for (const message of entry.model ?? []) {
    if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
    for (const part of message.content) {
      if (part === null || typeof part !== "object" || (part as { type?: unknown }).type !== "toolCall") continue;
      const call = part as { id?: unknown; name?: unknown; arguments?: unknown };
      if (typeof call.id !== "string" || typeof call.name !== "string") continue;
      // What a `read` was a read of is in the call's arguments, and the call is
      // the last place it exists once the store is gone: a result says only
      // what came back. Keeping it lets the archive say what restoring means.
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

/** The tool call a tool result answers, when the entry is one. */
function callIdOf(entry: StoredEntry): string | undefined {
  for (const message of entry.model ?? []) {
    const id = (message as { toolCallId?: unknown }).toolCallId;
    if (message.role === "toolResult" && typeof id === "string") return id;
  }
  return undefined;
}

/** The model context one entry carried, as the text a person would read. */
function modelTexts(entry: StoredEntry): { thinking: string[]; text: string[] } {
  const thinking: string[] = [];
  const text: string[] = [];
  for (const rawMessage of entry.model ?? []) {
    // A tool result's text is its content: the state footer is not part of it.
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

/**
 * What one entry contributes to the archive. Nothing for the bookkeeping an
 * entry can also carry — a marker, a reset, a diagnostics payload — because
 * none of it is something the person could have been reading.
 */
/**
 * The id a swept ephemeral item goes by, and the id the person pins it under.
 *
 * Both sides call this: the collapse, when it writes the item into the archive
 * and decides whether a pin keeps it here, and the Context view, which offers
 * the pin. A pin is only a promise if it names the thing being swept, so the
 * name is made in one place rather than each side spelling it out.
 */
export function ephemeralItemId(generation: string, entryId: string | number, key: string): string {
  return `${generation}:${entryId}:${key}`;
}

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
    // A read's result is its own kind, because that is the one a restore has to
    // make true again rather than merely put back (§5.5).
    const kind: EphemeralKind = tool === "read" ? "readResult" : "toolResult";
    parts.push({ key: "r", value: { kind, text: result } });
    return parts;
  }
  // A person's message is the one kind that is somebody's words rather than the
  // model's own: restoring it puts a message back, so it is not `plainText`.
  // A kept state block is Carto's own message, rebuilt fresh in the next store:
  // it is not the person's, and archiving it would only bury real items.
  // A person's message may carry the block that started its run as a leading
  // part: that part is Carto's, so the person's words are read without it.
  const personText = role === "user" ? userText(entry.model?.find((message) => message.role === "user")?.content) : undefined;
  if (personText !== undefined && isStateBlockText(personText)) return parts;
  const kind: EphemeralKind = role === "user" ? "personMessage" : "plainText";
  // A user message can contain multiple text blocks, but is one Chat line and
  // one selectable contribution. Its recorded text concatenates those blocks.
  const values = personText !== undefined ? [personText] : text;
  for (const [index, value] of values.entries()) if (value.trim()) parts.push({ key: `x${index}`, value: { kind, text: value } });
  return parts;
}

/**
 * A pinned file's text as it stands, or `undefined` when it cannot be read:
 * missing, inaccessible, or not a regular file. The head says
 * so in its place, and the pin's stale mark does the same in the state.
 */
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

/** The read tool's own bounds on what one read returns (pi-durable's `read`). */
const READ_MAX_LINES = 2000;
const READ_MAX_BYTES = 50 * 1024;

/** pi-durable's `formatSize`, so a note says a size the way `read` says it. */
function formatReadSize(bytes: number): string {
  if (bytes < 1024) return `${bytes}B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)}KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)}MB`;
}

/**
 * The text a fresh `read` of `path` with this `offset` and `limit` would give,
 * from the file's current `text`: the selected lines, then the harness notes
 * the tool adds (lines left, truncation), rendered as pi-durable renders them.
 * An offset past the end gives the tool's own error, never a throw. Used only
 * for a sliced read; a whole-file pin keeps the file's text as it is.
 */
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
  // Counted like the tool's `truncateHead`: a trailing newline adds no line.
  const counted = selected === "" ? [] : selected.endsWith("\n") ? selected.split("\n").slice(0, -1) : selected.split("\n");
  const bytes = Buffer.byteLength(selected, "utf8");
  let output = selected;
  let message: { severity: string; text: string } | undefined;
  if (counted.length > READ_MAX_LINES || bytes > READ_MAX_BYTES) {
    const first = counted[0] ?? "";
    const firstBytes = Buffer.byteLength(first, "utf8");
    if (firstBytes > READ_MAX_BYTES) {
      // The first line alone is over the byte limit: its start, cut on a character.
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

/** The package `read` tool's parameters, made once: the schema its calls are coerced by. */
let readParameters: Tool["parameters"] | undefined;

/**
 * The slice a `read` call asked for: its `offset` and `limit`, coerced the way
 * the harness coerces them before `read` runs (pi-ai's `validateToolArguments`
 * with the `read` tool's own schema), so `"10"` from a small model is the 10 the
 * read used. Each is kept only when it is then a finite number. A read without
 * them is a whole-file read and gives `{}`. Arguments that fail the schema are
 * taken as they are.
 */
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

/**
 * A pinned `read` result as the collapse reads it again (§5.5): the slice the
 * read took, from the file as it now stands, or the whole file when the read
 * took none (and for a pin stored before reads kept their slice). `undefined`
 * when the file cannot be read. The collapse and its forecast both come here,
 * so what the head holds and what is measured are the same text.
 */
export function readPinnedRead(root: string, entity: NonNullable<PinnedEphemeral["entity"]>): string | undefined {
  if (entity.path === undefined) return undefined;
  const text = readPinnedFile(root, entity.path, true);
  if (text === undefined || (entity.offset === undefined && entity.limit === undefined)) return text;
  return renderReadSlice(text, entity.path, entity.offset, entity.limit);
}

/** Resolve project paths and their symlink targets, returning null when inaccessible. */
function safeResolve(root: string, path: string): string | null {
  try {
    assertFileScope(root, path, "strict");
    return lexicalProjectPath(root, path);
  } catch {
    return null;
  }
}

/** Read current file pins for a newly frozen projection. */
export function pinnedFileTexts(root: string, brain: CartoBrain): Map<string, string | undefined> {
  return new Map(brain.files.map((file) => [file.path, readPinnedFile(root, file.path)]));
}

/**
 * The `F` handle of each pinned file the head will name (§5.4), by pin path.
 * A file that was read at this collapse is on disk, so collapsing touches it:
 * it gets a handle if it has none. A file that could not be read is stale and
 * gets none. Done here, before the pure projection runs.
 */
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

/** A pinned file's text with the stat it was read under. */
export type PinnedTextCache = Map<string, { mtimeMs: number; size: number; text: string | undefined }>;

/**
 * `pinnedFileTexts` for a caller that asks every round: a file whose path,
 * mtime and size are unchanged is not read again, only stat'd. Same texts as
 * `pinnedFileTexts` (a file that cannot be resolved or read maps to undefined).
 */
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

/**
 * Check every Atlas file attachment against the filesystem and apply the
 * resulting collapse-time marks. Must run before the snapshot is rendered,
 * so the frozen projection carries the fresh-from-rebuild truth: a drifted
 * attachment marks the node stale, a fresh one clears the mark, like a pin.
 */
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

/** The Brain writes a collapse makes, besides advancing the handle counters, and what they rest on. */
interface CollapseWritePlan {
  /** Every Brain record carrying a mark, with its action. */
  leaving: LeavingRecord[];
  /** Pinned ephemeral items: they are in the Brain, so the sweep leaves them. */
  pins: Set<string>;
  /** Ephemeral items marked for deletion. */
  deletions: Set<string>;
  /** The writes before the handle counters advance: the ephemeral deletions. */
  first: { write: BrainWrite; now: number }[];
  /** The writes after: the marked records leaving, pinned files' stale marks, pinned reads made true. */
  rest: { write: BrainWrite; now: number }[];
  /** Each pinned file as the collapse reads it. */
  fileTexts: Map<string, string | undefined>;
}

/**
 * What a collapse writes to the Brain, worked out from the Brain alone. The
 * collapse uses it, and so does the forecast, so the two cannot disagree on
 * what leaves the Brain or what the pinned files hold.
 */
function planCollapseWrites(root: string, refreshed: CartoBrain, now: number, texts?: Map<string, string | undefined>): CollapseWritePlan {
  // What is leaving the Brain: every record carrying a mark, with its action.
  // The writes below take each one out of the Brain, because an applied mark is
  // a mark gone and, for archive, the record is a Brain record no longer (§4.1).
  const leaving = markedForCollapse(refreshed);
  // What is leaving the old store (§3.1, §3.4).
  //
  // An ephemeral item survives a collapse only if it is pinned (§3.1), and a pin
  // is a promise it stays where it is, so a pinned item is not swept: it is in
  // the Brain, and the new generation's head is built from the Brain. Everything
  // else the store held is swept. The store is then deleted whole, so nothing
  // swept has been copied anywhere the context could still read it.
  //
  // A pin outlives the store it was placed in: the item is in the Brain, and the
  // head is rebuilt from the Brain, so it is in the next store's head without
  // being read out of this one.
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
  // A pinned file is read again here, at the collapse, so the head holds the
  // file as it now stands rather than a quotation of an earlier read (§5.1,
  // §5.5). A pinned `read` result is made true the same way (§5.5): its text
  // becomes what the file holds now, in the same slice for a sliced read, and
  // if the file is gone it keeps its text and is marked stale, because a pin
  // that silently kept the old bytes would be the stale quotation the pin
  // exists to prevent.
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

/** The Brain and head a collapse would build now, without collapsing. */
export interface CollapseForecast {
  /** The Brain after the collapse's writes. */
  brain: CartoBrain;
  /** Each pinned file as the collapse would read it. */
  fileTexts: Map<string, string | undefined>;
  /** The head the collapse would freeze, in projection order. */
  projection: Projection;
}

/**
 * The head a collapse would freeze if it ran on this Brain now (§5.3): the
 * marked records gone, pinned files and pinned reads read fresh, archive items
 * marked for restore back (when `archive` is given). It writes nothing. The
 * state block's after-collapse line and the `collapse` tool's head limit both
 * use it. The head's order and the person's handed-on messages are left out:
 * they move bytes, not size.
 */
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
  // The forecast is costed in the mode the head will be built in: an index
  // head is far smaller than a full one, and the head limit must see that.
  const choices = options.atlasMode === undefined ? {} : { atlasMode: options.atlasMode };
  return { brain: next, fileTexts: plan.fileTexts, projection: projectContext(next, plan.fileTexts, person, choices) };
}

export interface CollapseOptions {
  /** The collapse's own clock; defaults to now. */
  now?: () => number;
  /**
   * The name the agent calls the person, written into the head this collapse
   * freezes. Absent: the launching account, resolved here — the head is what
   * the agent reads after the collapse, so it must name somebody either way.
   */
  person?: string;
  /** How the head this collapse freezes shows the Atlas (config `atlasMode`). Absent: "full". */
  atlasMode?: AtlasMode;
  /**
   * The text of the person's messages this collapse hands straight to the new
   * generation as its first turn. Their Chat records stay in the Brain but are
   * left out of the head, so each is read once: as that turn (§2.3).
   */
  carriedTexts?: readonly string[];
  /** Exact Chat identities of handed-on inputs, when known. */
  carriedChatIds?: readonly string[];
  /**
   * The model an archived item's rebuilt restore payload is stamped with. An
   * unpinned item that only the Brain held (pinned in an earlier generation)
   * goes to the archive from its pin, because its original messages left with
   * their store (§3.1). Absent: "unknown".
   */
  model?: { api: string; provider: string; model: string };
  /**
   * A lean rebuild (§4, "Bounded"): every pin the agent placed is removed, and
   * `chat` (the System Chat record that tells the agent) is written, inside the
   * collapse's own Brain transaction, so they commit or fail with it. A removed
   * item is released like any unpin, so it goes to the archive like a swept one.
   */
  lean?: { chat: ChatRecord };
}

const UNKNOWN_MODEL = { api: "unknown", provider: "unknown", model: "unknown" } as const;

/** The Brain writes that remove every pin the agent placed (§4, "Bounded"). The person's pins stay. */
export function agentPinRemovals(brain: CartoBrain): BrainWrite[] {
  return [
    ...brain.ephemera.filter((item) => item.pinned === "agent").map((item): BrainWrite => ({ kind: "ephemeral.unpin", id: item.id, author: "agent" })),
    ...brain.files.filter((file) => file.pinned === "agent").map((file): BrainWrite => ({ kind: "file.pin", path: file.path, pinned: null })),
  ];
}

/**
 * A pinned item that only the Brain holds, on its way to the archive. Its
 * store is gone, so the messages a restore needs are rebuilt from the pin:
 * the call (named by the pin's entity) and its result, or the one message the
 * item was. Usage is zero, because the original response's is gone.
 */
export function archivedPinOf(item: PinnedEphemeral, model: { api: string; provider: string; model: string }, now: number): IncomingItem {
  const usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } };
  const callId = item.entity?.callId ?? `call_pin_${item.id.replace(/[^A-Za-z0-9_-]/g, "_").slice(-40)}`;
  const tool = item.entity?.tool ?? (item.kind === "readResult" ? "read" : "bash");
  // A pinned call's text is the call itself, `name {arguments}`, so its
  // arguments (a bash command among them) come back from it. A pinned result
  // keeps only its output and entity: its command is not stored anywhere.
  let args: Record<string, unknown> = {};
  if (item.kind === "toolCall" && item.text.startsWith(`${tool} `)) {
    try {
      const parsed: unknown = JSON.parse(item.text.slice(tool.length + 1));
      if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) args = { ...(parsed as Record<string, unknown>) };
    } catch {
      // Not the call's own form: the entity is all there is.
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
  /** The fresh generation, its snapshot written and immutable. */
  generation: string;
  /** The generation whose store was swept and deleted at this collapse. */
  swept: string;
  /** Archive items whose one collapse of grace ran out here. */
  dropped: readonly string[];
  /** Brain records the sweep moved out of the Brain because they were marked for archive. */
  archived: readonly string[];
  /**
   * Items a mark restored. A Brain record went back inside the collapse's own
   * transaction; an ephemeral item has no home in the Brain, so it travels here
   * for the caller to put back into the live context (§3.3).
   */
  restored: readonly ArchivedItem[];
  /** Archive items a mark deleted for good. */
  deleted: readonly string[];
}

/**
 * Collapse: refresh the Brain's freshness marks, render the frozen projection
 * for the new generation, move what is leaving into the archive, delete the
 * old store whole, and VACUUM the Brain. The caller owns the live session's
 * lifecycle around this call.
 */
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
  // The new generation takes its snapshot of the person's sleep setting now,
  // read before anything moves, so a bad settings file stops the collapse
  // before it has changed anything (§10).
  const facts = { sleep: readProjectSettings(root).sleep };

  // A lean rebuild removes the agent's pins and writes its System Chat first,
  // in the same transaction as everything below; the plan is worked out on
  // the Brain without those pins, so a pinned read is not refreshed back in
  // and a removed item is swept like any unpinned one.
  const leanWrites: { write: BrainWrite; now: number }[] = options.lean === undefined
    ? []
    : [...agentPinRemovals(refreshed), { kind: "chat.record", record: options.lean.chat } as BrainWrite].map((write) => ({ write, now }));
  let planned = refreshed;
  for (const step of leanWrites) planned = applyWrite(planned, step.write, step.now);

  // What leaves, what is swept, and the Brain writes that record it (§3.1,
  // §3.4, §4.1): one plan, shared with the forecast the `collapse` tool checks.
  const plan = planCollapseWrites(root, planned, now);
  const { leaving, pins, deletions, fileTexts } = plan;
  // A person's message is Chat once it is sent (§2.3), and Chat is swept like
  // any Brain record: only when it is marked for archive, and then as the
  // record. Its copy in the old store is the same words, so it is not swept a
  // second time as an ephemeral. A line with no record behind it still is.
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
  // Every item unpinned since the last collapse, by the agent, the person or a
  // lean rebuild, is released, not forgotten (§3.1). One this store holds is
  // swept above, from the store, and only there. One it does not hold was
  // pinned in an earlier generation: only the Brain has it, so it is archived
  // from its pin. The person's delete mark wins: deleted, not archived. The
  // list is emptied in the same transaction, so each is archived once.
  const inStore = new Set(stored.map((item) => item.id));
  const released = planned.releasedEphemera ?? [];
  for (const item of released) {
    if (inStore.has(item.id) || deletions.has(item.id) || pins.has(item.id)) continue;
    const incoming = archivedPinOf(item, options.model ?? UNKNOWN_MODEL, now);
    // A person's message the person pinned is Chat too: its record already
    // holds the words, so it is not archived a second time as a line.
    if (!isRecordedPerson(incoming)) swept.push(incoming);
  }

  // The Brain the new generation is built from: the marks applied, so a record
  // that is archived or deleted is not in the head it was swept out of (§2,
  // §4.1). The same writes go into the transaction below, so what is rendered
  // and what is committed are the same Brain.
  const writes: { write: BrainWrite; now: number }[] = [...leanWrites, ...plan.first];
  if (released.length > 0) writes.push({ write: { kind: "ephemeral.released-swept" }, now });
  // The next generation numbers its items above every number this one used.
  const used = await readGenerationHandleTotals(live.store, baseOf(refreshed.handles.counters));
  writes.push({ write: { kind: "handles.advance", counters: advanceBase(used, refreshed.ephemera.flatMap((item) => (item.handle === undefined ? [] : [item.handle]))) }, now });
  writes.push(...plan.rest);

  let next = refreshed;
  for (const step of writes) next = applyWrite(next, step.write, step.now);
  // Restored Brain records are committed by the same sweep and must already
  // be present in the frozen head. Ephemeral restores go to the live store.
  for (const item of applyArchiveMarks(archive).restored) {
    const write = writeBackOf(item);
    if (write !== undefined) next = applyWrite(next, write, now);
  }
  // A handed-on record stays in the body, not also the head. Prefer its exact
  // identity; carriedTexts is retained for older callers without identities.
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

  // Reserve the handoff before creating any destination files. Recovery can
  // distinguish a partial destination from a committed sweep even if the
  // process stops at any point between those operations.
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
  // 1. Snapshot first: no store exists for the new generation until the bytes
  //    are frozen on disk.
  writeSnapshot(root, generation, projection, now, facts);
  // 1b. The generation exists only when its store does: an empty, valid
  //     database, so an open-time reconcile cannot mistake the frozen
  //     snapshot for a crash remainder and delete it. Pi creates its tables on
  //     first open.
  const created = await openNodeSqliteDatabase(generationPaths(root, generation).store);
  await created.close();
  // 1c. The Brain writes that record what the sweep did — a mark applied is a
  //     mark gone — plus the moves out of the Brain and the store, and the
  //     archive's expiry, all in one transaction (§2, §3.4).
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
  // 2. The journal is committed with the sweep, so the same recovery path
  // safely deletes the old store whether we finish here or crash beforehand.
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

/**
 * Re-freeze the head for the live generation, in place (§4.1).
 *
 * This is the one sanctioned exception to a snapshot's immutability. Applying
 * an action now is a rebuild at that point, and the head is the projection of
 * the Brain — so a Brain record that left the Brain has to leave the head in
 * the same step, or the person would be shown a prompt the model no longer
 * reads. Everything before the changed entry stays byte-identical, which is
 * what the provider's cached prefix is paid for again from there; that is the
 * cost §4.1 names, and it is why the UI says so before the key is pressed.
 *
 * Nothing else moves: the generation stays, the store stays, nothing is swept
 * and no grace is spent, because this is not a collapse.
 */
export function rewriteHeadSnapshot(root: string, generation: string, brain: CartoBrain, person: string, now: number, atlasMode?: AtlasMode): void {
  const fileTexts = pinnedFileTexts(root, brain);
  // Chat said since the freeze is in the body, and a rebuilt head keeps to the
  // records the frozen one held: the head gathers in new Chat at a collapse,
  // not before, or the model would read the same words twice (§2.3). A
  // snapshot from before Chat was in the head listed none, so it holds none.
  let held: ReadonlySet<string> | undefined;
  // An item unpinned since the freeze stays in the head until the collapse
  // archives it (§3.1), under the handle and with the bytes the frozen head
  // gave it: the rebuild changes only the entry the person acted on.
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
  // The head was built at a collapse, which gave each pinned file its handle;
  // re-freezing keeps the handles that head already shows rather than looking
  // them up again (this function is synchronous and does no table I/O).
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
    // A head rebuilt mid-generation keeps the mode it was frozen in.
    ...(atlasMode === undefined ? {} : { atlasMode }),
  });
  // The re-frozen head is the same generation: it keeps that generation's facts.
  writeSnapshot(root, generation, orderProjection(projection, snapshotUnitOrder(paths.sidecar)), now, readGenerationFacts(paths.sidecar));
}

/** A Brain record a collapse is about to act on, and the archive row it becomes when it is archived. */
interface LeavingRecord {
  kind: "chat" | "ledger" | "atlas";
  id: string;
  action: "archive" | "delete";
  incoming?: IncomingItem;
}

/**
 * Every Brain record carrying a mark (§4.1). An archive mark moves the record
 * into the archive; a delete mark removes it, for real, and leaves nothing
 * behind.
 */
function markedForCollapse(brain: CartoBrain): LeavingRecord[] {
  const out: LeavingRecord[] = [];
  const take = (kind: "chat" | "ledger" | "atlas", record: { id: string; mark?: { action: string }; pinned?: "user" | "agent" }): void => {
    const action = record.mark?.action;
    if (action !== "archive" && action !== "delete") return;
    // The record as it stood in the Brain, minus the mark it was carrying; a
    // person's pin on it moves onto the archived item (§3.2).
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
