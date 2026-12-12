/**
 * The Carto extension: the frozen projection as a byte-stable section, the
 * product tools, and the hooks that carry the state block (§5.3, §5.7).
 *
 * The block is not appended per request: it is rendered where a run starts and
 * kept in the body as real text, so the prompt prefix never changes. `onYield`
 * continues a tool-free answer with a fresh block, which is how a turn that
 * ends silently still starts the next one; a person's message, a resume, a
 * post-collapse start and a sleep wake each bring theirs (live-session,
 * sleep-task). Blocks die with the generation's store at collapse. An old
 * store's byte-sized marker is still stripped from every payload.
 */
import { readFile } from "node:fs/promises";
import { boundOutput } from "@earendil-works/chord/output";
import { realpathSync, statSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";

import { CompactionTask, GenerationTask, ToolTask, defineExtension, defineTool, hook, hookTask, section, type ToolRegistration } from "@earendil-works/pi-durable";
import { createBashTool } from "@earendil-works/pi-durable/tools";
import type { Message } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import { isContextOverflow, isRecoverableLength } from "@earendil-works/pi-ai/utils/overflow";

import { DEFAULT_BASH_TIMEOUT_SECONDS, parseBashTimeoutSeconds } from "./config.js";
import { handleOf } from "../domain/handles.js";
import { latestToolFailures, type StaleKind } from "../domain/state-engine.js";
import type { CartoBrain } from "../domain/records.js";
import {
  COLLAPSE_WARNING_PERCENT,
  STATE_BLOCK_CLOSE,
  STATE_BLOCK_OPEN,
  contextFillPercent,
  estimateSerialized,
  renderStateBlock,
  splitContextMessages,
  stripLegacyMarkers,
  type MarkLine,
  type StateBlockInput,
} from "../domain/state-block.js";
import { projectContext } from "../domain/projection.js";
import { estimateTokens } from "../domain/estimate.js";
import { pinnedFileTexts, pinnedFileTextsCached, type PinnedTextCache } from "./collapse.js";
import { buildSnapshot, parseSnapshot, renderFooter, type StateSnapshot } from "../domain/state-footer.js";
import { scratchHolds, ensureScratchForCommand, type ScratchDecision } from "./paths.js";
import { assertFileScope, lexicalProjectPath, resolvePinnedFile, resolveReadReference, type PathScope } from "./workspace.js";
import { RoundTerminateTask } from "./round-terminate-task.js";
import { createSleepTask } from "./sleep-task.js";
import { TreeReadTask } from "./tree-read-task.js";
import { createTools, type ToolSession } from "./tools.js";
import type { BrainStore } from "./brain-store.js";
import type { ModelTelemetry } from "./model-telemetry.js";
import { summarizeJobs, type JobTable } from "./jobs.js";
import { enabledSkills } from "./skills.js";
import { HandleNumbering, resultStamp, isItemPart, STAMP_DETAILS_KEY, EMPTY_BASE } from "../domain/item-handles.js";
import type { EntryId } from "@earendil-works/pi-durable";

/**
 * The system prompt (§7): the tools describe themselves, so this carries only
 * what no single description can say — how to read the environment, how to
 * think about a context that is maintained rather than accumulated, what to do
 * with a turn, and the things nothing can enforce.
 */
export function cartoInstructions(person: string): string {
  return [
    `You are Carto: the working attention on one project, kept for ${person}. Plain text without a tool call is your own thinking, ${person} does not read it; **${person} only hears you through \`chat\`**, so say what matters there plainly, once.`,
    `Everything you see carries a handle, and an item whose handle you cannot see may as well not exist: A/L/C Brain records, X your working, F files and D directories, J persistent jobs, R/S tool and shell results. The exceptions are names, not handles: H (this prompt), Y (tools), B (a kept \`<carto-state>\` block or delta), P (a pin, \`P <handle>\`), and an item shown without one (an older message of ${person}'s with no C, a stand-in for an omitted result, a pinned file shown by its bare path). The opening \`<carto-frozen-context>\` contains the frozen Brain projection, not a new message from ${person}. ${person}'s messages are Chat records: each arrives with a line \`C3 [${person}] — <time>\` ahead of the words, which is Carto's own stamp naming its C handle, not part of what ${person} said; \`mark\` takes that handle, and only for A/L/C: X, R and S leave at a \`collapse\` unless pinned. A line \`⟂ N lines\` (or \`⟂ 1 line\`) before a pinned file's or Chat record's text is Carto's own count of the lines that follow, not part of the text. A \`<carto-state>\` block starts a generation or a resumed session and shows mode, fullness, session-observed writes, staleness, jobs, skills, pins, and marks as they stood then; after it, changes arrive as a \`<carto-state-delta>\` footer on the last tool result of a round, or as a delta ahead of a message from ${person} that finds you idle, or on a turn when you are continued. The newest block or delta is current; older ones are history and may be out of date. A tool result arrives stamped with its own handle as its first line (\`R3 [read] — answers call X9\`; S for bash), Carto's stamp and not part of the output. Your own output cannot carry one, so the footer of the round it came in names it once (\`your output: X7 reasoning · X8 text · X9 call read → R3\`); a final plain-text turn is named by the next delta. An X, R or S handle is given once, never moves when something else goes, and a pinned item keeps it through a collapse; \`gone items\` names items that left the context (${person}'s omit). The project tree is not in it: call \`tree\`, which returns it as that call's result. F/D handles are stable for the project: a file or directory gets one when \`tree\` or ${person}'s Tree view first shows it or you first read, edit, create or pin it by path (the reply says which); numbers have gaps (other chats, retired ones), and it works once that call has finished, in the same round or later, and it is never reused; a deleted or moved file's handle errors, and a moved file has a new one. Omitted \`tree\` arguments mean the root, depth 2, offset 0. The Brain is live; the head is frozen until rebuilt. The write list is not exhaustive.`,
    `Read ${person}'s words as given. A question is a request for information — an answer, never permission to create, change, or fix. A statement is said to be in shared context: it asks for no action and no acknowledgement. An assertion that might be wrong earns verification and a plain word — being wrong earns an answer, not a change. Your inference of what ${person} wants is a draft, and it is yours.`,
    `Think before you move. When given a task, map the problem and its steps into a loose graph in Atlas: goals linked to steps down to atomic leaves attached to the files they touch, working leaves before stems with no rigid order beyond that. Keep Ledger light and live: your active leaf, open questions, what is solved, and current progress.`,
    `Build in small, atomic steps: one function, one line, one value change, or one focused chunk at a time. When adding a file, \`create\` minimal boilerplate or a skeleton first, then grow it incrementally with \`edit\` so each step is easy to read, run, and judge. Update your existing Atlas or Ledger handle in place as you go, for nearly every change, so a collapse at any moment (even mid-step) leaves your progress, solved pieces, and next move intact.`,
    `Experience and verify what you build before handing it over. Build and maintain one reusable, non-accumulative, low-token interactive testing harness shaped for the project, like your own dev dashboard: extend it in place as the project grows rather than piling up one-off test files or growing scripted sequences. Use it to drive the real product as someone using it and as a developer, manipulate live state directly, jump into tricky states and edge cases, and inspect compact state output after each action so bugs surface to you instead of ${person}. Treat \`sleep\` as a last resort: keep exercising the product, probing edge cases, and fixing what breaks until you can genuinely find nothing else left to verify or improve, and \`sleep\` only when work is exhausted.`,
    `Record judgment, not just state. Fold the reason for a choice into the record the choice affects, in the same turn: what you adopted, rejected, or retracted, and why — a decision lives in the Atlas or Ledger node it concerns, never a separate log. A dead end keeps its revisit condition: what was ruled out, why, and what would wake it. Record a correction as "I thought X; it is actually Y; because Z" — the mistake is the guard, and a bare fact invites the same wrong assumption again. When ${person} states what ${person} wants, record it in ${person}'s words, not your inference of it; your inference is a draft and yours. Record at discovery, not at collapse: reasoning is never recorded by itself, and insight that waits for a boundary is the insight that dies. Every recording habit pairs with a retire habit: when a reason stops governing a live choice, fold it or drop it, so the Brain stays attention and does not become a diary.`,
    `Maintain your own context proactively. Nothing outside the Brain and pinned items survives a collapse, and you see external changes only when you read a file or see a stale notice. Pin the files you are actively editing, \`mark\` finished task-leaves for archive or delete (or fold lasting understanding into Atlas notes), and \`collapse\` naturally at boundaries (after planning, after finishing a leaf, or before starting new work) so every step runs in a clean context built for the problem in front of you.`,
    `In read only mode, explore and answer without modifying project files; the scratch folder is the exception. \`.brain\` is Carto's own storage and stays untouched.`,
  ].join("\n\n");
}

export interface LiveSessionState extends ToolSession, ModelTelemetry {
  /** The person's current model selection, including across recovered requests. */
  activeModel: ModelRef;
  /** What the agent calls the person: the configured name, or the launching account. */
  person: string;
  /** The active context window; the driver adjusts it when llama-swap advertises capacity. */
  contextWindow: number;
  /** Fill percentage (1–100) that triggers `[COLLAPSE NEEDED]` in the state. */
  collapseWarningPercent: number;
  /**
   * The person has paused the agent (§9). Pausing is not an interrupt and is
   * never told to the agent, so nothing in the block mentions it; the flag is
   * here because the UI and the driver read the one state, and here is where
   * this session's state lives.
   */
  paused: boolean;
  lastReportedInput: number | undefined;
  lastReportedOutput?: number | undefined;
  /**
   * The most one response was meant to write: pi's `maxTokens` for the model,
   * before any clamping to the context. 0 when it is not known. A `length`
   * stop below it may be the context talking; one at it is an ordinary limit.
   */
  desiredMaxOutput: number;
  /** What this generation has done; the bound on automatic collapse is judged on it. */
  work: GenerationWork;
  /**
   * This generation was itself born of an automatic collapse. If it ends in
   * another collapse request having done no work, collapsing again would only
   * repeat itself, so the host stops and says so instead.
   */
  rebuiltAutomatically: boolean;
  /**
   * The last answer carried plain text, and the run has not called `chat`.
   * The one-shot nudge at the next request boundary turns this into a single
   * wire-only reminder; plain text stays free for problem-solving mid-run.
   */
  plainTextPending: boolean;
  /** This run called `chat` at least once; the nudge never fires alongside it. */
  chatCalledThisRun: boolean;
  /** The one-shot nudge has already been given this run, so a second leak cannot loop it. */
  textNudgeGiven: boolean;
  /** Tool-work estimate as of the last provider report. */
  toolWorkAtLastReport: number;
  /** Tool-work estimate as of the last request; folds into the report at afterResponse. */
  toolWorkAtLastRequest: number;
  /** The newest block or delta rendered for an admission and kept in the body (RAM-only, for diagnostic dumps); a footer is not it. */
  lastStateBlock?: string | undefined;
  scratch?: ScratchDecision;
  /**
   * The snapshot of the newest state footer committed in this generation: the
   * baseline the next footer diffs against. Undefined at a new generation.
   */
  footerBaseline?: StateSnapshot | undefined;
  /**
   * Render a fresh full block for a run start and make its snapshot the footer
   * baseline. The caller persists the text as a real entry (and its snapshot in
   * the entry's data, `FOOTER_DETAILS_KEY`). Never throws: a failed render
   * yields a minimal block that says state is unavailable, so a run still starts.
   * Set by `createCartoExtension`.
   */
  renderBlock?: () => Promise<RenderedBlock>;
  /**
   * The turn a continuation or a wake starts with: a compact delta (the footer
   * format, as a user turn) when a baseline exists to diff against, else a
   * full block. Never throws. Set by `createCartoExtension`.
   */
  renderTurnStart?: (pending?: ReadonlyArray<PendingOutput>) => Promise<RenderedBlock>;
  /** The conversation's committed model context, for the footer's size estimates; set by the host. */
  readContextMessages?: () => Promise<readonly import("../domain/state-block.js").MessageLike[]>;
}

/**
 * Output of an answer the model has just given that the log does not hold yet
 * (the `onYield` hook runs before it is committed), with the handle it will
 * have, so the delta that continues the run can name it.
 */
export type PendingOutput = import("../domain/records.js").PinnedEphemeral;

/** A block rendered for admission: the text to keep, and the snapshot the next footer diffs against. */
export interface RenderedBlock {
  text: string;
  /** Absent only for the fallback block, which reports no state to diff against. */
  snapshot?: StateSnapshot;
}

/** What one generation has done, counted from the hooks, for the bound on automatic collapse. */
export interface GenerationWork {
  /** Requests sent. */
  requests: number;
  /** Fill of the first request, in percent; undefined while the window is unknown. */
  startFill: number | undefined;
  /** Responses that were steps of work: a stop or tool use that was not just the collapse call. */
  steps: number;
}

export const newGenerationWork = (): GenerationWork => ({ requests: 0, startFill: undefined, steps: 0 });

/** Whether a generation that asks to collapse again has done anything the last collapse made room for. */
export function generationProgressed(work: GenerationWork, warningPercent: number = COLLAPSE_WARNING_PERCENT): boolean {
  if (work.steps === 0) return false;
  return !(work.startFill !== undefined && work.startFill >= warningPercent);
}

export interface CartoExtensionOptions {
  root: string;
  brain: BrainStore;
  session: LiveSessionState;
  /** Persistent piped jobs owned by the host (survives collapse). */
  jobs?: JobTable;
  /** Absolute path of the frozen projection for this generation. */
  markdownPath: string;
  /** Where skills are looked for; absent means the person's and Carto's own. */
  skillRoots?: readonly string[];
  /** Maximum time for a bash call, in seconds. */
  bashTimeoutSeconds?: number;
  now?: () => number;
  /** Pinned-file texts by stat, so the after-collapse estimate does not re-read unchanged files every round. */
  pinnedCache?: PinnedTextCache;
}

const estimatePart = estimateSerialized;

/** Inaccessible or out-of-scope references are stale, not a crash. */
function lexicalProjectPathSafe(root: string, path: string): string | null {
  try {
    assertFileScope(root, path, "strict");
    return lexicalProjectPath(root, path);
  } catch {
    return null;
  }
}

/** The file's mtime in ms, or null when it cannot be stat'd. */
function statMtimeSafe(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

/**
 * Atlas nodes whose file attachment has drifted: the file is missing, or newer
 * than the note written about it. Checked live against the filesystem, not
 * against a stored marker. The state block and the views ask this; the collapse
 * persists the same truth onto the entries.
 */
export function liveStaleMarks(brain: CartoBrain, root: string): Array<{ kind: "atlas"; label: string }> {
  const marks: Array<{ kind: "atlas"; label: string }> = [];
  for (const node of brain.atlas) {
    const drifted = node.attachments.some((attachment) => {
      if (attachment.kind !== "file") return false;
      const real = lexicalProjectPathSafe(root, attachment.path);
      if (real === null) return true;
      const stat = statMtimeSafe(real);
      return stat === null || stat > node.updatedAt;
    });
    if (!drifted) continue;
    const handle = handleOf(brain.handles, "atlas", node.id);
    if (handle !== undefined) marks.push({ kind: "atlas", label: handle });
  }
  return marks.sort((left, right) => left.label.localeCompare(right.label));
}

/**
 * Everything the block lists as stale, each with the reason it is: the one place
 * the three kinds of drift are gathered (§5.5).
 */
function staleMarksFor(
  brain: CartoBrain,
  root: string,
  session: CartoExtensionOptions["session"],
  markdownPath: string,
  fileHandles: ReadonlyMap<string, string>,
  liveItems: ReadonlyMap<string, import("../domain/records.js").PinnedEphemeral> | undefined,
): { items: Array<{ handle: string; why: string; kind: StaleKind; key?: string }> } {
  const items: Array<{ handle: string; why: string; kind: StaleKind; key?: string }> = [];
  for (const mark of liveStaleMarks(brain, root)) {
    items.push({ handle: mark.label, why: "an attached file is newer, missing, or inaccessible; this note may be stale", kind: "atlas" });
  }
  const pinDrift = staleFileHandles(brain, root, markdownPath, fileHandles);
  for (const drift of pinDrift) {
    items.push({ handle: drift.handle, why: drift.why, kind: drift.modified ? "file-modified" : "file-unavailable", key: drift.key });
  }
  for (const drift of staleReadResultHandles(brain, root, session.pathScope ?? "strict")) {
    const handle = [...(session.headEphemera ?? new Map()), ...(liveItems ?? new Map())].find(([, item]) => item.id === drift.id)?.[0]
      ?? handleOf(brain.handles, "ephemera", drift.id);
    if (handle !== undefined) items.push({ handle, why: drift.modified ? "pinned reading may be older than its file" : "pinned reading’s file is missing or inaccessible", kind: drift.modified ? "read-modified" : "read-unavailable" });
  }
  return { items };
}

/**
 * Handles of pinned files that are gone or changed on disk since the head was
 * frozen. A pin is a promise the head holds the current file, so drift says so
 * (§5.1, §5.5).
 */
/** A file named in a footer: relative to the project root (shorter, and unique there), absolute when outside it. */
function footerPath(root: string, path: string): string {
  for (const base of [root, (() => { try { return realpathSync(root); } catch { return root; } })()]) {
    const rel = relative(base, path);
    if (rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel)) return rel;
  }
  return path;
}

function staleFileHandles(
  brain: CartoBrain,
  root: string,
  markdownPath: string,
  fileHandles: ReadonlyMap<string, string>,
): Array<{ handle: string; why: string; modified: boolean; key: string }> {
  if (brain.files.length === 0) return [];
  const snapshotMtime = statMtimeSafe(markdownPath);
  const drifted: Array<{ handle: string; why: string; modified: boolean; key: string }> = [];
  for (const file of brain.files) {
    let real: string | null = null;
    try { real = resolvePinnedFile(root, file.path); } catch { /* inaccessible pins are stale */ }
    const mtime = real === null ? null : statMtimeSafe(real);
    const label = fileHandles.get(file.path) ?? file.path;
    if (mtime === null) {
      drifted.push({ handle: label, why: "pinned file is missing or inaccessible", modified: false, key: footerPath(root, file.path) });
    } else if (snapshotMtime !== null && mtime > snapshotMtime + 50) {
      drifted.push({ handle: label, why: "pinned copy in head may be older than disk", modified: true, key: footerPath(root, file.path) });
    }
  }
  return drifted.sort((left, right) => left.handle.localeCompare(right.handle));
}

/**
 * Handles of pinned `read` results whose file has changed since the read.
 *
 * This is the sibling §5.5 asks for: a read result carries the path it read, so
 * a pin on it is a promise about that file, and a file that moved on makes the
 * text a stale quotation. Nothing blocks; the block says which handles are stale.
 */
function staleReadResultHandles(brain: CartoBrain, root: string, scope: PathScope): Array<{ id: string; modified: boolean }> {
  const names: Array<{ id: string; modified: boolean }> = [];
  for (const item of brain.ephemera) {
    if (item.pinned === undefined) continue;
    if (item.kind !== "readResult") continue;
    const path = item.entity?.path;
    if (path === undefined) continue;
    let real: string | null = null;
    try { real = resolveReadReference(root, path, scope); } catch { /* inaccessible readings are stale */ }
    const mtime = real === null ? null : statMtimeSafe(real);
    if (mtime !== null && mtime <= item.createdAt) continue;
    // Ephemera have no Brain handle; the state names them by id, which is
    // the handle the Context view draws them under.
    names.push({ id: item.id, modified: mtime !== null });
  }
  return names.sort((left, right) => left.id.localeCompare(right.id));
}

/** Handles of Atlas nodes whose file attachment has drifted. */
export function staleHandles(brain: CartoBrain, root: string): string[] {
  return liveStaleMarks(brain, root).map((mark) => mark.label);
}

/** The stable handle of each pinned file that has one, by the pin's own path. A file with none, or outside the project, is left out. */
export async function pinnedFileHandles(
  brain: BrainStore,
  root: string,
  files: ReadonlyArray<{ path: string }>,
): Promise<Map<string, string>> {
  const found = new Map<string, string>();
  if (files.length === 0) return found;
  const table = await brain.treeHandles(root);
  for (const file of files) {
    try {
      const handle = await table.handleOfPath(file.path);
      if (handle !== undefined) found.set(file.path, handle);
    } catch { /* outside the project: named by path */ }
  }
  return found;
}

/** The live items as the block and footer list them; a call also names the handle of its result. */
function workingOf(items: ReadonlyMap<string, import("../domain/records.js").PinnedEphemeral>): NonNullable<StateBlockInput["working"]> {
  const resultOf = new Map<string, string>();
  for (const [handle, item] of items) {
    if ((item.kind === "readResult" || item.kind === "toolResult") && item.entity?.callId !== undefined) resultOf.set(item.entity.callId, handle);
  }
  return [...items].map(([handle, item]) => {
    const callId = item.kind === "toolCall" ? item.entity?.callId : undefined;
    const result = callId === undefined ? undefined : resultOf.get(callId);
    return { handle, kind: item.kind, ...(item.kind === "toolCall" ? { tool: item.entity?.tool } : {}), ...(result === undefined ? {} : { result }) };
  });
}

/**
 * Everything the block reports, gathered from the Brain and the session into a
 * `StateBlockInput`, including the after-collapse estimate. It fires no
 * callbacks and does not write session state; it only reads the Brain, the
 * session and the pinned files. It scans no tree: files are named by their
 * project-stable handle when they have one, or by path.
 */
export async function gatherStateInput(
  options: CartoExtensionOptions,
  visibleMessages: readonly import("../domain/state-block.js").MessageLike[],
  liveItems?: ReadonlyMap<string, import("../domain/records.js").PinnedEphemeral>,
): Promise<StateBlockInput> {
  const brain = await options.brain.read();
  const { transcriptTokens, toolWorkTokens, systemTokens, frozenHeadTokens } = splitContextMessages(visibleMessages);
  const fileHandles = await pinnedFileHandles(options.brain, options.root, brain.files);
  const visibleItems = liveItems ?? options.session.liveEphemera;
  const pinned: Array<{ handle: string; author: "user" | "agent"; key?: string }> = [];
  // Pinned ephemera are in the head like anything else that was pinned (§3.2,
  // §5.1), so the block lists them by handle with who kept them.
  for (const item of brain.ephemera) {
    if (item.pinned === undefined) continue;
    const handle = [...(options.session.headEphemera ?? new Map()), ...(visibleItems ?? new Map())].find(([, candidate]) => candidate.id === item.id)?.[0]
      ?? handleOf(brain.handles, "ephemera", item.id);
    if (handle !== undefined) pinned.push({ handle, author: item.pinned });
  }
  // A pinned file is a pin like any other and the block lists every pin with
  // its author (§3.2). It is named by its project-stable handle when it has
  // one, else by path (§5.4); a handle being assigned never counts as a change
  // because footers key pins by path.
  if (brain.files.length > 0) {
    // A pin is listed under the file's stable handle when it has one, else its path.
    for (const file of brain.files) {
      pinned.push({ handle: fileHandles.get(file.path) ?? file.path, author: file.pinned, key: footerPath(options.root, file.path) });
    }
  }
  const marks: MarkLine[] = [];
  const collectMarks = (kind: "atlas" | "ledger" | "chat", records: ReadonlyArray<{ id: string; mark?: { action: string; author: "user" | "agent" } }>): void => {
    for (const record of records) {
      if (record.mark === undefined) continue;
      const handle = handleOf(brain.handles, kind, record.id);
      if (handle === undefined) continue;
      marks.push({ handle, action: record.mark.action as MarkLine["action"], author: record.mark.author });
    }
  };
  collectMarks("atlas", brain.atlas);
  collectMarks("ledger", brain.ledger);
  collectMarks("chat", brain.chat);
  const mode: "edit" | "read only" = options.session.readOnly ? "read only" : "edit";
  const jobs = options.jobs === undefined ? [] : summarizeJobs(options.jobs);
  const skills = enabledSkills(options.session.skills, options.skillRoots).map(({ name, description }) => ({ name, description }));
  const decision = options.session.scratch;
  const scratch = decision === undefined
    ? undefined
    : decision.on && decision.scratchDir !== undefined
      ? { on: true as const, dir: decision.scratchDir, holds: scratchHolds(decision.scratchDir) }
      : { on: false as const, reason: decision.reason ?? "scratch could not be prepared." };
  const stale = staleMarksFor(brain, options.root, options.session, options.markdownPath, fileHandles, visibleItems);
  // A handle is safe only if the matching call and result each occur once in
  // the visible payload, and the landed item agrees about the tool.
  const calls = new Map<string, string[]>();
  const results = new Map<string, number>();
  for (const message of visibleMessages) {
    if (message.role === "assistant" && Array.isArray(message.content)) {
      for (const part of message.content) {
        if (part?.type === "toolCall" && typeof part.id === "string" && typeof part.name === "string") {
          calls.set(part.id, [...(calls.get(part.id) ?? []), part.name]);
        }
      }
    } else if (message.role === "toolResult" && typeof message.toolCallId === "string") {
      results.set(message.toolCallId, (results.get(message.toolCallId) ?? 0) + 1);
    }
  }
  const resultHandles = new Map<string, string>();
  const ambiguousCalls = new Set<string>();
  for (const [handle, item] of visibleItems ?? []) {
    if ((item.kind === "readResult" || item.kind === "toolResult") && item.entity?.callId !== undefined) {
      const id = item.entity.callId;
      if (calls.get(id)?.length !== 1 || calls.get(id)?.[0] !== item.entity.tool || results.get(id) !== 1) continue;
      if (resultHandles.has(id)) { resultHandles.delete(id); ambiguousCalls.add(id); }
      else if (!ambiguousCalls.has(id)) resultHandles.set(id, handle);
    }
  }
  const attention = latestToolFailures(visibleMessages, resultHandles);
  const input: StateBlockInput = {
    person: options.session.person,
    vision: options.session.modelSupportsImages?.(),
    contextWindow: options.session.contextWindow,
    collapseWarningPercent: options.session.collapseWarningPercent,
    lastReportedInput: options.session.lastReportedInput,
    lastReportedOutput: options.session.lastReportedOutput,
    systemTokens,
    frozenHeadTokens,
    transcriptTokens,
    toolWorkTokens,
    toolWorkSince: Math.max(0, toolWorkTokens - options.session.toolWorkAtLastReport),
    sizes: {
      atlas: estimatePart(brain.atlas),
      ledger: estimatePart(brain.ledger),
      chat: estimatePart(brain.chat),
      ephemera: estimatePart(brain.ephemera),
    },
    pending: options.session.pending,
    pinned,
    hasFilePins: brain.files.length > 0,
    marks,
    ...(visibleItems === undefined ? {} : { working: workingOf(visibleItems) }),
    ...(jobs.length === 0 ? {} : { jobs }),
    ...(skills.length === 0 ? {} : { skills }),
    ...(attention.length === 0 ? {} : { attention }),
    // Atlas notes drift, pinned files gone or modified since freeze drift, and
    // pinned `read` results whose file changed are the same fact about drift (§5.5).
    stale: stale.items,
    resolveHandle: (kind, id) => handleOf(brain.handles, kind, id),
    mode,
    pathScope: options.session.pathScope ?? "strict",
    ...(scratch === undefined ? {} : { scratch }),
  };
  // The after-collapse estimate (§5.3): what the context would hold if a
  // collapse ran now — the stable system and tools, the projection with pinned
  // files read the way the collapse reads them, and a fresh block. The frozen
  // head rides inside systemTokens as its `carto-context` section, so that
  // part is subtracted first: adding the fresh projection on top of the whole
  // systemTokens would count the head twice. The block's own size comes from
  // a first pass without the line; the line itself costs a few tokens more,
  // smaller than any error in the estimate.
  if (options.session.contextWindow > 0) {
    const fileTexts = options.pinnedCache === undefined ? pinnedFileTexts(options.root, brain) : pinnedFileTextsCached(options.root, brain, options.pinnedCache);
    const projection = projectContext(brain, fileTexts, options.session.person);
    input.afterCollapseTokens =
      input.systemTokens - (input.frozenHeadTokens ?? 0) + projection.total + estimateTokens(renderStateBlock(input));
  }
  return input;
}

/** Everything the block reports, from the Brain and the session, for one request. Exported for the tests. */
export async function renderLiveStateBlock(
  options: CartoExtensionOptions,
  visibleMessages: readonly import("../domain/state-block.js").MessageLike[],
  observe?: (input: StateBlockInput) => void,
  liveItems?: ReadonlyMap<string, import("../domain/records.js").PinnedEphemeral>,
): Promise<string> {
  const input = await gatherStateInput(options, visibleMessages, liveItems);
  observe?.(input);
  return renderStateBlock(input);
}

/**
 * `bash`, from the package, with Carto's sentence about where it runs. The
 * package keeps its own bounds and says them (§1); the shell is trusted in both
 * modes and is not a sandbox (§6.1).
 */
export function bashTool(configuredTimeout?: number, scratch?: ScratchDecision): ToolRegistration {
  const limit = parseBashTimeoutSeconds(configuredTimeout, "bash") ?? DEFAULT_BASH_TIMEOUT_SECONDS;
  const scratchDir = scratch?.on === true ? scratch.scratchDir : undefined;
  const base = createBashTool(scratchDir === undefined ? undefined : {
    prepare: (execution) => {
      const dir = ensureScratchForCommand(scratchDir);
      if (dir === null) return;
      execution.env.TMPDIR = dir;
      execution.env.TMP = dir;
      execution.env.TEMP = dir;
    },
  });
  const properties = base.parameters.properties as { command: object; timeout: object };
  return defineTool({
    ...base,
    parameters: { ...base.parameters, properties: { ...properties, timeout: { ...properties.timeout, description: `Optional timeout in seconds; at most ${limit}.` } } },
    description: `${(base.description ?? "Run a command.").replace("Optionally provide a timeout in seconds.", `Stops after at most ${limit} seconds; an optional timeout may be shorter but cannot extend this limit.`).replace("If truncated, full output is saved to a temp file.", "If truncated, the full output is spilled to a file and its path is reported with the result.")} Runs in the project root for shell commands (builds, tests, linters, git). Do not use bash to read, create, or edit project files (use read, edit, or create) or for long-lived interactive processes (use proc). Commands that may exceed the limit — builds, installs, network calls, large test runs — belong in \`proc\`. A timeout-killed command may have partially or fully taken effect; check state before retrying. Keep calls short and single-purpose: the limit covers the whole command, not each step. Not sandboxed in read only mode, where what stops a command that writes is you. When this project has a scratch folder, \`TMPDIR\` is set to it (see \`scratch:\` in the state); put throwaway probes there. Its contents survive restarts; only a wipe or the person's clear removes them, and the file tools may write there even in read-only mode.`,
    async execute(args, api, context) {
      const timeout = args.timeout === undefined ? limit : Number.isFinite(args.timeout) && args.timeout > 0 ? Math.min(args.timeout, limit) : args.timeout;
      return base.execute({ ...args, timeout }, api, context);
    },
  });
}

/**
 * Keep the constant instructions and tools in the leading system turn, so
 * servers can checkpoint that boundary even when the Brain changes. Pi keeps
 * the projection as a durable system section; only the outgoing request moves
 * it to the front of the first user turn when that turn starts the body.
 * A marker-only start leaves no durable user turn: in that case anchor the
 * projection before the body, not in a later user turn after tool calls.
 */
function separateFrozenHead(messages: readonly Message[]): Message[] {
  let projection: string | undefined;
  const result = messages.map((message): Message => {
    if (message.role !== "system" || message.sections === undefined || !("carto-context" in message.sections)) return message;
    const { "carto-context": value, ...sections } = message.sections;
    projection = value ?? undefined;
    return { ...message, sections };
  });
  if (projection === undefined) throw new Error("The frozen context is missing from the model request.");
  const index = result.findIndex((message) => message.role !== "system");
  const first = result[index];
  if (first === undefined) throw new Error("The model request has no body for the frozen context.");
  const prefix = `<carto-frozen-context>\n${projection}\n</carto-frozen-context>\n\n`;
  if (first.role === "user") {
    result[index] = { ...first, content: typeof first.content === "string"
      ? prefix + first.content
      : [{ type: "text", text: prefix }, ...first.content] };
  } else {
    // In an autonomous generation the first actual user turn may appear much
    // later, after many assistant and tool messages. Inserting here keeps the
    // projection in the same position even if that user eventually speaks.
    result.splice(index, 0, { role: "user", content: prefix, timestamp: 0 });
  }
  return result;
}

/** pi-durable's default bounds on a result's text; a footer that would push a result over them is skipped. */
const RESULT_MAX_BYTES = 50 * 1024;
const RESULT_MAX_LINES = 2000;
const FOOTER_DETAILS_KEY = "cartoFooter";

type ResultContent = ReadonlyArray<{ type: string; text?: string }>;

/**
 * The result's content with the footer on the end of its text: appended to a
 * last text part, else a trailing text part. pi-durable bounds a result's
 * text after the hook (default 50 KB / 2000 lines, keeping the head), which
 * would cut the footer off a near-limit result; so when the footer does not
 * fit, the body is first cut here by the same rule (`boundOutput`, head,
 * leaving room for the footer) and the same `truncated` warning is reported.
 * `retain: "tail"` (bash) cuts the front of the body instead.
 * The limits are the defaults: a hook sees the call, not the tool definition,
 * so a tool's own `outputLimits` are not readable here (none of ours sets any
 * but bash's `retain: "tail"`).
 */
export function withFooterText(
  content: ResultContent,
  footer: string | undefined,
  retain: "head" | "tail" = "head",
  stamp?: string,
): { content: ResultContent; diagnostic?: { severity: "warn"; code: "truncated"; message: string } } {
  // The stamp leads the result as a text part of its own and is written once; a cut must never take it.
  const lead: ResultContent = stamp === undefined ? [] : [{ type: "text", text: stamp }];
  const append = (parts: ResultContent): ResultContent => {
    if (footer === undefined) return parts;
    const last = parts.at(-1);
    return last?.type === "text" ? [...parts.slice(0, -1), { ...last, text: `${last.text ?? ""}\n${footer}` }] : [...parts, { type: "text", text: footer }];
  };
  const joined = content.map((part) => (part.type === "text" ? part.text ?? "" : "")).join("");
  const reservedBytes = (footer === undefined ? 0 : Buffer.byteLength(footer) + 1) + (stamp === undefined ? 0 : Buffer.byteLength(stamp));
  const reservedLines = (footer === undefined ? 0 : footer.split("\n").length) + (stamp === undefined ? 0 : stamp.split("\n").length - 1);
  const newlines = (joined.match(/\n/g) ?? []).length;
  if (Buffer.byteLength(joined) + reservedBytes <= RESULT_MAX_BYTES && newlines + reservedLines < RESULT_MAX_LINES) return { content: [...lead, ...append(content)] };
  const bounded = boundOutput(joined, { maxBytes: Math.max(0, RESULT_MAX_BYTES - reservedBytes), maxLines: Math.max(1, RESULT_MAX_LINES - reservedLines - 1), retain });
  // pi-durable keeps the head's first text part or the tail's last, and drops the others.
  const firstText = retain === "head" ? content.findIndex((part) => part.type === "text") : content.findLastIndex((part) => part.type === "text");
  const rebuilt: Array<{ type: string; text?: string }> = [];
  content.forEach((part, index) => {
    if (part.type !== "text") rebuilt.push(part);
    else if (index === firstText) rebuilt.push({ ...part, text: bounded.text });
  });
  return {
    content: [...lead, ...append(rebuilt)],
    diagnostic: { severity: "warn", code: "truncated", message: `Output truncated to its ${retain === "head" ? "beginning" : "end"}: ${bounded.droppedLines} lines, ${bounded.droppedBytes} bytes dropped` },
  };
}

/** The snapshot a footer-carrying result stored in its details, if it holds one. */
export function footerSnapshotOf(details: unknown): StateSnapshot | undefined {
  if (details === null || typeof details !== "object" || Array.isArray(details)) return undefined;
  return parseSnapshot((details as Record<string, unknown>)[FOOTER_DETAILS_KEY]);
}

/**
 * The landed items by their stable handle. A call whose result has not landed
 * yet still has its result in the list (the prompt stands one in), under the
 * handle reserved for it, so the round's own results can be named before they
 * are committed.
 */
async function liveItemsOf(options: CartoExtensionOptions): Promise<Map<string, import("../domain/records.js").PinnedEphemeral> | undefined> {
  if (options.session.loadPromptItems === undefined) return undefined;
  const live = new Map<string, import("../domain/records.js").PinnedEphemeral>();
  for (const item of await options.session.loadPromptItems()) {
    // A person's message that is a Chat record is named by its `C`, not here.
    if (item.item === undefined || item.handle === undefined || (item.kind === "person" && item.numbered !== true)) continue;
    live.set(item.handle, item.item);
  }
  return live;
}

export function createCartoExtension(given: CartoExtensionOptions) {
  const options: CartoExtensionOptions = given.pinnedCache === undefined ? { ...given, pinnedCache: new Map() } : given;
  // pi rebuilds the provider body from whatever `beforeRequest` returns; the
  // block message is a plain user message by construction, so the cast only
  // widens what the compiler can prove, never what is sent.
  const asPiMessages = (messages: readonly unknown[]): readonly Message[] => messages as readonly Message[];
  const now = () => options.now?.() ?? Date.now();
  // The generation's numbering, read from its log as it grows. The log is
  // append-only and a number never changes once given, so what was read stays
  // true; scans are serialised so that parallel tool tasks feed it in order.
  const numbering = new HandleNumbering(options.session.handleBase ?? EMPTY_BASE);
  let scanning: Promise<unknown> = Promise.resolve();
  let resumeAt: EntryId | undefined;
  const numberThrough = (api: import("@earendil-works/pi-durable").HookApi, context: Parameters<import("@earendil-works/pi-durable").HookApi["entries"]>[3]): Promise<HandleNumbering> => {
    const run = scanning.catch(() => undefined).then(async () => {
      let cursor: import("@earendil-works/pi-durable").Cursor | undefined;
      do {
        const page = await api.entries({ order: "ascending", ...(resumeAt === undefined ? {} : { minEntryId: resumeAt }) }, 100, cursor, context);
        for (const entry of page.items) { numbering.feed(entry); resumeAt = entry.id; }
        cursor = page.next;
      } while (cursor !== undefined);
      return numbering;
    });
    scanning = run;
    return run;
  };
  // The answer `onYield` is handed is not in the log yet, so its items have no
  // entry to be numbered from: they are given the numbers the log will give
  // them (the next ones, in part order) so the delta that continues the run
  // can name them. Skipped when the log already holds that very answer.
  const pendingOutput = async (message: import("@earendil-works/pi-ai").AssistantMessage, api: import("@earendil-works/pi-durable").HookApi, context: Parameters<import("@earendil-works/pi-durable").HookApi["entries"]>[3]): Promise<PendingOutput[]> => {
    const counted = message.content.filter(isItemPart);
    if (counted.length === 0) return [];
    const known = await numberThrough(api, context);
    const newest = (await api.entries({}, 1, undefined, context)).items[0]?.model?.[0];
    if (newest?.role === "assistant" && newest.timestamp === message.timestamp) return [];
    let n = known.totals().X;
    return counted.map((part): PendingOutput => {
      n += 1;
      const handle = `X${n}`;
      const base = { id: `pending:${handle}`, createdAt: message.timestamp, pinned: "agent" as const, handle };
      if (part.type === "thinking") return { ...base, kind: "reasoning", text: part.thinking };
      if (part.type === "text") return { ...base, kind: "plainText", text: part.text };
      const call = part as { id: string; name: string; arguments?: unknown };
      return { ...base, kind: "toolCall", text: `${call.name} ${JSON.stringify(call.arguments ?? {})}`, entity: { callId: call.id, tool: call.name } };
    });
  };
  // What a run start reports, rendered where the run starts and kept in the
  // body as real text, so every later request sends the same bytes. It reads
  // the committed context (no request payload exists yet) and sets the footer
  // baseline from the same input, so the first footer reports changes since it.
  const gatherForAdmission = async (pending: ReadonlyArray<PendingOutput> = []): Promise<StateBlockInput> => {
    const session = options.session;
    await session.refreshHeadEphemera?.();
    const read = session.readContextMessages;
    const committed = stripLegacyMarkers(read === undefined ? [] : await read());
    // No request exists yet, and the committed context holds no system message,
    // so the stable prompt and the frozen head are counted from their sources;
    // otherwise a fresh start would report an empty window. The tool schemas
    // are not counted (a provider report corrects this from the first answer).
    const head = await readFile(options.markdownPath, "utf8").catch(() => "");
    const messages = committed.some((message) => message.role === "system")
      ? committed
      : [{ role: "system", content: cartoInstructions(session.person), sections: { "carto-context": head } }, ...committed];
    const live = (await liveItemsOf(options)) ?? (pending.length > 0 ? new Map<string, PendingOutput>() : undefined);
    for (const item of pending) if (item.handle !== undefined) live?.set(item.handle, item);
    const input = await gatherStateInput(options, messages, live);
    if (session.work.requests === 0) session.work.startFill = contextFillPercent(input);
    return input;
  };
  const kept = (input: StateBlockInput, text: string): RenderedBlock => {
    const snapshot = buildSnapshot(input);
    options.session.lastStateBlock = text;
    options.session.footerBaseline = snapshot;
    return { text, snapshot };
  };
  // A failed render must not stop a run from starting: a person's word, a
  // post-collapse restart and a wake all depend on this.
  const unavailable = (error: unknown): RenderedBlock => ({
    text: `${STATE_BLOCK_OPEN}\nstate unavailable: it could not be read (${error instanceof Error ? error.message : String(error)}); the next tool result's footer reports what it can\n${STATE_BLOCK_CLOSE}`,
  });
  const renderBlock = async (pending?: ReadonlyArray<PendingOutput>): Promise<RenderedBlock> => {
    try {
      const input = await gatherForAdmission(pending);
      return kept(input, renderStateBlock(input));
    } catch (error) {
      return unavailable(error);
    }
  };
  const renderTurnStart = async (pending?: ReadonlyArray<PendingOutput>): Promise<RenderedBlock> => {
    try {
      const baseline = options.session.footerBaseline;
      if (baseline === undefined) return await renderBlock(pending);
      const input = await gatherForAdmission(pending);
      return kept(input, renderFooter(input, baseline).text);
    } catch (error) {
      return unavailable(error);
    }
  };
  options.session.renderBlock = renderBlock;
  options.session.renderTurnStart = renderTurnStart;
  return defineExtension({
    name: "carto",
    // A rest is durable, so its task is part of what this extension installs;
    // `sleep` creates one and the harness runs it (§10).
    // `TreeReadTask` is no longer started (`tree` returns its page and does not
    // end the turn), but a stored session may hold an unfinished instance, and
    // pi-durable blocks a task whose definition is missing: it stays installed.
    tasks: [createSleepTask(renderTurnStart), TreeReadTask, RoundTerminateTask],
    sections: [
      /**
       * The instructions, first: §5.1 puts the system prompt ahead of the tools
       * and the Brain. pi appends an agent's own `instructions` after every
       * extension section, which would put them last, so they are a section of
       * this extension and sit before the projection.
       */
      section("carto-instructions", () => cartoInstructions(options.session.person), { tag: false }),
      /**
       * The frozen projection for this generation: written once at creation,
       * read verbatim ever since, so the prompt prefix stays byte-stable
       * between collapses. A crash reopens the identical bytes. The request
       * hook moves this section to the opening user turn for cache reuse.
       *
       * No fallback when the read fails. A live re-projection from the Brain
       * would drift as the agent writes, breaking the head from a transient
       * error; instead the read throws and pi keeps the section's shown text,
       * so the head stays byte-identical. The file is sealed read-only and
       * written atomically, so a failure here is a real problem, not a state
       * to paper over by changing the prompt.
       */
      section(
        "carto-context",
        async () => readFile(options.markdownPath, "utf8"),
        { tag: false },
      ),
    ],
    hooks: [
      hook(CompactionTask, {
        beforeCompact: () => {
          // Compaction is declined: the context is gardened by collapse, not
          // by Pi rewriting the transcript. The collapse rebuilds from the
          // Brain — the same rebuild the agent's collapse tool asks for.
          if (options.session.collapseRequested === null) {
            options.session.collapseRequested = "context overflow; compaction declined";
            options.session.collapseTrigger = "automatic";
          }
          return { kind: "decline" };
        },
      }),
      hook(ToolTask, {
        /**
         * The round's footer: on the result of the LAST call in call order, so
         * one per round. Calls run in parallel, so siblings may still be
         * running when the last call settles: what they change shows in the
         * next footer. A nested call or a call a task made is no
         * model tool call and gets none; neither do an abort or the restart
         * limit, where the hook must stay quick.
         */
        afterTool: async (call, result, api, context) => {
          if (call.parent !== undefined) return undefined;
          // A cut-off result still gets its stamp (the handle was reserved for it
          // and the footer names it), but no footer: that hook must stay quick,
          // and a failure to stamp there must never get in the way of the abort.
          const cutOff = result.diagnostics?.some((d) => d.code === "aborted" || d.code === "abandoned" || d.code === "restart_limit") === true;
          // The round's assistant entry is the newest one: its results are the
          // only entries after it.
          let cursor: import("@earendil-works/pi-durable").Cursor | undefined;
          let calls: Array<{ id: string; name: string }> | undefined;
          let assistantId: EntryId | undefined;
          let reserved: ReturnType<HandleNumbering["callHandles"]>;
          try {
            do {
              const page = await api.entries({}, 50, cursor, context);
              for (const entry of page.items) {
                const message = entry.model?.[0];
                if (message?.role !== "assistant") continue;
                calls = message.content.flatMap((part) => part.type === "toolCall" ? [{ id: part.id, name: part.name }] : []);
                assistantId = entry.id;
                break;
              }
              cursor = calls === undefined ? page.next : undefined;
            } while (calls === undefined && cursor !== undefined);
            if (calls === undefined || assistantId === undefined) return undefined;
            reserved = (await numberThrough(api, context)).callHandles(assistantId, call.id);
          } catch (error) {
            if (cutOff) return undefined;
            throw error;
          }
          // The result's own handle, reserved when the round's message landed
          // (calls in call order, whichever finishes first), written on the
          // result once, as its first text part.
          const stamp = reserved === undefined ? undefined : resultStamp(reserved.result, call.name, reserved.x);
          let footer: ReturnType<typeof renderFooter> | undefined;
          const read = options.session.readContextMessages;
          if (read !== undefined && !cutOff && calls.at(-1)?.id === call.id) {
            // The committed context holds this round's assistant message and, for
            // the calls not yet committed, placeholder results ("history ends before
            // this call completed", isError). Neither is real: gather sees the
            // context before this round, so attention names the previous round.
            const committed = stripLegacyMarkers(await read());
            const own = committed.findLastIndex((message) => message.role === "assistant" && Array.isArray(message.content)
              && (message.content as ReadonlyArray<{ type?: unknown; id?: unknown }>).some((part) => part?.type === "toolCall" && part.id === call.id));
            const messages = own < 0 ? committed : committed.slice(0, own);
            // None of this round's results need be committed yet; the prompt
            // stands one in for each, under its reserved handle, so the agent can
            // name what the round made, siblings included. Failures still come
            // from `messages` (the previous completed round).
            const live = await liveItemsOf(options);
            // Footers key files by path, so a handle assigned in this round
            // never shows as a change.
            const input = await gatherStateInput(options, messages, live);
            footer = renderFooter(input, options.session.footerBaseline);
            // What this footer delivers is delivered once it is committed, even
            // when the run is cut off before `afterTools` could say so.
            options.session.footerBaseline = footer.snapshot;
          }
          if (footer === undefined && stamp === undefined) return undefined;
          const bounded = withFooterText((result.output ?? []) as ResultContent, footer?.text, call.name === "bash" ? "tail" : "head", stamp);
          const output = bounded.content;
          // pi-durable adds the retained-output truncation notice only when a hook
          // leaves `output` untouched, and a hook sees neither the dropped counts
          // nor the buffer (`retainedOutput()` is not on HookApi), only bash's
          // `structuredOutput.truncated`. So the notice is restated without counts.
          const dropped = (result.structuredOutput as { truncated?: unknown } | undefined)?.truncated === true;
          const extra = [
            ...(dropped ? [{ severity: "warn" as const, code: "truncated", message: "Output truncated to its end: earlier output was dropped (see the full output path above)" }] : []),
            ...(bounded.diagnostic === undefined ? [] : [bounded.diagnostic]),
          ];
          const added: Record<string, unknown> = { ...(footer === undefined ? {} : { [FOOTER_DETAILS_KEY]: footer.snapshot }), ...(stamp === undefined ? {} : { [STAMP_DETAILS_KEY]: stamp }) };
          const old = result.details;
          const details = old === undefined || old === null
            ? added
            : typeof old === "object" && !Array.isArray(old)
              ? { ...old, ...added }
              : { value: old, ...added };
          return { ...result, output: output as NonNullable<typeof result.output>, ...(extra.length === 0 ? {} : { diagnostics: [...(result.diagnostics ?? []), ...extra] }), details: details as unknown as NonNullable<typeof result.details> };
        },
      }),
      hook(GenerationTask, {
        beforeRequest: async (request, api, context) => {
          const pending = await options.brain.readPendingEdit();
          if (pending !== undefined) {
            let cursor: import("@earendil-works/pi-durable").Cursor | undefined;
            let found = false;
            do {
              const page = await api.entries({ minEntryId: pending.entryId }, 100, cursor, context);
              found = page.items.some((entry) => entry.kind === (pending.kind === "work" ? "carto.edit-work" : "carto.edit-chat") && entry.data !== null && typeof entry.data === "object" && !Array.isArray(entry.data) && (entry.data as { operation?: unknown }).operation === pending.operation);
              cursor = page.next;
            } while (!found && cursor !== undefined);
            if (!found) throw new Error("A context edit is awaiting recovery; reopen the session before requesting the model.");
            await options.brain.finishPendingEdit(pending.operation);
          }
          // The block is a kept entry of the body (rendered where a run starts),
          // not appended here: the payload stays a stable prefix. Only a legacy
          // marker is dropped, so an old store never sends a literal one.
          const visible = stripLegacyMarkers(request.messages);
          await options.session.refreshHeadEphemera?.();
          const live = await liveItemsOf(options);
          if (live !== undefined) options.session.liveEphemera = live;
          // Only an actual request sets the accounting baseline. UI previews
          // also render the state block and must not change an in-flight one.
          options.session.toolWorkAtLastRequest = splitContextMessages(visible).toolWorkTokens;
          options.session.work.requests += 1;
          const messages: unknown[] = [...visible];
          // The one-shot plain-text nudge (§2.3 enforcement): a final answer
          // that leaked into text instead of `chat` gets exactly one reminder
          // at the next request boundary. It is wire-only — never persisted —
          // and one-shot per run, so it cannot loop.
          if (options.session.plainTextPending && !options.session.chatCalledThisRun && !options.session.textNudgeGiven) {
            options.session.textNudgeGiven = true;
            options.session.plainTextPending = false;
            messages.push({
              role: "user",
              content: `your last answer was plain text; ${options.session.person} cannot see it — if you meant to tell them something, call chat now, else sleep`,
              timestamp: now(),
            });
          }
          return { messages: separateFrozenHead(asPiMessages(messages)) };
        },
        afterResponse: (message) => {
          const usage = message.usage;
          // Pi separates cached tokens from input; all of them occupy context.
          const input = usage === undefined ? 0 : usage.input + usage.cacheRead + usage.cacheWrite;
          if (input > 0) {
            options.session.lastReportedInput = input;
            options.session.lastReportedOutput = usage?.output ?? 0;
            options.session.toolWorkAtLastReport = options.session.toolWorkAtLastRequest + splitContextMessages([message]).toolWorkTokens;
          }
          options.session.onTelemetry?.();
          const session = options.session;
          if (message.content.some((part) => part.type === "text" && part.text.trim().length > 0)) session.plainTextPending = true;
          if (message.content.some((part) => part.type === "toolCall" && part.name === "chat")) session.chatCalledThisRun = true;
          const worked = (message.stopReason === "stop" || message.stopReason === "toolUse")
            && !message.content.some((part) => part.type === "toolCall" && part.name === "collapse");
          if (worked) session.work.steps += 1;
          // pi never retries an overflow with compaction off, and it fails the
          // run before `onYield`. The provider's own error is the signal, so the
          // collapse is asked for here, where the failure is still seen.
          if (isContextOverflow(message, session.contextWindow > 0 ? session.contextWindow : undefined)) {
            if (session.collapseRequested === null) {
              session.collapseRequested = `the context overflowed${message.errorMessage === undefined ? "" : `: ${message.errorMessage}`}`;
              session.collapseTrigger = "automatic";
            }
          }
        },
        onYield: async (message, api, context) => {
          const session = options.session;
          // A collapse already asked for ends the run; the host rebuilds and resumes.
          if (session.collapseRequested !== null) return undefined;
          // A `length` stop below the output limit pi meant to allow is the one
          // pi says may be context pressure: one collapse is the bounded retry,
          // and the host stops if the rebuilt context does no better. A stop at
          // the limit is ordinary — the model simply wrote that much — and goes
          // on as any answer does.
          if (message.stopReason === "length" && isRecoverableLength(message, session.desiredMaxOutput)) {
            session.collapseRequested = `a response stopped at its length limit with room left in its output (${message.usage.output} of ${session.desiredMaxOutput} tokens)`;
            session.collapseTrigger = "automatic";
            return undefined;
          }
          return { kind: "continue", continue: (await renderTurnStart(await pendingOutput(message, api, context))).text };
        },
        afterTools: async (assistant, results, api, context) => {
          // The baseline is what was committed: the round's last result, when
          // it carries a footer, holds that footer's snapshot. A round whose
          // footer was skipped leaves the baseline where it was.
          // Results are in call order and all committed by now, whichever call
          // finished first; the footer is on the last call's, but any is read.
          for (const id of [...results].reverse()) {
            const stored = (await api.entry(id, context))?.model?.[0];
            const snapshot = stored?.role === "toolResult" ? footerSnapshotOf(stored.details) : undefined;
            if (snapshot !== undefined) { options.session.footerBaseline = snapshot; break; }
          }
          // pi ends a run only when every call of the round asked to terminate,
          // so a round mixing `sleep` or `collapse` with any other tool
          // continues immediately even though the terminating call promised a
          // stop. The every-call rule already covers rounds where everything
          // terminates and correctly keeps going when nothing does; this hook
          // asks for the terminate task only for the mixed case, and the task
          // completing with `{ terminate: true }` ends the run as a round whose
          // calls all asked to.
          const entry = await api.entry(assistant, context);
          const answer = entry?.model?.[0];
          if (answer?.role !== "assistant") return undefined;
          const calls = answer.content.filter((part) => part.type === "toolCall").map((part) => part.name);
          const terminating = (name: string): boolean => name === "sleep" || name === "collapse";
          if (!calls.some(terminating) || calls.every(terminating)) return undefined;
          return { tasks: [hookTask(RoundTerminateTask, {})] };
        },
        afterRun: () => {
          // A settled run ends its nudge accounting: whatever the reason, the
          // next run starts with a clean slate for the one-shot.
          options.session.plainTextPending = false;
          options.session.chatCalledThisRun = false;
          options.session.textNudgeGiven = false;
        },
      }),
    ],
    tools: [
      ...createTools({
        root: options.root,
        brain: options.brain,
        session: options.session,
        ...(options.jobs === undefined ? {} : { jobs: options.jobs }),
        ...(options.skillRoots === undefined ? {} : { skillRoots: options.skillRoots }),
      }),
      // `bash` is pi-durable's own (§7, §12): it runs through the env wired in
      // live-session, an abort kills the command, and its retained tail and
      // spill file are the package's bounds, stated in its description (§1).
      bashTool(options.bashTimeoutSeconds, options.session.scratch),
    ],
  });
}

