import { leadingBlockPart, personChatBindings, personStamp, userText, withoutBlockPart } from "../domain/chat-identity.js";
/**
 * The live session (§4, §5.7).
 *
 * One Pi Durable store per generation under `.brain/context/`, one Brain
 * per project. At open, generations are reconciled: a head missing its
 * snapshot never existed as a frozen whole, so the Brain — authoritative —
 * builds the next generation with a fresh snapshot. The live store is
 * discovered, never pointed at by hand.
 *
 * State is one explicit value; behaviour is functions over it. The session
 * record carries the mutable present (the tree anchor, the pending list,
 * the last provider report); the Brain carries the durable past.
 */
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { SpillExecutionEnv, removeStaleSpillFolders } from "./spill.js";
import {
  createRegistry,
  Harness,
  InboxDoc,
  LiveDoc,
  type ContextView,
  type Conversation,
  type EntryId,
  type HarnessOptions,
  type ModelRef,
  type Cursor,
  type TaskId,
  type UserInput,
} from "@earendil-works/pi-durable";
import type { Message, Models } from "@earendil-works/pi-ai";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";

import type { ArchivedItem } from "../domain/archive.js";
import { projectContext, type AtlasMode } from "../domain/projection.js";
import { createCartoExtension, footerSnapshotOf, generationProgressed, newGenerationWork, pinnedFileHandles, type LiveSessionState } from "./carto-extension.js";
import { headCosts, largestCosts, type HeadCost } from "./head-limit.js";
import { personName } from "../domain/person.js";
import type { BrainStore, ContextEditJournal } from "./brain-store.js";
import type { ChatRecord, PinnedEphemeral } from "../domain/records.js";
import { parseEditedRecord } from "../domain/record-editor.js";
import {
  archivedPinOf,
  collapse,
  forecastCollapse,
  readGenerationEphemera,
  generationPaths,
  ephemeralItemId,
  newGenerationId,
  pinnedFileTexts,
  reconcileGenerations,
  removedPartKeys,
  editedPartValues,
  stablePartKeys,
  rewriteHeadSnapshot,
  type CollapseOptions,
  type CollapseReport,
} from "./collapse.js";
import { readGenerationFacts, snapshotPaths, writeSnapshot } from "./projection-files.js";
import {
  appendCollapseLog,
  brainCountsOf,
  collectCollapseBodyEntries,
  type CollapseLogItem,
  type CollapseTrigger,
} from "./collapse-log.js";
import { withBackendRecovery } from "./backend-recovery.js";
import { createStreamFreeze, type StreamFreeze } from "./stream-freeze.js";
import { JOB_WAKE_KEY, JobWake, RestDoc, createRestWatch } from "./sleep-task.js";
import { STATE_BLOCK_ENTRY_KIND, appendFooter, blockEntryData, blockSnapshotOf, footerOfParts, stripFooterParts } from "../domain/state-footer.js";
import { createModelTelemetry } from "./model-telemetry.js";
import { COLLAPSE_WARNING_PERCENT, STATE_BLOCK_MARKER, isStateBlockText, splitContextMessages, thousands } from "../domain/state-block.js";
import { estimateContextTokens } from "../domain/estimate.js";
import { createJobTable, endLongWaits, stopAllJobs, sweepExitedJobs, type JobTable } from "./jobs.js";
import { headEphemeraHandles } from "../ui/context-view.js";
import { handleOf } from "../domain/handles.js";
import { atlasNodeQuoted } from "./tools.js";
import { HandleNumbering, STAMP_DETAILS_KEY, baseOf, resultStamp, stripStampParts } from "../domain/item-handles.js";
import { promptItemsOf } from "../ui/prompt-handles.js";
import { sharedContext } from "./session-view.js";
import { readProjectSettings, writeProjectSettings, type ProjectSettings } from "./workspace.js";
import { skillPageMessage, type Skill } from "./skills.js";
import { ensureBrainDirectory, type ScratchDecision } from "./paths.js";

export interface LiveSessionOptions {
  /**
   * How the harness arms its timers. Default `setTimeout`; a test passes fake
   * timers so a durable rest can be woken without waiting the real seconds out,
   * which is the only way to prove the wait lives in the store (§10).
   */
  setTimer?: (callback: () => void, delayMs: number) => () => void;
  /** Absolute project root. */
  root: string;
  /** The open Brain. The session reads and applies through it; the caller owns its lifecycle. */
  brain: BrainStore;
  /** pi-ai model access, e.g. createModels() with a provider set. */
  models: Models;
  model: ModelRef;
  /**
   * What the agent calls the person: the configured name, or the account that
   * launched Carto. Resolved once, here, so every string the model reads names
   * the same person and nothing guesses a second time.
   */
  person?: string;
  /**
   * Context fill percentage (1–100) that triggers `[COLLAPSE NEEDED]` in the
   * the state. Default: 75 (COLLAPSE_WARNING_PERCENT).
   */
  collapseWarningPercent?: number;
  /** How long a bash call waits when it names no `wait`, in seconds. */
  bashTimeoutSeconds?: number;
  /** The longest `wait` a bash call may ask for, in seconds. */
  bashMaxWaitSeconds?: number;
  /** Minutes between the footer's reminders that a job is still running (default 5). */
  jobReminderMinutes?: number;
  /**
   * How the head shows the Atlas: "full" or "index". Absent: "full". Carto's
   * cli always names one (config `atlasMode`, else config.ts DEFAULT_ATLAS_MODE).
   */
  atlasMode?: AtlasMode;
  scratch?: ScratchDecision;
  /** Persistent piped jobs owned by the host; preserved across context collapses. */
  jobs?: JobTable;
  now?: () => number;
  onReport?: HarnessOptions["onReport"];
}

export interface LiveSession {
  readonly root: string;
  readonly generation: string;
  readonly markdownPath: string;
  readonly contextWindow: number;
  readonly harness: Harness;
  readonly conversation: Conversation;
  /** The underlying database handle; closed by closeLiveSession. */
  readonly database: Awaited<ReturnType<typeof openNodeSqliteDatabase>>;
  /** The Brain this session reads and writes: where the person's words are recorded as they are sent (§2.3). */
  readonly brain: BrainStore;
  /** Persistent piped processes owned by the host; survives collapse. */
  readonly jobs: JobTable;
  /** The session's clock, so a record the host writes is stamped the way the tools stamp theirs. */
  readonly now: () => number;
  /** The mutable present; named fields, no hidden state (§5.3). */
  readonly state: LiveSessionState;
  /** The gate every model response body passes through: `^v` holds it (§9). */
  readonly freeze: StreamFreeze;
  /** Set when a run ends with a requested collapse; the host performs it (see collapse request handling). */
  takeCollapseRequest(): string | null;
  /**
   * Take the requested collapse and judge it (§4, "Bounded"): nothing was
   * asked, or collapse (the host passes the verdict to `collapseLiveSession`),
   * or a lean rebuild when the last automatic rebuild got nowhere and the
   * agent has pins to drop, or stop and explain when nothing is left to drop.
   * The request is taken before the first await, so it is judged once. A stop
   * is written to the collapse log here, so every host logs it the same way.
   */
  reviewCollapseRequest(): Promise<CollapseVerdict>;
}

/** What a requested collapse comes to once the bound on automatic collapse has judged it. */
export type CollapseVerdict =
  | { readonly kind: "none" }
  /** `lean`: rebuild without the agent's pins, because the last automatic rebuild got nowhere. */
  | { readonly kind: "collapse"; readonly reason: string; readonly trigger: "agent" | "automatic"; readonly lean?: true }
  | { readonly kind: "stop"; readonly reason: string; readonly explanation: string; readonly largest: readonly CollapseLogItem[] };

/** How many of the largest head items a stop names. */
const STALL_LISTED = 5;

/** One head item as the person reads it: handle or path, what it is, size, and who pinned it. */
function personItemLine(item: CollapseLogItem): string {
  return `- ${item.name} · ${item.kind} · ${sizeOf(item)}${item.pinnedByPerson === true ? " (your pin)" : ""}`;
}

/** An item's size as a line reads it: `~1,234 tokens`, or `size unknown` when the forecast could not count it. */
const sizeOf = (item: CollapseLogItem): string => (item.tokens === undefined ? "size unknown" : `~${thousands(item.tokens)} tokens`);

/** A head cost as the collapse log and the person read it. */
function logItemOf(cost: HeadCost): CollapseLogItem {
  return { name: cost.name, kind: cost.kind, tokens: cost.tokens, ...(cost.fixed?.startsWith("pinned by ") === true ? { pinnedByPerson: true as const } : {}) };
}

/**
 * The words a host shows when it stops instead of collapsing again (§4,
 * "Bounded"). `afterLean`: the generation that got nowhere was itself rebuilt
 * without the agent's pins. `largest`: what is left in the head, largest first.
 */
export function stalledCollapseExplanation(reason: string, details: { afterLean?: boolean; largest?: readonly CollapseLogItem[] } = {}): string {
  const largest = details.largest ?? [];
  const lines = [
    details.afterLean === true
      ? `Collapse stopped: the context was rebuilt from the Brain without the agent's pins, then ended again (${reason}) before the agent got any work done, so another collapse would only repeat that. ` +
        "Carto already dropped the agent's pins once in this chain, so it does not drop them again."
      : `Collapse stopped: the context was rebuilt from the Brain, then ended again (${reason}) before the agent got any work done, so another collapse would only repeat that. ` +
        "The agent has no pin that Carto could drop.",
    "The Brain's head may be too large for the window, or the model cannot answer in what is left.",
  ];
  if (largest.length > 0) lines.push("The largest items left in the head:", ...largest.map(personItemLine));
  lines.push("Mark records for archive or deletion, unpin what is not needed, or raise the context window, then send a message or collapse by hand.");
  return lines.join("\n");
}

/**
 * The words the agent reads in the head after a lean rebuild, as a System
 * Chat record (§4, "Bounded"). `removed`: the agent's pins Carto took away.
 */
export function leanRebuildText(reason: string, removed: readonly CollapseLogItem[]): string {
  const files = removed.some((item) => item.kind === "pinned file");
  const items = removed.some((item) => item.kind !== "pinned file");
  return [
    `Automatic context collapse (${reason}). The last rebuilt context got nowhere: it asked to collapse again before it did any work.`,
    "So Carto rebuilt the context from the Brain without your pins. These pins are removed, and they do not come back:",
    ...removed.map((item) => `- ${item.name} · ${item.kind} · ${sizeOf(item)}`),
    ...(files ? ["Do not pin whole files. Read only the lines you need, when you need them."] : []),
    ...(items ? ["Keep pinned only what the next step needs."] : []),
  ].join("\n");
}

/** The one line a host shows the person after a lean rebuild. */
export function leanRebuildStatus(removed: readonly CollapseLogItem[]): string {
  const list = removed.length === 0 ? "no pin was left to remove" : `removed ${removed.map((item) => `${item.name} (${sizeOf(item)})`).join(", ")}`;
  return `the last rebuild got nowhere, so Carto rebuilt without the agent's pins: ${list}`;
}

/**
 * What the head would hold if the Brain collapsed now, unit by unit, as the
 * head limit names it. Empty when it cannot be worked out: the caller then
 * names nothing rather than failing the collapse or the stop.
 */
async function currentHeadCosts(root: string, brain: BrainStore, person: string, atlasMode?: AtlasMode): Promise<HeadCost[] | undefined> {
  try {
    const forecast = forecastCollapse(root, await brain.read(), person, {
      archive: await brain.readArchive(),
      ...(atlasMode === undefined ? {} : { atlasMode }),
    });
    const handles = await pinnedFileHandles(brain, root, forecast.brain.files);
    return await headCosts(forecast, person, async (path) => handles.get(path));
  } catch {
    return undefined;
  }
}

/**
 * The agent's pins a lean rebuild removes, as the agent and the person read
 * them: from the forecast, with sizes. When the forecast cannot be worked out,
 * or misses a pin, each pin is named from the Brain itself with its size
 * unknown, so the list is never empty while pins are removed.
 */
async function removedPinsOf(root: string, brain: BrainStore, person: string, atlasMode?: AtlasMode): Promise<CollapseLogItem[]> {
  const current = await brain.read().catch(() => undefined);
  if (current === undefined) return [];
  const files = current.files.filter((file) => file.pinned === "agent");
  const items = current.ephemera.filter((item) => item.pinned === "agent");
  const costs = await currentHeadCosts(root, brain, person, atlasMode);
  const forecast = costs === undefined ? [] : agentPins(costs).map(logItemOf);
  if (costs !== undefined && forecast.length >= files.length + items.length) return forecast;
  return [
    ...files.map((file): CollapseLogItem => ({ name: file.path === "" ? "." : file.path, kind: "pinned file" })),
    ...items.map((item): CollapseLogItem => ({ name: item.handle ?? item.id, kind: "pinned item" })),
  ];
}

/** The agent's own pins in a head: what a lean rebuild can drop. */
const agentPins = (costs: readonly HeadCost[]): HeadCost[] => costs.filter((cost) => cost.pin === true && cost.fixed === undefined);

/**
 * Whether the Brain holds a pin the agent placed that a collapse would carry:
 * what a lean rebuild has to drop. Read from the Brain itself, so a forecast
 * that fails cannot hide a pin. An unreadable Brain counts as none.
 */
async function holdsAgentPins(brain: BrainStore): Promise<boolean> {
  try {
    const current = await brain.read();
    const deleting = new Set(current.ephemeralDeletes ?? []);
    return current.files.some((file) => file.pinned === "agent")
      || current.ephemera.some((item) => item.pinned === "agent" && !deleting.has(item.id));
  } catch {
    return false;
  }
}

export async function openLiveSession(options: LiveSessionOptions): Promise<LiveSession> {
  const root = resolve(options.root);
  const now = () => options.now?.() ?? Date.now();
  ensureBrainDirectory(root);
  const projectSettings = readProjectSettings(root);

  // Generation: reuse the live one (crash recovery reopens identical bytes),
  // or build a new one from the Brain — which is authoritative.
  const pendingChatEdit = await options.brain.readPendingEdit();
  const reconciled = await reconcileGenerations(root, options.brain);
  if (pendingChatEdit !== undefined && reconciled.live?.generation !== pendingChatEdit.generation) {
    throw new Error("A pending context edit's generation is missing; all remaining data was preserved.");
  }
  let generation: string;
  if (reconciled.live !== null) {
    generation = reconciled.live.generation;
  } else {
    const stamp = new Date(now());
    generation = newGenerationId(stamp);
    const brain = await options.brain.read();
    const projection = projectContext(brain, pinnedFileTexts(root, brain), options.person ?? personName(), {
      ...(options.atlasMode === undefined ? {} : { atlasMode: options.atlasMode }),
    });
    writeSnapshot(root, generation, projection, stamp.getTime(), { sleep: projectSettings.sleep });
  }
  const paths = generationPaths(root, generation);
  // What this generation fixed about itself when it was built. A resume or a
  // restart reads it back from the sidecar, never from the current settings,
  // so the tools and the prompt the model is sent stay byte-stable (§10).
  const facts = readGenerationFacts(paths.sidecar);
  if (options.scratch?.on === true && options.scratch.scratchDir !== undefined) {
    await removeStaleSpillFolders(join(options.scratch.scratchDir, "spills"), generation);
  }
  const frozenText = await readFile(paths.markdown, "utf8");
  // The frozen head's ephemeral handles. The sidecar records them when it can;
  // otherwise they are read from the head's own Pinned part (never from a scan of
  // the raw text, where a pinned file's or a Chat record's lines could match).
  const sidecar = await readFile(paths.sidecar, "utf8").then((text) => JSON.parse(text) as { ephemeralItems?: Array<{ handle: string; item: import("../domain/records.js").PinnedEphemeral }> }).catch(() => ({ ephemeralItems: undefined }));
  const headHandles = sidecar.ephemeralItems !== undefined ? new Set(sidecar.ephemeralItems.map((entry) => entry.handle)) : headEphemeraHandles(frozenText);
  const openingBrain = await options.brain.read();
  const headEphemera = new Map(openingBrain.handles.entries.flatMap((entry) => {
    if (entry.kind !== "ephemera" || !headHandles.has(entry.handle)) return [];
    const item = openingBrain.ephemera.find((candidate) => candidate.id === entry.id);
    return item === undefined ? [] : [[entry.handle, item] as const];
  }));
  for (const entry of sidecar.ephemeralItems ?? []) if (headHandles.has(entry.handle)) headEphemera.set(entry.handle, entry.item);

  const database = await openNodeSqliteDatabase(paths.store);
  await database.exec("PRAGMA secure_delete = ON");
  const storage = await SqliteStorage.open(database, { prefix: "live_" });

  const modelRef = options.model;
  // 0 = the window is unknown (silent server, no --context-window): pi
  // unclamps generation, and the UI renders "window unknown" until the
  // server advertises one (the driver re-discovers after every settled run).
  const contextWindow = options.models.getModel(modelRef.provider, modelRef.modelId)?.contextWindow ?? 0;
  const state: LiveSessionState = {
    activeModel: { ...modelRef },
    modelSupportsImages: () => options.models.getModel(state.activeModel.provider, state.activeModel.modelId)?.input.includes("image"),
    modelStamp: () => ({ api: options.models.getModel(state.activeModel.provider, state.activeModel.modelId)?.api ?? "unknown", provider: state.activeModel.provider, model: state.activeModel.modelId }),
    person: options.person ?? personName(),
    ...(options.atlasMode === undefined ? {} : { atlasMode: options.atlasMode }),
    contextWindow,
    collapseWarningPercent: options.collapseWarningPercent ?? COLLAPSE_WARNING_PERCENT,
    paused: false,
    pending: [],
    collapseRequested: null,
    collapseTrigger: null,
    readOnly: projectSettings.readOnly,
    pathScope: projectSettings.pathScope,
    ...(options.scratch === undefined ? {} : { scratch: options.scratch }),
    skills: projectSettings.skills,
    sleep: facts.sleep,
    sleepSetting: projectSettings.sleep,
    generation,
    // Where this generation's X/R/S numbering starts: the counters the last collapse left (never moved mid-generation).
    handleBase: baseOf(openingBrain.handles.counters),
    headEphemera,
    lastReportedInput: undefined,
    desiredMaxOutput: options.models.getModel(modelRef.provider, modelRef.modelId)?.maxTokens ?? 0,
    work: newGenerationWork(),
    rebuiltAutomatically: false,
    rebuiltLean: false,
    plainTextPending: false,
    chatCalledThisRun: false,
    textNudgeGiven: false,
    unsentText: 0,
    restRefused: false,
    toolWorkAtLastReport: 0,
    toolWorkAtLastRequest: 0,
    lastStateBlock: undefined,
  };

  // One gate per session, around every model call the session makes (§9).
  // Opened before the harness, so the first request it makes is already gated.
  const freeze = createStreamFreeze();
  // Under the gate: a llama-swap model whose server failed is unloaded, and
  // the next request waits for that, so pi's retry reaches a new process (§11.1).
  const gatedModels = freeze.gate(withBackendRecovery(options.models), createModelTelemetry(state), () => state.activeModel);
  const jobs = options.jobs ?? createJobTable({
    root,
    now,
    ...(options.scratch?.on === true && options.scratch.scratchDir !== undefined
      ? { scratchDir: options.scratch.scratchDir }
      : {}),
  });

  let harness: Harness | undefined;
  try {
    const registry = createRegistry();
    registry.install(
      createCartoExtension({
        root,
        brain: options.brain,
        session: state,
        jobs,
        markdownPath: paths.markdown,
        ...(options.bashTimeoutSeconds === undefined ? {} : { bashTimeoutSeconds: options.bashTimeoutSeconds }),
        ...(options.bashMaxWaitSeconds === undefined ? {} : { bashMaxWaitSeconds: options.bashMaxWaitSeconds }),
        ...(options.jobReminderMinutes === undefined ? {} : { jobReminderMinutes: options.jobReminderMinutes }),
        now,
      }),
    );
    harness = await Harness.open(storage, {
      models: gatedModels,
      registry,
      now,
      ...(options.setTimer === undefined ? {} : { setTimer: options.setTimer }),
      env: () => new SpillExecutionEnv({
        cwd: root,
        generation,
        ...(options.scratch?.on === true && options.scratch.scratchDir !== undefined
          ? { scratchDir: options.scratch.scratchDir }
          : {}),
      }),
      // The person's delivery call (2026-11-20): queued messages land as ONE
      // batch at the next boundary, not one-at-a-time (pi's default). Read at
      // each use by pi, so this applies everywhere including follow-ups.
      settings: { steeringMode: "all", followUpMode: "all" },
      ...(options.onReport === undefined ? {} : { onReport: options.onReport }),
    }, BACKGROUND_CONTEXT);
    const agent = {
      model: modelRef,
      // The context is gardened by collapse, never by Pi rewriting the transcript.
      compaction: { enabled: false },
      cwd: root,
    };
    const conversation = await harness.root(BACKGROUND_CONTEXT, { agent });
    // `harness.root` skips `configure` when reopening an existing generation
    // store, leaving the persisted `pi.agent` stuck on the previous model.
    // Reconcile the persisted model with the configured one immediately so a
    // `config.json` or `--model` change takes effect on restart without a
    // collapse.
    const persisted = (await conversation.agent(BACKGROUND_CONTEXT)).model;
    if (persisted?.provider !== modelRef.provider || persisted?.modelId !== modelRef.modelId) {
      await conversation.configure({ model: modelRef }, BACKGROUND_CONTEXT);
    }
    // The latest response is durable in Pi's context. Rehydrate its reported
    // usage on reopen instead of resetting the bar to an unrelated estimate.
    const prior = (await sharedContext(conversation)).messages;
    const usageEstimate = estimateContextTokens(prior);
    if (usageEstimate.lastUsageIndex !== null) {
      const message = prior[usageEstimate.lastUsageIndex];
      if (message?.role === "assistant") {
        const usage = message.usage;
        const input = usage.input + usage.cacheRead + usage.cacheWrite;
        if (input > 0) {
          state.lastReportedInput = input;
          state.lastReportedOutput = usage.output;
          state.toolWorkAtLastReport = splitContextMessages(prior.slice(0, usageEstimate.lastUsageIndex + 1)).toolWorkTokens;
        }
      }
    }
    // The newest of a footer-carrying result and a kept full block is the
    // baseline the next footer diffs against; a new generation has none. A
    // block's snapshot rides in its entry's data. A block without one (an
    // `onYield` continuation cannot attach data) ends the walk with no
    // baseline: the next footer says "baseline reset" once, which is honest.
    // Re-gathering would not be equivalent: it describes now, not the block.
    const view = await sharedContext(conversation);
    for (let index = view.entries.length - 1; index >= 0; index -= 1) {
      const entry = view.entries[index];
      const message = entry?.model?.[0];
      if (message?.role === "toolResult") {
        const snapshot = footerSnapshotOf(message.details);
        if (snapshot !== undefined) { state.footerBaseline = snapshot; break; }
      } else if (message?.role === "user" && (leadingBlockPart(message.content) !== undefined || isStateBlockText(inputText(message.content)))) {
        state.footerBaseline = blockSnapshotOf(entry?.data);
        break;
      }
    }
    state.readContextMessages = async () => (await sharedContext(conversation)).messages;
    // A rest on a job (§10): the job table tells the store, and the store wakes the rest.
    const signalTo = harness;
    const restWatch = createRestWatch(jobs, (taskId, end) => signalTo.signal(taskId as TaskId, JobWake, JOB_WAKE_KEY, end, BACKGROUND_CONTEXT));
    state.restWatch = restWatch;
    const session: LiveSession = {
      root,
      generation,
      markdownPath: paths.markdown,
      contextWindow,
      harness,
      conversation,
      database,
      brain: options.brain,
      jobs,
      now: options.now ?? Date.now,
      state,
      freeze,
      takeCollapseRequest() {
        const reason = state.collapseRequested;
        state.collapseRequested = null;
        state.collapseTrigger = null;
        return reason;
      },
      async reviewCollapseRequest() {
        // Taken before the first await: a second call while this one reads the
        // Brain finds nothing asked, so one request is judged once.
        const reason = state.collapseRequested;
        const trigger = state.collapseTrigger;
        state.collapseRequested = null;
        state.collapseTrigger = null;
        delete state.collapseLean;
        if (reason === null) return { kind: "none" };
        const resolvedTrigger: "agent" | "automatic" = trigger ?? (reason === "the agent collapsed" ? "agent" : "automatic");
        // A generation that was itself rebuilt automatically and did nothing
        // before asking again is the loop this bound exists to break.
        if (state.rebuiltAutomatically && !generationProgressed(state.work, state.collapseWarningPercent)) {
          // The request is withdrawn, and with it the J handles its `keep` exempted.
          delete state.collapseKeepJobs;
          // Read before the awaits below: they are what a person's message can overtake.
          const afterLean = state.rebuiltLean;
          // The person spoke while the Brain was read: that ends the stall chain
          // (submitInput, resumeSession), so the stalled request is dropped. The
          // person's own run is what happens next; no lean rebuild, no stale stop.
          const overtaken = (): boolean => !state.rebuiltAutomatically;
          // The usual cause is a head the agent's own pins made too large. Drop
          // them once per stall chain; a second stall, or no pin to drop, stops.
          if (!afterLean && await holdsAgentPins(options.brain)) {
            if (overtaken()) return { kind: "none" };
            state.collapseLean = true;
            return { kind: "collapse", reason, trigger: resolvedTrigger, lean: true };
          }
          const costs = await currentHeadCosts(root, options.brain, state.person, state.atlasMode) ?? [];
          if (overtaken()) return { kind: "none" };
          const largest = largestCosts(costs, STALL_LISTED).map(logItemOf);
          const explanation = stalledCollapseExplanation(reason, { afterLean, largest });
          const toolWorkSince = await toolWorkSinceReport(state);
          const fillPercent = reportedFillPercent(state.lastReportedInput, state.lastReportedOutput ?? 0, toolWorkSince, state.contextWindow);
          appendCollapseLog(root, {
            kind: "stop",
            at: new Date(now()).toISOString(),
            fromGeneration: generation,
            trigger: resolvedTrigger,
            reason,
            afterLean,
            model: `${state.activeModel.provider}/${state.activeModel.modelId}`,
            contextWindow: state.contextWindow,
            lastReportedInput: state.lastReportedInput ?? null,
            lastReportedOutput: state.lastReportedOutput ?? 0,
            toolWorkSince,
            toolWorkAtLastReport: state.toolWorkAtLastReport,
            fillPercent,
            work: { requests: state.work.requests, steps: state.work.steps, startFill: state.work.startFill ?? null },
            largest,
            explanation,
          });
          return { kind: "stop", reason, explanation, largest };
        }
        return { kind: "collapse", reason, trigger: resolvedTrigger };
      },
    };
    jobs.closeSession = () => void closeLiveSession(session).catch(() => undefined);
    state.onRunFailed = () => {
      // A message is not lost when this fails (the session is closing): it stays queued, as before.
      void releaseQueuedInputs(session).catch(() => undefined);
    };
    state.loadPromptItems = async () => promptItemsOf(await sessionTranscript(session), generation, state.handleBase);
    state.refreshHeadEphemera = async () => {
      // Apply-now may explicitly re-freeze the head. Adopt its identities at
      // the next request boundary, never halfway through the preceding call.
      const snapshot = await readFile(paths.sidecar, "utf8").then((text) => JSON.parse(text) as { ephemeralItems?: Array<{ handle: string; item: import("../domain/records.js").PinnedEphemeral }> }).catch(() => ({ ephemeralItems: undefined }));
      if (snapshot.ephemeralItems === undefined) return; // legacy or temporarily unreadable sidecar
      state.headEphemera = new Map(snapshot.ephemeralItems.map(({ handle, item }) => [handle, item]));
    };
    await recoverContextEdit(session);
    harness.resume();
    // A rest on a job that was sleeping when the host went away has no watch.
    // Watch again: a job table that a restart emptied answers "gone" at once,
    // so the rest wakes and says so instead of waiting out its seconds.
    const resting = (await harness.snapshot(RestDoc, conversation.id, BACKGROUND_CONTEXT))?.active;
    if (typeof resting === "number") {
      const record = await harness.getTask(resting as TaskId, BACKGROUND_CONTEXT);
      const input = record?.input as { job?: unknown; until?: unknown } | undefined;
      if (record?.kind === "carto.sleep" && record.state.status === "sleeping" && typeof input?.job === "string") {
        restWatch.arm(resting, { job: input.job, ...(typeof input.until === "string" ? { until: input.until } : {}) });
      }
    }
    // Only restores already committed by a collapse are retried here. Ordinary
    // archive marks still wait for collapse. An active run can defer recovery;
    // its marked source remains safe and will be retried at the next collapse.
    const live = await harness.snapshot(LiveDoc, conversation.id, BACKGROUND_CONTEXT);
    if (live?.run === undefined) {
      for (const item of (await options.brain.readArchive()).items) {
        if (item.restorePending === true && item.mark?.action === "restore" && await restoreEphemeral(session, item)) {
          await options.brain.applyArchive({ kind: "restore-complete", id: item.id });
        }
      }
    }
    return session;
  } catch (error) {
    if (harness !== undefined) await harness.close(BACKGROUND_CONTEXT).catch(() => undefined);
    await database.close().catch(() => undefined);
    throw error;
  }
}

/**
 * Wait for the current chain of runs (and any non-background after-run tasks
 * such as `TreeReadTask`) to settle, without waiting for a sleeping
 * background rest (`SleepTask`).
 */
export async function waitForRunEnd(session: LiveSession): Promise<void> {
  await session.conversation.waitForIdle(BACKGROUND_CONTEXT);
}

/**
 * Submit a person message; the submission settles when its run answers.
 *
 * `rule` sends it as a standing rule (§3.2): its Chat record is written already
 * pinned by the person, in the same write, so there is no moment at which the
 * agent could mark it for archive or delete.
 */
export async function submitInput(session: LiveSession, text: UserInput, whenBusy: "steer" | "followUp" = "followUp", options: { rule?: boolean } = {}) {
  await recoverContextEdit(session);
  // The person has spoken: whatever the agent was caught in, this is a new
  // direction, so a collapse after it is not judged against the stall before it,
  // and a later stall may drop the agent's pins once again.
  session.state.rebuiltAutomatically = false;
  session.state.rebuiltLean = false;
  // A person's word starts a fresh direction, so the plain-text nudge's
  // one-shot accounting restarts with it rather than carrying a spent flag.
  session.state.plainTextPending = false;
  session.state.chatCalledThisRun = false;
  session.state.textNudgeGiven = false;
  // Its run takes up the work that a pause had ended.
  session.state.cutByPause = false;
  // Text written before this message is not an answer to it.
  session.state.unsentText = 0;
  session.state.restRefused = false;
  // A `bash` call waiting minutes for a job returns now, so a steering message is read at the next boundary, not after the wait (§7).
  if (whenBusy === "steer") endLongWaits(session.jobs);
  // Person Chat is the person's own message, recorded as it is sent (§2.3): it
  // is a Brain record, so it stays until someone deletes it and a collapse
  // carries it into the head instead of ending the conversation. The message
  // itself still goes in as the turn the agent answers. A message carried over
  // a collapse is admitted without passing here, so it is recorded once.
  const said = inputText(text);
  let recordId: string | undefined;
  if (said.trim().length > 0 && !isStateBlockText(said)) {
    recordId = `chat:person:${randomUUID()}`;
    const at = session.now();
    await session.brain.apply(
      { kind: "chat.record", record: { id: recordId, author: "user", text: said, ...(options.rule === true ? { pinned: "user" as const } : {}), createdAt: at, updatedAt: at } },
      at,
    );
  }
  return admitInput(session, text, whenBusy, recordId, { block: true });
}

/**
 * The message of a `/rule <message>` line, as the headless loop and the
 * workspace's input both read it: `undefined` when the line is not a `/rule`
 * line, and the empty string when it is one with nothing to send.
 */
export function ruleMessageOf(line: string): string | undefined {
  if (line !== "/rule" && !/^\/rule\s/.test(line)) return undefined;
  return line.slice("/rule".length).trim();
}

/** What the person reads once a rule is sent: the handle the agent sees it under, and what the pin does. */
export async function ruleSentLine(brain: Pick<BrainStore, "read">, message: string): Promise<string> {
  const state = await brain.read();
  const record = state.chat.findLast((candidate) => candidate.author === "user" && candidate.pinned !== undefined && candidate.text === message);
  const handle = record === undefined ? undefined : handleOf(state.handles, "chat", record.id);
  return `sent as a rule: ${handle ?? "its Chat record"} is pinned — the agent cannot archive or delete it`;
}

/**
 * A one-off skill call: place the skill's page in the context as an entry of
 * its own, then submit the person's message after it.
 *
 * The page is an ordinary ephemeral item: it has a handle, it can be pinned,
 * archived or deleted like any other, and a collapse sweeps it unless it is
 * pinned. It is not a Chat record and nothing goes in the head. If the page
 * cannot be placed the message is not sent, so the agent is never asked to use
 * a page it does not have.
 */
export async function submitSkillInput(session: LiveSession, skill: Skill, text: UserInput, whenBusy: "steer" | "followUp" = "followUp") {
  await recoverContextEdit(session);
  if (whenBusy === "steer") endLongWaits(session.jobs);
  const submission = await session.conversation.submit(
    {
      type: "write",
      requestId: `carto.skill:${randomUUID()}`,
      entry: {
        kind: "carto.skill",
        data: { skill: skill.name },
        model: [{ role: "user", content: skillPageMessage(skill, session.state.person), timestamp: session.now() }],
      },
    },
    BACKGROUND_CONTEXT,
  );
  if ((await submission.wait(BACKGROUND_CONTEXT)).status !== "done") {
    throw new Error(`The page of skill ${skill.name} could not be placed in the context, so the message was not sent.`);
  }
  return submitInput(session, text, whenBusy);
}

/**
 * A fresh full block for an admission, or `undefined` when this session has no
 * renderer. The renderer itself never throws (it falls back to a block that
 * says state is unavailable).
 */
async function renderBlockFor(session: LiveSession): Promise<{ text: string; snapshot?: import("../domain/state-footer.js").StateSnapshot | undefined } | undefined> {
  return session.state.renderBlock?.();
}

/**
 * What a person's message carries: a compact delta against the baseline (a full
 * block only when there is none), or `undefined` when this session has no
 * renderer. Falls back to a full block if the session has no turn renderer.
 */
async function renderPersonTurnFor(session: LiveSession): Promise<{ text: string; snapshot?: import("../domain/state-footer.js").StateSnapshot | undefined } | undefined> {
  return session.state.renderTurnStart !== undefined ? session.state.renderTurnStart() : session.state.renderBlock?.();
}

/**
 * A user message's content with the person's text replaced: the first text part
 * after any leading block part, which is kept as it was. Other parts survive.
 */
function withPersonText<T extends string | Array<{ type: string; text?: string }>>(content: T, text: string): T {
  if (typeof content === "string") return text as T;
  // Carto's own leading parts (the block or delta, then the handle stamp) stay as they were.
  const lead = content.slice(0, content.length - withoutBlockPart(content).length);
  let inserted = false;
  const rest = content.slice(lead.length).flatMap((part) => {
    if (part.type !== "text") return [part];
    if (inserted) return [];
    inserted = true;
    return [{ type: "text", text }];
  });
  if (!inserted) rest.unshift({ type: "text", text });
  return [...lead, ...rest] as T;
}

/** The handle stamp for a person's Chat record in this generation, or undefined when the record has no handle (it is gone). */
async function stampFor(session: LiveSession, recordId: string): Promise<string | undefined> {
  // Admission never throws: an unreadable Brain sends the message without a stamp.
  try {
    const brain = await session.brain.read();
    const record = brain.chat.find((candidate) => candidate.id === recordId);
    const handle = record === undefined ? undefined : handleOf(brain.handles, "chat", recordId);
    return record === undefined || handle === undefined ? undefined : personStamp(handle, session.state.person, record.createdAt);
  } catch {
    return undefined;
  }
}

/** Admit an input without treating it as the person's new word; the one path every input takes. */
const admissionQueues = new WeakMap<LiveSession, Promise<unknown>>();

/**
 * Admissions of one session run one at a time, in call order. A delta is
 * rendered against the baseline the previous admission just set, so two
 * messages sent together must not render, or land, out of order.
 */
function admitInput(
  session: LiveSession,
  text: UserInput,
  whenBusy: "steer" | "followUp",
  recordId?: string,
  options: { block?: boolean } = {},
) {
  const run = (admissionQueues.get(session) ?? Promise.resolve()).catch(() => undefined).then(() => admitInputNow(session, text, whenBusy, recordId, options));
  admissionQueues.set(session, run);
  return run;
}

async function admitInputNow(
  session: LiveSession,
  text: UserInput,
  whenBusy: "steer" | "followUp",
  recordId?: string,
  options: { block?: boolean } = {},
) {
  // The model sees a fresh full block where a generation starts or a session
  // resumes, kept in the body as real text so every later request sends the
  // same bytes. A start with no person message (resume, a collapse's restart)
  // IS the block: the marker is only the request for one. A person's message
  // that finds the agent idle carries a compact delta against the baseline (a
  // full block only when there is none) inside its own entry, as a separate leading text part:
  // placed together by construction (a separate queued entry could land rounds
  // before its message), while the Chat record and every reading of the
  // person's words skip that part. A message that arrives during a run brings
  // none: the run already holds a block and the footers keep the model current
  // to the last round, which is exactly as fresh as a block rendered now.
  // Never throws: a failed render becomes a block that says state is unavailable.
  const isStart = text === STATE_BLOCK_MARKER;
  const idle = !isStart && options.block === true
    && (await session.harness.snapshot(LiveDoc, session.conversation.id, BACKGROUND_CONTEXT))?.run === undefined;
  const rendered = isStart ? await renderBlockFor(session) : idle ? await renderPersonTurnFor(session) : undefined;
  // The person's message carries its Chat handle, written here once as a part of
  // the stored entry (the same header the head gives that record), so the model
  // knows what to call it from the moment it arrives and every later request
  // repeats the same bytes. Readers of the person's words skip it.
  const stamp = isStart || recordId === undefined ? undefined : await stampFor(session, recordId);
  const said: UserInput = stamp === undefined ? text
    : [{ type: "text", text: stamp }, ...(typeof text === "string" ? [{ type: "text" as const, text }] : text)];
  const content: UserInput = rendered === undefined ? said
    : isStart ? rendered.text
    : [{ type: "text", text: `${rendered.text}\n\n` }, ...(typeof said === "string" ? [{ type: "text" as const, text: said }] : said)];
  const blockData = rendered?.snapshot === undefined ? {} : blockEntryData(rendered.snapshot);
  const entry = isStart
    ? rendered?.snapshot === undefined ? undefined : { kind: STATE_BLOCK_ENTRY_KIND, data: blockData as never }
    : recordId === undefined && rendered?.snapshot === undefined ? undefined
    : { kind: "carto.user", data: { ...(recordId === undefined ? {} : { chatRecordId: recordId }), ...blockData } as never };
  // Admit the message and invalidate the rest in one commit. Whichever of a
  // wake or this message reaches the session line first wins; a crash cannot
  // leave an admitted message alongside an eligible old wake.
  const { id, oldTasks } = await session.conversation.commit(async (tx) => {
    const rest = await tx.doc(RestDoc, session.conversation.id);
    const oldTasks: TaskId[] = [];
    if (rest.active !== null) oldTasks.push(rest.active as TaskId);
    if (rest.legacyAllowed) {
      // Upgrade existing sessions without losing or accidentally reviving
      // conversation-owned rests created by earlier versions.
      let cursor: Cursor | undefined;
      do {
        const page = await tx.scanTasks({ conversationId: session.conversation.id, kind: "carto.sleep" }, 100, cursor);
        for (const task of page.items) if (task.state.status !== "terminal") oldTasks.push(task.id);
        cursor = page.next;
      } while (cursor !== undefined);
    }
    const id = await session.conversation.admit(tx, {
      type: "input",
      content,
      whenBusy,
      ...(entry === undefined ? {} : { entry }),
    });
    rest.active = null;
    rest.legacyAllowed = false;
    return { id, oldTasks };
  }, BACKGROUND_CONTEXT);
  // Aborting frees the dormant task promptly. If interrupted here, the durable
  // invalidation above still prevents it from starting another run on restart.
  await Promise.all(oldTasks.map((id) => session.harness.abortTask(id, BACKGROUND_CONTEXT).catch(() => undefined)));
  const submission = await session.harness.submission(id, BACKGROUND_CONTEXT);
  if (submission === undefined) throw new Error("The admitted message is missing");
  return submission;
}

/**
 * Apply a deletion now (§4.1): take the entry out of the model's view, and leave
 * everything else where it is.
 *
 * This is a rebuild, not a collapse. Nothing is swept, the generation does not
 * rotate, and no grace is spent; what changes is the prefill, which runs again
 * from the changed entry to the end of the context. The entry itself stays in the store —
 * "the text is gone from the model's view before it is gone from disk" (§4.1) —
 * and the head is untouched, so the frozen part of the projection is
 * byte-identical afterwards. A prune is an epilogue, not a head.
 */
const omitQueues = new WeakMap<LiveSession, Promise<unknown>>();

export async function applyOmitNow(session: LiveSession, itemId: string): Promise<boolean> {
  // Pi queues context writes while a run is active. Serialize our edits and
  // wait for placement before reading the next contribution, otherwise two
  // quick actions replace the same old value and resurrect one another.
  const previous = omitQueues.get(session) ?? Promise.resolve();
  const operation = previous.catch(() => undefined).then(() => omitOneNow(session, itemId));
  omitQueues.set(session, operation);
  try {
    return await operation;
  } finally {
    if (omitQueues.get(session) === operation) omitQueues.delete(session);
  }
}

/** Snapshot the exact Pi contribution before handing it to an external editor. */
export interface LiveWorkEdit {
  itemId: string;
  generation: string;
  entryId: EntryId;
  partKey: string;
  kind: "reasoning" | "text" | "call" | "result" | "person";
  text: string;
  expected: string;
  pin?: PinnedEphemeral;
}

export async function readLiveWorkEdit(session: LiveSession, itemId: string): Promise<LiveWorkEdit> {
  const pin = (await session.brain.read()).ephemera.find((item) => item.id === itemId);
  const withPin = (snapshot: LiveWorkEdit, expectedKind: PinnedEphemeral["kind"], expectedText: string): LiveWorkEdit => {
    if (pin === undefined) return snapshot;
    if (pin.kind === "readResult" && pin.entity?.path !== undefined) throw new Error("The pinned read result is refreshed from its source file.");
    if (pin.kind !== expectedKind || pin.text !== expectedText) throw new Error("The pin and live item differ; edit or unpin the pin first.");
    return { ...snapshot, pin };
  };
  const view = await session.conversation.context(BACKGROUND_CONTEXT);
  const removed = removedPartKeys(view.entries, session.generation);
  const changed = editedPartValues(view.entries, session.generation);
  for (const [index, entry] of view.entries.entries()) {
    const prefix = `${session.generation}:${entry.id}:`;
    if (!itemId.startsWith(prefix)) continue;
    const key = itemId.slice(prefix.length);
    const messages = view.contributions[index] ?? [];
    const message = messages[0];
    const base = { itemId, generation: session.generation, entryId: entry.id, partKey: key, expected: JSON.stringify(messages) };
    if (messages.length !== 1 || message === undefined) break;
    if (key === "r" && message.role === "toolResult") {
      const text = stripFooterParts(message.content, { details: message.details }).filter((part) => part.type === "text").map((part) => part.text).join("\n");
      return withPin({ ...base, kind: "result", text }, pin?.kind === "readResult" ? "readResult" : "toolResult", text);
    }
    if (key === "x0" && (entry.kind === "carto.restored" || entry.kind === "carto.skill") && message.role === "user") {
      const text = userText(message.content);
      return withPin({ ...base, kind: "person", text }, "personMessage", text);
    }
    if (message.role !== "assistant") break;
    const original = entry.model?.find((candidate) => candidate.role === "assistant");
    if (original === undefined) break;
    const keys = stablePartKeys(original.content, message.content, removed.get(String(entry.id)) ?? new Set(), changed.get(String(entry.id)));
    const part = message.content[keys.indexOf(key)];
    if (part?.type === "thinking") {
      if (part.thinkingSignature || part.redacted) throw new Error("Signed or redacted reasoning cannot be safely edited.");
      return withPin({ ...base, kind: "reasoning", text: part.thinking }, "reasoning", part.thinking);
    }
    if (part?.type === "text") return withPin({ ...base, kind: "text", text: part.text }, "plainText", part.text);
    if (part?.type === "toolCall") {
      if (part.name === "chat") throw new Error("Chat calls are edited through their Chat record.");
      if (part.thoughtSignature) throw new Error("A signed tool call cannot be safely edited.");
      return withPin({ ...base, kind: "call", text: JSON.stringify(part.arguments, null, 2) + "\n" }, "toolCall", `${part.name} ${JSON.stringify(part.arguments)}`);
    }
    break;
  }
  throw new Error("The selected live item is no longer available for editing.");
}

/** Apply a context-only edit, preserving siblings and the original part identity. */
export async function editLiveWork(session: LiveSession, snapshot: LiveWorkEdit, text: string): Promise<void> {
  const previous = omitQueues.get(session) ?? Promise.resolve();
  const operation = previous.catch(() => undefined).then(async () => {
    await recoverContextEdit(session);
    if (session.generation !== snapshot.generation) throw new Error("The session collapsed while the editor was open.");
    if ((await session.harness.snapshot(LiveDoc, session.conversation.id, BACKGROUND_CONTEXT))?.run !== undefined) throw new Error("The agent is running; stop it before editing live work.");
    const fresh = await readLiveWorkEdit(session, snapshot.itemId);
    if (fresh.expected !== snapshot.expected || fresh.kind !== snapshot.kind) throw new Error("The item changed while the editor was open.");
    if (JSON.stringify(fresh.pin ?? null) !== JSON.stringify(snapshot.pin ?? null)) throw new Error("The item's pin changed while the editor was open.");
    const current = await sessionTranscript(session);
    const item = current.find((entry) => entry.id === snapshot.entryId);
    if (JSON.stringify(item?.model) !== snapshot.expected) throw new Error("The item changed while the editor was open.");
    const tail = current.at(-1)?.id;
    const messages = JSON.parse(snapshot.expected) as Message[];
    const message = messages[0];
    let partJson: string | undefined;
    if (snapshot.kind === "result" && message?.role === "toolResult") {
      // The editor showed the content without its state footer; the stored one stays on the end.
      const stored = appendFooter(text, footerOfParts(message.content, { details: message.details }));
      // The result's stamp stays first: the editor never showed it and the agent still reads it.
      const stampPart = stripStampParts(message.content, message.details) === message.content ? undefined : message.content.find((part) => part.type === "text");
      let inserted = false;
      const edited = message.content.filter((part) => part !== stampPart).flatMap<(typeof message.content)[number]>((part) => {
        if (part.type !== "text") return [part];
        if (inserted) return [];
        inserted = true;
        return [{ type: "text" as const, text: stored }];
      });
      if (!inserted) edited.unshift({ type: "text", text: stored });
      message.content = stampPart === undefined ? edited : [stampPart, ...edited];
    } else if (snapshot.kind === "person" && message?.role === "user") {
      message.content = withPersonText(message.content, text);
    } else if (message?.role === "assistant") {
      const part = message.content[item?.partKeys?.indexOf(snapshot.partKey) ?? -1];
      if (snapshot.kind === "reasoning" && part?.type === "thinking") part.thinking = text;
      else if (snapshot.kind === "text" && part?.type === "text") part.text = text;
      else if (snapshot.kind === "call" && part?.type === "toolCall") {
        const args: unknown = JSON.parse(text);
        if (args === null || typeof args !== "object" || Array.isArray(args)) throw new Error("Tool arguments must be a JSON object.");
        part.arguments = args as typeof part.arguments;
        delete part.argumentsError;
      } else throw new Error("The selected work item changed.");
      partJson = JSON.stringify(part);
    } else throw new Error("The selected work item changed.");
    const journal: ContextEditJournal = { kind: "work", operation: randomUUID(), generation: session.generation, entryId: snapshot.entryId, itemId: snapshot.itemId, before: snapshot.expected, messages, ...(partJson === undefined ? {} : { partJson }) };
    try {
      await session.conversation.commit(async (tx) => {
        if ((await tx.doc(LiveDoc, session.conversation.id)).run !== undefined || (await tx.doc(InboxDoc, session.conversation.id)).items.length !== 0) throw new Error("The agent is running or has queued input; wait before editing live work.");
        if (await tx.latestEntryId(session.conversation.id) !== tail) throw new Error("The context changed while the editor was open.");
        await session.brain.beginWorkEdit(journal, snapshot.pin, text);
        await session.conversation.admit(tx, contextEditSubmission(journal));
      }, BACKGROUND_CONTEXT);
      await session.brain.finishPendingEdit(journal.operation);
    } catch (error) {
      const pending = await session.brain.readPendingEdit();
      if (pending?.operation === journal.operation) {
        try { await recoverContextEdit(session); return; }
        catch { throw new Error("The work edit was saved but needs recovery; reopen Carto before continuing."); }
      }
      throw error;
    }
  });
  omitQueues.set(session, operation);
  try { await operation; } finally { if (omitQueues.get(session) === operation) omitQueues.delete(session); }
}

/** The Brain record and the exact live contribution it currently names. */
export interface LiveChatEdit {
  record: ChatRecord;
  generation: string;
  entryId: EntryId;
  itemId: string;
  partKey: string;
  before: string;
  tail: EntryId | undefined;
  pin?: PinnedEphemeral;
}

export async function readLiveChatEdit(session: LiveSession, record: ChatRecord): Promise<LiveChatEdit> {
  const brain = await session.brain.read();
  if (JSON.stringify(brain.chat.find((item) => item.id === record.id)) !== JSON.stringify(record)) throw new Error("The Chat record changed or disappeared.");
  const entries = await sessionTranscript(session);
  const head = await readFile(snapshotPaths(session.root, session.generation).sidecar, "utf8")
    .then((text) => (JSON.parse(text) as { chat?: string[] }).chat ?? []);
  if (head.includes(record.id)) throw new Error("This Chat record is in the frozen head.");
  const bindings = personChatBindings(entries, brain.chat, new Set(head));
  const candidates: Array<{ entryId: EntryId; key: string; messages: readonly Message[] }> = [];
  for (const entry of entries) {
    const message = entry.model[0];
    if (entry.model.length !== 1 || message === undefined) continue;
    if (record.author === "user" && message.role === "user" && bindings.get(entry.id) === record.id && userText(message.content) === record.text) {
      candidates.push({ entryId: entry.id, key: "x0", messages: entry.model });
    } else if (record.author === "agent" && message.role === "assistant" && record.id.startsWith("chat:")) {
      for (const [index, part] of message.content.entries()) {
        if (part.type !== "toolCall" || part.name !== "chat" || part.id !== record.id.slice(5)) continue;
        if (part.thoughtSignature) throw new Error("A signed Chat call cannot be safely edited.");
        if (part.arguments.text !== record.text) throw new Error("The Chat call and Brain record already differ.");
        const key = entry.partKeys?.[index];
        if (key !== undefined) candidates.push({ entryId: entry.id, key, messages: entry.model });
      }
    }
  }
  if (candidates.length !== 1) throw new Error("The live Chat contribution cannot be identified unambiguously.");
  const candidate = candidates[0]!;
  const itemId = ephemeralItemId(session.generation, candidate.entryId, candidate.key);
  const pin = brain.ephemera.find((item) => item.id === itemId);
  if (pin !== undefined) {
    const message = candidate.messages[0];
    const call = message?.role === "assistant" ? message.content.find((part) => part.type === "toolCall" && part.id === pin.entity?.callId) : undefined;
    const expectedPinText = record.author === "agent" && call?.type === "toolCall" ? `chat ${JSON.stringify(call.arguments)}` : record.text;
    if (pin.text !== expectedPinText) throw new Error("The pinned copy differs from the live Chat contribution; edit or unpin it first.");
  }
  return { record, generation: session.generation, entryId: candidate.entryId, itemId, partKey: candidate.key, before: JSON.stringify(candidate.messages), tail: entries.at(-1)?.id, ...(pin === undefined ? {} : { pin }) };
}

/** Resolve a selected live chat-tool call to its Brain record, not a duplicate pin. */
export async function chatRecordForLiveWork(session: LiveSession, itemId: string): Promise<ChatRecord | undefined> {
  for (const entry of await sessionTranscript(session)) {
    const prefix = `${session.generation}:${entry.id}:`;
    if (!itemId.startsWith(prefix)) continue;
    const message = entry.model[0];
    if (message?.role !== "assistant") return undefined;
    const part = message.content[entry.partKeys?.indexOf(itemId.slice(prefix.length)) ?? -1];
    if (part?.type !== "toolCall" || part.name !== "chat") return undefined;
    return (await session.brain.read()).chat.find((item) => item.id === `chat:${part.id}`);
  }
  return undefined;
}

/** Complete a journaled Pi replacement, or leave it intact if it cannot be proven safe. */
export async function recoverContextEdit(session: LiveSession): Promise<void> {
  const journal = await session.brain.readPendingEdit();
  if (journal === undefined) return;
  if (journal.generation !== session.generation) throw new Error("The pending context edit belongs to another generation.");
  const view = await session.conversation.context(BACKGROUND_CONTEXT);
  const kind = journal.kind === "work" ? "carto.edit-work" : "carto.edit-chat";
  const placed = view.entries.some((entry) => entry.kind === kind && entry.data !== null && typeof entry.data === "object" && !Array.isArray(entry.data) && (entry.data as { operation?: unknown }).operation === journal.operation);
  if (!placed) {
    const index = view.entries.findIndex((entry) => entry.id === journal.entryId);
    if (index < 0 || JSON.stringify(view.contributions[index] ?? []) !== journal.before) throw new Error("Pending context edit conflicts with the live context; recovery stopped without discarding either copy.");
    const tail = view.entries.at(-1)?.id;
    await session.conversation.commit(async (tx) => {
      if ((await tx.doc(LiveDoc, session.conversation.id)).run !== undefined || (await tx.doc(InboxDoc, session.conversation.id)).items.length !== 0) throw new Error("A pending context edit needs an idle session to recover.");
      if (await tx.latestEntryId(session.conversation.id) !== tail) throw new Error("The context changed during edit recovery.");
      await session.conversation.admit(tx, contextEditSubmission(journal));
    }, BACKGROUND_CONTEXT);
  }
  await session.brain.finishPendingEdit(journal.operation);
}

function contextEditSubmission(journal: ContextEditJournal) {
  return {
    type: "write" as const,
    requestId: `carto.edit-${journal.kind === "work" ? "work" : "chat"}:${journal.operation}`,
    entry: {
      kind: journal.kind === "work" ? "carto.edit-work" : "carto.edit-chat",
      data: { operation: journal.operation, entry: String(journal.entryId), item: journal.itemId, ...(journal.recordId === undefined ? {} : { recordId: journal.recordId }), ...(journal.partJson === undefined ? {} : { partJson: journal.partJson }) },
      edits: [{ target: journal.entryId, action: "replace" as const, messages: journal.messages }],
    },
  };
}

export async function editLiveChat(session: LiveSession, snapshot: LiveChatEdit, text: string, now: number): Promise<void> {
  const previous = omitQueues.get(session) ?? Promise.resolve();
  const operation = previous.catch(() => undefined).then(async () => {
    if (session.generation !== snapshot.generation) throw new Error("The session collapsed while the editor was open.");
    const edited = parseEditedRecord({ kind: "chat", value: snapshot.record }, text, now);
    if (edited.kind !== "chat") throw new Error("Invalid Chat edit.");
    const fresh = await readLiveChatEdit(session, snapshot.record);
    if (fresh.entryId !== snapshot.entryId || fresh.before !== snapshot.before) throw new Error("The Chat contribution changed while the editor was open.");
    if (JSON.stringify(fresh.pin ?? null) !== JSON.stringify(snapshot.pin ?? null)) throw new Error("The Chat pin changed while the editor was open.");
    const messages = JSON.parse(snapshot.before) as Message[];
    const message = messages[0];
    let partJson: string | undefined;
    if (snapshot.record.author === "user" && message?.role === "user") {
      message.content = withPersonText(message.content, edited.value.text);
    } else if (snapshot.record.author === "agent" && message?.role === "assistant") {
      const part = message.content.find((item) => item.type === "toolCall" && item.name === "chat" && item.id === snapshot.record.id.slice(5));
      if (part?.type !== "toolCall") throw new Error("The Chat call disappeared.");
      part.arguments = { ...part.arguments, text: edited.value.text };
      partJson = JSON.stringify(part);
    } else throw new Error("The Chat contribution changed.");
    const journal: ContextEditJournal = { operation: randomUUID(), generation: session.generation, entryId: snapshot.entryId, itemId: snapshot.itemId, recordId: snapshot.record.id, before: snapshot.before, messages, ...(partJson === undefined ? {} : { partJson }) };
    try {
      await session.conversation.commit(async (tx) => {
        if ((await tx.doc(LiveDoc, session.conversation.id)).run !== undefined || (await tx.doc(InboxDoc, session.conversation.id)).items.length !== 0) throw new Error("The agent is running or has queued input; wait before editing Chat.");
        if (await tx.latestEntryId(session.conversation.id) !== fresh.tail) throw new Error("The context changed while the editor was open.");
        await session.brain.beginChatEdit(journal, snapshot.record, text, now, snapshot.pin);
        await session.conversation.admit(tx, contextEditSubmission(journal));
      }, BACKGROUND_CONTEXT);
      await session.brain.finishPendingEdit(journal.operation);
    } catch (error) {
      const pending = await session.brain.readPendingEdit();
      if (pending?.operation === journal.operation) {
        try { await recoverContextEdit(session); return; }
        catch { throw new Error("The Chat edit was saved but needs recovery; reopen Carto before continuing."); }
      }
      throw error;
    }
  });
  omitQueues.set(session, operation);
  try { await operation; } finally { if (omitQueues.get(session) === operation) omitQueues.delete(session); }
}

async function omitOneNow(session: LiveSession, itemId: string): Promise<boolean> {
  await recoverContextEdit(session);
  const view = await session.conversation.context(BACKGROUND_CONTEXT);
  const removed = removedPartKeys(view.entries, session.generation);
  const changed = editedPartValues(view.entries, session.generation);
  for (const [index, entry] of view.entries.entries()) {
    const messages = view.contributions[index] ?? [];
    const prefix = `${session.generation}:${entry.id}:`;
    const partKey = itemId.startsWith(prefix) ? itemId.slice(prefix.length) : undefined;
    if (String(entry.id) !== itemId && partKey === undefined) continue;
    if (messages.length === 0) return false;

    // Pi edits a whole entry. A row can instead be one part of an assistant
    // message, so replace that contribution with its other parts intact.
    let replacement = messages;
    if (partKey === "x0" && messages.length === 1 && messages[0]?.role === "user") {
      replacement = [];
    } else if (partKey !== undefined && partKey !== "r") {
      let foundPart = false;
      replacement = messages.map((message) => {
        if (message.role !== "assistant") return message;
        const original = entry.model?.find((candidate) => candidate.role === "assistant");
        if (original === undefined) throw new Error("Cannot identify the original assistant message");
        const keys = stablePartKeys(original.content, message.content, removed.get(String(entry.id)) ?? new Set(), changed.get(String(entry.id)));
        const content = message.content.filter((_part, partIndex) => {
          if (keys[partIndex] !== partKey) return true;
          foundPart = true;
          return false;
        });
        return { ...message, content };
      });
      if (!foundPart) return false;
      replacement = replacement.filter((message) => message.role !== "assistant" || message.content.length > 0);
    } else if (partKey === "r" && !messages.some((message) => message.role === "toolResult")) {
      return false;
    } else {
      replacement = [];
    }

    const submission = await session.conversation.submit(
      {
        type: "write",
        entry: {
          kind: "carto.apply-now",
          data: { entry: String(entry.id), item: itemId },
          edits: [replacement.length === 0
            ? { target: entry.id, action: "omit" }
            : { target: entry.id, action: "replace", messages: replacement }],
        },
      },
      BACKGROUND_CONTEXT,
    );
    return (await submission.wait(BACKGROUND_CONTEXT)).status === "done";
  }
  return false;
}

/**
 * Apply a Brain record's archive or delete mark now (§4.1).
 *
 * The mark's own application, done at once: an archived record leaves the
 * Brain and enters the archive in one transaction, a deleted one leaves the
 * Brain and goes nowhere. Then the head is re-frozen for the generation that is
 * still open, because a Brain record is in the head and the model's view has to
 * change with the Brain — that rebuild is the whole cost of applying now, and
 * it is paid from the changed entry forward, never from the first byte.
 *
 * Nothing else moves. This is not a collapse: the store stays, the generation
 * stays, nothing is swept and no grace is spent.
 *
 * Returns whether a record was there to act on; false when it was already gone,
 * which is not an error — the person may have acted on it a moment ago.
 */
export async function applyRecordActionNow(
  session: LiveSession,
  brain: BrainStore,
  root: string,
  kind: "atlas" | "ledger" | "chat",
  id: string,
  action: "archive" | "delete",
): Promise<boolean> {
  if (kind === "chat") {
    const before = await brain.read();
    const record = before.chat.find((candidate) => candidate.id === id);
    if (record === undefined) return false;
    const entries = await sessionTranscript(session);
    if (record.author === "user") {
      const headIds = await readFile(snapshotPaths(root, session.generation).sidecar, "utf8")
        .then((text) => (JSON.parse(text) as { chat?: string[] }).chat ?? before.chat.map((record) => record.id))
        .catch(() => before.chat.map((record) => record.id));
      const bindings = personChatBindings(entries, before.chat, new Set(headIds));
      const entry = entries.find((candidate) => bindings.get(candidate.id) === id);
      if (entry !== undefined && !(await applyOmitNow(session, ephemeralItemId(session.generation, entry.id, "x0")))) return false;
    } else if (record.author === "agent" && id.startsWith("chat:")) {
      const callId = id.slice(5);
      for (const entry of entries) {
        const message = entry.model[0];
        if (message?.role !== "assistant") continue;
        const index = message.content.findIndex((part) => part.type === "toolCall" && part.id === callId && part.name === "chat");
        const key = entry.partKeys?.[index];
        if (index >= 0 && key !== undefined && !(await applyOmitNow(session, ephemeralItemId(session.generation, entry.id, key)))) return false;
      }
    }
  }
  const applied = await brain.applyRecordAction({ kind, id, action, generation: session.generation, now: Date.now() });
  if (!applied.found) return false;
  rewriteHeadSnapshot(root, session.generation, applied.brain, session.state.person, Date.now(), session.state.atlasMode);
  return true;
}

/** The model an item rebuilt for the archive is stamped with: the session's active one. */
function modelStampOf(session: LiveSession): { api: string; provider: string; model: string } {
  const active = session.state.activeModel;
  return session.state.modelStamp?.() ?? { api: "unknown", provider: active.provider, model: active.modelId };
}

/** Where the person found an ephemeral item: in the frozen head's Pinned part, or in the live body. */
export type EphemeralSource = "head" | "live";

/** What the person's action on one ephemeral item did. */
export type EphemeralActionResult =
  /** The item is not where the person pointed. */
  | "gone"
  /** Marked for deletion at the collapse. */
  | "marked"
  /** In the archive now; the collapse does not archive it again. */
  | "archived"
  /** Deleted now: it is not archived. */
  | "deleted"
  /** Copied to the archive, but the live item could not be removed. */
  | "copied"
  /** The live item could not be removed, so its pin is unchanged (an archive-now has already copied it). */
  | "not-removed";

/**
 * The person archives or deletes one ephemeral item, now or at the collapse
 * (§3.1, §4.1). Deleting at the collapse is a mark. Acting now removes the item
 * from the model's view, from its pin and from the released list, so the
 * collapse neither carries it nor archives it again; archive-now copies it to
 * the archive first. An item only the Brain holds (pinned in an earlier
 * generation) is archived from its pin, stamped with the active model, so the
 * person can restore it. `frozen` is the item as the frozen head shows it.
 */
export async function applyEphemeralActionNow(
  session: LiveSession,
  id: string,
  source: EphemeralSource,
  action: "archive" | "delete",
  now: boolean,
  frozen?: PinnedEphemeral,
): Promise<EphemeralActionResult> {
  const brain = session.brain;
  const at = Date.now();
  const before = await brain.read();
  const held = before.ephemera.find((pin) => pin.id === id);
  const released = before.releasedEphemera?.find((item) => item.id === id);
  if (action === "delete" && !now) {
    if (source === "head" && held === undefined && frozen === undefined) return "gone";
    await brain.apply({ kind: "ephemeral.delete-mark", id, marked: true }, at);
    return "marked";
  }
  const live = (await readGenerationEphemera(generationPaths(session.root, session.generation).store, session.generation)).find((candidate) => candidate.id === id);
  if (source === "head") {
    const item = held ?? released ?? frozen;
    if (item === undefined) return "gone";
    // Copy before omitting: an interrupted live write may leave a duplicate,
    // but never destroys the only copy.
    if (action === "archive") await brain.archiveEphemeral(live ?? archivedPinOf(item, modelStampOf(session), at), session.generation, at);
    if (live !== undefined && !(await applyOmitNow(session, id))) return "not-removed";
    let next = await brain.apply({ kind: "ephemeral.unpin", id, drop: true }, at);
    next = await brain.apply({ kind: "ephemeral.delete-mark", id, marked: false }, at);
    rewriteHeadSnapshot(session.root, session.generation, next, session.state.person, at, session.state.atlasMode);
    return action === "archive" ? "archived" : "deleted";
  }
  if (live === undefined) return "gone";
  if (action === "archive") await brain.archiveEphemeral(live, session.generation, at);
  if (!(await applyOmitNow(session, id))) return action === "archive" ? "copied" : "gone";
  await brain.apply({ kind: "ephemeral.delete-mark", id, marked: false }, at);
  if (held !== undefined) {
    const next = await brain.apply({ kind: "ephemeral.unpin", id, drop: true }, at);
    rewriteHeadSnapshot(session.root, session.generation, next, session.state.person, at, session.state.atlasMode);
  } else if (released !== undefined) {
    await brain.apply({ kind: "ephemeral.unpin", id, drop: true }, at);
  }
  return action === "archive" ? "archived" : "deleted";
}

/**
 * The person pins or unpins one ephemeral item (§3.2). Unpinning releases it,
 * whoever pinned it: the next collapse archives it (§3.1). Pinning keeps the
 * item as `candidate` gives it, the way the head or the live context shows it,
 * and takes it back out of the released list.
 *
 * A `read` of an Atlas node quotes a Brain record, not a file: a pin on the
 * quotation would be read again at the collapse as a file named `A3`, found
 * missing, and called stale. With `root` given, the person's pin goes on the
 * node instead, as `collapse`'s `keep` does (tools.ts), and a second press
 * takes it off; the result names the node.
 */
export async function togglePersonEphemeralPin(
  brain: Pick<BrainStore, "read" | "apply">,
  id: string,
  candidate: () => Promise<PinnedEphemeral | undefined>,
  now: number,
  root?: string,
): Promise<"unpinned" | "pinned" | "image" | "gone" | { atlas: string; pinned: boolean }> {
  const current = await brain.read();
  const held = current.ephemera.find((item) => item.id === id);
  if (held !== undefined) {
    await brain.apply({ kind: "ephemeral.unpin", id }, now);
    return "unpinned";
  }
  const item = await candidate();
  if (item === undefined) return "gone";
  if (item.containsImage) return "image";
  const quoted = root !== undefined && item.kind === "readResult" ? atlasNodeQuoted(root, current, item.entity?.path) : undefined;
  if (quoted !== undefined) {
    const pinning = current.atlas.find((node) => node.id === quoted.id)?.pinned !== "user";
    await brain.apply({ kind: "atlas.pin", id: quoted.id, pinned: pinning ? "user" : null, author: "user" }, now);
    return { atlas: quoted.handle, pinned: pinning };
  }
  await brain.apply({ kind: "ephemeral.pin", item: { ...item, pinned: "user" } }, now);
  return "pinned";
}

/**
 * What a pause did, in the words the person is shown (§9).
 *
 * `held` and `interrupted` are both real pauses: the first caught a live
 * response body and is still holding it, the second caught the run between
 * requests, so nothing is being read and nothing new may start. An `interrupted`
 * pause did cost the work in flight — that is the price of pausing between
 * requests rather than mid-reply, and it is said plainly rather than hidden.
 */
export interface PauseOutcome {
  /** Whether the agent is paused now. */
  readonly paused: boolean;
  /** False when the request changed nothing: the agent was already in that state. */
  readonly changed: boolean;
  /** The run is held mid-reply, and this same reply continues when it lets go. */
  readonly held: boolean;
  /** The run was caught between requests, so its work in flight was interrupted. */
  readonly interrupted: boolean;
  /** An unpause let a held reply go on, rather than merely letting the agent run again. */
  readonly resumed: boolean;
  /** How many messages of the person an unpause sent on, because the pause had ended the run they waited behind. */
  readonly released?: number;
  /** The run an unpause started, because the pause had ended the one before and nothing was waiting behind it. */
  readonly submission?: Awaited<ReturnType<typeof admitInput>>;
  /** One line, plain, for the transcript and the headless driver. */
  readonly line: string;
}

/**
 * Pause or unpause the agent (§9).
 *
 * Pausing is not an interrupt. When a response body is in flight the gate holds
 * it and the same reply goes on later, token for token; nothing is committed or
 * discarded, and the agent is not told. When nothing is in flight there is no
 * stream to hold, so the pause lands on the round of tool calls: the run is
 * interrupted where it stands, and nothing starts of its own accord while the
 * pause lasts.
 *
 * Unpausing lets the held body go on, or, where the pause ended the run, sends
 * what the person queued behind it; with nothing queued it starts the agent
 * again from a fresh state block, so the work the pause cut off goes on. The
 * agent rested while paused is a durable task, so its own timer is what wakes
 * it; nothing here starts work that neither of them asked for.
 */
/** Persist first so a failed write never silently changes the active mode. */
export function setProjectModes(session: LiveSession, update: Partial<ProjectSettings>): ProjectSettings {
  const settings = writeProjectSettings(session.root, update);
  session.state.readOnly = settings.readOnly;
  session.state.pathScope = settings.pathScope;
  session.state.skills = settings.skills;
  // Only the setting: the generation keeps its own snapshot (`sleep`) until
  // the next collapse builds one from this (§10).
  session.state.sleepSetting = settings.sleep;
  return settings;
}

export function togglePause(session: LiveSession, to?: boolean): Promise<PauseOutcome> {
  // One after the other: a second press can come before the first has stopped the run.
  const before = pausing.get(session);
  const turn = before === undefined ? pauseOrGoOn(session, to) : before.then(() => pauseOrGoOn(session, to));
  const over = turn.then(() => undefined, () => undefined).then(() => { if (pausing.get(session) === over) pausing.delete(session); });
  pausing.set(session, over);
  return turn;
}
const pausing = new WeakMap<LiveSession, Promise<void>>();

async function pauseOrGoOn(session: LiveSession, to?: boolean): Promise<PauseOutcome> {
  const paused = session.state.paused;
  const want = to ?? !paused;
  if (want === paused) {
    return {
      paused,
      changed: false,
      held: false,
      interrupted: false,
      resumed: false,
      line: paused ? "the agent is already paused" : "nothing is paused",
    };
  }
  session.state.paused = want;
  if (want) {
    if (session.freeze.freeze()) {
      return {
        paused: true,
        changed: true,
        held: true,
        interrupted: false,
        resumed: false,
        line: "paused: the agent is held in its stream, mid-sentence · ^v lets it continue · a line or command you send ends it",
      };
    }
    // Nothing to hold: the pause lands on the round of tool calls instead. The
    // run is read from the store, which is where a run exists — the same source
    // the interrupt uses — so the host keeps no second answer to "is it working".
    session.freeze.abandon();
    const live = await session.harness.snapshot(LiveDoc, session.conversation.id, BACKGROUND_CONTEXT);
    const interrupted = live?.run !== undefined;
    // Not when the run ended by itself just then: that work is over.
    if (interrupted) session.state.cutByPause = await interruptRun(session);
    return {
      paused: true,
      changed: true,
      held: false,
      interrupted,
      resumed: false,
      line: interrupted
        ? "paused: the agent is interrupted where it stands · ^v lets it go on"
        : "paused: the agent starts nothing of its own · ^v lets it go on",
    };
  }
  const resumed = session.freeze.resume();
  // With no stream to go on with, the pause ended the run, and what the person
  // sent behind it would wait for their next message.
  const released = resumed ? 0 : await releaseQueuedInputs(session);
  // Nothing was waiting: the work goes on from a fresh state block, as after a restart.
  const start = session.state.cutByPause === true && !resumed && released === 0;
  session.state.cutByPause = false;
  const submission = start ? await admitInput(session, STATE_BLOCK_MARKER, "followUp") : undefined;
  return {
    paused: false,
    changed: true,
    held: false,
    interrupted: false,
    resumed,
    released,
    ...(submission === undefined ? {} : { submission }),
    line: resumed ? "on again — the agent goes on with its stream" : start ? "on again — the agent goes on with its work" : released > 0 ? "on again — what you sent goes to the agent now" : "on again — the agent may work again",
  };
}

export interface ResumeOutcome {
  /**
   * - `"running"`: a run is already active (not held) — strict non-action.
   * - `"unpaused"`: a held mid-stream reply was unpaused without sending a state block.
   * - `"started"`: admitted `STATE_BLOCK_MARKER` to start/resume the agent without a person message.
   */
  readonly kind: "running" | "unpaused" | "started";
  readonly submission?: Awaited<ReturnType<typeof admitInput>>;
  readonly line: string;
}

/**
 * Start or resume the agent without sending a person message.
 *
 * - If held mid-stream (`^v`), unpauses the held stream without admitting a
 *   state block (sending a block would break the stream).
 * - If already running (and not paused/held), returns `"running"` as a strict
 *   non-action.
 * - Otherwise (idle, sleeping, stopped, or paused while idle), clears pause
 *   and the automatic-collapse stall guard, cancels any dormant `SleepTask`,
 *   and admits `STATE_BLOCK_MARKER` so the agent starts from a fresh
 *   `<carto-state>` with no Chat record written to the Brain.
 */
export async function resumeSession(session: LiveSession): Promise<ResumeOutcome> {
  await recoverContextEdit(session);
  if (session.state.paused && session.freeze.frozen()) {
    const outcome = await togglePause(session, false);
    return { kind: "unpaused", line: outcome.line };
  }
  const live = await session.harness.snapshot(LiveDoc, session.conversation.id, BACKGROUND_CONTEXT);
  if (live?.run !== undefined) {
    return { kind: "running", line: "already running" };
  }
  const wasPaused = session.state.paused;
  session.state.paused = false;
  session.state.cutByPause = false;
  session.state.rebuiltAutomatically = false;
  session.state.rebuiltLean = false;
  const submission = await admitInput(session, STATE_BLOCK_MARKER, "followUp");
  return {
    kind: "started",
    submission,
    line: wasPaused ? "resumed — state block sent" : "started — state block sent",
  };
}

/** Interrupt the current run at its Pi Durable boundary. No-op when idle. */
export async function interruptRun(session: LiveSession): Promise<boolean> {
  const live = await session.harness.snapshot(LiveDoc, session.conversation.id, BACKGROUND_CONTEXT);
  if (live?.run === undefined) return false;
  // abortTask joins the invocation. A frozen body can be waiting on our gate,
  // so initiate the abort and release that gate before waiting for the join.
  const abort = session.harness.abortTask(live.run.taskId, BACKGROUND_CONTEXT);
  if (session.freeze.frozen()) session.freeze.abandon();
  const result = await abort;
  await session.harness.waitForTask(live.run.taskId, BACKGROUND_CONTEXT);
  return result === "marked";
}

/** How many messages of the person wait in the session for a run to take them. */
export async function queuedInputs(session: LiveSession): Promise<number> {
  const inbox = await session.harness.snapshot(InboxDoc, session.conversation.id, BACKGROUND_CONTEXT);
  return (inbox?.items ?? []).filter((item) => item.mode !== "write").length;
}

/**
 * Send what the person queued behind a stopped or failed run. Pi's task abort ends the
 * run where it is and leaves the inbox as it was: nothing places a queued
 * message until the next input, which is how a message sent while the agent
 * was busy stayed stuck after a stop until a restart admitted one. A
 * `continue` places the queued items first and starts the run that answers
 * them. Returns how many person items were released: none when nothing is
 * queued, or when a run is already under way and will place them itself.
 */
export async function releaseQueuedInputs(session: LiveSession): Promise<number> {
  const queued = await queuedInputs(session);
  if (queued === 0) return 0;
  const live = await session.harness.snapshot(LiveDoc, session.conversation.id, BACKGROUND_CONTEXT);
  if (live?.run !== undefined) return 0;
  await session.conversation.submit({ type: "continue" }, BACKGROUND_CONTEXT);
  return queued;
}

/**
 * Stop the run because the person asked: what they had queued behind it is sent,
 * and the end of a pause does not start the stopped work again.
 */
export async function stopRun(session: LiveSession): Promise<{ interrupted: boolean; released: number }> {
  const interrupted = await interruptRun(session);
  session.state.cutByPause = false;
  return { interrupted, released: await releaseQueuedInputs(session) };
}

/** The transcript without state-block markers — what a person-facing view may show. */
/**
 * Put a restored ephemeral item back into the live context (§3.3).
 *
 * It goes back as the kind it was, as a passive entry in the conversation's own
 * store, which is where it came from — not in the Brain, which never held it.
 * Restoring does not pin it: the next collapse sweeps it again unless the person
 * pins it, and it goes back into the archive with its grace starting again.
 *
 * New archive rows retain the original Pi messages. A result is accompanied by
 * its call because Pi drops orphan results; a fresh call id avoids collisions.
 * Legacy rows without enough metadata are refused rather than lost.
 */
export async function restoreEphemeral(session: LiveSession, item: ArchivedItem): Promise<boolean> {
  const ephemeral = item.ephemeral;
  if (ephemeral === undefined) return false;
  let model: Message[];
  if (Array.isArray(ephemeral.model) && ephemeral.model.length > 0) {
    const saved = structuredClone(ephemeral.model) as Message[];
    if (ephemeral.kind === "personMessage") {
      if (saved.length !== 1 || saved[0]?.role !== "user") return false;
    } else if (ephemeral.kind === "reasoning" || ephemeral.kind === "plainText" || ephemeral.kind === "toolCall") {
      if (saved.length !== 1 || saved[0]?.role !== "assistant" || saved[0].content.length !== 1) return false;
      const expected = ephemeral.kind === "reasoning" ? "thinking" : ephemeral.kind === "plainText" ? "text" : "toolCall";
      if (saved[0].content[0]?.type !== expected) return false;
    } else {
      if (saved.length !== 2 || saved[0]?.role !== "assistant" || saved[1]?.role !== "toolResult") return false;
      if (saved[0].content.length !== 1 || saved[0].content[0]?.type !== "toolCall" || saved[0].content[0].id !== saved[1].toolCallId) return false;
    }
    const assistant = saved[0];
    if (assistant?.role === "assistant") {
      // Incomplete metadata in legacy or damaged rows is not safe to send.
      if (!assistant.api || !assistant.provider || !assistant.model || !assistant.usage || typeof assistant.timestamp !== "number") return false;
      const part = assistant.content[0];
      if (part?.type === "toolCall") {
        const id = `call_carto_${createHash("sha256").update(item.id).digest("hex").slice(0, 24)}`;
        part.id = id;
        const result = saved[1];
        if (result?.role === "toolResult") result.toolCallId = id;
      }
    }
    // A restored result is stored with the stamp it would have had if it had landed now:
    // the numbers the log gives the restored call and its result are the next ones.
    const [restoredCall, restoredResult] = saved;
    if (restoredCall?.role === "assistant" && restoredResult?.role === "toolResult" && restoredCall.content[0]?.type === "toolCall") {
      const numbering = new HandleNumbering(session.state.handleBase);
      for (const entry of await sessionTranscript(session)) numbering.feed({ id: entry.id, kind: entry.kind, model: entry.rawModel });
      const next = numbering.totals();
      const shell = restoredCall.content[0].name === "bash";
      const stamp = resultStamp(`${shell ? "S" : "R"}${next[shell ? "S" : "R"] + 1}`, restoredCall.content[0].name, `X${next.X + 1}`);
      restoredResult.content = [{ type: "text", text: stamp }, ...restoredResult.content];
      restoredResult.details = { ...(typeof restoredResult.details === "object" && restoredResult.details !== null ? restoredResult.details : {}), [STAMP_DETAILS_KEY]: stamp };
    }
    model = saved;
  } else if (ephemeral.kind === "personMessage") {
    model = [{ role: "user", content: ephemeral.text, timestamp: Date.now() }];
  } else {
    return false;
  }
  try {
    // Separate entries retain normal Context/sweep identity for the paired
    // call and result. Deterministic request ids make a partial retry safe.
    for (const [index, message] of model.entries()) {
      const submission = await session.conversation.submit(
        {
          type: "write",
          requestId: `carto.restore:${item.id}${model.length === 1 ? "" : `:${index}`}`,
          entry: { kind: "carto.restored", data: { archiveId: item.id }, model: [message] },
        },
        BACKGROUND_CONTEXT,
      );
      if ((await submission.wait(BACKGROUND_CONTEXT)).status !== "done") return false;
    }
    return true;
  } catch {
    // A conversation that will not take the write — it is closing, or busy in a
    // way that refuses one — leaves the item in the archive rather than losing
    // it, and the person is told by the caller.
    return false;
  }
}

/** The landed entries as the model receives them. The same array, read-only, until an entry is committed. */
export async function sessionTranscript(session: LiveSession): Promise<ReturnType<typeof transcriptOf>> {
  const view = await sharedContext(session.conversation);
  const known = transcripts.get(view);
  if (known !== undefined) return known;
  const entries = transcriptOf(session, view);
  for (const entry of entries) Object.freeze(entry);
  Object.freeze(entries);
  transcripts.set(view, entries);
  return entries;
}

const transcripts = new WeakMap<ContextView, ReturnType<typeof transcriptOf>>();

function transcriptOf(session: LiveSession, view: ContextView) {
  // The raw entries remain on disk after an apply-now edit. Views must show
  // the contributions Pi actually sends, not the superseded raw messages.
  const removed = removedPartKeys(view.entries, session.generation);
  const changed = editedPartValues(view.entries, session.generation);
  const chatIds = new Map<string, string>();
  for (const entry of view.entries) {
    if (entry.kind !== "carto.edit-chat" || entry.data === null || typeof entry.data !== "object" || Array.isArray(entry.data)) continue;
    const data = entry.data as { entry?: unknown; recordId?: unknown };
    if (typeof data.entry === "string" && typeof data.recordId === "string") chatIds.set(data.entry, data.recordId);
  }
  return view.entries.map((entry, index) => {
    const model = view.contributions[index] ?? [];
    const original = entry.model?.[0];
    const current = model[0];
    const partKeys = original?.role === "assistant" && current?.role === "assistant"
      ? stablePartKeys(original.content, current.content, removed.get(String(entry.id)) ?? new Set(), changed.get(String(entry.id)))
      : undefined;
    const chatId = current?.role === "user" ? chatIds.get(String(entry.id)) : undefined;
    const data = chatId === undefined ? entry.data : { ...(entry.data !== null && typeof entry.data === "object" && !Array.isArray(entry.data) ? entry.data : {}), chatRecordId: chatId };
    return { ...entry, data, model, rawModel: entry.model, partKeys };
  });
}

export async function closeLiveSession(session: LiveSession, requireCleanClose = false): Promise<void> {
  // The job table outlives this store at a collapse; its rests do not.
  session.state.restWatch?.disarmAll();
  await session.harness.close(BACKGROUND_CONTEXT);
  if (requireCleanClose) await session.database.close();
  else await session.database.close().catch(() => undefined);
}

/**
 * Close the session and stop its jobs, on the way out. The session closes
 * first, so the agent starts nothing more; it then waits for the commands
 * that still run, and stopping the jobs ends those.
 */
export async function closeWithJobs(session: LiveSession, jobs: JobTable, requireCleanClose = false): Promise<void> {
  const [closed] = await Promise.allSettled([closeLiveSession(session, requireCleanClose), stopAllJobs(jobs)]);
  if (closed.status === "rejected") throw closed.reason;
}

export interface CollapseOutcome {
  /** The fresh session on the new generation; the old session must not be used again. */
  readonly session: LiveSession;
  /** What collapse did: the new generation, the store it swept, and what the archive took and dropped. */
  readonly report: CollapseReport;
  /** Why the collapse happened: the agent's reason, or the person's act. */
  readonly reason: string;
  /** Person messages carried into the new generation instead of being lost with the old store. */
  readonly carried: number;
  /** The new generation was started on its own: the carried messages, or a state block. */
  readonly resumed: boolean;
  /** This collapse was a lean rebuild (§4, "Bounded"). */
  readonly lean: boolean;
  /** A lean rebuild: the agent's pins it removed, with their sizes. Empty for any other collapse. */
  readonly removedPins: readonly CollapseLogItem[];
}

/** How a collapse the agent or the model's limits asked for carries on afterwards. */
export interface CollapseFollow {
  /**
   * The collapse was not the person's act: the person's messages that never
   * got an answer go with it into the new generation, and the new generation
   * starts on its own, so nobody has to un-stick the agent.
   */
  readonly automatic?: boolean;
  /** Distinguish an agent `collapse` tool call from a forced automatic limit collapse. */
  readonly trigger?: "agent" | "automatic";
  /**
   * A lean rebuild (§4, "Bounded"): the last automatic rebuild got nowhere, so
   * every pin the agent placed is removed before the head is built, and the
   * agent is told which. Pins the person placed and Brain records stay. Only
   * with `automatic`. Absent: the session's own last verdict decides, so a
   * host that passes the verdict's reason and trigger needs nothing more.
   */
  readonly lean?: boolean;
}

/** The text of a user input, for the places that need to show or compare it. */
const inputText = userText;

/**
 * The person's messages a collapse would otherwise lose: those still queued in
 * the old store, and those of a run that failed — pi settles them unanswered and
 * the sweep archives them, so the rebuilt agent would never see what it was asked.
 */
async function unansweredInputs(session: LiveSession): Promise<Array<{ content: UserInput; whenBusy: "steer" | "followUp"; recordId?: string }>> {
  const carried: Array<{ content: UserInput; whenBusy: "steer" | "followUp"; recordId?: string }> = [];
  const records = (await session.brain.read()).chat;
  const head = await readFile(snapshotPaths(session.root, session.generation).sidecar, "utf8")
    .then((text) => (JSON.parse(text) as { chat?: string[] }).chat ?? records.map((record) => record.id))
    .catch(() => records.map((record) => record.id));
  const bindings = personChatBindings(await sessionTranscript(session), records, new Set(head));
  const live = await session.harness.snapshot(LiveDoc, session.conversation.id, BACKGROUND_CONTEXT);
  const failure = live?.runFailure;
  if (failure !== undefined && failure.reason === "model_error") {
    const view = await session.conversation.context(BACKGROUND_CONTEXT);
    for (const id of failure.inputs) {
      const submission = await session.harness.submission(id, BACKGROUND_CONTEXT);
      const record = submission === undefined ? undefined : await submission.status(BACKGROUND_CONTEXT);
      if (record === undefined || record.type !== "input" || record.entry === undefined) continue;
      const message = view.entries.find((entry) => entry.id === record.entry)?.model?.[0];
      if (message?.role !== "user" || isStateBlockText(inputText(message.content))) continue;
      const recordId = bindings.get(record.entry);
      carried.push({ content: withoutBlockPart(message.content), whenBusy: "followUp", ...(recordId === undefined ? {} : { recordId }) });
    }
  }
  const inbox = await session.harness.snapshot(InboxDoc, session.conversation.id, BACKGROUND_CONTEXT);
  for (const item of inbox?.items ?? []) {
    if (item.mode === "write") continue;
    const data = item.entry?.data as { chatRecordId?: unknown } | undefined;
    const recordId = typeof data?.chatRecordId === "string" ? data.chatRecordId : undefined;
    // A queued wake's block or delta is Carto's own, not a person's word; the
    // block a person's message carried is rebuilt fresh for the new generation.
    if (isStateBlockText(inputText(item.content))) continue;
    carried.push({ content: withoutBlockPart(item.content as unknown as UserInput), whenBusy: item.mode, ...(recordId === undefined ? {} : { recordId }) });
  }
  return carried;
}

/**
 * Collapse the live session (§4): interrupt the run at its boundary, close the
 * store, run the ceremony — freshness marks, new snapshot from the Brain, the
 * marks applied, the old store swept into the archive and deleted whole, the
 * archive's expired items dropped, VACUUM — and reopen on the new generation.
 * The person's path passes any reason (or none); no boundary, no warning. The
 * caller shows the plain report afterwards.
 *
 * An automatic collapse (the agent's, or one the model's limits forced) goes on
 * by itself: the person's unanswered messages are carried into the new
 * generation, and it starts on a state block when there are none. What the
 * agent had not written to the Brain is gone, as the person agreed.
 */
export async function collapseLiveSession(
  session: LiveSession,
  options: LiveSessionOptions,
  reason: string,
  ceremony: CollapseOptions = {},
  follow: CollapseFollow = {},
): Promise<CollapseOutcome> {
  await recoverContextEdit(session);
  const automatic = follow.automatic === true;
  const lean = automatic && (follow.lean ?? session.state.collapseLean === true);
  delete session.state.collapseLean;
  const trigger: CollapseTrigger = !automatic
    ? "person"
    : (follow.trigger ?? (reason === "the agent collapsed" ? "agent" : "automatic"));
  // Read before anything is withdrawn: aborting settles queued inputs, and the
  // sweep removes the store that holds the rest.
  const carry = automatic ? await unansweredInputs(session) : [];
  const paused = session.state.paused;
  const preCollapseEntries = await sessionTranscript(session).catch(() => []);
  const brainBefore = brainCountsOf(await options.brain.read());
  const snapshotMeta = {
    fromGeneration: session.generation,
    model: `${options.model.provider}/${options.model.modelId}`,
    contextWindow: session.state.contextWindow,
    lastReportedInput: session.state.lastReportedInput ?? null,
    lastReportedOutput: session.state.lastReportedOutput ?? 0,
    // Read before the sweep: the context that holds the later tool work goes with it.
    toolWorkSince: await toolWorkSinceReport(session.state),
    toolWorkAtLastReport: session.state.toolWorkAtLastReport,
    work: {
      requests: session.state.work.requests,
      steps: session.state.work.steps,
      startFill: session.state.work.startFill ?? null,
    },
    pendingWrites: session.state.pending.length,
    lastStateBlock: session.state.lastStateBlock ?? null,
    bodyEntries: collectCollapseBodyEntries(preCollapseEntries),
  };
  if (automatic) await session.conversation.abort(BACKGROUND_CONTEXT, { background: true });
  else await interruptRun(session);
  await closeLiveSession(session);
  // A lean rebuild (§4, "Bounded"): every pin the agent placed is removed from
  // the Brain, so this head and every later one is built without it. The
  // person's pins stay. The agent reads why, and what went, in a System Chat
  // record frozen into the new head.
  let removedPins: CollapseLogItem[] = [];
  let leanCeremony: CollapseOptions["lean"];
  if (lean) {
    // Nothing is written here: the collapse removes the pins and writes this
    // record in its own transaction, so a failed collapse leaves the Brain as it was.
    removedPins = await removedPinsOf(session.root, options.brain, session.state.person, session.state.atlasMode);
    const at = options.now?.() ?? Date.now();
    leanCeremony = {
      chat: { id: `chat:system-collapse:${snapshotMeta.fromGeneration}:${at}`, author: "system", text: leanRebuildText(reason, removedPins), createdAt: at, updatedAt: at },
    };
  } else if (trigger === "automatic") {
    // A forced automatic collapse (context overflow, declined compaction, or
    // recoverable length limit) happened without the agent calling `collapse`, so
    // record a System Chat message before freezing the new head: both the person
    // and the rebuilt agent see why the context reset.
    const at = options.now?.() ?? Date.now();
    const id = `chat:system-collapse:${snapshotMeta.fromGeneration}:${at}`;
    await options.brain.apply(
      {
        kind: "chat.record",
        record: {
          id,
          author: "system",
          text: `Automatic context collapse (${reason}). Rebuilt from the Brain.`,
          createdAt: at,
          updatedAt: at,
        },
      },
      at,
    );
  }
  // The Brain moves the marked records itself; what the new generation's frozen
  // prefill is built from is the Brain as it stands after that move (§3.3).
  // The head the next generation freezes names the same person every other
  // string names: one name, carried from the session that built it.
  // An unpinned item that only the Brain held is archived from its pin, and
  // its restore payload is stamped with the model in use (§3.1).
  const stamp = modelStampOf(session);
  let report: CollapseReport;
  try {
    report = await collapse(session.root, options.brain, {
      person: session.state.person,
      ...(session.state.atlasMode === undefined ? {} : { atlasMode: session.state.atlasMode }),
      model: stamp,
      carriedChatIds: carry.flatMap((input) => input.recordId === undefined ? [] : [input.recordId]),
      ...ceremony,
      ...(leanCeremony === undefined ? {} : { lean: leanCeremony }),
    });
  } catch (error) {
    // A failed collapse is logged too, so a stuck run can be read afterwards.
    appendCollapseLog(session.root, {
      kind: "failed",
      at: new Date(options.now?.() ?? Date.now()).toISOString(),
      fromGeneration: snapshotMeta.fromGeneration,
      trigger,
      reason,
      lean,
      error: error instanceof Error ? error.message : String(error),
    });
    throw error;
  }
  const brainAfter = brainCountsOf(await options.brain.read());
  // The job sweep (§5.3): every exited job leaves with the generation, except
  // a J the agent's `collapse` named in `keep`. It runs after the collapse has
  // committed, so a failed collapse removes nothing, and before the next
  // generation opens, so its first state block and the jobs view no longer
  // list them. Running jobs stay.
  const jobs = options.jobs ?? session.jobs;
  sweepExitedJobs(jobs, session.state.collapseKeepJobs ?? []);
  delete session.state.collapseKeepJobs;
  const next = await openLiveSession({ ...options, jobs });
  let resumed = false;
  if (automatic) {
    next.state.rebuiltAutomatically = true;
    // One lean rebuild per stall chain: if this generation also gets nowhere, the bound stops.
    next.state.rebuiltLean = lean;
    // A pause is the person's, and it outlives a collapse: nothing starts of its own.
    next.state.paused = paused;
    next.state.cutByPause = paused && carry.length === 0;
    // The person's own words are never held back by a pause, which only stops
    // the agent starting on its own; a state block is that, so it waits.
    if (carry.length === 0 && !paused) await admitInput(next, STATE_BLOCK_MARKER, "followUp");
    // The carried words start the run, so the first brings a fresh block with it.
    for (const [index, input] of carry.entries()) await admitInput(next, input.content, input.whenBusy, input.recordId, { block: index === 0 });
    resumed = carry.length > 0 || !paused;
  }
  const fillPercent = reportedFillPercent(snapshotMeta.lastReportedInput ?? undefined, snapshotMeta.lastReportedOutput, snapshotMeta.toolWorkSince, snapshotMeta.contextWindow);
  appendCollapseLog(session.root, {
    ...(lean ? { kind: "lean" as const, removedPins } : {}),
    at: new Date(options.now?.() ?? Date.now()).toISOString(),
    fromGeneration: snapshotMeta.fromGeneration,
    toGeneration: report.generation,
    trigger,
    reason,
    model: snapshotMeta.model,
    contextWindow: snapshotMeta.contextWindow,
    lastReportedInput: snapshotMeta.lastReportedInput,
    lastReportedOutput: snapshotMeta.lastReportedOutput,
    toolWorkSince: snapshotMeta.toolWorkSince,
    toolWorkAtLastReport: snapshotMeta.toolWorkAtLastReport,
    fillPercent,
    work: snapshotMeta.work,
    pendingWrites: snapshotMeta.pendingWrites,
    brainBefore,
    brainAfter,
    swept: report.swept ?? null,
    archivedCount: report.archived.length,
    droppedCount: report.dropped.length,
    carried: automatic ? carry.length : 0,
    resumed,
    lastStateBlock: snapshotMeta.lastStateBlock,
    bodyEntries: snapshotMeta.bodyEntries,
  });
  // Opening retries committed ephemeral restores and acknowledges each one
  // only after placement. Do not submit the report's items a second time.
  return { session: next, report, reason, carried: automatic ? carry.length : 0, resumed, lean, removedPins };
}

/**
 * The tool work that arrived after the last provider report. `toolWorkAtLastReport`
 * is the baseline: the tool work the reported input already holds. Only the
 * difference is new, as in the state block (`toolWorkSince`).
 */
async function toolWorkSinceReport(state: Pick<LiveSessionState, "readContextMessages" | "toolWorkAtLastReport">): Promise<number> {
  const read = state.readContextMessages;
  if (read === undefined) return 0;
  try {
    return Math.max(0, splitContextMessages(await read()).toolWorkTokens - state.toolWorkAtLastReport);
  } catch {
    return 0;
  }
}

/**
 * The fill at a collapse, in percent of the window; null when unknown. It is
 * the state block's own figure (`estimatedContextTokens`): the provider's last
 * report, input and output, plus the tool work since. The baseline is never
 * added: the reported input already contains it.
 */
export function reportedFillPercent(input: number | undefined, output: number, toolWorkSince: number, window: number): number | null {
  if (input === undefined || window <= 0) return null;
  return Math.round(((input + output + toolWorkSince) / window) * 100);
}

export interface SwitchModelResult {
  readonly model: ModelRef;
  readonly changed: boolean;
  readonly contextWindow: number;
}

/**
 * Switch the live session's active model.
 *
 * Updating `AgentDoc` via `conversation.configure({ model })` leaves an
 * in-flight stream undisturbed and takes effect on the next request. A
 * per-session lookup also reconciles a prepared llama-swap checkpoint with the
 * selection when that next request starts, including after a restart.
 */
export async function switchSessionModel(
  session: LiveSession,
  models: Models,
  model: ModelRef,
): Promise<SwitchModelResult> {
  const resolved = models.getModel(model.provider, model.modelId);
  if (resolved === undefined) {
    throw new Error(`Model "${model.provider}/${model.modelId}" is not in the provider catalog.`);
  }
  const current = (await session.conversation.agent(BACKGROUND_CONTEXT)).model;
  const changed = current?.provider !== model.provider || current?.modelId !== model.modelId;
  if (changed) {
    await session.conversation.configure({ model }, BACKGROUND_CONTEXT);
  }
  session.state.activeModel = { ...model };
  session.state.contextWindow = resolved.contextWindow;
  session.state.desiredMaxOutput = resolved.maxTokens;
  return {
    model,
    changed,
    contextWindow: resolved.contextWindow,
  };
}



