// -> ADR-0007 -- §1: what the extension adds to pi, and why nothing is added to a request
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

// -> SPEC.md -- §7: the prompt carries only what no tool description can say
/** The system prompt. `sleep`: this generation's snapshot; only `atlasMode` "index" adds a paragraph. */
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
  /** The person's current choice of model; a request that is recovered goes to it too. */
  activeModel: ModelRef;
  /** The active model as a message names it; an item rebuilt for the archive is stamped with it. */
  modelStamp?: () => { api: string; provider: string; model: string };
  /** What the agent calls the person: the configured name, or the account that launched Carto. */
  person: string;
  /** In tokens; 0 while it is unknown. It changes when the server advertises its capacity or the model changes. */
  contextWindow: number;
  /** The estimated fill, in percent of the window, from which the state asks for a collapse. */
  collapseWarningPercent: number;
  // -> SPEC.md -- §9: a pause stops the run without an interrupt, and the agent is not told
  paused: boolean;
  /** The pause ended a run, or kept a rebuilt session from starting: the end of the pause starts the agent again. */
  cutByPause?: boolean;
  lastReportedInput: number | undefined;
  lastReportedOutput?: number | undefined;
  // -> ADR-0007 -- §9: a `length` stop below it may come from a full context
  /** pi's `maxTokens` for the model, before any clamp to the context; 0 when it is not known. */
  desiredMaxOutput: number;
  work: GenerationWork;
  // -> ADR-0007 -- §10: with no work done, collapsing again would only repeat itself
  /** An automatic collapse built this generation, and the person has not written or started the agent since. */
  rebuiltAutomatically: boolean;
  // -> SPEC.md -- §4: if this one gets nowhere too, nothing is left to drop, so the host stops
  /** This generation was built without the agent's pins; cleared when `rebuiltAutomatically` is. */
  rebuiltLean: boolean;
  // -> ADR-0007 -- §10: set by the session's review and taken by the collapse, so no host carries it
  /** The next automatic collapse drops the agent's pins. */
  collapseLean?: boolean;
  // -> ADR-0007 -- §9: text beside a tool call is said in the middle of a run, and never sets it
  /** The last answer had text that is not blank, and no tool call. */
  plainTextPending: boolean;
  /** This run called `chat`, whether or not the call worked; the nudge is then not given. */
  chatCalledThisRun: boolean;
  /** The nudge was given in this run, and is given once at most. */
  textNudgeGiven: boolean;
  // -> SPEC.md -- §10: what the model is sent follows this snapshot, never the live setting
  sleep: boolean;
  /** The person's current setting, with which the next generation is built. */
  sleepSetting: boolean;
  /** Estimated tool-work tokens in the context at the provider's last count. */
  toolWorkAtLastReport: number;
  /** Estimated tool-work tokens in the last request sent. */
  toolWorkAtLastRequest: number;
  /** The newest full block or delta made for a turn, never a footer; in memory only, for the logs and dumps. */
  lastStateBlock?: string | undefined;
  scratch?: ScratchDecision;
  /** What the next footer compares with: the newest footer, kept block or delta. Undefined while there is none. */
  footerBaseline?: StateSnapshot | undefined;
  // -> ADR-0007 -- §5: a failed rendering must not stop a run from starting
  /** A full block for a run start; also sets `footerBaseline`. Never throws. The caller stores the snapshot too. */
  renderBlock?: () => Promise<RenderedBlock>;
  /** A delta against `footerBaseline`, or a full block when there is none; also sets the baseline. Never throws. */
  renderTurnStart?: (pending?: ReadonlyArray<PendingOutput>) => Promise<RenderedBlock>;
  /** The committed context, for the size estimates; set by the host. */
  readContextMessages?: () => Promise<readonly import("../domain/state-block.js").MessageLike[]>;
  /** Lets the job table wake a stored rest; set by the host once the harness is open. */
  restWatch?: RestWatch | undefined;
}

// -> ADR-0007 -- §6: named before the log holds it, so the delta that continues the run can name it
/** A part of the model's newest answer, with the handle the log will give it. */
export type PendingOutput = import("../domain/records.js").PinnedEphemeral;

export interface RenderedBlock {
  text: string;
  /** Absent only when the state could not be read. */
  snapshot?: StateSnapshot;
}

// -> ADR-0007 -- §10: the bound on automatic collapse is judged on it
/** What one generation has done, counted by the hooks. */
export interface GenerationWork {
  requests: number;
  /** The fill in percent at the last state made before the first request; undefined while the window is unknown. */
  startFill: number | undefined;
  /** Answers that ended in a stop or in tool calls, except each one that calls `collapse`. */
  steps: number;
}

export const newGenerationWork = (): GenerationWork => ({ requests: 0, startFill: undefined, steps: 0 });

// -> ADR-0007 -- §10: what counts as progress
export function generationProgressed(work: GenerationWork, warningPercent: number = COLLAPSE_WARNING_PERCENT): boolean {
  if (work.steps === 0) return false;
  return !(work.startFill !== undefined && work.startFill >= warningPercent);
}

export interface CartoExtensionOptions {
  root: string;
  brain: BrainStore;
  session: LiveSessionState;
  /** The host's jobs, which outlive a collapse. Absent: the extension makes a table of its own. */
  jobs?: JobTable;
  /** Absolute path of this generation's head. */
  markdownPath: string;
  /** Where skills are looked for. Absent: the person's folder and Carto's own. */
  skillRoots?: readonly string[];
  /** How long a `bash` call waits when it names no `wait`, in seconds. */
  bashTimeoutSeconds?: number;
  /** The longest `wait` of a `bash` call, in seconds. */
  bashMaxWaitSeconds?: number;
  /** Minutes between the reminders that a job is still running. Absent: `JOB_REMINDER_MINUTES`. */
  jobReminderMinutes?: number;
  now?: () => number;
  // -> ADR-0007 -- §4: the forecast must not read unchanged files again every round
  pinnedCache?: PinnedTextCache;
  // -> ADR-0007 -- §3: the forecast counts the list of the next generation
  /** Estimated tokens of the prompt and the tool list, with `sleep` on or off; set by `createCartoExtension`. */
  systemTokensFor?: (sleep: boolean) => number;
}

const estimatePart = estimateSerialized;

/** How many pins the line under `[COLLAPSE WOULD NOT HELP]` names. */
const COLLAPSE_BLOCKED_LISTED = 3;

/** Null for a path that cannot be reached or is out of scope: that is stale, and no crash. */
function lexicalProjectPathSafe(root: string, path: string): string | null {
  try {
    assertFileScope(root, path, "strict");
    return lexicalProjectPath(root, path);
  } catch {
    return null;
  }
}

/** In milliseconds; null when the file is gone or cannot be reached. */
function statMtimeSafe(path: string): number | null {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return null;
  }
}

// -> ADR-0007 -- §4: asked of the disk each time, not of a stored mark
/** The Atlas notes with an attached file that is missing, out of reach, or newer than the note. */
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

// -> ADR-0007 -- §4: the one place where the three kinds of drift are gathered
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

/** The path from the project root, or the path as given for a file outside it. */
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

// -> SPEC.md -- §5.5: a pinned read goes stale when its file changes
/** Ids of the pinned `read` results whose file changed after the read, is gone or cannot be reached. */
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
    names.push({ id: item.id, modified: mtime !== null });
  }
  return names.sort((left, right) => left.id.localeCompare(right.id));
}

/** The handles of `liveStaleMarks`. */
export function staleHandles(brain: CartoBrain, root: string): string[] {
  return liveStaleMarks(brain, root).map((mark) => mark.label);
}

/** Handles by the pin's own path. A file with no handle, or outside the project, is left out. */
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

/** The live items as the state lists them; a call also names the handle of its result. */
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

// -> ADR-0007 -- §4: it scans no tree and fires no callback
/** What the state reports. It also sets `collapseBesideHeadTokens` on the session. */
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
  for (const item of brain.ephemera) {
    if (item.pinned === undefined) continue;
    const handle = [...(options.session.headEphemera ?? new Map()), ...(visibleItems ?? new Map())].find(([, candidate]) => candidate.id === item.id)?.[0]
      ?? handleOf(brain.handles, "ephemera", item.id);
    if (handle !== undefined) pinned.push({ handle, author: item.pinned });
  }
  // -> SPEC.md -- §3.2: the head never shows a Chat pin, so the state is where the agent learns of it
  for (const record of brain.chat) {
    if (record.pinned === undefined) continue;
    const handle = handleOf(brain.handles, "chat", record.id);
    if (handle !== undefined) pinned.push({ handle, author: record.pinned, held: true });
  }
  // -> SPEC.md -- §3.2: only the person's pin holds the node against the agent
  for (const node of brain.atlas) {
    if (node.pinned === undefined) continue;
    const handle = handleOf(brain.handles, "atlas", node.id);
    if (handle !== undefined) pinned.push({ handle, author: node.pinned, ...(node.pinned === "user" ? { held: true as const } : {}) });
  }
  // -> ADR-0007 -- §4: listed by handle or path, compared by path
  if (brain.files.length > 0) {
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
  // -> ADR-0007 -- §4: a result is named only when its call and result each occur once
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
    stale: stale.items,
    resolveHandle: (kind, id) => handleOf(brain.handles, kind, id),
    mode,
    pathScope: options.session.pathScope ?? "strict",
    ...(scratch === undefined ? {} : { scratch }),
  };
  // -> ADR-0007 -- §4: the size of the block comes from a first rendering, without the `after collapse:` line
  if (options.session.contextWindow > 0) {
    const fileTexts = options.pinnedCache === undefined ? pinnedFileTexts(options.root, brain) : pinnedFileTextsCached(options.root, brain, options.pinnedCache);
    const forecast = forecastCollapse(options.root, brain, options.session.person, {
      fileTexts,
      ...(options.session.atlasMode === undefined ? {} : { atlasMode: options.session.atlasMode }),
    });
    // -> ADR-0007 -- §3: the next generation is built with the setting of now
    const sleepNow = options.session.sleep !== false;
    const sleepNext = options.session.sleepSetting ?? sleepNow;
    const nextSystem = sleepNext === sleepNow || options.systemTokensFor === undefined ? 0 : options.systemTokensFor(sleepNext) - options.systemTokensFor(sleepNow);
    const besideHead = input.systemTokens - (input.frozenHeadTokens ?? 0) + nextSystem + estimateTokens(renderStateBlock(input));
    options.session.collapseBesideHeadTokens = besideHead;
    input.afterCollapseTokens = besideHead + forecast.projection.total;
    // -> ADR-0004 -- §2: an order to collapse would loop here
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

/** The full block as text; only the tests call this. */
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

// -> ADR-0007 -- §11: held in memory up to a result's bounds, then all of it goes to a file
/** `finish` gives the path of the spill file; undefined when none was needed or it could not be made. */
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

// -> SPEC.md -- §7: so that `wait: 0` gives a command a moment to finish
/** The shortest wait of a `bash` call, or the default wait when that is shorter. */
const MIN_WAIT_SECONDS = 0.5;

/** Whole seconds when it is whole, else two decimals at most. */
const formatSeconds = (seconds: number): string => `${Number.isInteger(seconds) ? seconds : Number(seconds.toFixed(2))} s`;

// -> SPEC.md -- §7: the next long command should become a job
/** How long a new command with a long wait holds the turn before its result says so. */
export const BASH_HELD_NOTE_SECONDS = 30;

/** What the status line and the notes keep free at the end of a `bash` result. */
const BASH_STATUS_ROOM_BYTES = 2048;
const BASH_STATUS_ROOM_LINES = 20;

// -> SPEC.md -- §7: one tool for commands and jobs; a process still running at the wait is never killed
// -> SPEC.md -- §6.1: the shell is trusted in both modes, and is no sandbox
export function bashTool(
  configuredTimeout: number | undefined,
  jobs: JobTable,
  scratch?: ScratchDecision,
  /** By call id, how to make the output of the call unread again; the `afterTool` hook uses it for a cut-off result. */
  undoReads?: Map<string, () => void>,
  /** In seconds (config `bashMaxWaitSeconds`); never below the default wait. */
  configuredMaxWait?: number,
  /** `BASH_HELD_NOTE_SECONDS`; the tests give a shorter one. */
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
      // -> ADR-0007 -- §11: a model that wants a job makes up the handle it expects to get
      if (!fresh && !["", "^C", "^D"].includes(command.trim()) && !hasJob(jobs, job)) {
        throw new Error(`${missingJobMessage(jobs, job)} Nothing was run. To start a new command, leave \`job\` out: Carto gives the job its handle.`);
      }
      const until = args.until === undefined || args.until.trim() === "" ? undefined : args.until.trim();
      // -> SPEC.md -- §7: `wait: 0` must not make a job of an `echo`; `until` with no `wait` waits the longest
      const asked = args.wait === undefined || !Number.isFinite(args.wait) ? (until === undefined ? limit : maxWait) : Math.max(minWait, args.wait);
      const waitSeconds = Math.min(asked, maxWait);
      const waitMs = waitSeconds * 1000;
      // -> ADR-0007 -- §11: refused before anything is read, and only when the read would really wait
      if (!fresh && command === "" && waitSeconds > limit) {
        const waited = summarizeJobs(jobs).find((entry) => entry.handle === job.toUpperCase());
        if (waited?.status === "running" && (until !== undefined || waited.unreadLines === 0)) {
          // -> watchJob -- tells at once when the unread output holds the text; the cancel leaves no watch
          let answered = false;
          if (until !== undefined && until.toLowerCase() !== "exit") watchJob(jobs, waited.handle, until, (end) => { answered = end.kind === "seen"; })();
          if (!answered && refuseJobWaitOnce(jobs, waited.handle)) {
            return { output: [{ type: "text" as const, text: jobWaitRefusal(waited.handle, "Not waiting", "send this call again") }] };
          }
        }
      }
      const sink = spillSink(api.env, context);
      const live = typeof api.output === "function" ? (line: string): void => api.output(`${line}\n`) : undefined;
      const onLine = live === undefined ? sink.add : (line: string): void => { sink.add(line); live(line); };
      // -> ADR-0002 -- §8: a message of the person ends a long wait
      const personSpoke = waitSeconds > limit ? jobs.longWaits.signal : undefined;
      const signals = [context.abortSignal, personSpoke].filter((signal): signal is AbortSignal => signal !== undefined);
      const abort = signals.length === 0 ? {} : { abortSignal: signals.length === 1 ? signals[0] as AbortSignal : AbortSignal.any(signals) };
      const more = { waitMs, onLine, ...abort, ...(until === undefined ? {} : { until }) };
      const startedAt = Date.now();
      const result = fresh
        ? await runCommand(jobs, { command, ...more, ...(scratchDir === undefined ? {} : { scratchDir }) })
        : await typeIntoJob(jobs, { handle: job, command, ...more });
      // -> ADR-0007 -- §11: an interrupted call leaves the job running and its output unread
      if (context.abortSignal?.aborted === true) result.unread();
      else undoReads?.set(api.callId, result.unread);
      const spilled = await sink.finish();
      if (spilled !== undefined) api.diagnostic({ severity: "info", code: "full_output", message: `Full output: ${spilled}` });
      const refused = "refused" in result ? result.refused : undefined;
      // -> ADR-0007 -- §11: a wait that ended without the text must not read as success
      const quoted = until === undefined ? "" : JSON.stringify(until);
      const untilExit = until !== undefined && until.toLowerCase() === "exit";
      const cutShort = personSpoke?.aborted === true && result.status === "running" && result.until !== "seen";
      // -> ADR-0007 -- §11: else the caller believes that the time has passed
      const cameBackEarly = !fresh && until === undefined && waitSeconds > limit && result.status === "running" && Date.now() - startedAt < waitMs / 2;
      const untilNote = cutShort ? " The wait ended early: a new message arrived."
        : cameBackEarly ? ` This returned as soon as there was new output, not after ${formatSeconds(waitSeconds)}: to wait longer, give \`until\` a text to wait for, or "exit".`
        : until === undefined || result.until === undefined ? ""
        : result.until === "seen" ? ` The output contains ${quoted}.`
        : result.until === "exited" ? (untilExit ? "" : `; ${quoted} did not appear in the output`)
        : untilExit ? ` It did not exit within the ${formatSeconds(waitSeconds)} wait.`
        : ` ${quoted} did not appear within the ${formatSeconds(waitSeconds)} wait.`;
      // -> ADR-0002 -- §10: a pipe in the middle may be over, so it is named only while the job printed nothing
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
      // -> ADR-0007 -- §11: 0 from `tail` reads as success; another code is seldom `tail`'s
      const exitNote = fresh || result.status !== "exited" || result.exitCode !== 0 || held?.exit === undefined ? ""
        : held.exit === "command" ? ` (the exit code of \`${held.by}\`, not of the command before it)`
        : ` (\`$?\` after the pipe was the exit code of \`${held.by}\`, not of the command before it)`;
      const status = refused !== undefined
        ? refused
        : result.status === "exited"
          ? `exited (${formatExit(result.exitCode, result.exitSignal)})${exitNote}${untilNote}`
          : `still running as ${result.handle} (not an error: it keeps running${result.silent === false || heldBack !== undefined ? "" : `; no output ${result.silent === "since start" ? "yet" : "since your input"}: it may be waiting for input — type into it, or ^D closes its input`}).${untilNote}${heldBack === undefined ? "" : ` ${heldBack}`} Send more with job ${result.handle}; an empty command reads new output; ^C interrupts.${fresh && refused === undefined ? ` Go on with work that does not need its result: the state names ${result.handle} when it exits.` : ""}`;
      const heldSeconds = (Date.now() - startedAt) / 1000;
      const heldNote = fresh && refused === undefined && !cutShort && waitSeconds > limit && heldSeconds >= heldNoteSeconds
        ? [`(this call held your turn for ${Math.round(heldSeconds)} s. Send a long command with no \`wait\` and no \`until\`: after ${formatSeconds(limit)} it becomes a job, you go on with work that does not need its result, and the state names the job when it exits)`]
        : [];
      const bounded = boundOutput(result.output, {
        maxBytes: RESULT_MAX_BYTES - BASH_STATUS_ROOM_BYTES,
        maxLines: RESULT_MAX_LINES - BASH_STATUS_ROOM_LINES,
        retain: "tail",
      });
      // -> ADR-0007 -- §11: one note for lines the job dropped and lines the bounds cut
      const hidden = result.omittedLines + bounded.droppedLines;
      const cut = result.omittedLines > 0 || bounded.droppedBytes > 0;
      const notes = cut
        ? [`(output cut to its end${hidden > 0 ? `: ${hidden} earlier line${hidden === 1 ? "" : "s"} not shown` : ""}${spilled === undefined ? "" : "; the full output is in the file named below"})`]
        : [];
      // -> ADR-0007 -- §11: blank lines count, as they do for `head`
      const shown = (result.output === "" ? 0 : result.output.split("\n").filter((line) => !line.startsWith("[stderr] ")).length) + result.omittedLines;
      const headLimit = started === undefined ? undefined : mayBeCutByHead(started.command, shown);
      if (headLimit !== undefined) notes.push(`(\`head\` may have cut this at ${headLimit} line${headLimit === 1 ? "" : "s"}: something you do not see here can still be there)`);
      const body = bounded.text.replace(/\n$/, "");
      const text = [...notes, ...(body === "" ? [] : [body]), status, ...heldNote].join("\n");
      // -> ADR-0007 -- §11: a new command that failed is an error, and so is a refused line; a job that failed is not
      const failed = refused !== undefined || (fresh && result.status === "exited" && (result.exitCode !== 0 || result.exitSignal !== null));
      return { output: [{ type: "text" as const, text }], ...(failed ? { isError: true } : {}) };
    },
  });
}

// -> ADR-0007 -- §2: the instructions and tools stay alone in front, so a server can checkpoint them
/** The messages with the head moved out of the system message, in front of the body. Throws when there is none. */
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
    // -> ADR-0007 -- §2: here the head keeps its place, also when a user turn comes much later
    result.splice(index, 0, { role: "user", content: prefix, timestamp: 0 });
  }
  return result;
}

// -> ADR-0007 -- §7: pi-durable's defaults, because a hook cannot read a tool's own limits
const RESULT_MAX_BYTES = 50 * 1024;
const RESULT_MAX_LINES = 2000;
const FOOTER_DETAILS_KEY = "cartoFooter";

// -> ADR-0007 -- §8: in the details, so it is committed with the result and never sent
const TERMINATE_DETAILS_KEY = "cartoTerminates";

function terminationAsked(details: unknown): boolean {
  return details !== null && typeof details === "object" && !Array.isArray(details) && (details as Record<string, unknown>)[TERMINATE_DETAILS_KEY] === true;
}

// -> ADR-0007 -- §8: a nested call or a result that was cut off gets no mark
/** `hooked`, or else `result`, with the mark when the call asked to end the run; else `hooked` as it is. */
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

// -> ADR-0007 -- §7: pi-durable cuts after the hook, and would cut the footer off
/** Adds the stamp in front and the footer at the end; the body is cut first when they do not fit. */
export function withFooterText(
  content: ResultContent,
  footer: string | undefined,
  retain: "head" | "tail" = "head",
  stamp?: string,
): { content: ResultContent; diagnostic?: { severity: "warn"; code: "truncated"; message: string } } {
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
  // -> ADR-0007 -- §7: the same part that pi-durable keeps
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

/** The snapshot in a result's details; undefined when it carries no footer. */
export function footerSnapshotOf(details: unknown): StateSnapshot | undefined {
  if (details === null || typeof details !== "object" || Array.isArray(details)) return undefined;
  return parseSnapshot((details as Record<string, unknown>)[FOOTER_DETAILS_KEY]);
}

// -> ADR-0007 -- §6: a result that has not landed is listed too, under its reserved handle
/** By handle; undefined when the session cannot list its items. */
async function liveItemsOf(options: CartoExtensionOptions): Promise<Map<string, import("../domain/records.js").PinnedEphemeral> | undefined> {
  if (options.session.loadPromptItems === undefined) return undefined;
  const live = new Map<string, import("../domain/records.js").PinnedEphemeral>();
  for (const item of await options.session.loadPromptItems()) {
    // -> ADR-0007 -- §6: a Chat record is named by its `C`
    if (item.item === undefined || item.handle === undefined || (item.kind === "person" && item.numbered !== true)) continue;
    live.set(item.handle, item.item);
  }
  return live;
}

export function createCartoExtension(given: CartoExtensionOptions) {
  // -> ADR-0007 -- §1: a host without a job table still runs commands
  const withJobs = given.jobs === undefined ? { ...given, jobs: createJobTable({ root: given.root, ...(given.now === undefined ? {} : { now: given.now }) }) } : given;
  const options: CartoExtensionOptions = withJobs.pinnedCache === undefined ? { ...withJobs, pinnedCache: new Map() } : withJobs;
  const jobs = options.jobs ?? createJobTable({ root: options.root });
  // -> ADR-0007 -- §3: read once, for the whole generation
  const sleep = options.session.sleep !== false;
  /** By call id, for the results still on their way; the `afterTool` hook takes each out. */
  const undoReads = new Map<string, () => void>();
  // -> ADR-0007 -- §3: all of them, so the forecast can count either list
  const allTools = [
    ...createTools({
      root: options.root,
      brain: options.brain,
      session: options.session,
      jobs,
      ...(options.skillRoots === undefined ? {} : { skillRoots: options.skillRoots }),
    }),
    // -> SPEC.md -- §7: `command` may hold any markup, and the other arguments are checked
    refusingRepeatedParameters(bashTool(options.bashTimeoutSeconds, jobs, options.session.scratch, undoReads, options.bashMaxWaitSeconds)),
  ];
  const withSleep = (on: boolean) => (on ? allTools : allTools.filter((tool) => tool.name !== "sleep"));
  const tools = withSleep(sleep);
  // -> ADR-0007 -- §4: counted as the model receives them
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
  // -> ADR-0007 -- §2: widens what the compiler can prove, never what is sent
  const asPiMessages = (messages: readonly unknown[]): readonly Message[] => messages as readonly Message[];
  // -> ADR-0007 -- §6: reads take turns, and what was read stays true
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
  // -> ADR-0007 -- §6: the next numbers, in the order of the parts
  /** Empty when the log already holds this answer. */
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
  // -> ADR-0007 -- §5: read from the committed context, because no request exists yet
  const gatherForAdmission = async (pending: ReadonlyArray<PendingOutput> = []): Promise<StateBlockInput> => {
    const session = options.session;
    await session.refreshHeadEphemera?.();
    const read = session.readContextMessages;
    const committed = stripLegacyMarkers(read === undefined ? [] : await read());
    // -> ADR-0007 -- §5: without the stand-in a fresh start reports an empty window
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
  // -> ADR-0007 -- §5: a failed rendering must not stop a run from starting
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
  // -> ADR-0007 -- §5: the reason is added after the rendering, so a failed one still says why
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
    // -> ADR-0007 -- §1: pi-durable blocks a stored task whose definition is missing, so `TreeReadTask` stays
    tasks: [createSleepTask(renderWake, () => options.session.restWatch), TreeReadTask, RoundTerminateTask],
    sections: [
      // -> ADR-0007 -- §2: a section, because pi puts an agent's own `instructions` last
      section("carto-instructions", () => cartoInstructions(options.session.person, sleep, options.session.atlasMode), { tag: false }),
      // -> ADR-0007 -- §2: no fallback on purpose: when the read throws, pi keeps the text it had
      section(
        "carto-context",
        async () => readFile(options.markdownPath, "utf8"),
        { tag: false },
      ),
    ],
    hooks: [
      hook(CompactionTask, {
        beforeCompact: () => {
          // -> ADR-0007 -- §1: the context is gardened by collapse, so compaction is declined
          if (options.session.collapseRequested === null) {
            options.session.collapseRequested = "context overflow; compaction declined";
            options.session.collapseTrigger = "automatic";
          }
          return { kind: "decline" };
        },
      }),
      hook(ToolTask, {
        // -> noteOtherWork -- before the call, so that a job this command becomes is not marked by it
        beforeTool: (call) => {
          noteOtherWork(jobs, call.name, call.arguments);
          return undefined;
        },
        // -> ADR-0007 -- §7: one footer for a round, on the result of the last call in call order
        afterTool: async (call, result, api, context) => askedToTerminate(call, result, context, await (async () => {
          // -> ADR-0007 -- §7: cut off: replaced by the harness, or returned while the call was being aborted
          const cutOff = result.diagnostics?.some((d) => d.code === "aborted" || d.code === "abandoned" || d.code === "restart_limit" || d.code === "interrupted") === true
            || context.abortSignal?.aborted === true;
          // -> ADR-0002 -- §2: a result the agent never receives leaves the output unread
          const undo = undoReads.get(call.id);
          undoReads.delete(call.id);
          if (cutOff) undo?.();
          if (call.parent !== undefined) return undefined;
          // -> ADR-0007 -- §7: a cut-off result is still stamped, and a failure here never gets in the way of the abort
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
          // -> ADR-0007 -- §7: reserved when the round's message landed, whichever call finishes first
          const stamp = reserved === undefined ? undefined : resultStamp(reserved.result, call.name, reserved.x);
          let footer: ReturnType<typeof renderFooter> | undefined;
          const read = options.session.readContextMessages;
          if (read !== undefined && !cutOff && calls.at(-1)?.id === call.id) {
            // -> ADR-0007 -- §7: the context before this round, because results of this one may still be invented
            const committed = stripLegacyMarkers(await read());
            const own = committed.findLastIndex((message) => message.role === "assistant" && Array.isArray(message.content)
              && (message.content as ReadonlyArray<{ type?: unknown; id?: unknown }>).some((part) => part?.type === "toolCall" && part.id === call.id));
            const messages = own < 0 ? committed : committed.slice(0, own);
            // -> ADR-0007 -- §6: the items do hold this round, so its results can be named
            const live = await liveItemsOf(options);
            const input = await gatherStateInput(options, messages, live);
            footer = renderFooter(input, options.session.footerBaseline);
            // -> ADR-0007 -- §7: set here, because the run may be cut off before `afterTools`
            options.session.footerBaseline = footer.snapshot;
          }
          if (footer === undefined && stamp === undefined) return undefined;
          const bounded = withFooterText((result.output ?? []) as ResultContent, footer?.text, call.name === "bash" ? "tail" : "head", stamp);
          const output = bounded.content;
          // -> ADR-0007 -- §7: only the cut made here, because `bash` reports its own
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
          // -> ADR-0007 -- §1: nothing is added here; only the marker of an older store is taken out
          const visible = stripLegacyMarkers(request.messages);
          await options.session.refreshHeadEphemera?.();
          const live = await liveItemsOf(options);
          if (live !== undefined) options.session.liveEphemera = live;
          // -> ADR-0007 -- §9: only a real request moves this, never a preview
          options.session.toolWorkAtLastRequest = splitContextMessages(visible).toolWorkTokens;
          options.session.work.requests += 1;
          return { messages: separateFrozenHead(asPiMessages(visible)) };
        },
        afterResponse: (message) => {
          // -> SPEC.md -- §11.1: before pi classifies it, so that pi retries a failed llama-swap server
          markServerFailure(message);
          const usage = message.usage;
          // -> ADR-0007 -- §9: cached tokens fill the context too
          const input = usage === undefined ? 0 : usage.input + usage.cacheRead + usage.cacheWrite;
          if (input > 0) {
            options.session.lastReportedInput = input;
            options.session.lastReportedOutput = usage?.output ?? 0;
            options.session.toolWorkAtLastReport = options.session.toolWorkAtLastRequest + splitContextMessages([message]).toolWorkTokens;
          }
          options.session.onTelemetry?.();
          const session = options.session;
          session.plainTextPending = message.content.some((part) => part.type === "text" && part.text.trim().length > 0)
            && !message.content.some((part) => part.type === "toolCall");
          if (message.content.some((part) => part.type === "toolCall" && part.name === "chat")) session.chatCalledThisRun = true;
          // -> SPEC.md -- §10: the longest part and no sum; a `chat` call does not clear it
          for (const part of message.content) {
            if (part.type === "text") session.unsentText = Math.max(session.unsentText ?? 0, part.text.trim().length);
          }
          const worked = (message.stopReason === "stop" || message.stopReason === "toolUse")
            && !message.content.some((part) => part.type === "toolCall" && part.name === "collapse");
          if (worked) session.work.steps += 1;
          // -> ADR-0007 -- §9: pi ends the run before `onYield`, so the collapse is asked for here
          if (isContextOverflow(message, session.contextWindow > 0 ? session.contextWindow : undefined)) {
            if (session.collapseRequested === null) {
              session.collapseRequested = `the context overflowed${message.errorMessage === undefined ? "" : `: ${message.errorMessage}`}`;
              session.collapseTrigger = "automatic";
            }
          }
        },
        onYield: async (message, api, context) => {
          const session = options.session;
          if (session.collapseRequested !== null) return undefined;
          // -> ADR-0007 -- §9: one collapse is the bounded retry; a stop at the limit is ordinary
          if (message.stopReason === "length" && isRecoverableLength(message, session.desiredMaxOutput)) {
            session.collapseRequested = `a response stopped at its length limit with room left in its output (${message.usage.output} of ${session.desiredMaxOutput} tokens)`;
            session.collapseTrigger = "automatic";
            return undefined;
          }
          const turn = (await renderTurnStart(await pendingOutput(message, api, context))).text;
          // -> SPEC.md -- §5.7: once in a run, and kept in the message that continues it
          if (session.plainTextPending && !session.chatCalledThisRun && !session.textNudgeGiven) {
            session.textNudgeGiven = true;
            session.plainTextPending = false;
            return { kind: "continue", continue: withPlainTextNudge(turn, session.person, sleep) };
          }
          return { kind: "continue", continue: turn };
        },
        afterTools: async (assistant, results, api, context) => {
          // -> ADR-0007 -- §7: the baseline is what was committed; a round without a footer leaves it
          for (const id of [...results].reverse()) {
            const stored = (await api.entry(id, context))?.model?.[0];
            const snapshot = stored?.role === "toolResult" ? footerSnapshotOf(stored.details) : undefined;
            if (snapshot !== undefined) { options.session.footerBaseline = snapshot; break; }
          }
          // -> ADR-0007 -- §8: pi goes on when only some calls asked to end the run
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
        // -> ADR-0007 -- §9: `afterFailedRun: "continue"` would start a run before the collapse that must come first
        onRunEnd: (end) => {
          const session = options.session;
          if (end.kind !== "unanswered" || end.reason === "aborted" || end.reason === "nothing_to_answer" || session.collapseRequested !== null) return;
          session.runFailures ??= [];
          session.runFailures.push({ after: Number(end.last ?? 0), text: runEndText({ status: end.kind, reason: end.reason, detail: end.detail }) });
          session.onRunFailed?.();
        },
        afterRun: () => {
          options.session.plainTextPending = false;
          options.session.chatCalledThisRun = false;
          options.session.textNudgeGiven = false;
          // -> SPEC.md -- §10: `unsentText` and `restRefused` belong to the person's message, so they are not reset here
        },
      }),
    ],
    tools,
  });
}

