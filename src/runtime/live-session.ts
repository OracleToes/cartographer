// -> ADR-0006 -- §1: one store for each generation, found at every open
import { leadingBlockPart, personChatBindings, personStamp, userText, withoutBlockPart } from "../domain/chat-identity.js";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createHash, randomUUID } from "node:crypto";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { SpillExecutionEnv, removeStaleSpillFolders } from "./spill.js";
import {
  createRegistry,
  Harness,
  InboxDoc,
  type EntryDraft,
  LiveDoc,
  type ContextView,
  type Conversation,
  type EntryId,
  type HarnessOptions,
  type ModelRef,
  type Cursor,
  type SubmissionId,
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
  // -> ADR-0006 -- §4: a test wakes a durable rest without waiting its seconds
  /** Arms the harness's timers and returns their cancel. Default: `setTimeout`. */
  setTimer?: (callback: () => void, delayMs: number) => () => void;
  /** The project root; `openLiveSession` resolves it. */
  root: string;
  /** The open Brain. The session reads and applies through it; the caller owns its lifecycle. */
  brain: BrainStore;
  /** pi-ai model access, e.g. createModels() with a provider set. */
  models: Models;
  model: ModelRef;
  // -> ADR-0006 -- §16: `cli.ts` decides the name once
  /** What the agent calls the person. Absent: the account that launched Carto. */
  person?: string;
  /** Context fill (1–100) from which the state says `[COLLAPSE NEEDED]`. Default: 75. */
  collapseWarningPercent?: number;
  /** How long a bash call waits when it names no `wait`, in seconds. */
  bashTimeoutSeconds?: number;
  /** The longest `wait` a bash call may ask for, in seconds. */
  bashMaxWaitSeconds?: number;
  /** Minutes between the footer's reminders that a job is still running (default 5). */
  jobReminderMinutes?: number;
  // -> ADR-0008 -- §1: the config's default is applied by the caller, not here
  /** How the head shows the Atlas: "full" or "index". Absent: "full". Carto's cli always names one. */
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
  /** The Brain this session reads and writes. A message of the person is recorded there as it is sent. */
  readonly brain: BrainStore;
  /** Persistent piped processes owned by the host; survives collapse. */
  readonly jobs: JobTable;
  /** The session's clock, so a record the host writes is stamped the way the tools stamp theirs. */
  readonly now: () => number;
  // -> SPEC.md -- §11: state is one explicit value
  /** The mutable present, read and set by the hooks, the tools and the hosts. */
  readonly state: LiveSessionState;
  /** The gate that every model response body passes through; `^v` holds it. */
  readonly freeze: StreamFreeze;
  /** The reason of the requested collapse, or null. Takes the request without judging it. */
  takeCollapseRequest(): string | null;
  // -> ADR-0006 -- §9: taken before the first await, so one request is judged once
  /** Takes the requested collapse and judges it. A "stop" is in the collapse log when this returns. */
  reviewCollapseRequest(): Promise<CollapseVerdict>;
}

// -> SPEC.md -- §4: the bound on automatic collapse
/** What a requested collapse comes to, once the bound has judged it. */
export type CollapseVerdict =
  | { readonly kind: "none" }
  /** `lean`: rebuild without the agent's pins, because the last automatic rebuild got nowhere. */
  | { readonly kind: "collapse"; readonly reason: string; readonly trigger: "agent" | "automatic"; readonly lean?: true }
  | { readonly kind: "stop"; readonly reason: string; readonly explanation: string; readonly largest: readonly CollapseLogItem[] };

/** How many of the largest head items a stop names. */
const STALL_LISTED = 5;

/** One head item as the person reads it: handle or path, kind, size, and whether the pin is theirs. */
function personItemLine(item: CollapseLogItem): string {
  return `- ${item.name} · ${item.kind} · ${sizeOf(item)}${item.pinnedByPerson === true ? " (your pin)" : ""}`;
}

/** An item's size as a line reads it: `~1,234 tokens`, or `size unknown` when the forecast could not count it. */
const sizeOf = (item: CollapseLogItem): string => (item.tokens === undefined ? "size unknown" : `~${thousands(item.tokens)} tokens`);

/** A head cost as the collapse log and the person read it. */
function logItemOf(cost: HeadCost): CollapseLogItem {
  return { name: cost.name, kind: cost.kind, tokens: cost.tokens, ...(cost.fixed?.startsWith("pinned by ") === true ? { pinnedByPerson: true as const } : {}) };
}

// -> SPEC.md -- §4: what the person reads at a stop
/** `afterLean`: the stalled head was itself built without the agent's pins. `largest`: largest first. */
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

// -> SPEC.md -- §4: what the agent reads in the head after a lean rebuild
/** The text of the System Chat record. `removed`: the agent's pins that Carto took away. */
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

// -> ADR-0006 -- §9: the caller then names nothing, and neither the collapse nor the stop fails
/** What the head would hold after a collapse now, unit by unit. Undefined when it cannot be worked out. */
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

// -> ADR-0006 -- §9: a forecast that fails or misses a pin must not leave the list empty
/** The pins a lean rebuild removes. Empty when the agent has none, or the Brain cannot be read. */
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

// -> ADR-0006 -- §9: read from the Brain, so a failed forecast hides no pin
/** Whether a collapse would carry a pin of the agent. False when the Brain cannot be read. */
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

  // -> ADR-0006 -- §1: a crash reopens the identical bytes, and only without a live one the Brain builds the next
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
  // -> ADR-0006 -- §1: read from the sidecar, never from the settings of now
  const facts = readGenerationFacts(paths.sidecar);
  if (options.scratch?.on === true && options.scratch.scratchDir !== undefined) {
    await removeStaleSpillFolders(join(options.scratch.scratchDir, "spills"), generation);
  }
  const frozenText = await readFile(paths.markdown, "utf8");
  // -> ADR-0006 -- §1: never from a scan of the raw text, where another line could look the same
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
  // -> ADR-0008 -- §2: 0 is an unknown window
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
    // -> SPEC.md -- §5.4: the numbers start above every one an earlier generation used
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

  // -> ADR-0008 -- §9: one gate for each session, made before the harness can send a request
  const freeze = createStreamFreeze();
  // -> ADR-0008 -- §8: the unload is under the gate, and the next request waits for it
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
      // -> ADR-0006 -- §2: queued messages land as one batch, by the person's decision
      settings: { steeringMode: "all", followUpMode: "all" },
      ...(options.onReport === undefined ? {} : { onReport: options.onReport }),
    }, BACKGROUND_CONTEXT);
    const agent = {
      model: modelRef,
      // -> SPEC.md -- §4: only a collapse rebuilds the context, never pi
      compaction: { enabled: false },
      cwd: root,
    };
    const conversation = await harness.root(BACKGROUND_CONTEXT, { agent });
    // -> ADR-0006 -- §1: looks needless, must stay: a store that exists keeps its old model
    const persisted = (await conversation.agent(BACKGROUND_CONTEXT)).model;
    if (persisted?.provider !== modelRef.provider || persisted?.modelId !== modelRef.modelId) {
      await conversation.configure({ model: modelRef }, BACKGROUND_CONTEXT);
    }
    // -> ADR-0006 -- §1: the reported usage is in pi's context, so the bar needs no estimate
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
    // -> ADR-0006 -- §1: a block without a snapshot ends the search, and that is honest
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
    // -> ADR-0006 -- §4: the job table tells the store, and the store wakes the rest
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
        // -> ADR-0006 -- §9: a second call during the awaits finds nothing asked
        const reason = state.collapseRequested;
        const trigger = state.collapseTrigger;
        state.collapseRequested = null;
        state.collapseTrigger = null;
        delete state.collapseLean;
        if (reason === null) return { kind: "none" };
        const resolvedTrigger: "agent" | "automatic" = trigger ?? (reason === "the agent collapsed" ? "agent" : "automatic");
        // -> SPEC.md -- §4: a rebuilt generation that got nowhere is the loop to break
        if (state.rebuiltAutomatically && !generationProgressed(state.work, state.collapseWarningPercent)) {
          // -> SPEC.md -- §4: a withdrawn request takes the jobs in its `keep` with it
          delete state.collapseKeepJobs;
          // -> ADR-0006 -- §9: read before the awaits, because the person's message can change it
          const afterLean = state.rebuiltLean;
          // -> ADR-0006 -- §9: the person spoke while the Brain was read, and that ends the chain
          const overtaken = (): boolean => !state.rebuiltAutomatically;
          // -> SPEC.md -- §4: the agent's pins are the usual cause, and go once in a chain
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
    state.onRunFailed = () => {
      // -> ADR-0006 -- §5: when this fails the message stays queued, and is not lost
      void releaseQueuedInputs(session).catch(() => undefined);
    };
    state.loadPromptItems = async () => promptItemsOf(await sessionTranscript(session), generation, state.handleBase);
    state.refreshHeadEphemera = async () => {
      // -> ADR-0006 -- §6: a head frozen again is taken over at the next request, not halfway through one
      const snapshot = await readFile(paths.sidecar, "utf8").then((text) => JSON.parse(text) as { ephemeralItems?: Array<{ handle: string; item: import("../domain/records.js").PinnedEphemeral }> }).catch(() => ({ ephemeralItems: undefined }));
      if (snapshot.ephemeralItems === undefined) return; // legacy or temporarily unreadable sidecar
      state.headEphemera = new Map(snapshot.ephemeralItems.map(({ handle, item }) => [handle, item]));
    };
    await recoverContextEdit(session);
    harness.resume();
    // -> ADR-0006 -- §4: after a restart the job is gone, so the rest must wake and say so
    const resting = (await harness.snapshot(RestDoc, conversation.id, BACKGROUND_CONTEXT))?.active;
    if (typeof resting === "number") {
      const record = await harness.getTask(resting as TaskId, BACKGROUND_CONTEXT);
      const input = record?.input as { job?: unknown; until?: unknown } | undefined;
      if (record?.kind === "carto.sleep" && record.state.status === "sleeping" && typeof input?.job === "string") {
        restWatch.arm(resting, { job: input.job, ...(typeof input.until === "string" ? { until: input.until } : {}) });
      }
    }
    // -> ADR-0006 -- §7: only restores that a collapse committed; an active run puts them off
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

// -> ADR-0006 -- §4: a rest is a background task, and is not waited for
/** Resolves when the runs and the tasks they started have ended, background tasks left out. */
export async function waitForRunEnd(session: LiveSession): Promise<void> {
  await session.conversation.waitForIdle(BACKGROUND_CONTEXT);
}

// -> SPEC.md -- §3.2: a rule is pinned in the same write, so the agent has no moment to mark it
/** Sends what the person says now. `rule`: as a standing rule. The submission settles with its run. */
export async function submitInput(session: LiveSession, text: UserInput, whenBusy: "steer" | "followUp" = "followUp", options: { rule?: boolean } = {}) {
  await recoverContextEdit(session);
  // -> ADR-0006 -- §3: the person's word ends the chain of stalled collapses
  session.state.rebuiltAutomatically = false;
  session.state.rebuiltLean = false;
  // -> ADR-0006 -- §3: a used nudge is not carried into a new direction
  session.state.plainTextPending = false;
  session.state.chatCalledThisRun = false;
  session.state.textNudgeGiven = false;
  // -> ADR-0006 -- §3: this run takes up the work that a pause had ended
  session.state.cutByPause = false;
  // -> ADR-0006 -- §3: text written before this message is no answer to it
  session.state.unsentText = 0;
  session.state.restRefused = false;
  // -> ADR-0002 -- §8: a long wait returns, so a steer is read at the next boundary
  if (whenBusy === "steer") endLongWaits(session.jobs);
  // -> ADR-0006 -- §3: recorded as it is sent; a message carried over a collapse does not pass here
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

/** The message of a `/rule <message>` line: empty when there is none, undefined for any other line. */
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

// -> SPEC.md -- §7: a skill called once: its page is an ephemeral item, not Chat and not in the head
/** Sends the skill's page and then the message, which the agent reads in this order. */
export async function submitSkillInput(session: LiveSession, skill: Skill, text: UserInput, whenBusy: "steer" | "followUp" = "followUp") {
  await recoverContextEdit(session);
  if (whenBusy === "steer") endLongWaits(session.jobs);
  // -> ADR-0006 -- §3: not waited for, because nothing places the page once its run is stopped
  await session.conversation.submit(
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
  return submitInput(session, text, whenBusy);
}

/** A fresh full block; undefined when this session has no renderer. Never throws. */
async function renderBlockFor(session: LiveSession): Promise<{ text: string; snapshot?: import("../domain/state-footer.js").StateSnapshot | undefined } | undefined> {
  return session.state.renderBlock?.();
}

/** A delta for a person's message, a full block without a baseline, undefined without a renderer. */
async function renderPersonTurnFor(session: LiveSession): Promise<{ text: string; snapshot?: import("../domain/state-footer.js").StateSnapshot | undefined } | undefined> {
  return session.state.renderTurnStart !== undefined ? session.state.renderTurnStart() : session.state.renderBlock?.();
}

/** Puts `text` in place of the person's text parts. Carto's leading parts and other kinds of part stay. */
function withPersonText<T extends string | Array<{ type: string; text?: string }>>(content: T, text: string): T {
  if (typeof content === "string") return text as T;
  // -> withoutBlockPart -- the block or delta, then the handle stamp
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

/** The handle stamp for a person's Chat record; undefined without a handle, or when the Brain cannot be read. */
async function stampFor(session: LiveSession, recordId: string): Promise<string | undefined> {
  // -> ADR-0006 -- §2: a message goes in without its stamp rather than not at all
  try {
    const brain = await session.brain.read();
    const record = brain.chat.find((candidate) => candidate.id === recordId);
    const handle = record === undefined ? undefined : handleOf(brain.handles, "chat", recordId);
    return record === undefined || handle === undefined ? undefined : personStamp(handle, session.state.person, record.createdAt);
  } catch {
    return undefined;
  }
}

/** The last admission of each session; the next one waits for it. */
const admissionQueues = new WeakMap<LiveSession, Promise<unknown>>();

// -> ADR-0006 -- §2: one at a time, because a delta compares with the one admitted before
/** Admits an input without treating it as the person's new word. `block`: bring the state if no run is active. */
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
  // -> ADR-0006 -- §2: the state and the person's words are one entry, so they land together
  const isStart = text === STATE_BLOCK_MARKER;
  const idle = !isStart && options.block === true
    && (await session.harness.snapshot(LiveDoc, session.conversation.id, BACKGROUND_CONTEXT))?.run === undefined;
  const rendered = isStart ? await renderBlockFor(session) : idle ? await renderPersonTurnFor(session) : undefined;
  // -> ADR-0006 -- §2: the handle is written once, so every later request repeats the same bytes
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
  // -> ADR-0006 -- §4: the message and the end of the rest are one commit
  const { id, oldTasks } = await session.conversation.commit(async (tx) => {
    const rest = await tx.doc(RestDoc, session.conversation.id);
    const oldTasks: TaskId[] = [];
    if (rest.active !== null) oldTasks.push(rest.active as TaskId);
    if (rest.legacyAllowed) {
      // -> ADR-0006 -- §4: a session of an older version may hold rests that no document names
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
  // -> ADR-0006 -- §4: only frees the task: the commit above already keeps it from starting a run
  await Promise.all(oldTasks.map((id) => session.harness.abortTask(id, BACKGROUND_CONTEXT).catch(() => undefined)));
  const submission = await session.harness.submission(id, BACKGROUND_CONTEXT);
  if (submission === undefined) throw new Error("The admitted message is missing");
  return submission;
}

/** The last edit of each session's live context; the next one waits for it. */
const omitQueues = new WeakMap<LiveSession, Promise<unknown>>();

/** Takes an item out of the model's view now. False when it is not there, or pi did not place the edit. */
export async function applyOmitNow(session: LiveSession, itemId: string): Promise<boolean> {
  // -> ADR-0006 -- §6: two quick edits must not bring back what the first removed
  const previous = omitQueues.get(session) ?? Promise.resolve();
  const operation = previous.catch(() => undefined).then(() => omitOneNow(session, itemId));
  omitQueues.set(session, operation);
  try {
    return await operation;
  } finally {
    if (omitQueues.get(session) === operation) omitQueues.delete(session);
  }
}

/** One live item as the editor got it. `expected`: the JSON of pi's exact contribution at that moment. */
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
      return withPin({ ...base, kind: "call", text: `${JSON.stringify(part.arguments, null, 2)}\n` }, "toolCall", `${part.name} ${JSON.stringify(part.arguments)}`);
    }
    break;
  }
  throw new Error("The selected live item is no longer available for editing.");
}

// -> ADR-0006 -- §6: the other parts and the part's own key stay
/** Edits a live item and its pin. Throws when the item, the pin or the context changed meanwhile. */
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
      // -> ADR-0006 -- §6: the editor never showed the footer, and it stays last
      const stored = appendFooter(text, footerOfParts(message.content, { details: message.details }));
      // -> ADR-0006 -- §6: the editor never showed the stamp, and it stays first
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

/** The Brain record and the exact live contribution it names, as the editor got them. */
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
  const [candidate] = candidates;
  if (candidate === undefined || candidates.length !== 1) throw new Error("The live Chat contribution cannot be identified unambiguously.");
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

// -> ADR-0006 -- §6: a `chat` call is edited through its record, not through a pin on a copy
/** The Brain record of a live `chat` call; undefined for any other item. */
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

// -> ADR-0006 -- §6: a journal finishes an edit that was cut off between the two stores
/** Finishes a journaled edit. Throws, and keeps the journal and both copies, when that is not safe. */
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

    // -> ADR-0006 -- §6: pi edits a whole entry, and a row can be one part of it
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

// -> ADR-0006 -- §6: the head is written again, because the model's view changes with the Brain
/** Archives or deletes a Brain record now. False when it is already gone, or its live text could not be removed. */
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
  /** The item is not where the person pointed, or a live item to delete could not be removed. */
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

// -> ADR-0006 -- §8: the collapse must neither carry the item nor archive it again
/** Archives an item now, or deletes it: `now` false is a mark. `frozen`: the item as the head shows it. */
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
    // -> ADR-0006 -- §8: copy first: a write that is cut off may leave a duplicate, never nothing
    if (action === "archive") await brain.archiveEphemeral(live ?? archivedPinOf(item, modelStampOf(session)), session.generation, at);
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

// -> ADR-0006 -- §8: a read of an Atlas node pins the node, or it would come back as a stale file
/** Pins or unpins one item for the person. `candidate`: the item as the head or the live context shows it. */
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

// -> ADR-0006 -- §5: `held` and `interrupted` are both pauses, and the second costs work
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
  /** How many queued inputs an unpause sent on, because the pause had ended the run they waited behind. */
  readonly released?: number;
  /** The run an unpause started: the pause had ended the one before, and nothing was waiting. */
  readonly submission?: Awaited<ReturnType<typeof admitInput>>;
  /** One line, plain, for the transcript and the headless driver. */
  readonly line: string;
}

// -> SPEC.md -- §6.1: saved first, so a write that fails leaves the live modes unchanged
export function setProjectModes(session: LiveSession, update: Partial<ProjectSettings>): ProjectSettings {
  const settings = writeProjectSettings(session.root, update);
  session.state.readOnly = settings.readOnly;
  session.state.pathScope = settings.pathScope;
  session.state.skills = settings.skills;
  // -> SPEC.md -- §10: this generation keeps the setting it was built with
  session.state.sleepSetting = settings.sleep;
  return settings;
}

// -> ADR-0006 -- §5: a held reply goes on token for token; with nothing to hold the run ends
/** Pauses the agent or lets it go on. Without `to` it toggles. */
export function togglePause(session: LiveSession, to?: boolean): Promise<PauseOutcome> {
  // -> ADR-0006 -- §5: a second press can come before the first has stopped the run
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
        line: "paused: the agent is held in its stream, mid-sentence · ^v lets it continue · a line you send ends the pause",
      };
    }
    // -> ADR-0006 -- §5: nothing to hold, and the store alone says whether there is a run
    session.freeze.abandon();
    const live = await session.harness.snapshot(LiveDoc, session.conversation.id, BACKGROUND_CONTEXT);
    const interrupted = live?.run !== undefined;
    // -> ADR-0006 -- §5: a run that ended by itself just then was not cut off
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
  // -> ADR-0006 -- §5: what the person sent would otherwise wait for their next message
  const released = resumed ? 0 : await releaseQueuedInputs(session);
  // -> ADR-0006 -- §5: the work that was cut off goes on from a fresh state block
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

// -> ADR-0006 -- §5: the message first, so that it joins the run of the held reply
/** Sends a message and ends a pause with it. "now" stops the run. */
export async function sendAndGoOn<T>(session: LiveSession, how: "now" | "steer" | "followUp", send: () => Promise<T>): Promise<T> {
  // -> ADR-0006 -- §5: a pause that is still stopping the run would mark its work as cut off after this
  await pausing.get(session);
  if (how === "now") await interruptRun(session);
  if (!session.state.paused) return send();
  if (!session.freeze.frozen()) {
    // -> ADR-0006 -- §5: nothing is released, because the message takes along what is queued
    session.state.paused = false;
    try {
      return await send();
    } catch (error) {
      session.state.paused = true;
      throw error;
    }
  }
  const sent = await send();
  await togglePause(session, false);
  return sent;
}

export interface ResumeOutcome {
  /** "running": nothing was done. "unpaused": a held reply goes on. "started": a state block was admitted. */
  readonly kind: "running" | "unpaused" | "started";
  readonly submission?: Awaited<ReturnType<typeof admitInput>>;
  readonly line: string;
}

// -> ADR-0006 -- §5: a held reply only goes on, because a state block would break it
/** Starts or resumes the agent without a message. Nothing happens while a run is active and not held. */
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

/** Stops the run and waits for its end. False when there was none, or it had just ended by itself. */
export async function interruptRun(session: LiveSession): Promise<boolean> {
  const live = await session.harness.snapshot(LiveDoc, session.conversation.id, BACKGROUND_CONTEXT);
  if (live?.run === undefined) return false;
  // -> ADR-0006 -- §5: abort first, then open the gate, and only then wait: a held reply blocks the end
  const abort = session.harness.abortTask(live.run.taskId, BACKGROUND_CONTEXT);
  if (session.freeze.frozen()) session.freeze.abandon();
  const result = await abort;
  await session.harness.waitForTask(live.run.taskId, BACKGROUND_CONTEXT);
  return result === "marked";
}

/** How many inputs wait in the session for a run to take them; writes to the context do not count. */
export async function queuedInputs(session: LiveSession): Promise<number> {
  const inbox = await session.harness.snapshot(InboxDoc, session.conversation.id, BACKGROUND_CONTEXT);
  return (inbox?.items ?? []).filter((item) => item.mode !== "write").length;
}

/** A message of the person that waits in the session for a run to take it. */
export interface QueuedMessage {
  readonly id: SubmissionId;
  readonly content: UserInput;
  readonly whenBusy: "steer" | "followUp";
  readonly recordId?: string;
}

/** The person's messages among `queuedInputs`, in the order in which they were sent. */
export async function queuedMessages(session: LiveSession): Promise<QueuedMessage[]> {
  const inbox = await session.harness.snapshot(InboxDoc, session.conversation.id, BACKGROUND_CONTEXT);
  return (inbox?.items ?? []).flatMap((item) => {
    // -> ADR-0006 -- §10: a queued wake is Carto's own, and no message
    if (item.mode === "write" || isStateBlockText(inputText(item.content))) return [];
    const recordId = (item.entry?.data as { chatRecordId?: unknown } | undefined)?.chatRecordId;
    return [{ id: item.id, content: item.content as unknown as UserInput, whenBusy: item.mode, ...(typeof recordId === "string" ? { recordId } : {}) }];
  });
}

// -> ADR-0006 -- §13: the store decides whether a run or the person was first
/** Takes back a queued message and its Chat record. False when a run has it already. */
export async function dropQueuedMessage(session: LiveSession, message: QueuedMessage): Promise<boolean> {
  const submission = await session.harness.submission(message.id, BACKGROUND_CONTEXT);
  if (submission === undefined || (await submission.abort(BACKGROUND_CONTEXT)) !== "aborted") return false;
  const { recordId } = message;
  if (recordId !== undefined && (await session.brain.read()).chat.some((record) => record.id === recordId)) {
    await session.brain.apply({ kind: "delete", target: "chat", id: recordId }, session.now());
  }
  return true;
}

/** Makes a queued message a steer, so that the run takes it at its next step. False when a run has it already. */
export async function steerQueuedMessage(session: LiveSession, message: QueuedMessage): Promise<boolean> {
  const moved = await session.conversation.commit(async (tx) => {
    const item = (await tx.doc(InboxDoc, session.conversation.id)).items.find((candidate) => candidate.id === message.id);
    if (item === undefined || item.mode === "write") return false;
    item.mode = "steer";
    return true;
  }, BACKGROUND_CONTEXT);
  // -> ADR-0002 -- §8: a long wait returns, so a steer is read at the next boundary
  if (moved) endLongWaits(session.jobs);
  return moved;
}

// -> SPEC.md -- §10: a rest with a time, on a job or not, ends by itself
/** Whether a rest is pending that ends without the person. A rest with no time is not stored, and is none. */
export async function restsWithTime(session: LiveSession): Promise<boolean> {
  return typeof (await session.harness.snapshot(RestDoc, session.conversation.id, BACKGROUND_CONTEXT))?.active === "number";
}

// -> ADR-0006 -- §5: pi leaves the queue lying when a run is stopped or fails
/** Starts a run for what is queued and returns how many; 0 when nothing is, or a run is active and takes it. */
export async function releaseQueuedInputs(session: LiveSession): Promise<number> {
  const queued = await queuedInputs(session);
  if (queued === 0) return 0;
  const live = await session.harness.snapshot(LiveDoc, session.conversation.id, BACKGROUND_CONTEXT);
  if (live?.run !== undefined) return 0;
  await session.conversation.submit({ type: "continue" }, BACKGROUND_CONTEXT);
  return queued;
}

// -> SPEC.md -- §9: a run the person stops stays stopped, and what they queued is sent
/** Stops the run because the person asked. `released`: how many queued inputs were sent on. */
export async function stopRun(session: LiveSession): Promise<{ interrupted: boolean; released: number }> {
  const interrupted = await interruptRun(session);
  session.state.cutByPause = false;
  return { interrupted, released: await releaseQueuedInputs(session) };
}

// -> ADR-0006 -- §7: as the kind it was, in the conversation's store, and not pinned
/** Puts an archived item back into the live context. False when it cannot; the archive is not changed here. */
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
      // -> ADR-0006 -- §7: a row that lacks what pi needs is not safe to send
      if (!assistant.api || !assistant.provider || !assistant.model || !assistant.usage || typeof assistant.timestamp !== "number") return false;
      const part = assistant.content[0];
      if (part?.type === "toolCall") {
        const id = `call_carto_${createHash("sha256").update(item.id).digest("hex").slice(0, 24)}`;
        part.id = id;
        const result = saved[1];
        if (result?.role === "toolResult") result.toolCallId = id;
      }
    }
    // -> ADR-0006 -- §7: the stamp it would have if it had landed now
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
    // -> ADR-0006 -- §7: two entries are two ordinary items, and fixed request ids make a retry safe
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
    // -> ADR-0006 -- §7: the item then stays in the archive, and the caller says so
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
  // -> ADR-0006 -- §6: the raw entries stay on the disk, and the views show what pi sends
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
  // -> ADR-0006 -- §12: the job table outlives this store at a collapse; its rests do not
  session.state.restWatch?.disarmAll();
  await session.harness.close(BACKGROUND_CONTEXT);
  if (requireCleanClose) await session.database.close();
  else await session.database.close().catch(() => undefined);
}

// -> ADR-0006 -- §12: the session waits for its commands, and stopping the jobs ends those
/** Closes the session and stops its jobs, on the way out. Throws when the session did not close. */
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
  // -> SPEC.md -- §4: a lean rebuild leaves out the agent's pins
  readonly lean: boolean;
  /** A lean rebuild: the agent's pins it removed, with their sizes. Empty for any other collapse. */
  readonly removedPins: readonly CollapseLogItem[];
}

/** How a collapse the agent or the model's limits asked for carries on afterwards. */
export interface CollapseFollow {
  // -> SPEC.md -- §4: nobody has to un-stick the agent
  /** Not the person's act: their unanswered messages go along, and the new generation starts by itself. */
  readonly automatic?: boolean;
  /** Whether the agent called `collapse` or a limit forced it. Absent: read from the reason. */
  readonly trigger?: "agent" | "automatic";
  // -> ADR-0006 -- §9: the session carries its own verdict, so a host need not
  /** Rebuild without the agent's pins; only with `automatic`. Absent: the last verdict decides. */
  readonly lean?: boolean;
}

/** The text of a user input, without the parts Carto put in front. */
const inputText = userText;

// -> ADR-0006 -- §10: the sweep would archive them, and the rebuilt agent would never see them
/** The person's messages that are still queued, and those of a run that ended with a model error. */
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
  for (const { content, whenBusy, recordId } of await queuedMessages(session)) {
    // -> ADR-0006 -- §10: a message's old block is made again
    carried.push({ content: withoutBlockPart(content), whenBusy, ...(recordId === undefined ? {} : { recordId }) });
  }
  return carried;
}

/** The pages of skills that no step of a run has placed yet. */
async function queuedPages(session: LiveSession) {
  const inbox = await session.harness.snapshot(InboxDoc, session.conversation.id, BACKGROUND_CONTEXT);
  return (inbox?.items ?? []).flatMap((item) => item.mode === "write" && item.entry.kind === "carto.skill" ? [item.entry as unknown as EntryDraft] : []);
}

// -> ADR-0006 -- §10: the order of the steps matters
/** Collapses the session and opens the next one. After a failure past the close, the old one stays closed. */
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
  // -> ADR-0006 -- §10: read before the abort withdraws what is queued
  const carry = automatic ? await unansweredInputs(session) : [];
  const pages = automatic ? await queuedPages(session) : [];
  const paused = session.state.paused;
  const preCollapseEntries = await sessionTranscript(session).catch(() => []);
  const brainBefore = brainCountsOf(await options.brain.read());
  const snapshotMeta = {
    fromGeneration: session.generation,
    model: `${options.model.provider}/${options.model.modelId}`,
    contextWindow: session.state.contextWindow,
    lastReportedInput: session.state.lastReportedInput ?? null,
    lastReportedOutput: session.state.lastReportedOutput ?? 0,
    // -> ADR-0006 -- §10: read before the sweep takes the context that holds it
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
  // -> SPEC.md -- §4: every pin of the agent goes, the person's stay, and the agent reads why
  let removedPins: CollapseLogItem[] = [];
  let leanCeremony: CollapseOptions["lean"];
  if (lean) {
    // -> ADR-0006 -- §10: the collapse writes this in its own transaction, so a failed one changes nothing
    removedPins = await removedPinsOf(session.root, options.brain, session.state.person, session.state.atlasMode);
    const at = options.now?.() ?? Date.now();
    leanCeremony = {
      chat: { id: `chat:system-collapse:${snapshotMeta.fromGeneration}:${at}`, author: "system", text: leanRebuildText(reason, removedPins), createdAt: at, updatedAt: at },
    };
  } else if (trigger === "automatic") {
    // -> ADR-0006 -- §10: recorded before the head is frozen, so the rebuilt agent sees why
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
  // -> ADR-0006 -- §10: a pin that only the Brain held is archived with the model in use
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
    // -> ADR-0006 -- §10: so a stuck run can be read afterwards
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
  // -> ADR-0006 -- §10: after the commit, so a failed collapse removes no job, and before the next open
  const jobs = options.jobs ?? session.jobs;
  sweepExitedJobs(jobs, session.state.collapseKeepJobs ?? []);
  delete session.state.collapseKeepJobs;
  const next = await openLiveSession({ ...options, jobs });
  let resumed = false;
  if (automatic) {
    next.state.rebuiltAutomatically = true;
    // -> SPEC.md -- §4: one lean rebuild in a chain
    next.state.rebuiltLean = lean;
    // -> ADR-0006 -- §10: a pause is the person's, and outlives an automatic collapse
    next.state.paused = paused;
    next.state.cutByPause = paused && carry.length === 0;
    for (const entry of pages) await next.conversation.submit({ type: "write", entry }, BACKGROUND_CONTEXT);
    // -> ADR-0006 -- §10: a pause holds back a state block, never the person's own words
    if (carry.length === 0 && !paused) await admitInput(next, STATE_BLOCK_MARKER, "followUp");
    // -> ADR-0006 -- §10: the first carried message starts the run, so it brings the block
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
  // -> ADR-0006 -- §7: the open placed the restores already; `report.restored` must not go in again
  return { session: next, report, reason, carried: automatic ? carry.length : 0, resumed, lean, removedPins };
}

// -> ADR-0006 -- §10: the reported input holds the tool work from before it
/** Tokens of tool work since the last provider report; 0 when the context cannot be read. */
async function toolWorkSinceReport(state: Pick<LiveSessionState, "readContextMessages" | "toolWorkAtLastReport">): Promise<number> {
  const read = state.readContextMessages;
  if (read === undefined) return 0;
  try {
    return Math.max(0, splitContextMessages(await read()).toolWorkTokens - state.toolWorkAtLastReport);
  } catch {
    return 0;
  }
}

// -> ADR-0006 -- §10: the state block's own figure, without the baseline
/** The fill in percent of the window; null when the input or the window is unknown. */
export function reportedFillPercent(input: number | undefined, output: number, toolWorkSince: number, window: number): number | null {
  if (input === undefined || window <= 0) return null;
  return Math.round(((input + output + toolWorkSince) / window) * 100);
}

export interface SwitchModelResult {
  readonly model: ModelRef;
  readonly changed: boolean;
  readonly contextWindow: number;
}

// -> ADR-0006 -- §11: a reply in flight is not disturbed
/** Switches the model from the next request on. Throws when the catalog does not have it. */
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



