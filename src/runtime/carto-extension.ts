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
import { createWriteStream, realpathSync, statSync, type WriteStream } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";

import { CompactionTask, GenerationTask, ToolTask, defineExtension, defineTool, hook, hookTask, section, type ToolRegistration } from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import type { Context } from "@earendil-works/chord/context";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import type { Message } from "@earendil-works/pi-ai";
import type { ModelRef } from "@earendil-works/pi-durable";
import { isContextOverflow, isRecoverableLength } from "@earendil-works/pi-ai/utils/overflow";
import { markServerFailure } from "./backend-recovery.js";

import { bashWaitLimits } from "./config.js";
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
import { estimateTokens } from "../domain/estimate.js";
import type { AtlasMode } from "../domain/projection.js";
import { toToolDeclaration } from "@earendil-works/pi-ai/utils/transcript";
import { forecastCollapse, pinnedFileTexts, pinnedFileTextsCached, type PinnedTextCache } from "./collapse.js";
import { headCosts, headLimitPercent, largestCosts, unremovableTokens } from "./head-limit.js";
import { buildSnapshot, parseSnapshot, renderFooter, withPlainTextNudge, type StateSnapshot } from "../domain/state-footer.js";
import { scratchHolds, type ScratchDecision } from "./paths.js";
import { assertFileScope, lexicalProjectPath, resolvePinnedFile, resolveReadReference, type PathScope } from "./workspace.js";
import { RoundTerminateTask } from "./round-terminate-task.js";
import { createSleepTask, withWokeLine, wokeLine, type RestInput, type RestWatch, type Woke } from "./sleep-task.js";
import { TreeReadTask } from "./tree-read-task.js";
import { createTools, refusingRepeatedParameters, type ToolSession } from "./tools.js";
import type { BrainStore } from "./brain-store.js";
import type { ModelTelemetry } from "./model-telemetry.js";
import { createJobTable, formatExit, hasJob, holdsOutputBack, jobStart, jobWaitRefusal, mayBeCutByHead, missingJobMessage, noteOtherWork, refuseJobWaitOnce, runCommand, summarizeJobs, typeIntoJob, watchJob, type JobTable } from "./jobs.js";
import { runEndText } from "./run-end.js";
import { enabledSkills } from "./skills.js";
import { HandleNumbering, resultStamp, isItemPart, STAMP_DETAILS_KEY, EMPTY_BASE } from "../domain/item-handles.js";
import type { EntryId } from "@earendil-works/pi-durable";

/**
 * The system prompt (§7): who Carto is, what it holds, and the six-step loop it
 * works in. The tools describe themselves; this carries only what they cannot.
 * `sleep` is the generation's snapshot of the sleep setting (§10): off, the
 * line that names it is left out and nothing takes its place. `atlasMode` is
 * the session's (config `atlasMode`): only "index" adds a paragraph, so the
 * prompt of a full-mode session is what it was before the index existed.
 */
export function cartoInstructions(person: string, sleep = true, atlasMode?: AtlasMode): string {
  return [
    `You are Carto, working on one project for ${person}.`,
    `${person} sees only what you send with \`chat\`. Your plain text is private.`,
    `The Brain holds your attention. Atlas holds what you understand and what you plan. Ledger holds where you are now. Your context is short: \`collapse\` rebuilds it from the Brain and your pinned items, and everything else leaves. Write a thing down when you learn it.`,
    `Every item has a handle (A3, L1, F4, R7). Name things by handle. Lines Carto adds, such as stamps and <carto-state>, are not part of the text.`,
    ...(atlasMode === "index"
      ? [
          "The Atlas in your context is an index: it shows each node's title and first line, not its whole text. `read` a node by its handle, such as `read A3`, before you rely on it or rewrite it. Start each node with one line that says what the node holds.",
        ]
      : []),
    "Before you start a step, look at the skills in the state. If one fits, read its page first.",
    `Work in this loop:
1. Look: read the code that is there before you plan. Find what exists, what it already does, and the conventions it follows. Write what you find in Atlas, each node attached to the files it describes.
2. Plan: write the goal in Atlas. Split the work into steps you can build and check one at a time. A step is one part, such as one function or one section, also when every part goes in the same file. Write each step as its own Atlas node. Size each step by what you found. Then call \`collapse\`, so you start building lean.
3. Build: take the next step of the plan and build only that step. Start a new file as a skeleton, then add one step at a time with \`edit\`. A long write comes out with mistakes and has to be done again. Read a file before you edit it.
4. Use it: run what you built the way ${person} would. Keep one small tool of your own in the scratch folder that drives the real product, puts it into a state, and prints what happened. Grow that one tool as the product grows. Tests are good, but they do not replace using it.
5. Record: first take your own throwaway code out of the project, and delete large copies you made in scratch and no longer need. Keep the tests, your one tool, and anything you are not sure is yours. If you changed the code or the check after a check ran, run that check again before you quote its result. Then, in the Ledger, write what is done, how you know (the command you ran and what it printed), what you did not check, and what might break. A cause you have not tested is a guess: call it one. If the project is a git repository, commit what the step changed.
6. Tidy: make Atlas and Ledger match what is true now. When something you said in Chat was wrong, say so in \`chat\`. Then call \`collapse\`: name the next step, what to keep, and what to archive, a wrong Chat record too.`,
    `Repeat steps 3 to 6 for each step of the plan.\nAfter a collapse, read the Ledger and go on from where it says. Do not start again at step 1.\nBefore you say the work is done, read what ${person} asked for again, in the message or the plan file itself, and check each point. Say which points you did not check and which are not met.\nNever skip a step of the loop, and never reason your way around one, even when skipping looks faster or more efficient.`,
    [
      `The loop is for work ${person} asks for. A question is not work: answer it in \`chat\`, and change nothing unless asked.`,
      ...(sleep ? ["When nothing is left to do, `sleep`."] : []),
      "In read-only mode, change no project files except in scratch.",
    ].join("\n"),
  ].join("\n\n");
}

export interface LiveSessionState extends ToolSession, ModelTelemetry {
  /** The person's current model selection, including across recovered requests. */
  activeModel: ModelRef;
  /** The active model as a message names it: what an item rebuilt for the archive is stamped with (§3.1). */
  modelStamp?: () => { api: string; provider: string; model: string };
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
  /** The pause ended a run, or kept a rebuilt session from starting: the end of the pause starts the agent again. */
  cutByPause?: boolean;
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
   * This generation was itself a lean rebuild: built without the agent's pins
   * because the one before got nowhere (§4, "Bounded"). If it also gets
   * nowhere, nothing is left to drop, so the host stops instead. A person's
   * message clears it, as it clears `rebuiltAutomatically`.
   */
  rebuiltLean: boolean;
  /**
   * The last verdict on a collapse request was a lean rebuild: the next
   * automatic collapse drops the agent's pins. Set and cleared by the session's
   * review, taken by the collapse, so no host has to carry it (§4, "Bounded").
   */
  collapseLean?: boolean;
  /**
   * The last answer was a final plain-text answer: non-empty text and no tool
   * call. Text beside a tool call is mid-run narration and never sets it. The
   * continuation of that answer carries the one-shot nudge, kept in the body;
   * plain text stays free for problem-solving mid-run.
   */
  plainTextPending: boolean;
  /** This run called `chat` at least once; the nudge never fires alongside it. */
  chatCalledThisRun: boolean;
  /** The one-shot nudge has already been given this run, so a second leak cannot loop it. */
  textNudgeGiven: boolean;
  /**
   * This generation's snapshot of the sleep setting (§10), fixed when the
   * generation was built and kept in its sidecar. The tool list, the system
   * prompt and the nudge follow it, never the live setting, so the head stays
   * byte-stable until the next collapse.
   */
  sleep: boolean;
  /**
   * The person's current sleep setting: what the next generation will be built
   * with. Only the collapse forecast reads it.
   */
  sleepSetting: boolean;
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
  /** The watches of rests on a job (§10): the bridge from the job table to the store; set by the host once the harness is open. */
  restWatch?: RestWatch | undefined;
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
  /** How long a bash call waits when it names no `wait`, in seconds. */
  bashTimeoutSeconds?: number;
  /** The longest `wait` a bash call may ask for, in seconds. */
  bashMaxWaitSeconds?: number;
  /** Minutes between the footer's reminders that a job is still running (default 5). */
  jobReminderMinutes?: number;
  now?: () => number;
  /** Pinned-file texts by stat, so the after-collapse estimate does not re-read unchanged files every round. */
  pinnedCache?: PinnedTextCache;
  /**
   * Estimated tokens of the system prompt and tool list a generation is sent,
   * with `sleep` on or off. The after-collapse forecast uses it to count the
   * next generation's list when the setting differs from this generation's
   * snapshot. Set by `createCartoExtension`; absent, no correction is made.
   */
  systemTokensFor?: (sleep: boolean) => number;
}

const estimatePart = estimateSerialized;

/** How many pins the "collapse would not help" advice names. */
const COLLAPSE_BLOCKED_LISTED = 3;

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
  const pinned: StateBlockInput["pinned"] = [];
  // Pinned ephemera are in the head like anything else that was pinned (§3.2,
  // §5.1), so the block lists them by handle with who kept them.
  for (const item of brain.ephemera) {
    if (item.pinned === undefined) continue;
    const handle = [...(options.session.headEphemera ?? new Map()), ...(visibleItems ?? new Map())].find(([, candidate]) => candidate.id === item.id)?.[0]
      ?? handleOf(brain.handles, "ephemera", item.id);
    if (handle !== undefined) pinned.push({ handle, author: item.pinned });
  }
  // A Chat record the person pinned is listed too (§3.2). The head never shows
  // a Chat pin, so the state is where the agent learns of it: the full block
  // lists every one, and a footer or delta lists one placed or removed since.
  for (const record of brain.chat) {
    if (record.pinned === undefined) continue;
    const handle = handleOf(brain.handles, "chat", record.id);
    if (handle !== undefined) pinned.push({ handle, author: record.pinned, held: true });
  }
  // A pinned Atlas node is whole in an index head. The agent's pin is listed
  // like its other pins; the person's also holds the node against the agent.
  for (const node of brain.atlas) {
    if (node.pinned === undefined) continue;
    const handle = handleOf(brain.handles, "atlas", node.id);
    if (handle !== undefined) pinned.push({ handle, author: node.pinned, ...(node.pinned === "user" ? { held: true as const } : {}) });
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
    ...(options.jobReminderMinutes === undefined ? {} : { jobReminderMinutes: options.jobReminderMinutes }),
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
  //
  // The part that is not the head (system, tools and a block) is kept on the
  // session too: the `collapse` tool adds it to the head it forecasts, so its
  // head limit and this line are one sum (§4).
  if (options.session.contextWindow > 0) {
    const fileTexts = options.pinnedCache === undefined ? pinnedFileTexts(options.root, brain) : pinnedFileTextsCached(options.root, brain, options.pinnedCache);
    const forecast = forecastCollapse(options.root, brain, options.session.person, {
      fileTexts,
      ...(options.session.atlasMode === undefined ? {} : { atlasMode: options.session.atlasMode }),
    });
    // The next generation is built with the current sleep setting, not this
    // generation's snapshot: when they differ, its prompt and tool list are
    // counted in place of this one's (§10).
    const sleepNow = options.session.sleep !== false;
    const sleepNext = options.session.sleepSetting ?? sleepNow;
    const nextSystem = sleepNext === sleepNow || options.systemTokensFor === undefined ? 0 : options.systemTokensFor(sleepNext) - options.systemTokensFor(sleepNow);
    const besideHead = input.systemTokens - (input.frozenHeadTokens ?? 0) + nextSystem + estimateTokens(renderStateBlock(input));
    options.session.collapseBesideHeadTokens = besideHead;
    input.afterCollapseTokens = besideHead + forecast.projection.total;
    // A collapse that would not help (§5.3): the warning holds, and the head
    // this forecast builds is over the head limit, so a collapse now would
    // trip the warning again at once. The units come from the same forecast
    // and are named the way the `collapse` refusal names them. When what the
    // agent cannot remove is alone over the limit, the tool lets the collapse
    // through, so the order to collapse stays.
    const window = options.session.contextWindow;
    const warningPercent = options.session.collapseWarningPercent;
    const limitPercent = headLimitPercent(warningPercent);
    const fill = contextFillPercent(input);
    if (fill !== undefined && fill >= warningPercent && input.afterCollapseTokens > (window * limitPercent) / 100) {
      const costs = await headCosts(forecast, options.session.person, async (path) => fileHandles.get(path));
      if (unremovableTokens(besideHead, costs) <= (window * limitPercent) / 100) {
        const pins = costs.filter((cost) => cost.pin === true && cost.fixed === undefined);
        input.collapseBlocked = { limitPercent, largest: largestCosts(pins, COLLAPSE_BLOCKED_LISTED).map(({ name, tokens }) => ({ name, tokens })) };
      }
    }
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
 * Lines a `bash` call returns, kept in memory up to the result's bounds and
 * then streamed whole to a spill file from the env (the scratch folder's
 * `spills/`), the way the package's shell spilled (§1). Without an env that
 * can make the file, the output is only cut to its end.
 */
function spillSink(env: ExecutionEnv | undefined, context: Context): { add: (line: string) => void; finish: () => Promise<string | undefined> } {
  const held: string[] = [];
  let bytes = 0;
  let lines = 0;
  let started: Promise<void> | undefined;
  let stream: WriteStream | undefined;
  let path: string | undefined;
  let failed = false;
  const add = (line: string): void => {
    const text = `${line}\n`;
    if (failed) return;
    if (stream !== undefined) { stream.write(text); return; }
    held.push(text);
    bytes += Buffer.byteLength(text);
    lines += 1;
    if (started !== undefined || env === undefined || (bytes <= RESULT_MAX_BYTES && lines <= RESULT_MAX_LINES)) return;
    started = env.createTempFile({ prefix: "bash-", suffix: ".log" }, context).then((created) => {
      if (!created.ok) { failed = true; held.length = 0; return; }
      path = created.value;
      stream = createWriteStream(path, { flags: "a" });
      stream.on("error", () => { failed = true; });
      for (const chunk of held.splice(0)) stream.write(chunk);
    }, () => { failed = true; held.length = 0; });
  };
  const finish = async (): Promise<string | undefined> => {
    if (started === undefined) return undefined;
    await started;
    const open = stream;
    if (open === undefined) return undefined;
    await new Promise<void>((resolve) => open.end(() => resolve()));
    return failed ? undefined : path;
  };
  return { add, finish };
}

/** The shortest wait a `bash` call takes (or the limit, if that is shorter): a command always has a moment to finish. */
const MIN_WAIT_SECONDS = 0.5;

/** A wait as the status line says it: whole seconds when it is whole. */
const formatSeconds = (seconds: number): string => `${Number.isInteger(seconds) ? seconds : Number(seconds.toFixed(2))} s`;

/**
 * A new command that asked for a long wait and held the turn this long gets a
 * note in its result: the next long command should become a job (§7).
 */
export const BASH_HELD_NOTE_SECONDS = 30;

/** Room the status line and the notes keep at the end of a `bash` result. */
const BASH_STATUS_ROOM_BYTES = 2048;
const BASH_STATUS_ROOM_LINES = 20;

/**
 * `bash`: one tool for commands and jobs (§7). Without `job`, `command` runs in
 * the project root; with `job`, it is typed into that job. A process still
 * running at the wait is never killed: it stays in the job table as its `J`.
 * The shell is trusted in both modes and is not a sandbox (§6.1).
 */
export function bashTool(
  configuredTimeout: number | undefined,
  jobs: JobTable,
  scratch?: ScratchDecision,
  /** Per call id, how to make the call's output unread again; the result hook calls it when the result is cut off. */
  undoReads?: Map<string, () => void>,
  /** The longest `wait` a call may ask for (config `bashMaxWaitSeconds`); never below the default wait. */
  configuredMaxWait?: number,
  /** How long a new command with a long wait holds the turn before its result says so; the tests give a short one. */
  heldNoteSeconds: number = BASH_HELD_NOTE_SECONDS,
): ToolRegistration {
  const { defaultSeconds: limit, maxSeconds: maxWait } = bashWaitLimits(configuredTimeout, configuredMaxWait);
  const minWait = Math.min(MIN_WAIT_SECONDS, limit);
  const scratchDir = scratch?.on === true ? scratch.scratchDir : undefined;
  return defineTool({
    name: "bash",
    description: `Runs a shell command in the project root, or works with a running job. Without \`job\`, \`command\` starts a new process and the call returns when it exits, or after ${limit} seconds. A process still running then is not killed: it becomes job J<n> and keeps running, across turns and collapses. With \`job\` (such as "J3"), \`command\` is typed into that job's stdin as one line and the call returns when new output settles; with no \`command\`, the call only returns the job's new output. A call that waits holds your whole turn. So let a long command (a build, a test run, a simulation) become a job, and go on with work that does not need its result: the state names the job when it exits, and you read it then. When nothing else can go on until it ends, give \`wait\` (up to ${maxWait} seconds), or \`until\`: the call then returns when the output contains that text, or, with \`until: "exit"\`, when the process ends. A long wait that only reads a running job is refused once if you did nothing else since it started; the same call again waits. Do not start a command only to pass the time, and do not read a job again and again. Do not pipe a long command through \`tail\`: it shows nothing until the end, \`until\` cannot see a text, and the exit code is \`tail\`'s; long output is cut to its end anyway. Do not pipe a build or a test run through \`head\`: a failure after its last line is lost. Exactly \`^C\` as \`command\` interrupts the job (a \`^C\` right after your last \`^C\` sends SIGTERM, then SIGKILL); exactly \`^D\` closes its stdin. A command's input stays open, so one that reads input when given no file (such as \`rg pattern\` with no path) waits. The result is the output you have not seen, then one status line: \`exited (<code>)\`, or \`still running as J<n>\`, which is not a failure. An exited job leaves at the next collapse (at the one after if its output is unread) unless its J is in \`collapse\` \`keep\`. Long output is cut to its end and the full output is spilled to a file whose path is reported. It can also search, read and change project files: one script can make a change across several files. \`edit\` is safer for an exact change in one file, and only \`read\` shows an image. Not sandboxed in read only mode, where what stops a command that writes is you. When this project has a scratch folder, \`TMPDIR\` is set to it (see \`scratch:\` in the state). Its contents survive restarts; only a wipe or the person's clear removes them, and the file tools may write there even in read-only mode.`,
    parameters: obj({
      command: opt(str({ description: "Shell command to run. With `job`: the line to type into the job (`^C` interrupts; `^D` closes stdin); leave it out to only read the job's new output." })),
      job: opt(str({ description: 'A job\'s handle, such as "J3": type `command` into it, or read its new output.' })),
      wait: opt(num({ description: `Most seconds to wait before returning, from ${minWait} to ${maxWait}; a value outside is moved inside. Default ${limit}; with \`until\`, ${maxWait}.` })),
      until: opt(str({ description: 'Keep waiting until the output contains this exact text on one line (such as "listening on"), or give "exit" to wait until the process ends. The call also returns when the process exits or the wait passes.' })),
    }),
    outputLimits: { retain: "tail" },
    async execute(args, api, context) {
      const job = args.job?.trim();
      const fresh = job === undefined || job === "";
      const command = args.command ?? "";
      if (fresh && command.trim() === "") throw new Error("Give `command` to run a new command, or `job` (such as \"J1\") to read a running job's output.");
      // A model that wants a job makes up the handle it expects to get: nine times in 20 generations of VoidRoids.
      if (!fresh && !["", "^C", "^D"].includes(command.trim()) && !hasJob(jobs, job)) {
        throw new Error(`${missingJobMessage(jobs, job)} Nothing was run. To start a new command, leave \`job\` out: Carto gives the job its handle.`);
      }
      const until = args.until === undefined || args.until.trim() === "" ? undefined : args.until.trim();
      // A floor, so `wait: 0` cannot turn even `echo` into a job. A call that names `until` and no `wait` may wait the longest.
      const asked = args.wait === undefined || !Number.isFinite(args.wait) ? (until === undefined ? limit : maxWait) : Math.max(minWait, args.wait);
      const waitSeconds = Math.min(asked, maxWait);
      const waitMs = waitSeconds * 1000;
      // A long wait that only reads a running job holds the turn for a result
      // that comes anyway: refused once for each job, when the agent did
      // nothing else since it started, before anything is read
      // (§7). Typing into a job is not a wait for it, and a read that has
      // unread output and no `until` returns at once.
      if (!fresh && command === "" && waitSeconds > limit) {
        const waited = summarizeJobs(jobs).find((entry) => entry.handle === job.toUpperCase());
        if (waited?.status === "running" && (until !== undefined || waited.unreadLines === 0)) {
          // A text that the unread output already holds is no wait either: the read returns with it. The look leaves no watch.
          let answered = false;
          if (until !== undefined && until.toLowerCase() !== "exit") watchJob(jobs, waited.handle, until, (end) => { answered = end.kind === "seen"; })();
          if (!answered && refuseJobWaitOnce(jobs, waited.handle)) {
            return { output: [{ type: "text" as const, text: jobWaitRefusal(waited.handle, "Not waiting", "send this call again") }] };
          }
        }
      }
      const sink = spillSink(api.env, context);
      // Each line goes to the spill and, live, to the call's own output (the transcript card).
      const live = typeof api.output === "function" ? (line: string): void => api.output(`${line}\n`) : undefined;
      const onLine = live === undefined ? sink.add : (line: string): void => { sink.add(line); live(line); };
      // A wait longer than the default ends when the person sends a message: it must not hold their words back for minutes.
      const personSpoke = waitSeconds > limit ? jobs.longWaits.signal : undefined;
      const signals = [context.abortSignal, personSpoke].filter((signal): signal is AbortSignal => signal !== undefined);
      const abort = signals.length === 0 ? {} : { abortSignal: signals.length === 1 ? signals[0] as AbortSignal : AbortSignal.any(signals) };
      const more = { waitMs, onLine, ...abort, ...(until === undefined ? {} : { until }) };
      const startedAt = Date.now();
      const result = fresh
        ? await runCommand(jobs, { command, ...more, ...(scratchDir === undefined ? {} : { scratchDir }) })
        : await typeIntoJob(jobs, { handle: job, command, ...more });
      // An interrupted run never receives this result: the output stays unread
      // and the process stays a job, so the next state names it.
      if (context.abortSignal?.aborted === true) result.unread();
      else undoReads?.set(api.callId, result.unread);
      const spilled = await sink.finish();
      if (spilled !== undefined) api.diagnostic({ severity: "info", code: "full_output", message: `Full output: ${spilled}` });
      const refused = "refused" in result ? result.refused : undefined;
      // What `until` came to, said in the status line: a wait that ended without the text must not read as success.
      const quoted = until === undefined ? "" : JSON.stringify(until);
      const untilExit = until !== undefined && until.toLowerCase() === "exit";
      const cutShort = personSpoke?.aborted === true && result.status === "running" && result.until !== "seen";
      // A job read that asked for a long wait and came back at the first output: say so, or the caller believes the time passed.
      const cameBackEarly = !fresh && until === undefined && waitSeconds > limit && result.status === "running" && Date.now() - startedAt < waitMs / 2;
      const untilNote = cutShort ? " The wait ended early: a new message arrived."
        : cameBackEarly ? ` This returned as soon as there was new output, not after ${formatSeconds(waitSeconds)}: to wait longer, give \`until\` a text to wait for, or "exit".`
        : until === undefined || result.until === undefined ? ""
        : result.until === "seen" ? ` The output contains ${quoted}.`
        : result.until === "exited" ? (untilExit ? "" : `; ${quoted} did not appear in the output`)
        : untilExit ? ` It did not exit within the ${formatSeconds(waitSeconds)} wait.`
        : ` ${quoted} did not appear within the ${formatSeconds(waitSeconds)} wait.`;
      // Its output is held back by the command itself: silence says nothing about it, and no text can be waited
      // for. A pipe that is not the command's end may be over: it is named only while the job printed nothing.
      const started = fresh ? { command, printed: result.silent !== "since start" } : jobStart(jobs, job);
      const held = started === undefined ? undefined : holdsOutputBack(started.command);
      const says = held !== undefined && result.status === "running" && result.until !== "seen"
        && (held.ends ? fresh || until !== undefined || result.output.trim() === "" : started?.printed === false);
      const heldBack = !says ? undefined : [
        held.ends
          ? `${started?.printed === true ? "The end of it" : "Its output"} goes through \`${held.by}\`, which prints nothing until its input ends: what goes through it shows only at the end, and \`until\` cannot see a text in it.`
          : `A part of it goes through \`${held.by}\`: that part shows nothing until it ends, and \`until\` cannot see a text in it.`,
        ...(!fresh || held.exit === undefined ? [] : [held.exit === "command" ? `An exit code of 0 will be \`${held.by}\`'s, and says nothing about the command before it.` : `\`$?\` after it is \`${held.by}\`'s exit code, not the command's.`]),
        ...(fresh && held.by === "tail" ? ["Leave `tail` out of a long command: long output is cut to its end here anyway."] : []),
      ].join(" ");
      // The status line shows only the number, and 0 from `tail` reads as success. Another code is seldom
      // `tail`'s: a build before the pipe failed, or `timeout` ended it.
      const exitNote = fresh || result.status !== "exited" || result.exitCode !== 0 || held?.exit === undefined ? ""
        : held.exit === "command" ? ` (the exit code of \`${held.by}\`, not of the command before it)`
        : ` (\`$?\` after the pipe was the exit code of \`${held.by}\`, not of the command before it)`;
      const status = refused !== undefined
        ? refused
        : result.status === "exited"
          ? `exited (${formatExit(result.exitCode, result.exitSignal)})${exitNote}${untilNote}`
          : `still running as ${result.handle} (not an error: it keeps running${result.silent === false || heldBack !== undefined ? "" : `; no output ${result.silent === "since start" ? "yet" : "since your input"}: it may be waiting for input — type into it, or ^D closes its input`}).${untilNote}${heldBack === undefined ? "" : ` ${heldBack}`} Send more with job ${result.handle}; an empty command reads new output; ^C interrupts.${fresh && refused === undefined ? ` Go on with work that does not need its result: the state names ${result.handle} when it exits.` : ""}`;
      // A new command that asked for a long wait and held the turn that long: say what it cost, once it is known.
      const heldSeconds = (Date.now() - startedAt) / 1000;
      const heldNote = fresh && refused === undefined && !cutShort && waitSeconds > limit && heldSeconds >= heldNoteSeconds
        ? [`(this call held your turn for ${Math.round(heldSeconds)} s. Send a long command with no \`wait\` and no \`until\`: after ${formatSeconds(limit)} it becomes a job, you go on with work that does not need its result, and the state names the job when it exits)`]
        : [];
      const bounded = boundOutput(result.output, {
        maxBytes: RESULT_MAX_BYTES - BASH_STATUS_ROOM_BYTES,
        maxLines: RESULT_MAX_LINES - BASH_STATUS_ROOM_LINES,
        retain: "tail",
      });
      // One note for every cut: lines a job's buffer no longer held, and what the result's bounds left out.
      const hidden = result.omittedLines + bounded.droppedLines;
      const cut = result.omittedLines > 0 || bounded.droppedBytes > 0;
      const notes = cut
        ? [`(output cut to its end${hidden > 0 ? `: ${hidden} earlier line${hidden === 1 ? "" : "s"} not shown` : ""}${spilled === undefined ? "" : "; the full output is in the file named below"})`]
        : [];
      // Blank lines count, as they do for `head`.
      const shown = (result.output === "" ? 0 : result.output.split("\n").filter((line) => !line.startsWith("[stderr] ")).length) + result.omittedLines;
      const headLimit = started === undefined ? undefined : mayBeCutByHead(started.command, shown);
      if (headLimit !== undefined) notes.push(`(\`head\` may have cut this at ${headLimit} line${headLimit === 1 ? "" : "s"}: something you do not see here can still be there)`);
      const body = bounded.text.replace(/\n$/, "");
      const text = [...notes, ...(body === "" ? [] : [body]), status, ...heldNote].join("\n");
      // A new command that failed is an error, as the package's shell made it; a job never is.
      const failed = refused !== undefined || (fresh && result.status === "exited" && (result.exitCode !== 0 || result.exitSignal !== null));
      return { output: [{ type: "text" as const, text }], ...(failed ? { isError: true } : {}) };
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

/**
 * Set on a model call's result whose tool asked to end the run
 * (`control.terminate`): the round's `afterTools` reads it to tell a mixed
 * round that must end from one that must go on. Kept in the details, so it is
 * committed with the result and never sent to the model.
 */
const TERMINATE_DETAILS_KEY = "cartoTerminates";

/** Whether a stored result's details say its call asked to end the run. */
function terminationAsked(details: unknown): boolean {
  return details !== null && typeof details === "object" && !Array.isArray(details) && (details as Record<string, unknown>)[TERMINATE_DETAILS_KEY] === true;
}

/**
 * The result `afterTool` returns, with the termination mark added when the
 * call asked to end the run. A nested call, or a result the run was cut off
 * before delivering, gets none.
 */
function askedToTerminate<R extends { control?: { terminate?: boolean } | undefined; details?: unknown; diagnostics?: ReadonlyArray<{ code?: string | undefined }> | undefined }>(
  call: { parent?: unknown },
  result: R,
  context: { abortSignal?: AbortSignal | undefined },
  hooked: R | undefined,
): R | undefined {
  const cutOff = result.diagnostics?.some((d) => d.code === "aborted" || d.code === "abandoned" || d.code === "restart_limit" || d.code === "interrupted") === true
    || context.abortSignal?.aborted === true;
  if (result.control?.terminate !== true || call.parent !== undefined || cutOff) return hooked;
  const base = hooked ?? result;
  const old = base.details;
  const details = old === undefined || old === null
    ? { [TERMINATE_DETAILS_KEY]: true }
    : typeof old === "object" && !Array.isArray(old)
      ? { ...old, [TERMINATE_DETAILS_KEY]: true }
      : { value: old, [TERMINATE_DETAILS_KEY]: true };
  return { ...base, details } as R;
}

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
  // One job table for `bash`, the tools and the state block: an extension
  // given none makes its own, as a host without one still runs commands.
  const withJobs = given.jobs === undefined ? { ...given, jobs: createJobTable({ root: given.root, ...(given.now === undefined ? {} : { now: given.now }) }) } : given;
  const options: CartoExtensionOptions = withJobs.pinnedCache === undefined ? { ...withJobs, pinnedCache: new Map() } : withJobs;
  const jobs = options.jobs ?? createJobTable({ root: options.root });
  // This generation's snapshot of the sleep setting, read once: everything the
  // model is sent in this generation follows it (§10).
  const sleep = options.session.sleep !== false;
  /** `bash` calls whose read is undone if their result is cut off; the result hook takes each out. */
  const undoReads = new Map<string, () => void>();
  // Built with `sleep` so the forecast can count either list; the generation's
  // own list is filtered by its snapshot below.
  const allTools = [
    ...createTools({
      root: options.root,
      brain: options.brain,
      session: options.session,
      jobs,
      ...(options.skillRoots === undefined ? {} : { skillRoots: options.skillRoots }),
    }),
    // `bash` runs every command through the job table (§7): a command still
    // running at its wait stays a job, and an abort never kills it. Its
    // spill file comes from the env wired in live-session (§1). Its `command`
    // may hold any text; its other arguments are checked as every tool's are.
    refusingRepeatedParameters(bashTool(options.bashTimeoutSeconds, jobs, options.session.scratch, undoReads, options.bashMaxWaitSeconds)),
  ];
  const withSleep = (on: boolean) => (on ? allTools : allTools.filter((tool) => tool.name !== "sleep"));
  const tools = withSleep(sleep);
  // The declarations as the model receives them. pi-durable writes them into
  // the leading system message (`toolsAdded`), where pi-ai's estimate counts
  // them; before that message exists, the state stands one in that carries them.
  const declare = (list: typeof allTools) => list.map((tool) => toToolDeclaration(tool as unknown as Parameters<typeof toToolDeclaration>[0]));
  const declarations = declare(tools);
  const systemCost = new Map<boolean, number>();
  options.systemTokensFor = (on) => {
    const known = systemCost.get(on);
    if (known !== undefined) return known;
    const cost = estimateSerialized({ role: "system", content: cartoInstructions(options.session.person, on, options.session.atlasMode), toolsAdded: declare(withSleep(on)) });
    systemCost.set(on, cost);
    return cost;
  };
  // pi rebuilds the provider body from whatever `beforeRequest` returns; the
  // block message is a plain user message by construction, so the cast only
  // widens what the compiler can prove, never what is sent.
  const asPiMessages = (messages: readonly unknown[]): readonly Message[] => messages as readonly Message[];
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
    // otherwise a fresh start would report an empty window. The stand-in
    // carries the tool declarations too, as pi-durable's own system message
    // will: without them the fill and the after-collapse forecast run several
    // thousand tokens low, and the head limit with them.
    const head = await readFile(options.markdownPath, "utf8").catch(() => "");
    const messages = committed.some((message) => message.role === "system")
      ? committed
      : [{ role: "system", content: cartoInstructions(session.person, sleep, session.atlasMode), sections: { "carto-context": head }, toolsAdded: declarations }, ...committed];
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
  // The turn a rest wakes to. A rest on a job opens it with why the rest ended
  // (§10); a plain rest gets the turn start as it is. The line is added after
  // the render, so a state that could not be read still says why.
  const renderWake = async (woke?: Woke, input?: RestInput): Promise<RenderedBlock> => {
    const block = await renderTurnStart();
    if (woke === undefined || input === undefined) return block;
    const text = withWokeLine(block.text, wokeLine(woke, input));
    if (options.session.lastStateBlock === block.text) options.session.lastStateBlock = text;
    return { ...block, text };
  };
  options.session.renderBlock = renderBlock;
  options.session.renderTurnStart = renderTurnStart;
  return defineExtension({
    name: "carto",
    // A rest is durable, so its task is part of what this extension installs;
    // `sleep` creates one and the harness runs it (§10).
    // `TreeReadTask` is no longer started (there is no `tree` tool), but a stored session may hold an unfinished instance, and
    // pi-durable blocks a task whose definition is missing: it stays installed.
    tasks: [createSleepTask(renderWake, () => options.session.restWatch), TreeReadTask, RoundTerminateTask],
    sections: [
      /**
       * The instructions, first: §5.1 puts the system prompt ahead of the tools
       * and the Brain. pi appends an agent's own `instructions` after every
       * extension section, which would put them last, so they are a section of
       * this extension and sit before the projection.
       */
      section("carto-instructions", () => cartoInstructions(options.session.person, sleep, options.session.atlasMode), { tag: false }),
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
        // Before the call and not after it: the job a command becomes is then not yet there to be marked.
        beforeTool: (call) => {
          noteOtherWork(jobs, call.name, call.arguments);
          return undefined;
        },
        /**
         * The round's footer: on the result of the LAST call in call order, so
         * one per round. Calls run in parallel, so siblings may still be
         * running when the last call settles: what they change shows in the
         * next footer. A nested call or a call a task made is no
         * model tool call and gets none; neither do an abort or the restart
         * limit, where the hook must stay quick.
         */
        afterTool: async (call, result, api, context) => askedToTerminate(call, result, context, await (async () => {
          // A result the run was interrupted before delivering: one the harness
          // replaced, or one returned while the call was being aborted.
          const cutOff = result.diagnostics?.some((d) => d.code === "aborted" || d.code === "abandoned" || d.code === "restart_limit" || d.code === "interrupted") === true
            || context.abortSignal?.aborted === true;
          // A `bash` result the agent will not see leaves its output unread (§5.3).
          const undo = undoReads.get(call.id);
          undoReads.delete(call.id);
          if (cutOff) undo?.();
          if (call.parent !== undefined) return undefined;
          // A cut-off result still gets its stamp (the handle was reserved for it
          // and the footer names it), but no footer: that hook must stay quick,
          // and a failure to stamp there must never get in the way of the abort.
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
          // `bash` says itself when it cut its output (no tool here returns
          // `output()` text for pi-durable's own notice); only the cut made
          // here for the footer is reported.
          const extra = bounded.diagnostic === undefined ? [] : [bounded.diagnostic];
          const added: Record<string, unknown> = { ...(footer === undefined ? {} : { [FOOTER_DETAILS_KEY]: footer.snapshot }), ...(stamp === undefined ? {} : { [STAMP_DETAILS_KEY]: stamp }) };
          const old = result.details;
          const details = old === undefined || old === null
            ? added
            : typeof old === "object" && !Array.isArray(old)
              ? { ...old, ...added }
              : { value: old, ...added };
          return { ...result, output: output as NonNullable<typeof result.output>, ...(extra.length === 0 ? {} : { diagnostics: [...(result.diagnostics ?? []), ...extra] }), details: details as unknown as NonNullable<typeof result.details> };
        })()),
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
          return { messages: separateFrozenHead(asPiMessages(visible)) };
        },
        afterResponse: (message) => {
          // Before pi classifies it: a llama-swap server failure pi would not
          // retry by its text alone is made one it retries (§11.1).
          markServerFailure(message);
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
          // Only a final plain-text answer (text, no tool call) is one the nudge is for.
          session.plainTextPending = message.content.some((part) => part.type === "text" && part.text.trim().length > 0)
            && !message.content.some((part) => part.type === "toolCall");
          if (message.content.some((part) => part.type === "toolCall" && part.name === "chat")) session.chatCalledThisRun = true;
          // Plain text the person cannot see, for the rest until they write
          // (§10): the longest part since the person's last message, not a
          // sum, so lines of narration never add up. A `chat` call does not clear it: a call
          // that worked is a reply in Chat, which the rest checks, and one that
          // failed sent nothing. This runs before the round's tools, so a
          // `sleep` in the same message sees its own message's text.
          for (const part of message.content) {
            if (part.type === "text") session.unsentText = Math.max(session.unsentText ?? 0, part.text.trim().length);
          }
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
          const turn = (await renderTurnStart(await pendingOutput(message, api, context))).text;
          // The one-shot plain-text nudge (§2.3 enforcement): a final answer
          // that went to text instead of `chat` gets exactly one reminder, in
          // the continuation's own message. It is kept there like the state
          // text, so later requests extend this one byte for byte; one-shot
          // per run, so it cannot loop.
          if (session.plainTextPending && !session.chatCalledThisRun && !session.textNudgeGiven) {
            session.textNudgeGiven = true;
            session.plainTextPending = false;
            return { kind: "continue", continue: withPlainTextNudge(turn, session.person, sleep) };
          }
          return { kind: "continue", continue: turn };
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
          //
          // A call counts only when it really asked to terminate: the same
          // `control.terminate` pi reads for the every-call rule, recorded on
          // its result by `afterTool`. A `sleep` that failed (bad arguments, or
          // a generation without the tool) or a refused `collapse` asked for
          // nothing, so it cannot end the run beside another call.
          const entry = await api.entry(assistant, context);
          const answer = entry?.model?.[0];
          if (answer?.role !== "assistant") return undefined;
          const calls = answer.content.filter((part) => part.type === "toolCall").length;
          let asked = 0;
          for (const id of results) {
            const stored = (await api.entry(id, context))?.model?.[0];
            if (stored?.role === "toolResult" && terminationAsked(stored.details)) asked += 1;
          }
          if (asked === 0 || asked >= calls) return undefined;
          return { tasks: [hookTask(RoundTerminateTask, {})] };
        },
        // A run that failed says why in the transcript, and does not keep what the
        // person sent meanwhile waiting: pi leaves it queued until the next input.
        // pi's own `afterFailedRun: "continue"` would start that run on a context
        // that overflowed too, before the collapse that must come first. A run the
        // person stopped is handled where they stop it.
        onRunEnd: (end) => {
          const session = options.session;
          if (end.kind !== "unanswered" || end.reason === "aborted" || end.reason === "nothing_to_answer" || session.collapseRequested !== null) return;
          session.runFailures ??= [];
          session.runFailures.push({ after: Number(end.last ?? 0), text: runEndText({ status: end.kind, reason: end.reason, detail: end.detail }) });
          session.onRunFailed?.();
        },
        afterRun: () => {
          // A settled run ends its nudge accounting: whatever the reason, the
          // next run starts with a clean slate for the one-shot.
          options.session.plainTextPending = false;
          options.session.chatCalledThisRun = false;
          options.session.textNudgeGiven = false;
          // The unsent-text count and its one refusal (§10) are NOT reset here:
          // they belong to the person's message, not to the run. An answer
          // written beside a timed `sleep` ends its run, and the bare `sleep`
          // that loses it comes in the run the wake starts.
        },
      }),
    ],
    tools,
  });
}

