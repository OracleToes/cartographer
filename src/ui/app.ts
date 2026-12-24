// -> ADR-0010 -- §1: the workspace, put together from the views
import { leadingBlockPart, personChatBindings, stampHandleOf, stampTextOf, userText } from "../domain/chat-identity.js";
import { mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { snapshotPaths } from "../runtime/projection-files.js";
import { whenChanged } from "../runtime/session-view.js";
import { WIPE_REQUESTED, clearScratch } from "../runtime/paths.js";
import { assertPinnableFile } from "../runtime/workspace.js";
import { createHash, randomUUID } from "node:crypto";
import { Writable } from "node:stream";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { EditableRecord } from "../domain/record-editor.js";
import type { ArchivedItem } from "../domain/archive.js";
import { archivedEphemeralText, editArchivedEphemeral as validateArchivedEphemeralEdit } from "../domain/archive-editor.js";

import {
  Editor,
  ProcessTerminal,
  type OverlayHandle,
  type ScrollView, type TuiMouseEvent, type TuiMouseEventResult } from "@earendil-works/pi-tui";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { ConversationTranscript, LiveDoc, SessionFailed, type LiveState } from "@earendil-works/pi-durable";

import {
  applyRecordActionNow,
  readLiveWorkEdit,
  editLiveWork,
  readLiveChatEdit,
  editLiveChat,
  chatRecordForLiveWork,
  closeLiveSession,
  closeWithJobs,
  collapseLiveSession,
  leanRebuildStatus,
  interruptRun,
  stopRun,
  restsWithTime,
  openLiveSession,
  setProjectModes,
  resumeSession,
  sessionTranscript,
  ruleMessageOf,
  ruleSentLine,
  submitInput,
  submitSkillInput,
  switchSessionModel,
  sendAndGoOn,
  togglePause,
  waitForRunEnd,
  type CollapseVerdict,
  type LiveSession,
  type LiveSessionOptions,
} from "../runtime/live-session.js";
import { runEndText } from "../runtime/run-end.js";
import type { ModelRef } from "../runtime/config.js";
import { advertisesCapacity, findModel, formatModelRef, indexModels, listIndexedModels, refreshErrorLine, resolveIndexedModel } from "../runtime/model-catalog.js";
import { applyCapacityRefresh } from "../runtime/headless.js";
import { createTools } from "../runtime/tools.js";
import type { AtlasMode } from "../domain/projection.js";
import {
  createJobTable,
  onJobsChange,
  sendJob,
  snapshotJobs,
  countLeftovers,
  startJob,
  stopJob,
  summarizeJobs,
} from "../runtime/jobs.js";
import { ephemeralItemId } from "../runtime/collapse.js";
import { countCollapseLog, formatArchiveSummary, formatCollapseHistory, readCollapseLog } from "../runtime/collapse-log.js";
import { applyEphemeralActionNow, restoreEphemeral, togglePersonEphemeralPin, type EphemeralActionResult } from "../runtime/live-session.js";
import { scanSkills, skillRoots, toggledSkills } from "../runtime/skills.js";
import { SkillsView } from "./skills-view.js";
import { bashTool as cartoBashTool, cartoInstructions, liveStaleMarks, pinnedFileHandles } from "../runtime/carto-extension.js";
import { gitStatuses, ProjectFiles, type FolderTotal } from "../runtime/project-files.js";
import { isMarkerMessage, isStateBlockMessage, isStateBlockText, splitContextMessages, STATE_BLOCK_MARKER, type MessageLike as BlockMessageLike } from "../domain/state-block.js";
import type { BrainStore } from "../runtime/brain-store.js";
import { handleOf } from "../domain/handles.js";

import { FooterView, HeaderView, nextSendMode, sendModeLabel, type Layer, type SendMode, type ViewMode } from "./chrome.js";
import { Registry, backCommand, copySelectionCommand, copySlashCommand, stopCommand, type Command } from "./commands.js";
import { RunActivity } from "./run-activity.js";
import { errorWithCauses, firstCause } from "../runtime/error-text.js";
import { barRows, TokenBarView, type ContextBarState } from "./context-bar.js";
import { copyWithFallback, createSelectionCopier, describeFallback } from "./clipboard.js";
import { composeInEditor, ctrlC, editSourceFile, resumeAfterEditor, CTRL_C_ARM_WINDOW_MS, type EditorOutcome } from "./compose.js";
import { flattenEntry } from "./dump.js";
import { HelpPanel, keyText, type HelpExtra } from "./help-panel.js";
import { JumpOverlay, JUMP_TARGETS } from "./jump.js";
import { ModelPicker } from "./model-picker.js";
import { Palette, SourceEditConfirmation, WipeConfirmation, ClearScratchConfirmation, selectTheme, type PaletteCommand } from "./palette.js";
import { Sidebar, sidebarShown as isSidebarShown, sidebarWidth, type BookKind, type SidebarCounts } from "./sidebar.js";
import { NO_CHAT_RECORD, TranscriptView, createStatusNotifier, formatToolArgs, frozenTranscript, isCard, orderTranscript, type CardEntry, type TranscriptEntry } from "./transcript.js";
import { AtlasView } from "./atlas-view.js";
import { LedgerView } from "./ledger-view.js";
import { JobsView } from "./jobs-view.js";
import { ContextView, type ContextDialogueMessage, type ContextStateMessage, type ContextToolItem, type ContextWorkItem } from "./context-view.js";
import { ArchiveView } from "./archive-view.js";
import { Screen } from "./screen.js";
import { connectTree, keepFromDeleting, treeCommands, type TreeHost } from "./tree-actions.js";
import { TreeView } from "./tree-view.js";
import { drawable, toast, tokens } from "./tokens.js";
import { Column, edgeLine, panel, PaneScrollView, Row, scrolling, SIDE_BY_SIDE_FROM, sided, splitView, topEdge, type SplitOptions, type Viewport } from "./frame.js";
import { contextPrompt, contextResultRows, transcriptResultText, promptHandles, promptItemsOf, toolRowHandle } from "./prompt-handles.js";
import { HandleNumbering } from "../domain/item-handles.js";
import { enablePromptPathCompletion } from "./prompt-completion.js";

export interface CartoTuiOptions extends LiveSessionOptions {
  // -> ADR-0008 -- §4: a server knows its capacity once the model is loaded
  /** Ask the active local server for its models before boot and after every settled run. */
  refreshCapacity?: boolean;
  /** Called after the person switched models, so the host can save the choice; a throw is only shown as a notice. */
  onModelChange?: (model: ModelRef) => Promise<void> | void;
  /** Shown for a moment once the workspace is open; the CLI sets it after a wipe, done or failed. */
  startupNotice?: string;
}

interface PendingItem {
  text: string;
  at: number;
  mode: SendMode;
}

interface TuiState {
  session: LiveSession;
  model: ModelRef;
  sendMode: SendMode;
  view: ViewMode;
  // -> SPEC.md -- §3.3: the archive layer is the person's, and only the person's
  layer: Layer;
  activity: RunActivity;
  readonly running: boolean;
  /** Lines the person sent that are not in the context yet, in order. */
  pending: PendingItem[];
  collapsing: boolean;
  /** Why the agent stopped collapsing by itself; cleared by the person's next message or resume. */
  notes: string[];
  // -> ADR-0010 -- §7: a submission that a collapse withdrew does not report itself as a failure
  /** Counts collapses, failed ones too. */
  collapseEpoch: number;
  /** The person's own choice with `^h`; undefined until they make one, and then the terminal's width decides. */
  sidebarChoice: boolean | undefined;
  overlayOpen: boolean;
  overlayHandle: OverlayHandle | undefined;
  /** The watch on the run in flight; a collapse and the way out stop it, and a new session gets its own. */
  liveWatch: { stop(): Promise<unknown> } | undefined;
  /** What the transcript was last drawn from; the same value again draws nothing. */
  sig: string;
  // -> ADR-0010 -- §5: it lapses, so an old press never makes the next one quit
  /** When `^c` last found the line empty; undefined before that, and after the press that leaves. */
  ctrlCArmedAt: number | undefined;
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
const suffix = (generation: string): string => generation.slice(-6);

export function countSidebar(
  brainState: Awaited<ReturnType<BrainStore["read"]>>,
  root: string,
  contextTokens: number = 0,
  archive?: { total: number; pinned: number },
  tree?: FolderTotal,
  jobs?: { total: number; unread: number },
): SidebarCounts {
  const marks = liveStaleMarks(brainState, root);
  const stale: Partial<Record<"atlas" | "ledger" | "chat" | "context", number>> = {};
  for (const mark of marks) {
    if (mark.kind === "atlas") {
      stale.atlas = (stale.atlas ?? 0) + 1;
    }
  }
  const marked: Partial<Record<BookKind, number>> = {};
  for (const record of brainState.chat) if (record.mark !== undefined) marked.chat = (marked.chat ?? 0) + 1;
  for (const node of brainState.atlas) if (node.mark !== undefined) marked.atlas = (marked.atlas ?? 0) + 1;
  for (const entry of brainState.ledger) if (entry.mark !== undefined) marked.ledger = (marked.ledger ?? 0) + 1;
  return {
    chat: brainState.chat.length,
    jobs: jobs?.total ?? 0,
    jobsUnread: jobs?.unread ?? 0,
    contextTokens,
    atlas: brainState.atlas.length,
    ledger: brainState.ledger.length,
    marked,
    stale,
    staleTotal: marks.length,
    treeDirs: tree?.folders,
    treeFiles: tree?.files,
    archive: archive?.total ?? 0,
    archivePinned: archive?.pinned ?? 0,
  };
}

interface ContextEntryLike {
  id?: number;
  kind?: string;
  data?: unknown;
  model?: unknown;
  partKeys?: readonly string[] | undefined;
}

interface MessageLike {
  role?: string;
  content?: unknown;
  timestamp?: number;
  /** pi-ai's stop reason of a landed assistant message: stop, length, toolUse, error, aborted. */
  stopReason?: string;
}

function messageOf(entry: ContextEntryLike): MessageLike | undefined {
  if (!Array.isArray(entry.model) || entry.model.length === 0) return undefined;
  const message = entry.model[0];
  return message !== null && typeof message === "object" ? (message as MessageLike) : undefined;
}

function timestampOf(message: MessageLike): number {
  return typeof message.timestamp === "number" ? message.timestamp : 0;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object";
}

/** Never throws: a partial object gives the partial JSON, and what JSON cannot hold gives `String(value)`. */
function prettyArgs(value: unknown): string {
  try {
    return JSON.stringify(value ?? {}, null, 2) ?? "{}";
  } catch {
    return String(value);
  }
}

// -> ADR-0010 -- §11: what a card in flight stands for
/** The run in flight as cards: the streamed parts in content order, then the tool slots not among them. */
export function liveCardsOf(live: LiveState | undefined, numbering: HandleNumbering | undefined): CardEntry[] {
  const cards: CardEntry[] = [];
  if (live === undefined) return cards;
  const attempt = live.generation?.attempt ?? 0;
  const named = (handle: string | undefined): { handle?: string } => (handle === undefined ? {} : { handle });
  const slots = new Map((live.tools ?? []).map((slot) => [slot.callId, slot]));
  const seenCalls = new Set<string>();
  const message = live.generation?.message as { content?: unknown } | undefined;
  if (message !== undefined && Array.isArray(message.content)) {
    const handles = numbering?.ahead({ ...message, role: "assistant" }) ?? [];
    (message.content as unknown[]).forEach((part, index) => {
      if (!isRecord(part)) return;
      const id = `live-${attempt}-${index}`;
      const handle = named(handles[index]);
      if (part.type === "thinking" && typeof part.thinking === "string") {
        if (part.thinking.length > 0) cards.push({ kind: "reasoning", id, live: true, text: part.thinking, ...handle });
      } else if (part.type === "text" && typeof part.text === "string") {
        if (part.text.length > 0) cards.push({ kind: "output", id, live: true, text: part.text, ...handle });
      } else if (part.type === "toolCall") {
        const callId = typeof part.id === "string" ? part.id : undefined;
        if (callId !== undefined) seenCalls.add(callId);
        const slot = callId === undefined ? undefined : slots.get(callId);
        const name = typeof part.name === "string" ? part.name : (slot?.name ?? "");
        const rawArgs = typeof (part as Record<string, unknown>).rawArguments === "string"
          ? ((part as Record<string, unknown>).rawArguments as string)
          : undefined;
        const args = rawArgs ?? formatToolArgs(part.arguments, name);
        const status = slot?.status ?? (name.length > 0 ? "running" : "pending");
        cards.push({ kind: "tool", id, live: true, name, args, status, ...handle });
      }
    });
  }
  for (const slot of live.tools ?? []) {
    if (seenCalls.has(slot.callId)) continue;
    const output = typeof slot.output === "string" && slot.output.length > 0 ? slot.output : undefined;
    cards.push({
      kind: "tool",
      id: `livetool-${slot.callId}`,
      live: true,
      name: slot.name,
      args: "",
      // -> ADR-0010 -- §11: the slot's call has landed, and the card is found by the call's id
      ...named(numbering?.newestCall(slot.callId)),
      ...(output === undefined ? {} : { output }),
      status: slot.status,
    });
  }
  return cards;
}

// -> SPEC.md -- §3.2: the person's pin on a Chat record, which withdraws the agent's mark
/** Pins, or unpins what is pinned; `status` is the line to show, `changed` is false when the record is gone. */
export async function toggleChatPin(brain: Pick<BrainStore, "read" | "apply">, id: string, now: number): Promise<{ status: string; changed: boolean }> {
  const brainState = await brain.read();
  const record = brainState.chat.find((candidate) => candidate.id === id);
  if (record === undefined) return { status: "that Chat record is no longer in the Brain", changed: false };
  const pinning = record.pinned === undefined;
  await brain.apply({ kind: "chat.pin", id: record.id, pinned: pinning }, now);
  const named = handleOf(brainState.handles, "chat", record.id) ?? "the Chat record";
  return {
    status: pinning
      ? `pinned ${named}: the agent cannot archive or delete it${record.mark?.author === "agent" ? "; its mark is withdrawn" : ""}`
      : `unpinned ${named}`,
    changed: true,
  };
}

// -> ADR-0010 -- §14: the head is frozen, and a full head holds every node whole already
/** The status line for the person's pin on an Atlas node, placed or removed. */
export function atlasPinStatus(named: string, pinning: boolean, atlasMode: AtlasMode | undefined, markWithdrawn = false): string {
  const index = atlasMode === "index";
  if (!pinning) return index ? `unpinned ${named}: the head shows it as an index entry after the next collapse` : `unpinned ${named}`;
  return `pinned ${named}: ${index ? "the head holds it whole after the next collapse, and " : ""}the agent cannot archive or delete it${markWithdrawn ? "; its mark is withdrawn" : ""}`;
}

// -> SPEC.md -- §3.2: the person's pin replaces the agent's and withdraws the agent's mark
/** Pins, or removes the person's own pin; `changed` is false when the node is no longer in the Brain. */
export async function toggleAtlasPin(brain: Pick<BrainStore, "read" | "apply">, id: string, now: number, atlasMode?: AtlasMode): Promise<{ status: string; changed: boolean }> {
  const brainState = await brain.read();
  const node = brainState.atlas.find((candidate) => candidate.id === id);
  if (node === undefined) return { status: "that Atlas node is no longer in the Brain", changed: false };
  const pinning = node.pinned !== "user";
  await brain.apply({ kind: "atlas.pin", id: node.id, pinned: pinning ? "user" : null, author: "user" }, now);
  const named = handleOf(brainState.handles, "atlas", node.id) ?? "the Atlas node";
  return { status: atlasPinStatus(named, pinning, atlasMode, pinning && node.mark?.author === "agent"), changed: true };
}

/** How often job activity reaches the screen at most. */
const JOBS_REFRESH_MS = 100;

export async function runTui(options: CartoTuiOptions): Promise<number> {
  const brain = options.brain;
  let activeModel: ModelRef = { ...options.model };
  const refresh = async () => {
    if (!advertisesCapacity(activeModel.provider)) return;
    await options.models.refresh({ providers: [activeModel.provider] }).catch(() => undefined);
  };
  if (options.refreshCapacity === true) await refresh();

  const jobs = options.jobs ?? createJobTable({
    root: options.root,
    ...(options.now === undefined ? {} : { now: options.now }),
    // -> ADR-0001 -- §4: a command the person starts runs where `bash` runs its own
    ...(options.scratch?.on === true && options.scratch.scratchDir !== undefined ? { scratchDir: options.scratch.scratchDir } : {}),
  });
  const session = await openLiveSession({ ...options, jobs });
  const state: TuiState = {
    session,
    model: activeModel,
    sendMode: "steer",
    view: "chat",
    layer: "context",
    activity: new RunActivity(),
    get running() { return this.activity.running; },
    pending: [],
    collapsing: false,
    notes: [],
    collapseEpoch: 0,
    sidebarChoice: undefined,
    overlayOpen: false,
    overlayHandle: undefined,
    sig: "",
    liveWatch: undefined,
    ctrlCArmedAt: undefined,
  };

  const terminal = new ProcessTerminal();
  const clipboardOptions = { write: (data: string): void => terminal.write(data) };
  const tui: Screen = new Screen(terminal, {
    copySelection: createSelectionCopier(clipboardOptions),
    searchMatchStyle: tokens.searchMatch,
    searchCurrentMatchStyle: tokens.searchCurrentMatch,
    searchNavigationButtonStyle: (text, hovered) =>
      hovered ? tokens.selectedBg(tokens.accent(text)) : tokens.muted(text),
    scrollToEndIndicator: () => tokens.selectedBg(` ${tokens.accent("↓")} ${tokens.text("jump to latest")} `),
  });

  const flash = (message: string, ms?: number): void => tui.flash(toast(message), ms);

  const project = basename(options.root.replace(/[/\\]+$/, ""));
  const modelLabel = () => formatModelRef(state.model);
  const sessionOptions = (): LiveSessionOptions => ({ ...options, model: state.model, jobs });
  const headerState = {
    project,
    modelLabel: modelLabel(),
    session: state.session,
    running: state.running,
    failed: false,
  };
  const header = new HeaderView(headerState);
  const barState: ContextBarState = { session: headerState.session, parts: { system: 0, transcript: 0, toolWork: 0 } };
  const tokenBar = new TokenBarView(barState, () => terminal.rows);
  // -> ADR-0010 -- §13: the bar is drawn on the server's events, without a rebuild of the transcript
  const bindTelemetry = (session: LiveSession) => {
    session.state.onTelemetry = () => tui.requestRender();
    session.state.onResponse = () => {
      if (options.refreshCapacity === true && !shutdownRequested && session === state.session && session.state.contextWindow <= 0) {
        void refreshAdvertisedWindow().catch(() => undefined);
      }
    };
  };
  bindTelemetry(state.session);
  const transcript = new TranscriptView({ project });
  const sidebar = new Sidebar(() => Math.max(0, terminal.rows - 2 - barRows(terminal.rows)));
  /** A pane has the keys when it is where they go and nothing is open over it. */
  const lit = (where: () => boolean) => (): boolean => !state.overlayOpen && where();
  const transcriptLit = lit(() => transcript.isSelecting());
  const transcriptScroll = new PaneScrollView(transcript, { follow: "end", primary: true, overscroll: "chain", focused: transcriptLit });
  // -> ADR-0010 -- §1: pi-tui's editor leaves its sides open, so the border is put on here
  class PromptEditor extends Editor {
    private above = 0;
    private below = 0;

    protected override renderTopBorder(_width: number, hiddenLineCount: number): string {
      this.above = hiddenLineCount;
      return "";
    }

    protected override renderBottomBorder(_width: number, hiddenLineCount: number): string {
      this.below = hiddenLineCount;
      return "";
    }

    override render(width: number): string[] {
      const lines = super.render(Math.max(1, width - 2));
      const focused = promptLit();
      const completions = this.isShowingAutocomplete() ? lines.lastIndexOf("") : lines.length - 1;
      const title = focused ? tokens.bold(tokens.accent("message")) : tokens.muted("message");
      const hidden = [this.above > 0 ? `↑${this.above}` : "", this.below > 0 ? `↓${this.below}` : ""].filter((part) => part !== "").join(" ");
      return [
        topEdge({ title, note: `${tokens.faint("⇧⇥")} ${tokens.muted(sendModeLabel(state.sendMode))}` }, width, focused),
        ...lines.slice(1, completions).map((line) => sided(line, width, focused)),
        ...(completions === lines.length - 1 ? [] : [edgeLine("middle", width, "", "", focused), ...lines.slice(completions + 1).map((line) => sided(line, width, focused))]),
        edgeLine("bottom", width, tokens.faint(hidden), "", focused),
      ];
    }

    override handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
      return super.handleMouse({ ...event, x: event.x - 1, width: Math.max(1, event.width - 2) });
    }
  }
  const promptLit = lit(() => state.view === "chat" && state.layer === "context" && !transcript.isSelecting());

  const editorTheme = { borderColor: (line: string) => tokens.rule(line), selectList: selectTheme };
  const editor = new PromptEditor(tui, editorTheme, { paddingX: 1 });
  enablePromptPathCompletion(editor, options.root);

  const atlasView = new AtlasView();
  const ledgerView = new LedgerView();
  const jobsView = new JobsView();
  const contextView = new ContextView();
  const treeView = new TreeView();
  const archiveView = new ArchiveView();

  // -> ADR-0010 -- §1: a list and a detail, each in a scroll view of its own
  const atlasListScroll = new PaneScrollView(atlasView.listPane, { primary: false, overscroll: "contain", focused: lit(() => !atlasView.detailHasKeys()) });
  const atlasDetailScroll = new PaneScrollView(atlasView.detailPane, { primary: false, overscroll: "contain", focused: lit(() => atlasView.detailHasKeys()) });
  atlasView.attachScrolls(atlasListScroll, atlasDetailScroll);
  atlasView.onFocus = () => tui.setFocus(atlasView);

  const ledgerListScroll = new PaneScrollView(ledgerView.listPane, { primary: false, overscroll: "contain", focused: lit(() => !ledgerView.detailHasKeys()) });
  const ledgerDetailScroll = new PaneScrollView(ledgerView.detailPane, { primary: false, overscroll: "contain", focused: lit(() => ledgerView.detailHasKeys()) });
  ledgerView.attachScrolls(ledgerListScroll, ledgerDetailScroll);
  ledgerView.onFocus = () => tui.setFocus(ledgerView);

  const jobsListScroll = new PaneScrollView(jobsView.listPane, { primary: false, overscroll: "contain", focused: lit(() => !jobsView.isTyping()) });
  const jobsDetailScroll = new PaneScrollView(jobsView.detailPane, { primary: false, follow: "end", overscroll: "contain" });
  jobsView.attachScrolls(jobsListScroll, jobsDetailScroll);
  jobsView.onFocus = () => tui.setFocus(jobsView);
  jobsView.onChange = () => tui.requestRender();

  const contextListScroll = new PaneScrollView(contextView.listPane, { primary: false, overscroll: "contain", focused: lit(() => !contextView.detailHasKeys()) });
  const contextDetailScroll = new PaneScrollView(contextView.detailPane, { primary: false, overscroll: "contain", focused: lit(() => contextView.detailHasKeys()) });
  const contextScroll = new PaneScrollView(contextView, { primary: false, overscroll: "contain", focused: lit(() => true) });
  contextView.attachScrolls(contextListScroll, contextDetailScroll);
  contextView.onFocus = () => tui.setFocus(contextView);
  // -> ADR-0010 -- §1: a ScrollView does not follow a child's cursor
  const followCursor = (scroll: ScrollView, line: number): void => {
    const viewport = scroll.viewportHeight;
    if (viewport <= 0) return;
    const top = scroll.scrollTop;
    if (line < top + 1) scroll.scrollTo(line - 1);
    else if (line >= top + viewport - 1) scroll.scrollTo(line - (viewport - 2));
  };
  const projectFiles = new ProjectFiles(options.root);
  const treeListScroll = new PaneScrollView(treeView.listPane, { primary: false, overscroll: "contain", focused: lit(() => !treeView.detailHasKeys()), onHeight: (rows) => treeView.setRoom(rows) });
  const treeDetailScroll = new PaneScrollView(treeView.detailPane, { primary: false, overscroll: "contain", focused: lit(() => treeView.detailHasKeys()) });
  treeView.attachScrolls(treeListScroll, treeDetailScroll);
  treeView.onFocus = () => tui.setFocus(treeView);
  treeView.readsOnPress = () => viewWidth({ width: terminal.columns, height: terminal.rows }) >= SIDE_BY_SIDE_FROM;
  treeView.onCursorLine = (line) => followCursor(treeListScroll, line);
  const skillsView = new SkillsView();
  const skillsListScroll = new PaneScrollView(skillsView.listPane, { primary: false, overscroll: "contain", focused: lit(() => true) });
  const skillsDetailScroll = new PaneScrollView(skillsView.detailPane, { primary: false, overscroll: "contain" });
  skillsView.onFocus = () => tui.setFocus(skillsView);
  skillsView.onCursorLine = (line) => {
    followCursor(skillsListScroll, line);
    skillsDetailScroll.scrollToStart();
  };
  /** The skill the person armed for a one-off call: the next message carries its page. */
  let armedSkill: string | undefined;
  const syncSkillsView = () => {
    const found = scanSkills();
    if (armedSkill !== undefined && !found.some((skill) => skill.name === armedSkill)) armedSkill = undefined;
    skillsView.setData({ skills: found, enabled: state.session.state.skills ?? [], armed: armedSkill, roots: skillRoots() });
    return found;
  };
  const archiveScroll = new PaneScrollView(archiveView, { primary: false, overscroll: "contain", focused: lit(() => true) });
  archiveView.onFocus = () => tui.setFocus(archiveView);
  archiveView.onReveal = (line) => {
    const height = archiveScroll.viewportHeight;
    if (height <= 0) return;
    const top = archiveScroll.scrollTop;
    if (line < top + 1) archiveScroll.scrollTo(Math.max(0, line - 1));
    else if (line >= top + height - 1) archiveScroll.scrollTo(Math.max(0, line - height + 2));
  };

  sidebar.onSelect = (book) => void switchToView(book);
  sidebar.onToggleLayer = (layer) => void switchLayer(layer);

  const refreshSidebar = async () => {
    const brainState = await brain.read();
    const archive = await brain.readArchiveCounts().catch(() => ({ total: 0, pinned: 0 }));
    const contextTokens = barState.parts.system + barState.parts.transcript + barState.parts.toolWork;
    const jobSummaries = summarizeJobs(jobs);
    const foundSkills = scanSkills();
    const enabledSkillNames = state.session.state.skills ?? [];
    sidebar.setCounts({
      ...countSidebar(
        brainState,
        options.root,
        contextTokens,
        archive,
        // -> ADR-0010 -- §13: the folder the Tree starts at, once the project has been read
        projectFiles.total(treeView.startsAt() || projectFiles.root),
        {
          total: jobSummaries.length,
          unread: jobSummaries.filter((job) => job.unreadLines > 0).length,
        },
      ),
      skills: foundSkills.length,
      skillsOn: foundSkills.filter((skill) => enabledSkillNames.includes(skill.name)).length,
    });
    sidebar.setActiveBook(state.view);
    sidebar.setLayer(state.layer);
    tui.requestRender();
  };

  await refreshSidebar();

  // -> SPEC.md -- §8: a notice is not a message in the conversation
  const pushStatus = createStatusNotifier((text, duration) => flash(text, duration));

  const frozenItemsOf = async (): Promise<ReadonlyMap<string, import("../domain/records.js").PinnedEphemeral>> => {
    const sidecar = await readFile(snapshotPaths(options.root, state.session.generation).sidecar, "utf8")
      .then((text) => JSON.parse(text) as { ephemeralItems?: Array<{ handle: string; item: import("../domain/records.js").PinnedEphemeral }> })
      .catch(() => ({} as { ephemeralItems?: Array<{ handle: string; item: import("../domain/records.js").PinnedEphemeral }> }));
    return sidecar.ephemeralItems === undefined ? state.session.state.headEphemera ?? new Map() : new Map(sidecar.ephemeralItems.map(({ handle, item }) => [handle, item]));
  };

  // -> ADR-0010 -- §13: one refresh at a time, then one more with the newest Brain
  let treeLoading: Promise<void> | undefined;
  let treeNoticed = "";
  let treeQueued: Awaited<ReturnType<BrainStore["read"]>> | undefined;
  let treeDueAt = 0;
  const loadTreeView = (brainState: Awaited<ReturnType<BrainStore["read"]>>): Promise<void> => {
    if (treeLoading !== undefined) {
      treeQueued = brainState;
      return treeLoading;
    }
    treeLoading = (async () => {
      let next: typeof brainState | undefined = brainState;
      while (next !== undefined) {
        treeQueued = undefined;
        const begun = Date.now();
        const data = { root: options.root, brain: next, files: projectFiles };
        try {
          await treeView.refresh(data, await brain.treeHandles(options.root));
          treeNoticed = "";
        } catch (error) {
          // -> ADR-0009 -- §12: the Tree still shows, with the handles it read before
          try { treeView.setData(data); } catch { /* said below */ }
          const text = errorText(error);
          if (text !== treeNoticed) pushStatus(`tree handles unavailable: ${text}`);
          treeNoticed = text;
        }
        treeDueAt = Date.now() + restAfter(begun, 1_000);
        next = treeQueued;
      }
    })().finally(() => { treeLoading = undefined; });
    return treeLoading;
  };

  // -> ADR-0010 -- §13: such work never takes much of the machine
  /** The rest in ms for work begun at `begun`: ten times as long as it took, and `least` at the least. */
  const restAfter = (begun: number, least: number): number => Math.max(least, 10 * (Date.now() - begun));

  /** Walk the whole project in the background, for search, folder sizes and the sidebar's figures. */
  const walkProject = (): void => {
    void projectFiles.walk(() => { treeView.walked(); tui.requestRender(); }).then(() => refreshSidebar()).catch(() => undefined);
  };

  let gitBusy = false;
  let gitDueAt = 0;
  const refreshGit = async (): Promise<void> => {
    if (gitBusy || Date.now() < gitDueAt) return;
    gitBusy = true;
    const begun = Date.now();
    try {
      treeView.setGit(await gitStatuses(options.root));
      tui.requestRender();
    } finally {
      gitDueAt = Date.now() + restAfter(begun, 1_000);
      gitBusy = false;
    }
  };

  // -> ADR-0010 -- §16: a failure must not take the workspace with it
  /** What the context holds; undefined when the session failed. */
  const landedEntries = async (session: LiveSession): Promise<ContextEntryLike[] | undefined> => {
    try {
      return (await sessionTranscript(session)) as unknown as ContextEntryLike[];
    } catch (error) {
      if (error instanceof SessionFailed) return undefined;
      throw error;
    }
  };

  const syncContextView = async (brainState: Awaited<ReturnType<BrainStore["read"]>>) => {
    const session = state.session;
    // -> ADR-0010 -- §12: a pin's id is made from it, so the pin names what the sweep will name
    const generation = state.session.generation;
    // -> SPEC.md -- §10: the generation's snapshot of the sleep setting, never the live one
    const productTools = createTools({
      root: options.root,
      brain,
      session: state.session.state,
      jobs,
      sleep: state.session.state.sleep,
    });
    // -> ADR-0010 -- §12: the tools the model is offered, with Carto's own `bash`
    const allTools: ContextToolItem[] = [...productTools, cartoBashTool(options.bashTimeoutSeconds, jobs, options.scratch, undefined, options.bashMaxWaitSeconds)].map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));

    // -> ADR-0010 -- §12: the exact bytes the model reads, never a new render
    const projectionText = await readFile(state.session.markdownPath, "utf8").catch(() => undefined);

    const read = await landedEntries(session);
    // -> ADR-0010 -- §16: the view keeps what it last showed
    if (read === undefined) return;
    const { entries, handles } = contextPrompt(read, generation, state.session.state.handleBase);
    const headIdsForContext = await readFile(snapshotPaths(options.root, generation).sidecar, "utf8")
      .then((text) => (JSON.parse(text) as { chat?: string[] }).chat ?? brainState.chat.map((record) => record.id))
      .catch(() => brainState.chat.map((record) => record.id));
    const personBindings = personChatBindings(entries, brainState.chat, new Set(headIdsForContext));
    const transcriptMessages: ContextDialogueMessage[] = [];
    const stateMessages: ContextStateMessage[] = [];
    const toolWorkItems: ContextWorkItem[] = [];

    // -> ADR-0012 -- §4: only the call names the tool and the file
    const callNames = new Map<string, { name: string; path?: string }>();
    for (const entry of entries) {
      for (const message of (entry.model ?? []) as unknown[]) {
        if (!isRecord(message) || !Array.isArray(message.content)) continue;
        for (const part of message.content) {
          if (isRecord(part) && part.type === "toolCall" && typeof part.id === "string" && typeof part.name === "string") {
            const args = part.arguments;
            const path =
              isRecord(args) && typeof args.path === "string" ? args.path : undefined;
            callNames.set(part.id, { name: part.name, ...(path === undefined ? {} : { path }) });
          }
        }
      }
    }

    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (!entry) continue;
      const message = messageOf(entry);
      if (message === undefined) continue;
      const role = message.role ?? "user";
      const id = entry.id ?? i;
      const ts = message.timestamp;
      if (role === "user") {
        // -> ADR-0010 -- §12: a block is a row of the body, not the person's words
        const kept = leadingBlockPart(message.content) ?? (isStateBlockMessage(message as BlockMessageLike) && !isMarkerMessage(message as BlockMessageLike) ? userText(message.content) : undefined);
        if (kept !== undefined) stateMessages.push({ id, entry: i, order: -2, text: kept });
        const textContent = userText(message.content);
        if (textContent && !isStateBlockMessage(message as BlockMessageLike)) {
          // -> ADR-0012 -- §7: the order is never parsed from an id
          transcriptMessages.push({ id, targetId: ephemeralItemId(generation, id, "x0"), entry: i, order: -1, role, text: textContent, timestamp: ts, recordId: personBindings.get(id) ?? null, ...(stampHandleOf(message.content) === undefined ? {} : { handle: stampHandleOf(message.content), stamp: stampTextOf(message.content) }) });
        }
      } else if (role === "assistant") {
        const content = Array.isArray(message.content) ? (message.content as unknown[]) : [];
        // -> ADR-0010 -- §12: a part has the sweep's key, so `t0` means one thing on both sides
        for (let j = 0; j < content.length; j++) {
          const part = content[j];
          if (!isRecord(part)) continue;
          const partKey = entry.partKeys?.[j];
          if (partKey === undefined) continue;
          if (part.type === "thinking" && typeof part.thinking === "string" && part.thinking.trim()) {
            toolWorkItems.push({ id: ephemeralItemId(generation, id, partKey), entry: i, order: j, kind: "reasoning", text: part.thinking });
          } else if (part.type === "text" && typeof part.text === "string" && part.text.trim()) {
            toolWorkItems.push({ id: ephemeralItemId(generation, id, partKey), entry: i, order: j, kind: "output", text: part.text });
          } else if (part.type === "toolCall" && typeof part.name === "string") {
            // -> ADR-0010 -- §12: every call is a call the model receives, `chat` included
            toolWorkItems.push({
              id: ephemeralItemId(generation, id, partKey),
              entry: i,
              order: j,
              kind: "toolCall",
              name: part.name,
              args: prettyArgs(part.arguments),
              // -> ADR-0012 -- §12: the row acts on that Chat record once it exists
              ...(part.name === "chat" && typeof part.id === "string" ? { chatRecordId: `chat:${part.id}` } : {}),
            });
          }
        }
      } else if (role === "toolResult") {
        {
          const row = contextResultRows(message as Record<string, unknown>, { generation, id, entry: i, callNames });
          toolWorkItems.push(row.item);
          if (row.footer !== undefined) stateMessages.push(row.footer);
        }
      }
    }

    // -> ADR-0010 -- §12: an older refresh must not hide a mark written meanwhile
    brainState = await brain.read();
    // -> ADR-0010 -- §12: a pin placed before the collapse is a promise that the item stays
    for (const item of toolWorkItems) {
      const held = brainState.ephemera.find((carried) => carried.id === String(item.id));
      if (held === undefined) continue;
      item.pinned = held.pinned;
    }
    const headEphemera = await frozenItemsOf();
    if (session !== state.session || state.collapsing) return;
    contextView.setData({
      brain: brainState,
      systemPrompt: cartoInstructions(state.session.state.person, state.session.state.sleep, state.session.state.atlasMode),
      person: state.session.state.person,
      atlasMode: state.session.state.atlasMode,
      // -> ADR-0010 -- §12: a missing snapshot is never replaced by today's Brain
      projectionText: projectionText ?? (lastFrozen?.generation === generation ? lastFrozen.text : ""),
      headEphemera,
      tools: allTools,
      transcriptMessages,
      toolWorkItems,
      handles,
      stateMessages,
      // -> ADR-0004 -- §11: a file has the handle the table gave it, else its path
      treeHandles: Object.fromEntries(await pinnedFileHandles(brain, options.root, brainState.files).catch(() => [])),
    });
    if (sidebar.setContextSections(contextView.promptSections())) tui.requestRender();
  };

  // -> ADR-0010 -- §3: focus follows the view, so the footer can be true
  const focusCurrent = () => {
    if (state.layer === "archive") {
      tui.setFocus(archiveView);
      return;
    }
    if (state.view === "chat") tui.setFocus(transcript.isSelecting() ? transcript : editor);
    else if (state.view === "jobs") tui.setFocus(jobsView);
    else if (state.view === "atlas") tui.setFocus(atlasView);
    else if (state.view === "ledger") tui.setFocus(ledgerView);
    else if (state.view === "tree") tui.setFocus(treeView);
    else if (state.view === "skills") tui.setFocus(skillsView);
    else tui.setFocus(contextView);
  };

  const switchToView = async (view: ViewMode) => {
    treeView.disarm();
    if (view !== "chat") transcript.stopSelecting();
    if (view !== "jobs") jobsView.exitTyping();
    state.view = view;
    sidebar.setActiveBook(view);
    focusCurrent();
    const brainState = await brain.read();

    if (view === "jobs") {
      // -> ADR-0002 -- §5: leftovers are counted when the jobs view opens
      countLeftovers(jobs);
      jobsView.setData(snapshotJobs(jobs));
    } else if (view === "atlas") {
      atlasView.setData(brainState, liveStaleMarks(brainState, options.root));
    } else if (view === "ledger") {
      ledgerView.setData(brainState);
    } else if (view === "tree") {
      await loadTreeView(brainState);
      void refreshGit();
      if (!projectFiles.walking && projectFiles.walkAge > 5_000) walkProject();
    } else if (view === "context") {
      await syncContextView(brainState);
    } else if (view === "skills") {
      syncSkillsView();
    }
    await refreshSidebar();
    tui.requestRender();
  };

  // -> SPEC.md -- §3.3: the same workspace, over the person's layer
  const refreshArchive = async () => {
    archiveView.setData(await brain.readArchive());
    tui.requestRender();
  };
  const switchLayer = async (layer: Layer) => {
    if (layer === "archive") transcript.stopSelecting();
    state.layer = layer;
    sidebar.setLayer(layer);
    if (layer === "archive") {
      await refreshArchive();
    } else if (state.view === "jobs") {
      jobsView.setData(snapshotJobs(jobs));
    } else if (state.view === "context") {
      await syncContextView(await brain.read());
    } else if (state.view === "atlas") {
      const fresh = await brain.read();
      atlasView.setData(fresh, liveStaleMarks(fresh, options.root));
    } else if (state.view === "ledger") {
      ledgerView.setData(await brain.read());
    } else if (state.view === "tree") {
      await loadTreeView(await brain.read());
    }
    focusCurrent();
    await refreshSidebar();
    tui.requestRender();
  };
  const toggleLayer = () => switchLayer(state.layer === "archive" ? "context" : "archive");

  atlasView.onBack = () => void switchToView("chat");
  ledgerView.onBack = () => void switchToView("chat");
  jobsView.onBack = () => void switchToView("chat");
  jobsView.onStart = (command) => {
    void startJob(jobs, { command, waitMs: 0 })
      .then((res) => pushStatus(`started ${res.handle} "${res.label}"`))
      .catch((error) => pushStatus(`start failed: ${errorText(error)}`));
  };
  jobsView.onSend = (handle, input) => {
    void sendJob(jobs, { handle, input, source: "user", waitMs: 0 })
      .catch((error) => pushStatus(`send failed: ${errorText(error)}`));
  };
  jobsView.onSignal = (handle, signal) => {
    void sendJob(jobs, { handle, signal, source: "user", waitMs: 0 })
      .then(() => pushStatus(`sent ${signal} to ${handle}`))
      .catch((error) => pushStatus(`signal failed: ${errorText(error)}`));
  };
  jobsView.onStop = (handle) => {
    void stopJob(jobs, handle)
      .then(() => pushStatus(`stopped ${handle}`))
      .catch((error) => pushStatus(`stop failed: ${errorText(error)}`));
  };
  // -> ADR-0010 -- §13: output can arrive in many chunks a second
  let jobsTimer: ReturnType<typeof setTimeout> | undefined;
  let jobsChanged = false;
  const flushJobs = () => {
    jobsTimer = undefined;
    if (shutdownRequested) return;
    if (state.view === "jobs") jobsView.setData(snapshotJobs(jobs));
    if (jobsChanged) void refreshSidebar().catch(() => undefined);
    jobsChanged = false;
    tui.requestRender();
  };
  const unsubJobs = onJobsChange(jobs, (kind) => {
    if (shutdownRequested) return;
    if (kind === "change") jobsChanged = true;
    jobsTimer ??= setTimeout(flushJobs, JOBS_REFRESH_MS);
  });
  contextView.onBack = () => void switchToView("chat");
  treeView.onNotice = (text) => pushStatus(text);
  treeView.onChange = () => tui.requestRender();
  treeView.onWalk = walkProject;
  treeView.onBack = () => void switchToView("chat");
  contextView.onCollapse = () => void runCollapse("context surgery");
  // -> ADR-0012 -- §9: only the pane can scroll
  contextView.onReveal = (start, end) => {
    const top = contextScroll.scrollTop;
    const height = contextScroll.viewportHeight;
    if (start < top) contextScroll.scrollTo(start);
    else if (end > top + height) contextScroll.scrollTo(Math.max(0, Math.min(start, end - height)));
  };

  // -> SPEC.md -- §3.3: there is no tool for these, and no handle names an archived item
  // -> ADR-0010 -- §15: the acts take turns, the two presses of delete included
  let archiveActionQueue: Promise<void> = Promise.resolve();
  const queueArchiveAction = (action: () => Promise<void>) => {
    archiveActionQueue = archiveActionQueue.then(action).catch((error: unknown) => {
      pushStatus(`archive action failed: ${errorText(error)}`);
      tui.requestRender();
    });
  };
  archiveView.onTogglePin = (id) => {
    queueArchiveAction(async () => {
      const archive = await brain.readArchive();
      const item = archive.items.find((candidate) => candidate.id === id);
      if (item === undefined) return;
      await brain.applyArchive({ kind: "pin", id, pinned: item.pinned === undefined ? "user" : null });
      pushStatus(`${item.pinned === undefined ? "pinned" : "unpinned"} an archived item`);
      await refreshArchive();
      await refreshSidebar();
    });
  };
  archiveView.onRestore = (id) => {
    queueArchiveAction(async () => {
      const result = await brain.applyArchive({ kind: "mark", id, action: "restore", author: "user" });
      pushStatus(
        result.refused
          ? "the archive refused the restore mark"
          : "marked for restore: it comes back at the next collapse",
      );
      await refreshArchive();
      tui.requestRender();
    });
  };
  archiveView.onApplyNow = (id, action) => {
    queueArchiveAction(async () => {
      if (action === "delete") {
        const marked = (await brain.readArchive()).items.find((item) => item.id === id);
        if (marked?.mark?.action !== "delete" || marked.mark.author !== "user") {
          pushStatus("delete was not marked; the item remains in the archive");
          return;
        }
        await brain.applyArchive({ kind: "drop", id });
        pushStatus("an archived item is deleted for good");
        await refreshArchive();
        await refreshSidebar();
        tui.requestRender();
        return;
      }
      const pending = (await brain.readArchive()).items.find((item) => item.id === id);
      if (pending === undefined) return;
      if (pending.record === undefined) {
        // -> ADR-0010 -- §15: into the live context first, and only then out of the archive
        if (!(await restoreEphemeral(state.session, pending))) {
          pushStatus("the live context would not take it back; it is still in the archive");
          tui.requestRender();
          return;
        }
      }
      await brain.applyArchive({ kind: pending.record === undefined ? "restore-complete" : "restore", id });
      pushStatus(pending.record === undefined ? "put an item back into the live context" : "restored a record to the Brain");
      await refreshArchive();
      await rebuildTranscript();
      await refreshSidebar();
      if (state.view === "tree") await loadTreeView(await brain.read());
      if (state.view === "context") await syncContextView(await brain.read());
      tui.requestRender();
    });
  };
  archiveView.onWithdrawMark = (id) => {
    queueArchiveAction(async () => {
      const result = await brain.applyArchive({ kind: "mark", id, action: null, author: "user" });
      pushStatus(result.refused ? "the archive refused to withdraw the mark" : "mark withdrawn");
      await refreshArchive();
      tui.requestRender();
    });
  };
  archiveView.onDelete = (id) => {
    queueArchiveAction(async () => {
      const result = await brain.applyArchive({ kind: "mark", id, action: "delete", author: "user" });
      pushStatus(
        result.refused
          ? "the archive refused the delete mark"
          : "marked for delete: it goes at the next collapse, and `d` again applies it now",
      );
      await refreshArchive();
      tui.requestRender();
    });
  };

  // -> ADR-0012 -- §12: a block is the same act as the Context view's row
  // -> ADR-0010 -- §14: a card's item is in the live store, or carried in the Brain
  const blockPart = async (part: "chat" | "tool-work" | "ephemera", id: string): Promise<"chat" | "tool-work" | "ephemera"> =>
    part !== "tool-work" || !(await brain.read()).ephemera.some((item) => item.id === id) ? part : "ephemera";
  const onBlock = (act: (part: "chat" | "tool-work" | "ephemera") => void, part: "chat" | "tool-work" | "ephemera", id: string) =>
    void blockPart(part, id)
      .then(act)
      .catch((error: unknown) => {
        pushStatus(`that block could not be changed: ${errorText(error)}`);
        tui.requestRender();
      });
  transcript.onTogglePin = (part, id) =>
    onBlock(async (routed) => {
      if (routed === "tool-work") await syncContextView(await brain.read());
      contextView.onTogglePin?.(routed, id);
    }, part, id);
  transcript.onPinRefused = (reason) => {
    pushStatus(reason);
    tui.requestRender();
  };
  transcript.onArchive = (part, id, now) => onBlock((routed) => contextView.onArchive?.(routed, id, now), part, id);
  transcript.onDelete = (part, id, now) => onBlock((routed) => contextView.onDelete?.(routed, id, now), part, id);
  transcript.onWithdrawMark = (part, id) => onBlock((routed) => contextView.onWithdrawMark?.(routed, id), part, id);
  transcript.onReveal = (start, end) => {
    const top = transcriptScroll.scrollTop;
    const height = transcriptScroll.viewportHeight;
    // -> ADR-0010 -- §1: moving the cursor is reading back, so the end is not followed
    if (start < top) transcriptScroll.scrollTo(start, { disableFollow: true });
    else if (end > top + height) transcriptScroll.scrollTo(Math.max(0, end - height), { disableFollow: true });
  };
  const enterBlockSelection = () => {
    if (!transcript.startSelecting()) {
      pushStatus("nothing in the transcript to select yet");
      tui.requestRender();
      return;
    }
    focusCurrent();
    tui.requestRender();
  };
  const leaveBlockSelection = () => {
    transcript.stopSelecting();
    transcriptScroll.scrollToEnd();
    focusCurrent();
    tui.requestRender();
  };
  transcript.onLeave = leaveBlockSelection;

  /** Draw the open view again when it shows Brain records, from the Brain as it now stands. */
  const refreshBrainViews = async () => {
    const fresh = await brain.read();
    if (state.view === "atlas") atlasView.setData(fresh, liveStaleMarks(fresh, options.root));
    if (state.view === "ledger") ledgerView.setData(fresh);
    if (state.view === "tree") await loadTreeView(fresh);
    if (state.view === "context") await syncContextView(fresh);
  };

  const treeHost: TreeHost = {
    root: options.root,
    brain,
    open: () => state.layer === "context" && state.view === "tree",
    notice: (text) => pushStatus(text),
    edit: (path) => void openInEditor(path),
    changed: async () => {
      gitDueAt = 0;
      await refreshBrainViews();
      await refreshSidebar();
      if (state.view === "tree") void refreshGit();
      tui.requestRender();
    },
  };
  connectTree(treeView, treeHost);
  const toggleEphemeralPin = async (_brainState: Awaited<ReturnType<BrainStore["read"]>>, rowId: string) => {
    // -> ADR-0010 -- §14: a pin keeps the item's text, because its store is about to be gone
    let where: "frozen head" | "live context" = "live context";
    const result = await togglePersonEphemeralPin(brain, rowId, async () => {
      const frozen = [...(await frozenItemsOf()).values()].find((item) => item.id === rowId);
      if (frozen !== undefined) { where = "frozen head"; return frozen; }
      return promptItemsOf(await sessionTranscript(state.session) as unknown as ContextEntryLike[], state.session.generation, state.session.state.handleBase)
        .find((candidate) => candidate.item?.id === rowId)?.item;
    }, Date.now(), options.root);
    if (result === "image") { pushStatus("image results cannot be pinned yet"); return; }
    if (result === "gone") { pushStatus("that item is no longer in the live context"); return; }
    // -> togglePersonEphemeralPin -- a read of an Atlas node pins the node, not the quotation of it
    if (typeof result === "object") pushStatus(atlasPinStatus(result.atlas, result.pinned, state.session.state.atlasMode));
    // -> SPEC.md -- §3.1: released, not deleted: the next collapse archives it
    else pushStatus(result === "unpinned" ? "unpinned an item in the live context" : `pinned an item in the ${where}`);
    await refreshSidebar();
    if (state.view === "context") await syncContextView(await brain.read());
    tui.requestRender();
  };

  contextView.onTogglePin = (partId: string, itemId: string | number) => {
    void (async () => {
      const brainState = await brain.read();
      // -> SPEC.md -- §3.2: the person's pin holds the record against the agent's archive and delete
      if (partId === "chat") {
        const toggled = await toggleChatPin(brain, String(itemId), Date.now());
        pushStatus(toggled.status);
        if (!toggled.changed) {
          tui.requestRender();
          return;
        }
        await rebuildTranscript();
        await refreshSidebar();
        if (state.view === "context") await syncContextView(await brain.read());
        tui.requestRender();
        return;
      }
      // -> SPEC.md -- §3.2: an index head holds a pinned node whole, from the next collapse on
      if (partId === "atlas") {
        const toggled = await toggleAtlasPin(brain, String(itemId), Date.now(), state.session.state.atlasMode);
        pushStatus(toggled.status);
        if (toggled.changed) {
          await refreshSidebar();
          if (state.view === "context") await syncContextView(await brain.read());
        }
        tui.requestRender();
        return;
      }
      // -> SPEC.md -- §3.2: a Ledger record is pinned only in the archive
      if (partId === "ledger" || partId === "transcript") {
        pushStatus(partId === "transcript"
          ? NO_CHAT_RECORD
          : "a Ledger entry is pinned only in the archive layer (ctrl+t)");
        tui.requestRender();
        return;
      }
      if (partId === "files") {
        // -> ADR-0012 -- §6: a file the head still holds can be pinned again, under the same path
        const path = String(itemId);
        const held = brainState.files.find((file) => file.path === path);
        if (held === undefined) {
          try { assertPinnableFile(options.root, path); }
          catch (error) {
            pushStatus(`pin failed: ${errorText(error)}`);
            tui.requestRender();
            return;
          }
          await brain.apply({ kind: "file.pin", path, pinned: "user" }, Date.now());
          pushStatus(`pinned ${path} (you): the head keeps it, read again at every collapse`);
        } else {
          await brain.apply({ kind: "file.pin", path, pinned: null }, Date.now());
          pushStatus(held.pinned === "user" ? `unpinned ${path}` : `took the agent's pin off ${path}`);
        }
        await syncContextView(await brain.read());
        await refreshSidebar();
        tui.requestRender();
        return;
      }
      if (partId === "ephemera" || partId === "tool-work") {
        await toggleEphemeralPin(brainState, String(itemId));
        return;
      }
      // -> ADR-0010 -- §14: a tool's row is a schema in the prompt, with no entry to keep
      if (partId !== "tool-work") return;
    })().catch((error: unknown) => {
      pushStatus(`pin failed: ${errorText(error)}`);
      tui.requestRender();
    });
  };

  // -> SPEC.md -- §4.1: a mark is not the act: a collapse applies it, or `!` at once
  const markRecord = async (partId: string, itemId: string | number, action: "archive" | "delete", now: boolean) => {
    const brainState = await brain.read();
    const found =
      partId === "chat" && brainState.chat.find((record) => String(record.id) === String(itemId)) !== undefined
        ? ({ kind: "chat", id: String(itemId) } as const)
        : partId === "ledger" && brainState.ledger.find((entry) => String(entry.id) === String(itemId)) !== undefined
          ? ({ kind: "ledger", id: String(itemId) } as const)
          : partId === "atlas" && brainState.atlas.find((node) => String(node.id) === String(itemId)) !== undefined
            ? ({ kind: "atlas", id: String(itemId) } as const)
            : undefined;
    if (found !== undefined) {
      if (!now) {
        await brain.apply({ kind: "mark.set", target: found.kind, id: found.id, action, author: "user" }, Date.now());
        pushStatus(`marked ${found.kind} record for ${action} at the next collapse`);
      } else {
        // -> ADR-0010 -- §14: the mark's own application, and no collapse: nothing is swept
        const applied = await applyRecordActionNow(state.session, brain, options.root, found.kind, found.id, action);
        pushStatus(
          applied
            ? `${action === "archive" ? "archived" : "deleted"} the ${found.kind} record now, and rebuilt the head from the change`
            : `that ${found.kind} record is already gone`,
        );
      }
      await rebuildTranscript();
      await syncContextView(await brain.read());
      await refreshBrainViews();
      await refreshSidebar();
      tui.requestRender();
      return;
    }
    if (partId === "chat" || partId === "ledger" || partId === "atlas") {
      pushStatus(`that ${partId} record is no longer in the Brain`);
      tui.requestRender();
      return;
    }
    if (partId === "transcript" || partId === "tool-work" || partId === "ephemera") {
      const id = String(itemId);
      // -> applyEphemeralActionNow -- it decides, and this only says what it did
      const source = partId === "ephemera" ? "head" : "live";
      const frozen = source === "head" ? [...(await frozenItemsOf()).values()].find((item) => item.id === id) : undefined;
      const result = await applyEphemeralActionNow(state.session, id, source, action, now, frozen);
      const said: Record<EphemeralActionResult, string> = {
        gone: source === "head" ? "that item is no longer in the frozen head" : "that item is no longer in the live context",
        marked: "marked the item for deletion at collapse",
        archived: "archived the item now",
        deleted: source === "head" ? "deleted the item now" : "deleted from the model's view; bytes remain until collapse",
        copied: "copied to the archive; the live item could not be removed",
        "not-removed": "the live item could not be removed; its pin is unchanged",
      };
      pushStatus(said[result]);
      if (source === "head" && (result === "gone" || result === "not-removed")) return;
      await rebuildTranscript();
      await syncContextView(await brain.read());
      await refreshSidebar();
      tui.requestRender();
      return;
    }
    pushStatus("that entry is the prompt's to describe, not a record to mark");
    tui.requestRender();
  };
  let contextActionQueue: Promise<void> = Promise.resolve();
  const queueContextAction = (action: () => Promise<void>) => {
    if (state.collapsing) {
      pushStatus("collapsing — hold on");
      tui.requestRender();
      return;
    }
    contextActionQueue = contextActionQueue.then(action).catch((error: unknown) => {
      pushStatus(`context action failed: ${errorText(error)}`);
      tui.requestRender();
    });
  };
  contextView.onDelete = (partId, itemId, now) => queueContextAction(() => markRecord(partId, itemId, "delete", now));
  contextView.onArchive = (partId, itemId, now) => queueContextAction(() => markRecord(partId, itemId, "archive", now));

  // -> SPEC.md -- §4.1: the person may withdraw a mark of either author
  const withdrawRecordMark = async (target: "chat" | "ledger" | "atlas", id: string) => {
    try {
      await brain.apply({ kind: "mark.clear", target, id, author: "user" }, Date.now());
      pushStatus("mark withdrawn");
    } catch (error) {
      pushStatus(`could not withdraw mark: ${errorText(error)}`);
    }
    await rebuildTranscript();
    await syncContextView(await brain.read());
    await refreshBrainViews();
    await refreshSidebar();
    tui.requestRender();
  };

  // -> ADR-0010 -- §14: one mark means one thing in every view
  for (const [book, view] of [["atlas", atlasView], ["ledger", ledgerView]] as const) {
    view.controls.onMark = (id, action, now) => queueContextAction(() => markRecord(book, id, action, now));
    view.controls.onWithdraw = (id) => queueContextAction(() => withdrawRecordMark(book, id));
  }

  contextView.onWithdrawMark = (partId, itemId) => {
    queueContextAction(async () => {
      const brainState = await brain.read();
      if (partId === "transcript" || partId === "tool-work" || partId === "ephemera") {
        await brain.apply({ kind: "ephemeral.delete-mark", id: String(itemId), marked: false }, Date.now());
        await rebuildTranscript();
        await syncContextView(await brain.read());
        tui.requestRender();
        return;
      }
      const kind =
        partId === "chat" && brainState.chat.some((record) => String(record.id) === String(itemId))
          ? "chat"
          : partId === "ledger" && brainState.ledger.some((entry) => String(entry.id) === String(itemId))
            ? "ledger"
            : partId === "atlas" && brainState.atlas.some((node) => String(node.id) === String(itemId))
              ? "atlas"
              : undefined;
      if (kind === undefined) {
        pushStatus(partId === "ephemera" ? "an item kept in the context carries no mark; a pin is what holds it" : "nothing here carries a mark");
        tui.requestRender();
        return;
      }
      await withdrawRecordMark(kind, String(itemId));
    });
  };
  // -> ADR-0010 -- §1: panels edge to edge, and no margin
  const rows = () => terminal.rows;
  const footer = new FooterView(() => footerHints());
  const filling = { basis: 0, grow: 1, minSize: 3 };
  // -> ADR-0010 -- §1: its 28 cells would be most of a phone's screen
  const sidebarShown = (width: number): boolean => isSidebarShown(width, state.sidebarChoice);
  /** The width the open view has, which decides whether it can be two panels. */
  const viewWidth = (viewport: Viewport): number => viewport.width - (sidebarShown(viewport.width) ? sidebarWidth : 0);
  const split = (
    view: SplitOptions["view"] & { detailHasKeys?(): boolean },
    list: PaneScrollView,
    detail: PaneScrollView,
    listWidth: number,
    holdsKeys: () => boolean = () => true,
    /** The Tree: made to the room it has; when narrow, its text takes the whole view while it has the keys. */
    browser = false,
  ) => {
    const lists = lit(() => holdsKeys() && view.detailHasKeys?.() !== true);
    const details = lit(() => holdsKeys() && view.detailHasKeys?.() === true);
    return splitView({ view, list, detail, listWidth, listFills: browser, detailAlone: () => browser && details(), keysIn: () => (lists() ? "list" : details() ? "detail" : undefined), viewWidth, rows });
  };
  /** The Context view needs more room than the others before its detail stands beside it. */
  const CONTEXT_SPLIT_FROM = 92;
  const onView = (view: ViewMode) => () => state.view === view && state.layer === "context";
  const workPane = new Column([
    { component: panel({ text: () => transcript.panelText(), focused: transcriptLit, body: [scrolling(transcriptScroll)], rows }), ...filling, visible: onView("chat") },
    { component: editor, basis: "auto", minSize: 3, visible: onView("chat") },
    {
      component: split(jobsView, jobsListScroll, jobsDetailScroll, 36, () => !jobsView.isTyping()),
      ...filling,
      visible: onView("jobs"),
    },
    { component: jobsView.inputPane, basis: 3, visible: () => onView("jobs")() && jobsView.isTyping() },
    { component: split(atlasView, atlasListScroll, atlasDetailScroll, 42), ...filling, visible: onView("atlas") },
    { component: split(ledgerView, ledgerListScroll, ledgerDetailScroll, 46), ...filling, visible: onView("ledger") },
    { component: split(treeView, treeListScroll, treeDetailScroll, 54, () => true, true), ...filling, visible: onView("tree") },
    { component: split(skillsView, skillsListScroll, skillsDetailScroll, 38), ...filling, visible: onView("skills") },
    { component: split(contextView, contextListScroll, contextDetailScroll, 58), ...filling, visible: (viewport: Viewport) => onView("context")() && viewWidth(viewport) >= CONTEXT_SPLIT_FROM },
    {
      component: panel({ text: () => contextView.foldText(), focused: lit(() => true), body: [scrolling(contextScroll)], rows }),
      ...filling,
      visible: (viewport: Viewport) => onView("context")() && viewWidth(viewport) < CONTEXT_SPLIT_FROM,
    },
    { component: panel({ text: () => archiveView.panelText(), focused: lit(() => true), body: [scrolling(archiveScroll)], rows }), ...filling, visible: () => state.layer === "archive" },
  ]);
  const panes = new Row([
    { component: sidebar, basis: sidebarWidth, visible: (viewport: Viewport) => sidebarShown(viewport.width) },
    { component: workPane, basis: 0, grow: 1, minSize: 20 },
  ]);
  const boxedBar = (viewport: Viewport) => barRows(viewport.height) === 3;
  const screen = new Column([
    { component: header, basis: 1 },
    { component: panes, basis: 0, grow: 1, minSize: 6 },
    { component: tokenBar, basis: 3, visible: boxedBar },
    { component: tokenBar, basis: 2, visible: (viewport: Viewport) => !boxedBar(viewport) },
    { component: footer, basis: 1 },
  ]);

  tui.setLayoutRoot(screen);
  tui.start();
  tui.setFocus(editor);

  let activeModelPicker: ModelPicker | undefined;
  const closeOverlay = () => {
    activeModelPicker = undefined;
    state.overlayHandle?.hide();
    state.overlayHandle = undefined;
    state.overlayOpen = false;
    focusCurrent();
    tui.requestRender();
  };

  // -> ADR-0010 -- §16: a collapse that opens a new session leaves it behind
  /** The last session that failed, and why; it counts only while that session is the one on screen. */
  let failure: { session: LiveSession; error: SessionFailed } | undefined;
  const sessionFailure = (): SessionFailed | undefined => (failure?.session === state.session ? failure.error : undefined);
  let shown: { entries: TranscriptEntry[]; pending: Array<{ text: string; mode: string }> } = { entries: [], pending: [] };
  // -> ADR-0010 -- §16: what is on screen can no longer be read again
  /** Show the transcript, with a failed session's reason as its last line. */
  const showEntries = (entries: TranscriptEntry[], pending: Array<{ text: string; mode: string }>): void => {
    shown = { entries, pending };
    const failed = sessionFailure();
    transcript.setEntries(failed === undefined ? entries : [...entries, {
      kind: "status",
      tone: "warn",
      text: `The session failed, and the agent has stopped: ${drawable(firstCause(failed))}. Close Carto (ctrl+c twice) and open it again: what was saved is kept, and the run goes on.`,
    } as TranscriptEntry], pending);
  };
  // -> ADR-0010 -- §16: a key that asks the failed session ends in a notice, not in the end of Carto
  const askedTheDead = (reason: unknown): void => {
    if (!(reason instanceof SessionFailed)) throw reason;
    pushStatus("the session failed — close Carto and open it again");
  };
  const watchForFailure = (session: LiveSession): void => {
    process.off("unhandledRejection", askedTheDead);
    failure = undefined;
    headerState.failed = false;
    void session.harness.closed.then((end) => {
      // -> ADR-0010 -- §16: a collapse that meets a failure reopens the session itself, and says so
      if (end.kind !== "failed" || session !== state.session || state.collapsing || shutdownRequested) return;
      failure = { session, error: new SessionFailed(end.error) };
      process.on("unhandledRejection", askedTheDead);
      state.activity.observeRun(false);
      headerState.failed = true;
      headerState.running = false;
      transcript.setRunning(false);
      transcript.setLive([]);
      showEntries(shown.entries, shown.pending);
      tui.requestRender();
      ringBell();
    });
  };

  let shutdownRequested = false;
  // -> ADR-0010 -- §18: armed by work seen here, so the state Carto opens in never rings
  /** The agent has worked since the bell last rang, or since the person last stopped it. */
  let bellArmed = false;
  /** How many requested collapses are being judged: what follows the run that ended is not known yet. */
  let judgingCollapse = 0;
  const ringBell = (): void => {
    if (!bellArmed || shutdownRequested) return;
    bellArmed = false;
    // -> ADR-0010 -- §18: a write of its own, so it lands between two frames and never inside one
    terminal.write("\x07");
  };
  // -> SPEC.md -- §8: one bell when Carto goes from working to waiting for the person
  /** Rings once the session is at rest, when only the person can start the agent again. */
  const ringIfWaiting = (): void => {
    const session = state.session;
    if (!bellArmed) return;
    void (async () => {
      await waitForRunEnd(session);
      const resting = await restsWithTime(session);
      if (session !== state.session || state.running || state.collapsing || judgingCollapse > 0 || session.state.collapseRequested !== null) return;
      // -> ADR-0010 -- §18: a pause that cut the run is the person's own act, and the work after it arms the bell again
      if (session.state.cutByPause === true) bellArmed = false;
      else if (!resting) ringBell();
    })().catch(() => undefined);
  };
  state.activity.onWork = () => { bellArmed = true; };
  state.activity.onRest = ringIfWaiting;
  let resolveRun: ((code: number) => void) | undefined;
  const runDone = new Promise<number>((resolve) => {
    resolveRun = resolve;
  });
  let liveTimer: ReturnType<typeof setInterval> | undefined;
  const shutdown = async (code: number): Promise<void> => {
    if (shutdownRequested) return;
    shutdownRequested = true;
    unsubJobs();
    if (jobsTimer !== undefined) clearTimeout(jobsTimer);
    if (liveTimer !== undefined) clearInterval(liveTimer);
    projectFiles.halt();
    process.off("unhandledRejection", askedTheDead);
    tui.stop();
    await state.liveWatch?.stop().catch(() => undefined);
    state.liveWatch = undefined;
    const failed = sessionFailure();
    try {
      // -> ADR-0010 -- §16: a failed session has no run to stop and closed itself already
      if (code === WIPE_REQUESTED && failed === undefined) {
        // -> ADR-0010 -- §16: what waits its turn must finish before the session is closed
        await admission;
        await interruptRun(state.session);
        await contextActionQueue;
        await transcriptRebuild?.catch(() => undefined);
        await capacityRefreshFlight?.catch(() => undefined);
      }
      await closeWithJobs(state.session, jobs, code === WIPE_REQUESTED && failed === undefined);
      if (failed !== undefined && code !== WIPE_REQUESTED) process.stderr.write(`carto: ${errorWithCauses(failed)}\n`);
      resolveRun?.(failed !== undefined && code === 0 ? 1 : code);
    } catch (error) {
      process.stderr.write(`Carto could not close cleanly; no wipe was attempted: ${errorText(error)}\n`);
      resolveRun?.(1);
    }
  };

  const shownBookSig: { atlas: string; ledger: string } = { atlas: "", ledger: "" };
  let shownTreeSig = "";
  let shownSidebarSig = "";
  let lastFrozen: { generation: string; text: string } | undefined;
  // -> ADR-0010 -- §10: the frozen head, then the context entries, in prompt order
  const performTranscriptRebuild = async (): Promise<void> => {
    // -> ADR-0010 -- §10: on the way out the session is closed, and nothing is left to draw
    if (shutdownRequested || sessionFailure() !== undefined) return;
    try {
      const brainState = await brain.read();
      const entries = (await sessionTranscript(state.session)) as unknown as ContextEntryLike[];

      const visibleMessages: BlockMessageLike[] = [];
      for (const entry of entries) {
        const message = messageOf(entry);
        if (message === undefined) continue;
        visibleMessages.push(message as unknown as BlockMessageLike);
      }

      const person: Array<{ key: number; entry: TranscriptEntry }> = [];
      const landedTexts: Array<{ text: string; t: number }> = [];
      const toolErrors = new Map<string, boolean>();
      const toolOutputs = new Map<string, { text: string; resultId: string; entryKey: string; order: number }>();
      const assistantParts: Array<{ entryId: number; parts: unknown[]; partKeys?: readonly string[] | undefined; stopReason?: string }> = [];
      // -> SPEC.md -- §5.4: one order and one numbering for both views
      const promptItems = promptItemsOf(entries, state.session.generation, state.session.state.handleBase);
      for (const entry of entries) {
        const id = typeof entry.id === "number" ? entry.id : 0;
        const message = messageOf(entry);
        if (message === undefined) continue;
        const role = typeof message.role === "string" ? message.role : "";
        if (role === "user") {
          const text = userText(message.content);
          if (isStateBlockText(text) || text.trim().length === 0) continue;
          const t = timestampOf(message);
          const stamped = stampHandleOf(message.content);
          person.push({ key: id, entry: { kind: "person", text, ...(stamped === undefined ? {} : { handle: stamped }) } });
          landedTexts.push({ text, t });
        } else if (role === "assistant" && Array.isArray(message.content)) {
          const parts = message.content as unknown[];
          const stopReason = typeof message.stopReason === "string" ? message.stopReason : undefined;
          if (parts.length > 0) assistantParts.push({ entryId: id, parts, partKeys: entry.partKeys, ...(stopReason === undefined ? {} : { stopReason }) });
        } else if (role === "toolResult" && isRecord(message)) {
          const callId = (message as Record<string, unknown>).toolCallId;
          if (typeof callId === "string") {
            if ((message as Record<string, unknown>).isError === true) toolErrors.set(callId, true);
            const out = transcriptResultText(message.content, (message as Record<string, unknown>).details);
            toolOutputs.set(callId, { text: out, resultId: ephemeralItemId(state.session.generation, id, "r"), entryKey: String(id), order: id });
          }
        }
      }
      const handles = promptHandles(promptItems);
      // -> ADR-0012 -- §2: each row has the handle of the item it is
      const handleFor = (key: string): { handle?: string } => {
        const handle = handles.ephemeral(key);
        return handle === undefined ? {} : { handle };
      };
      for (const item of person) {
        const handle = handles.ephemeral(String(item.key));
        if (handle !== undefined && item.entry.kind === "person" && item.entry.handle === undefined) item.entry.handle = handle;
      }

      const cards: Array<{ key: number; entry: TranscriptEntry }> = [];
      const agent: Array<{ key: number; entry: TranscriptEntry }> = [];
      // -> ADR-0010 -- §10: one line for each stop reason, as a warning when the turn was cut short
      const stops: Array<{ key: number; entry: TranscriptEntry }> = [];
      for (const { entryId, parts, partKeys, stopReason } of assistantParts) {
        if (stopReason !== undefined) {
          const warn = stopReason === "length" || stopReason === "error" || stopReason === "aborted";
          stops.push({
            key: entryId + (parts.length + 1) * 0.0001,
            entry: { kind: "status", text: `stopped: ${stopReason}`, turn: entryId, ...(warn ? { tone: "warn" as const } : {}) },
          });
        }
        parts.forEach((part, partIndex) => {
          if (!isRecord(part)) return;
          const key = entryId + (partIndex + 1) * 0.0001;
          const itemHandle = handleFor(`${entryId}-${partIndex}`);
          const partKey = partKeys?.[partIndex];
          const source = partKey === undefined ? {} : { sourceId: ephemeralItemId(state.session.generation, entryId, partKey) };
          if (part.type === "thinking" && typeof part.thinking === "string" && part.thinking.trim().length > 0) {
            cards.push({ key, entry: { kind: "reasoning", id: `ctx-${entryId}-${partIndex}`, text: part.thinking, turn: entryId, ...itemHandle, ...source } });
          } else if (part.type === "text" && typeof part.text === "string" && part.text.trim().length > 0) {
            cards.push({ key, entry: { kind: "output", id: `ctx-${entryId}-${partIndex}`, text: part.text, turn: entryId, ...itemHandle, ...source } });
          } else if (part.type === "toolCall" && typeof part.name === "string") {
            const callId = typeof part.id === "string" ? part.id : undefined;
            const output = callId !== undefined ? toolOutputs.get(callId) : undefined;
            if (part.name === "chat" && callId !== undefined && output !== undefined && toolErrors.get(callId) !== true && isRecord(part.arguments) && typeof part.arguments.text === "string") {
              const record = brainState.chat.find((candidate) => candidate.id === `chat:${callId}`);
              const chatHandle = record === undefined ? undefined : handleOf(brainState.handles, "chat", record.id);
              agent.push({ key: key + 0.00001, entry: { kind: "agent", text: part.arguments.text, turn: entryId, ...(record === undefined ? source : { recordId: record.id, mark: record.mark, ...(record.pinned === undefined ? {} : { pinned: true }) }), ...(chatHandle === undefined ? {} : { handle: chatHandle }) } });
            }
            cards.push({
              key,
              entry: {
                kind: "tool",
                id: `ctx-${entryId}-${partIndex}`,
                name: part.name,
                args: formatToolArgs(part.arguments, part.name),
                turn: entryId,
                ...itemHandle,
                ...source,
              },
            });
            if (output !== undefined) {
              const handle = toolRowHandle(handles, `${entryId}-${partIndex}`, output.entryKey);
              cards.push({
                key: output.order,
                entry: {
                  kind: "tool", id: `result-${output.entryKey}`, name: part.name, args: "",
                  output: output.text, resultId: output.resultId, turn: entryId,
                  ...(handle === undefined ? {} : { handle }),
                  ...(callId !== undefined && toolErrors.get(callId) === true ? { failed: true } : {}),
                },
              });
            }
          }
        });
      }

      for (const { entry } of cards) {
        if (!isCard(entry)) continue;
        const id = entry.resultId ?? entry.sourceId;
        if (id !== undefined && brainState.ephemeralDeletes?.includes(id)) entry.deleteMarked = true;
      }

      // -> ADR-0010 -- §10: the sidecar names the records behind the head's bytes
      const sidecar = await readFile(snapshotPaths(options.root, state.session.generation).sidecar, "utf8")
        .then((text) => JSON.parse(text) as { chat?: string[]; ephemeralItems?: Array<{ handle: string; item: import("../domain/records.js").PinnedEphemeral }> })
        .catch(() => ({} as { chat?: string[]; ephemeralItems?: Array<{ handle: string; item: import("../domain/records.js").PinnedEphemeral }> }));
      const headChat = Array.isArray(sidecar.chat) ? sidecar.chat : [];
      const headItems = sidecar.ephemeralItems === undefined
        ? state.session.state.headEphemera ?? new Map()
        : new Map(sidecar.ephemeralItems.map(({ handle, item }) => [handle, item]));
      const projection = await readFile(state.session.markdownPath, "utf8").catch(() => undefined);
      if (projection !== undefined) lastFrozen = { generation: state.session.generation, text: projection };
      const head = frozenTranscript(
        projection ?? (lastFrozen?.generation === state.session.generation ? lastFrozen.text : ""),
        brainState, headChat, headItems, state.session.state.person,
      );

      // -> ADR-0010 -- §10: a record in the head cannot claim a line of the body
      const bindings = personChatBindings(entries, brainState.chat, new Set(Array.isArray(sidecar.chat) ? headChat : brainState.chat.map((record) => record.id)));
      for (const item of person) {
        if (item.entry.kind !== "person") continue;
        const id = bindings.get(item.key);
        if (id === undefined) {
          item.entry = { ...item.entry, sourceId: ephemeralItemId(state.session.generation, item.key, "x0") };
        } else {
          // -> ADR-0012 -- §2: an older entry has no stamp, so its bound record names it
          const bound = item.entry.handle === undefined ? handleOf(brainState.handles, "chat", id) : undefined;
          const record = brainState.chat.find((candidate) => candidate.id === id);
          item.entry = { ...item.entry, recordId: id, mark: record?.mark, ...(record?.pinned === undefined ? {} : { pinned: true }), ...(bound === undefined ? {} : { handle: bound }) };
        }
      }

      // -> ADR-0010 -- §10: a promoted card is drawn here until the head holds it
      const headChatIds = new Set(headChat);
      const promoted = brainState.chat
        .filter((record) => record.id.startsWith("chat:promote:") && !headChatIds.has(record.id))
        .sort((left, right) => left.createdAt - right.createdAt);
      for (const record of promoted) {
        const handle = handleOf(brainState.handles, "chat", record.id);
        agent.push({ key: record.createdAt, entry: { kind: "agent", text: record.text, recordId: record.id, mark: record.mark, ...(record.pinned === undefined ? {} : { pinned: true }), ...(handle === undefined ? {} : { handle }) } });
      }

      // -> ADR-0010 -- §7: matched by text and time, the oldest first, at best effort
      if (state.pending.length > 0) {
        const remaining: PendingItem[] = [];
        const pool = [...landedTexts];
        for (const item of state.pending) {
          const index = pool.findIndex((landed) => landed.text === item.text && landed.t >= item.at - 5_000);
          if (index !== -1) {
            pool.splice(index, 1);
          } else {
            remaining.push(item);
          }
        }
        state.pending = remaining;
      }

      // -> ADR-0010 -- §10: the same split as the state block's
      const blockMessages = visibleMessages.filter((message) => !isMarkerMessage(message));
      const parts = splitContextMessages(blockMessages);
      barState.parts = { system: parts.systemTokens, transcript: parts.transcriptTokens, toolWork: parts.toolWorkTokens };

      const sig = [
        state.session.generation,
        JSON.stringify(head),
        JSON.stringify(person),
        JSON.stringify(cards),
        JSON.stringify(stops),
        JSON.stringify(agent),
        state.pending.map((item) => item.text).join("\u0001"),
        state.notes.join("\u0002"),
        String(state.session.state.runFailures?.length ?? 0),
        String(Math.round(parts.systemTokens)),
        String(Math.round(parts.transcriptTokens)),
        String(Math.round(parts.toolWorkTokens)),
        String(state.session.state.lastReportedInput ?? ""),
        String(state.session.state.contextWindow),
      ].join("|");
      if (sig !== state.sig) {
        state.sig = sig;
        const notes = state.notes.map((text, index) => ({
          key: Number.MAX_SAFE_INTEGER - state.notes.length + index,
          entry: { kind: "status", text, tone: "warn" } as TranscriptEntry,
        }));
        // -> SPEC.md -- §9: why a run failed stands in the place where it failed
        const failures = (state.session.state.runFailures ?? []).map(({ after, text }) => ({ key: after + 0.9, entry: { kind: "status", text, tone: "warn" } as TranscriptEntry }));
        const live = [...person, ...cards, ...stops, ...agent, ...failures, ...notes];
        showEntries(
          orderTranscript(head, live),
          state.pending.map((item) => ({ text: item.text, mode: item.mode })),
        );
        tui.requestRender();
      }

      // -> ADR-0010 -- §13: the sidebar's map is made from the Context view's own rows
      await syncContextView(brainState);

      // -> SPEC.md -- §8: one digest of what the books show, so a quiet Brain draws nothing
      const brainSig = createHash("sha1")
        .update(JSON.stringify([brainState.chat, brainState.ledger, brainState.atlas, brainState.files, brainState.ephemera]))
        .digest("hex");
      if (state.layer === "context" && (state.view === "atlas" || state.view === "ledger") && shownBookSig[state.view] !== brainSig) {
        shownBookSig[state.view] = brainSig;
        if (state.view === "atlas") atlasView.setData(brainState, liveStaleMarks(brainState, options.root));
        else ledgerView.setData(brainState);
        tui.requestRender();
      }
      // -> SPEC.md -- §8: the Tree follows on this drain too, not only on the slow timer
      if (state.layer === "context" && state.view === "tree") {
        if (brainSig !== shownTreeSig) {
          await loadTreeView(brainState);
          shownTreeSig = brainSig;
          tui.requestRender();
        }
      }
      if (brainSig !== shownSidebarSig) {
        shownSidebarSig = brainSig;
        await refreshSidebar();
      }
    } catch (error) {
      // -> ADR-0010 -- §10: a shutdown closed the session; any other error is real
      if (!shutdownRequested) throw error;
    }
  };
  let transcriptRebuild: Promise<void> | undefined;
  let rebuildRequested = false;
  const rebuildTranscript = (duringCollapse = false): Promise<void> => {
    // -> ADR-0010 -- §9: only the collapse itself reads a session that is being replaced
    if (state.collapsing && !duringCollapse) return Promise.resolve();
    rebuildRequested = true;
    if (transcriptRebuild !== undefined) return transcriptRebuild;
    transcriptRebuild = (async () => {
      do {
        rebuildRequested = false;
        await performTranscriptRebuild();
      } while (rebuildRequested);
    })().finally(() => { transcriptRebuild = undefined; });
    return transcriptRebuild;
  };

  const startLiveWatch = async (): Promise<void> => {
    const session = state.session;
    watchForFailure(session);
    const watch = await session.conversation.watch(BACKGROUND_CONTEXT).catch(() => undefined);
    if (watch === undefined) return;
    if (shutdownRequested || session !== state.session) {
      await watch.stop().catch(() => undefined);
      return;
    }
    state.liveWatch = watch;
    const observeRun = (value: typeof watch.value) => {
      if (session !== state.session) return;
      const live = value.docs[LiveDoc.definition.kind] as LiveState | undefined;
      state.activity.observeRun(live?.run !== undefined);
      headerState.running = state.running;
      transcript.setRunning(state.running);
      tui.requestRender();
    };
    // -> ADR-0010 -- §11: the run may be active before the watch arrives
    observeRun(watch.value);
    const entryStream = new ConversationTranscript((query, limit, ctx) =>
      session.conversation.entries(query, limit, undefined, ctx),
    );
    let lastItems: readonly unknown[] | undefined = watch.value === undefined ? undefined : entryStream.merge(watch.value).items;
    let landed: HandleNumbering | undefined;
    let hadLive = false;
    watch.start(async (call) => {
      if (shutdownRequested || call.kind !== "value" || session !== state.session) return;
      observeRun(call.value);
      const merged = entryStream.merge(call.value);
      const entriesChanged = merged.items !== lastItems;
      lastItems = merged.items;
      if (entriesChanged || landed === undefined) {
        // -> ADR-0010 -- §11: SQLite is not read again at every streamed token
        const log = (await sessionTranscript(session).catch(() => undefined)) as unknown as ContextEntryLike[] | undefined;
        // -> ADR-0012 -- §2: with a log that cannot be read a card shows no handle, and never a wrong one
        landed = log === undefined ? undefined : new HandleNumbering(session.state.handleBase);
        for (const entry of log ?? []) landed?.feed(entry);
      }
      if (shutdownRequested || session !== state.session) return;
      const live = (call.value.docs[LiveDoc.definition.kind] as LiveState | undefined) ?? LiveDoc.definition.initial();
      // -> ADR-0012 -- §2: an item in flight goes on from the last number
      const cards = liveCardsOf(live, landed);
      transcript.setLive(cards);
      tui.requestRender();
      const hasLive = cards.length > 0 || live.generation !== undefined || (live.tools?.length ?? 0) > 0;
      if (entriesChanged || (hadLive && !hasLive)) {
        setImmediate(() => {
          void rebuildTranscript().catch(() => undefined);
        });
      }
      hadLive = hasLive;
      // -> ADR-0010 -- §9: a rest wakes the agent with no line of the person behind it
      if (live.run === undefined && session.state.collapseRequested !== null) {
        void serviceCollapseRequest().catch(() => undefined);
      }
    });
  };

  // -> ADR-0010 -- §7: submissions and collapses take turns
  let admission: Promise<unknown> = Promise.resolve();
  const admitting = <T>(work: () => Promise<T>): Promise<T> => {
    const run = admission.then(work, work);
    admission = run.catch(() => undefined);
    return run;
  };

  const runCollapse = (reason: string, automatic = false, trigger?: "agent" | "automatic"): Promise<void> => {
    if (state.collapsing) return Promise.resolve();
    state.collapsing = true;
    return admitting(() => collapseNow(reason, automatic, trigger));
  };

  // -> ADR-0010 -- §9: asked wherever a run can end, and the session decides
  const serviceCollapseRequest = async (): Promise<void> => {
    if (state.collapsing || shutdownRequested) return;
    let verdict: CollapseVerdict;
    judgingCollapse += 1;
    try {
      verdict = await state.session.reviewCollapseRequest();
    } finally {
      judgingCollapse -= 1;
    }
    // -> ADR-0010 -- §18: no collapse follows, so the run that ended was the last thing
    if (verdict.kind !== "collapse") ringIfWaiting();
    // -> ADR-0010 -- §9: a shutdown may begin while the review reads the Brain
    if (verdict.kind === "none" || shutdownRequested) return;
    if (verdict.kind === "stop") {
      state.notes.push(verdict.explanation);
      pushStatus("collapse stopped: it would only repeat itself — see the transcript");
      await rebuildTranscript();
      tui.requestRender();
      return;
    }
    // -> ADR-0010 -- §9: the session carries a lean verdict to the collapse itself
    await runCollapse(verdict.reason, true, verdict.trigger);
  };

  const collapseNow = async (reason: string, automatic: boolean, trigger?: "agent" | "automatic") => {
    const previous = state.session.generation;
    pushStatus(`collapsing context at ${suffix(previous)}: ${reason}…`);
    // -> ADR-0010 -- §9: the person's collapse drops the queue, an automatic one carries it
    if (!automatic && state.pending.length > 0) {
      pushStatus(`${state.pending.length} queued message(s) dropped by the collapse`);
      state.pending = [];
    }
    transcript.setLive([]);
    await state.liveWatch?.stop().catch(() => undefined);
    state.liveWatch = undefined;
    try {
      // -> ADR-0010 -- §9: interrupt first, or the collapse waits for an edit that waits for the run
      if (!automatic) await interruptRun(state.session);
      await contextActionQueue;
      // -> ADR-0010 -- §9: a fresh view, after the run and the queued edits have settled
      await rebuildTranscript(true);
      transcript.setLive([]);
      const outcome = await collapseLiveSession(
        state.session,
        sessionOptions(),
        reason,
        {},
        { automatic, ...(trigger === undefined ? {} : { trigger }) },
      );
      state.collapseEpoch += 1;
      // -> SPEC.md -- §6.3: a collapse does not move the person's place in the Tree
      state.session = outcome.session;
      state.activity.observeRun(false);
      headerState.running = state.running;
      transcript.setRunning(state.running);
      headerState.session = outcome.session;
      barState.session = outcome.session;
      bindTelemetry(outcome.session);
      void startLiveWatch();
      pushStatus(`collapsed and rebuilt from the Brain (${suffix(previous)} → ${suffix(outcome.report.generation)})`);
      if (automatic) {
        const carried = outcome.carried === 0 ? "" : ` · ${outcome.carried} queued message(s) carried over`;
        pushStatus(`${reason}${carried}${outcome.resumed ? " · the agent goes on" : " · paused, so it waits"}`);
      }
      if (outcome.lean) pushStatus(leanRebuildStatus(outcome.removedPins));
      // -> SPEC.md -- §3.3: what the archive did is told to the person, never to the agent
      if (outcome.report.restored.length > 0) pushStatus(`${outcome.report.restored.length} item(s) came back out of the archive`);
      if (outcome.report.deleted.length > 0) pushStatus(`${outcome.report.deleted.length} archived item(s) deleted for good`);
      if (outcome.report.dropped.length > 0) pushStatus(`${outcome.report.dropped.length} archived item(s) past their grace, gone`);
      await refreshSidebar();
      await refreshArchive();
    } catch (error) {
      state.collapseEpoch += 1;
      pushStatus(`collapse failed: ${errorText(error)}`);
      // -> ADR-0010 -- §9: the old session may be closed by now, and the journal says what survived
      try {
        await closeLiveSession(state.session).catch(() => undefined);
        const recovered = await openLiveSession(sessionOptions());
        state.session = recovered;
        state.activity.observeRun(false);
        headerState.running = state.running;
      transcript.setRunning(state.running);
        headerState.session = recovered;
        barState.session = recovered;
        bindTelemetry(recovered);
        void startLiveWatch();
      } catch (recoveryError) {
        tui.stop();
        process.stderr.write(`Collapse recovery failed: ${errorText(recoveryError)}. Generation files were preserved.\n`);
        shutdownRequested = true;
        resolveRun?.(1);
      }
    } finally {
      state.collapsing = false;
      // -> ADR-0010 -- §18: a collapse by hand is the person's own act, and so is the end of the run it cut
      if (!automatic) bellArmed = false;
      ringIfWaiting();
      headerState.running = state.running;
      transcript.setRunning(state.running);
      await rebuildTranscript();
      tui.requestRender();
      // -> ADR-0010 -- §9: a run that started during the rebuild may have asked again
      if (state.session.state.collapseRequested !== null) void serviceCollapseRequest().catch(() => undefined);
    }
  };

  let capacityRefreshFlight: Promise<void> | undefined;
  const refreshAdvertisedWindow = async () => {
    if (capacityRefreshFlight !== undefined) return capacityRefreshFlight;
    const work = (async () => {
      const sink = new Writable({
        write(chunk, _encoding, callback) {
          const line = String(chunk).trim();
          if (line.length > 0) pushStatus(line);
          callback();
        },
      });
      await applyCapacityRefresh(state.session, refresh, options.models, state.model.provider, state.model.modelId, sink);
      if (shutdownRequested) return;
      tui.requestRender();
      await rebuildTranscript();
    })();
    capacityRefreshFlight = work;
    try {
      await work;
    } finally {
      if (capacityRefreshFlight === work) capacityRefreshFlight = undefined;
    }
  };

  // -> ADR-0010 -- §16: the header says it, and this notice would cover the header
  /** Say why something failed; says nothing when the session failed. */
  const sayFailed = async (what: string, error: unknown): Promise<void> => {
    if (error instanceof SessionFailed) return;
    // -> ADR-0010 -- §16: the error comes a moment before the session is known to have failed
    const moment = new Promise<undefined>((resolve) => { setTimeout(resolve, 50, undefined); });
    if ((await Promise.race([state.session.harness.closed, moment]))?.kind !== "failed") {
      pushStatus(`${what} failed: ${errorText(error)}`);
      tui.requestRender();
    }
  };

  const runSubmission = async (message: string, skillName?: string, rule = false) => {
    // -> SPEC.md -- §4: a message sent during a collapse waits for the new session
    const epoch = state.collapseEpoch;
    state.notes = [];
    state.activity.beginSubmission();
    headerState.running = state.running;
      transcript.setRunning(state.running);
    tui.requestRender();
    try {
      const whenBusy = state.sendMode === "after run" ? "followUp" : "steer";
      const submission = await admitting(() => sendAndGoOn(state.session, state.sendMode === "now" ? "now" : whenBusy, async () => {
        if (skillName === undefined) {
          const sent = await submitInput(state.session, message, whenBusy, { rule });
          if (rule) pushStatus(await ruleSentLine(state.session.brain, message));
          return sent;
        }
        const skill = scanSkills().find((candidate) => candidate.name === skillName);
        if (skill === undefined) throw new Error(`there is no skill named ${skillName}; the message was not sent`);
        return submitSkillInput(state.session, skill, message, whenBusy);
      }));
      await rebuildTranscript();
      const settled = await submission.wait(BACKGROUND_CONTEXT);
      // -> ADR-0010 -- §7: said at once, unless a collapse has its own words for it
      if (settled.status !== "done" && epoch === state.collapseEpoch && !state.collapsing && state.session.state.collapseRequested === null) {
        pushStatus(runEndText(settled));
      }
      await waitForRunEnd(state.session);
    } catch (error) {
      if (epoch === state.collapseEpoch && !state.collapsing) void sayFailed("the run", error);
    }
    state.activity.endSubmission();
    headerState.running = state.running;
      transcript.setRunning(state.running);
    // -> ADR-0010 -- §16: every read below would raise against a closed session
    if (shutdownRequested) return;
    await rebuildTranscript();
    await serviceCollapseRequest();
    // -> ADR-0010 -- §11: a timed rest needs nothing here: it is a durable task
    if (options.refreshCapacity === true) await refreshAdvertisedWindow();
    await refreshSidebar();
    tui.requestRender();
  };

  // -> ADR-0009 -- §4: a mode is saved before it takes effect
  const toggleReadOnly = () => {
    try {
      const settings = setProjectModes(state.session, { readOnly: !state.session.state.readOnly });
      flash(settings.readOnly ? "read only mode — create and edit will refuse" : "edit mode — the agent may change files", 1_800);
      tui.requestRender();
    } catch (error) { pushStatus(`mode not changed: ${errorText(error)}`); }
  };
  const togglePathScope = () => {
    try {
      const settings = setProjectModes(state.session, { pathScope: state.session.state.pathScope === "relaxed" ? "strict" : "relaxed" });
      flash(settings.pathScope === "relaxed" ? "relaxed scope — read and edit may access outside the project" : "strict scope — file tools stay inside the project", 1_800);
      tui.requestRender();
    } catch (error) { pushStatus(`scope not changed: ${errorText(error)}`); }
  };
  // -> SPEC.md -- §10: saved now, and in force when the next collapse builds a generation
  const toggleSleep = () => {
    try {
      const settings = setProjectModes(state.session, { sleep: !state.session.state.sleepSetting });
      flash(settings.sleep ? "sleep on — the agent gets it at the next collapse" : "sleep off — the agent loses it at the next collapse", 2_400);
      tui.requestRender();
    } catch (error) { pushStatus(`sleep not changed: ${errorText(error)}`); }
  };
  // -> SPEC.md -- §7: a skill is the person's to turn on or off
  const toggleSkill = (name: string) => {
    try {
      const on = setProjectModes(state.session, { skills: toggledSkills(state.session.state.skills, name) }).skills.includes(name);
      flash(on ? `skill ${name} on — the agent sees it at its next step` : `skill ${name} off`, 1_800);
      syncSkillsView();
      void refreshSidebar();
    } catch (error) { pushStatus(`skill not changed: ${errorText(error)}`); }
  };
  /** Arm a skill for the next message, or let go of it when it is the one armed. */
  const armSkill = (name: string) => {
    armedSkill = armedSkill === name ? undefined : name;
    syncSkillsView();
    if (armedSkill === undefined) { flash(`skill ${name} let go — your next message goes alone`, 1_800); tui.requestRender(); return; }
    flash(`your next message carries the ${name} page`, 2_400);
    void switchToView("chat");
  };
  skillsView.onBack = () => void switchToView("chat");
  skillsView.onToggle = (name) => toggleSkill(name);
  skillsView.onUse = (name) => armSkill(name);
  const copyTranscript = async () => {
    const text = transcript.toPlainText();
    const result = await copyWithFallback(text, "transcript", clipboardOptions);
    pushStatus(`transcript: ${result.where}; ${describeFallback(result)} (${text.split("\n").length} lines)`);
    return result;
  };

  const copySession = async () => {
    const brainState = await brain.read();
    const archiveState = await brain.readArchive().catch(() => ({ version: 1 as const, items: [] }));
    const collapses = readCollapseLog(options.root);
    const counted = countCollapseLog(collapses);
    const collapseCounts = `collapses recorded: ${counted.collapses} · stops: ${counted.stops}${counted.failed > 0 ? ` · failed collapses: ${counted.failed}` : ""}`;
    const entries = await landedEntries(state.session) ?? [];
    const failed = sessionFailure();
    const lines: string[] = [
      `# carto session dump — ${new Date().toISOString()}`,
      `project: ${options.root}`,
      `generation: ${state.session.generation} · ${collapseCounts}`,
      `model: ${modelLabel()} · ${state.session.state.contextWindow > 0 ? `window ${state.session.state.contextWindow.toLocaleString("en-US")}` : "window unknown"}`,
      `last provider report: ${state.session.state.lastReportedInput?.toLocaleString("en-US") ?? "none"} input, ${(state.session.state.lastReportedOutput ?? 0).toLocaleString("en-US")} output · of the input, tool work ${state.session.state.toolWorkAtLastReport.toLocaleString("en-US")}`,
      `atlas ${brainState.atlas.length} · ledger ${brainState.ledger.length} · chat ${brainState.chat.length} · pinned files ${brainState.files.length} · archive ${archiveState.items.length}`,
    ];
    if (failed !== undefined) lines.push("", "## the session failed: its context cannot be read", errorWithCauses(failed));
    if (collapses.length > 0) {
      lines.push("", `## collapse history (${collapseCounts}; oldest first)`, formatCollapseHistory(collapses));
    }
    if (state.session.state.lastStateBlock !== undefined && state.session.state.lastStateBlock.trim().length > 0) {
      lines.push("", "## live <carto-state> (last sent to model)", state.session.state.lastStateBlock);
    }
    lines.push(
      "",
      "## transcript (what the person saw)",
      transcript.toPlainText(),
      "",
      "## context (what the model sees; oldest first; state-block markers stripped)",
    );
    for (const entry of entries) {
      const flat = flattenEntry(entry as { kind?: string; id?: number; model?: unknown });
      if (flat === undefined) continue;
      if (flat.body.trim() === STATE_BLOCK_MARKER) continue;
      lines.push("", `#${flat.id} ${flat.kind} · role ${flat.role} · ${flat.timestamp === undefined ? "?" : new Date(flat.timestamp).toISOString()}`, flat.body);
    }
    lines.push("", "## archive", formatArchiveSummary(archiveState));
    const text = lines.join("\n");
    const result = await copyWithFallback(text, "session", clipboardOptions);
    pushStatus(`session: ${result.where}; ${describeFallback(result)} (${text.split("\n").length} lines)`);
    return result;
  };

  // -> togglePause -- one act for the workspace and the headless driver
  const runPause = async () => {
    try {
      const outcome = await togglePause(state.session);
      // -> SPEC.md -- §9: the agent is not told of a pause
      pushStatus(outcome.line);
    } catch (error) {
      void sayFailed("pause", error);
    }
    await rebuildTranscript();
    tui.requestRender();
  };

  // -> resumeSession -- what a held reply, a running agent and any other get
  /** Start or resume the agent without a message of the person: `ctrl+r` and `/resume`. */
  const runResume = async () => {
    if (state.collapsing) {
      pushStatus("collapsing — hold on");
      tui.requestRender();
      return;
    }
    if (state.running && !state.session.state.paused) return;
    const epoch = state.collapseEpoch;
    try {
      const outcome = await resumeSession(state.session);
      if (outcome.kind === "running") return;
      if (outcome.kind === "unpaused") {
        pushStatus(outcome.line);
        await rebuildTranscript();
        tui.requestRender();
        return;
      }
      if (outcome.submission === undefined) return;
      state.notes = [];
      state.activity.beginSubmission();
      headerState.running = state.running;
      transcript.setRunning(state.running);
      pushStatus(outcome.line);
      tui.requestRender();
      try {
        const settled = await outcome.submission.wait(BACKGROUND_CONTEXT);
        if (settled.status !== "done" && epoch === state.collapseEpoch && !state.collapsing && state.session.state.collapseRequested === null) {
          pushStatus(runEndText(settled));
        }
        await waitForRunEnd(state.session);
      } catch (error) {
        if (epoch === state.collapseEpoch && !state.collapsing) void sayFailed("the run", error);
      }
      state.activity.endSubmission();
      headerState.running = state.running;
      transcript.setRunning(state.running);
      if (shutdownRequested) return;
      await rebuildTranscript();
      await serviceCollapseRequest();
      if (options.refreshCapacity === true) await refreshAdvertisedWindow();
      await refreshSidebar();
      tui.requestRender();
    } catch (error) {
      if (!shutdownRequested) void sayFailed("resume", error);
      tui.requestRender();
    }
  };

  const submitMessage = (message: string, skillName?: string, rule = false) => {
    // -> ADR-0010 -- §8: a line ends a pause, and only `now` ends the held reply too
    if (state.session.state.paused) {
      const held = state.session.freeze.frozen();
      pushStatus(!held ? "on again — the agent reads your line now"
        : state.sendMode === "now" ? "the held reply ends here — your line is the next thing"
        : `on again — the held reply goes on, and the agent reads your line ${state.sendMode === "steer" ? "at its next step" : "after this run"}`);
    }
    state.pending.push({ text: message, at: Date.now(), mode: state.sendMode });
    void rebuildTranscript().catch(() => undefined);
    // -> ADR-0010 -- §7: the run outlives the frame, so a failure is never the process's
    void runSubmission(message, skillName, rule).catch((error: unknown) => {
      if (!shutdownRequested) void sayFailed("the run", error);
    });
  };

  const switchModel = async (next: ModelRef) => {
    const label = formatModelRef(next);
    if (next.provider === state.model.provider && next.modelId === state.model.modelId) {
      pushStatus(`already using ${label}`);
      tui.requestRender();
      return;
    }
    try {
      await switchSessionModel(state.session, options.models, next);
      activeModel = { ...next };
      state.model = activeModel;
      headerState.modelLabel = modelLabel();
      try {
        await options.onModelChange?.(next);
      } catch (persistError) {
        pushStatus(`model → ${label} (could not save config: ${errorText(persistError)})`);
        await rebuildTranscript();
        tui.requestRender();
        return;
      }
      pushStatus(state.running ? `model → ${label} (takes effect at the next step)` : `model → ${label}`);
      await rebuildTranscript();
      tui.requestRender();
    } catch (error) {
      pushStatus(`model switch failed: ${errorText(error)}`);
      tui.requestRender();
    }
  };

  const handleModelSlash = async (argument: string) => {
    const query = argument.trim();
    if (query.length === 0) {
      showModelPicker();
      return;
    }
    if (resolveIndexedModel(options.models, query, state.model.provider) === undefined) {
      pushStatus(`looking for ${query} …`);
      tui.requestRender();
    }
    const { model: resolved } = await findModel(options.models, query, state.model);
    if (shutdownRequested) return;
    if (resolved !== undefined) {
      await switchModel(resolved);
      return;
    }
    showModelPicker(query);
  };

  editor.onSubmit = (text: string) => {
    const message = text.trim();
    if (message.length === 0) return;
    editor.addToHistory(message);
    const copy = copySlashCommand(message);
    if (copy !== undefined) {
      void (copy === "transcript" ? copyTranscript() : copySession()).catch((error: unknown) => {
        if (!shutdownRequested) pushStatus(`copy failed: ${errorText(error)}`);
      });
      return;
    }
    if (message === "/wipe") {
      showWipeConfirmation();
      return;
    }
    if (message === "/resume") {
      void runResume();
      return;
    }
    if (message === "/model" || message.startsWith("/model ")) {
      void handleModelSlash(message.slice("/model".length)).catch((error: unknown) => {
        if (!shutdownRequested) pushStatus(`model switch failed: ${errorText(error)}`);
      });
      return;
    }
    if (sessionFailure() !== undefined) {
      editor.setText(text);
      pushStatus("not sent: the session failed — close Carto and open it again");
      tui.requestRender();
      return;
    }
    // -> SPEC.md -- §7: `/use` calls a skill once, as a skill armed in its view does
    if (message === "/use" || message.startsWith("/use ")) {
      const [, name = "", rest = ""] = /^\/use\s+(\S+)\s*([\s\S]*)$/.exec(message) ?? [];
      if (name === "" || rest.trim() === "") { pushStatus("/use <skill> <message> — sends the message with that skill's page in front of it"); return; }
      if (!scanSkills().some((skill) => skill.name === name)) { pushStatus(`there is no skill named ${name}`); return; }
      submitMessage(rest.trim(), name);
      return;
    }
    // -> SPEC.md -- §3.2: a rule's Chat record is pinned as it is written
    const ruleText = ruleMessageOf(message);
    if (ruleText !== undefined) {
      if (ruleText === "") { pushStatus("/rule <message> — sends the message as a standing rule: pinned, so the agent cannot archive or delete it"); return; }
      submitMessage(ruleText, undefined, true);
      return;
    }
    const carried = armedSkill;
    armedSkill = undefined;
    if (carried !== undefined) syncSkillsView();
    submitMessage(message, carried);
  };

  // -> ADR-0010 -- §5: clear the line, or arm leaving
  const pressCtrlC = () => {
    const typed = editor.getExpandedText();
    const decision = ctrlC({ typed, armedAt: state.ctrlCArmedAt, now: Date.now() });
    state.ctrlCArmedAt = decision.armedAt;
    if (decision.outcome.action === "cleared") {
      editor.setText("");
      tui.requestRender();
      return;
    }
    if (decision.outcome.action === "armed") {
      flash(
        state.running ? "press ^c again to leave — the run stops with the session" : "press ^c again to leave",
        Math.min(decision.outcome.windowMs, CTRL_C_ARM_WINDOW_MS),
      );
      tui.requestRender();
      return;
    }
    void shutdown(0);
  };

  // -> ADR-0010 -- §6: the editor needs the terminal, and nothing is sent
  const composeInPrompt = async () => {
    const before = editor.getExpandedText();
    // -> ADR-0010 -- §6: a stopped TUI must always come back
    let outcome: EditorOutcome;
    let stopped = false;
    try {
      tui.stop();
      stopped = true;
      outcome = await composeInEditor(before);
    } catch (error) {
      outcome = { ok: false, error: error instanceof Error ? error.message : String(error) };
    } finally {
      if (stopped && !shutdownRequested) resumeAfterEditor(tui);
      tui.setFocus(editor);
      void rebuildTranscript().catch(() => undefined);
      tui.requestRender();
    }
    if (!outcome.ok) {
      flash(`no editor: ${outcome.error}`, 4_000);
      tui.requestRender();
      return;
    }
    if (outcome.text === before) {
      // -> ADR-0010 -- §6: a glance in the editor is no edit
      return;
    }
    editor.setText(outcome.text);
    tui.requestRender();
  };

  // -> ADR-0010 -- §2: the one list, matched and shown in this order
  const inChat = () => state.layer === "context" && state.view === "chat";
  const inView = (view: ViewMode) => state.layer === "context" && state.view === view;
  const onArchive = () => state.layer === "archive" && !archiveView.isFiltering();
  /** The book the person is in; undefined outside Atlas and Ledger. */
  const bookOf = () => (state.view === "atlas" ? atlasView : state.view === "ledger" ? ledgerView : undefined);
  /** A book is open and not taking a `/` filter, so its command keys are commands. */
  const bookIsOpen = () => state.layer === "context" && bookOf() !== undefined && bookOf()?.isFiltering() === false;
  const contextIsOpen = () => state.layer === "context" && state.view === "context" && !contextView.isFiltering();

  // -> ADR-0010 -- §3: text entry and filters keep their keys
  /** What `y` copies in the open view; undefined while it takes text, or has nothing selected. */
  const selectedText = (): string | undefined => {
    if (state.layer === "archive") return archiveView.isFiltering() ? undefined : archiveView.selectedText();
    switch (state.view) {
      case "chat": return transcript.selectedText();
      case "context": return contextView.selectedText();
      case "atlas": return atlasView.isFiltering() ? undefined : atlasView.selectedText();
      case "ledger": return ledgerView.isFiltering() ? undefined : ledgerView.selectedText();
      case "tree": return treeView.isFiltering() ? undefined : treeView.selectedText();
      case "jobs": return jobsView.isTyping() ? undefined : jobsView.selectedText();
      case "skills": return skillsView.selectedText();
    }
  };

  // -> ADR-0010 -- §6: found by its id, never by its text on the screen
  /** Throws when no record is selected, or when it is no longer in the Brain. */
  const selectedBookRecord = async (): Promise<{ record: EditableRecord; archived?: ArchivedItem }> => {
    let kind: "atlas" | "ledger" | "chat" | undefined;
    let id: string | undefined;
    if (state.layer === "archive") {
      const id = archiveView.isFiltering() ? undefined : archiveView.selectedItem()?.id;
      const archived = (await brain.readArchive()).items.find((item) => item.id === id);
      if (archived?.record === undefined) throw new Error("No archived record is selected.");
      return { record: archived.record as EditableRecord, archived };
    }
    if (state.view === "atlas" && !atlasView.isFiltering()) { kind = "atlas"; id = atlasView.selectedId(); }
    else if (state.view === "ledger" && !ledgerView.isFiltering()) { kind = "ledger"; id = ledgerView.selectedId(); }
    else if (state.view === "context") {
      const target = contextView.selectedEntry()?.target;
      if (target?.part === "atlas" || target?.part === "ledger" || target?.part === "chat") { kind = target.part; id = String(target.id); }
    } else if (state.view === "chat") {
      const target = transcript.selectedTarget();
      if (target?.part === "chat") { kind = "chat"; id = target.id; }
    }
    if (kind === undefined || id === undefined) throw new Error("No editable record is selected.");
    const current = await brain.read();
    if (kind === "atlas") {
      const value = current.atlas.find((item) => item.id === id);
      if (value !== undefined) return { record: { kind, value } };
    } else if (kind === "ledger") {
      const value = current.ledger.find((item) => item.id === id);
      if (value !== undefined) return { record: { kind, value } };
    } else {
      const value = current.chat.find((item) => item.id === id);
      if (value !== undefined) return { record: { kind, value } };
    }
    throw new Error("The selected record is no longer in the Brain.");
  };

  const editSelectedBookRecord = async (selectedRecord?: EditableRecord) => {
    const selected = selectedRecord === undefined ? await selectedBookRecord() : { record: selectedRecord, archived: undefined };
    const session = state.session;
    if (selected.archived?.restorePending === true) {
      await editScratch(`${JSON.stringify(selected.record.value, null, 2)}\n`);
      return;
    }
    const inFrozenChat = async () => {
      const sidecar = JSON.parse(await readFile(snapshotPaths(options.root, session.generation).sidecar, "utf8")) as { chat?: unknown };
      return Array.isArray(sidecar.chat) && sidecar.chat.includes(selected.record.value.id);
    };
    let liveChat: Awaited<ReturnType<typeof readLiveChatEdit>> | undefined;
    if (selected.archived === undefined && selected.record.kind === "chat" && !(await inFrozenChat().catch(() => false))) {
      try { liveChat = await readLiveChatEdit(session, selected.record.value); }
      catch { await editScratch(`${JSON.stringify(selected.record.value, null, 2)}\n`); return; }
    }
    const before = `${JSON.stringify(selected.record.value, null, 2)}\n`;
    let outcome: EditorOutcome;
    let stopped = false;
    try {
      tui.stop(); stopped = true;
      outcome = await composeInEditor(before);
    } catch (error) {
      outcome = { ok: false, error: errorText(error) };
    } finally {
      if (stopped && !shutdownRequested) resumeAfterEditor(tui);
      focusCurrent();
      tui.requestRender();
    }
    if (!outcome.ok) { pushStatus(`editor failed: ${outcome.error}`); tui.requestRender(); return; }
    if (outcome.text === before) return;
    try {
      if (selected.archived !== undefined) {
        await brain.editArchivedRecord(selected.archived, outcome.text, Date.now());
        await refreshArchive();
        pushStatus(`Edited archived ${selected.record.kind}.`);
      } else {
        if (selected.record.kind === "chat" && (state.session !== session || state.collapsing)) throw new Error("The Chat context changed while the editor was open.");
        if (liveChat !== undefined) {
          await editLiveChat(session, liveChat, outcome.text, Date.now());
          pushStatus("Edited the Chat record and live context.");
        } else {
          if (selected.record.kind === "chat" && !(await inFrozenChat())) throw new Error("The Chat context changed while the editor was open.");
          await brain.editBookRecord(selected.record, outcome.text, Date.now());
          pushStatus(`Edited ${selected.record.kind}; the frozen head refreshes at collapse.`);
        }
        await refreshBrainViews();
        await rebuildTranscript();
      }
      await refreshSidebar();
    } catch (error) {
      // -> SPEC.md -- §8: an edit that is refused is never lost: its draft is saved
      try {
        const dir = await mkdtemp(join(tmpdir(), "carto-edit-recovery-"));
        const path = join(dir, "record.json");
        await writeFile(path, outcome.text, { encoding: "utf8", mode: 0o600 });
        pushStatus(`Edit failed: ${errorText(error)} Draft saved at ${path}`);
      } catch (saveError) {
        pushStatus(`Edit failed: ${errorText(error)}; saving the draft failed: ${errorText(saveError)}`);
      }
    }
    tui.requestRender();
  };

  const editArchivedEphemeral = async () => {
    const id = archiveView.selectedItem()?.id;
    const item = (await brain.readArchive()).items.find((candidate) => candidate.id === id);
    if (item?.ephemeral === undefined) throw new Error("The selected archive item is no longer available.");
    let before: string;
    try {
      before = archivedEphemeralText(item);
      validateArchivedEphemeralEdit(item, before);
    } catch {
      await editScratch(item.ephemeral.text);
      return;
    }
    let outcome: EditorOutcome;
    let stopped = false;
    try {
      tui.stop(); stopped = true;
      outcome = await composeInEditor(before);
    } catch (error) {
      outcome = { ok: false, error: errorText(error) };
    } finally {
      if (stopped && !shutdownRequested) resumeAfterEditor(tui);
      focusCurrent();
      tui.requestRender();
    }
    if (!outcome.ok) { pushStatus(`editor failed: ${outcome.error}`); tui.requestRender(); return; }
    if (outcome.text === before) return;
    try {
      await brain.editArchivedEphemeral(item, outcome.text);
      await refreshArchive();
      pushStatus("Edited the archived item and its restore payload.");
    } catch (error) {
      try {
        const dir = await mkdtemp(join(tmpdir(), "carto-edit-recovery-"));
        const path = join(dir, "archive-draft.txt");
        await writeFile(path, outcome.text, { encoding: "utf8", mode: 0o600 });
        pushStatus(`Edit not applied: ${errorText(error)} Draft saved at ${path}`);
      } catch (saveError) {
        pushStatus(`Edit not applied: ${errorText(error)}; saving the draft failed: ${errorText(saveError)}`);
      }
    }
    tui.requestRender();
  };

  const selectedLiveWorkId = (): string | undefined => {
    if (state.layer !== "context") return undefined;
    const target = state.view === "chat" ? transcript.selectedTarget() : state.view === "context" ? contextView.selectedEntry()?.target : undefined;
    return target?.part === "tool-work" || target?.part === "ephemera" || target?.part === "transcript" ? String(target.id) : undefined;
  };

  const editSelectedLiveWork = async (id: string) => {
    const session = state.session;
    const chat = await chatRecordForLiveWork(session, id);
    if (chat !== undefined) { await editSelectedBookRecord({ kind: "chat", value: chat }); return; }
    const pin = (await brain.read()).ephemera.find((item) => item.id === id);
    if (pin?.kind === "readResult" && pin.entity?.path !== undefined) {
      // -> SPEC.md -- §8: a collapse reads the file again, so an edit of the quotation would be lost
      editSource(resolve(options.root, pin.entity.path));
      return;
    }
    if (pin !== undefined && !id.startsWith(`${session.generation}:`)) {
      let before = pin.text;
      if (pin.kind === "toolCall") {
        const separator = pin.text.indexOf(" ");
        if (separator < 1) { await editScratch(pin.text); return; }
        try { before = `${JSON.stringify(JSON.parse(pin.text.slice(separator + 1)), null, 2)}\n`; }
        catch { await editScratch(pin.text); return; }
      }
      let outcome: EditorOutcome;
      let stopped = false;
      try { tui.stop(); stopped = true; outcome = await composeInEditor(before); }
      catch (error) { outcome = { ok: false, error: errorText(error) }; }
      finally { if (stopped && !shutdownRequested) resumeAfterEditor(tui); focusCurrent(); tui.requestRender(); }
      if (!outcome.ok) { pushStatus(`editor failed: ${outcome.error}`); return; }
      if (outcome.text === before) return;
      try {
        if (state.session !== session || state.collapsing) throw new Error("The session changed while the editor was open.");
        await brain.editPinnedEphemeral(pin, outcome.text);
        await rebuildTranscript();
        pushStatus("Edited the pin; its new content enters the head at collapse.");
      } catch (error) {
        try {
          const dir = await mkdtemp(join(tmpdir(), "carto-edit-recovery-"));
          const path = join(dir, pin.kind === "toolCall" ? "pin.json" : "pin.txt");
          await writeFile(path, outcome.text, { encoding: "utf8", mode: 0o600 });
          pushStatus(`Edit not applied: ${errorText(error)} Draft saved at ${path}`);
        } catch (saveError) { pushStatus(`Edit not applied: ${errorText(error)}; saving the draft failed: ${errorText(saveError)}`); }
      }
      tui.requestRender();
      return;
    }
    if ([...(await frozenItemsOf()).values()].some((item) => item.id === id)) {
      await editScratch(selectedText() ?? "");
      return;
    }
    let snapshot: Awaited<ReturnType<typeof readLiveWorkEdit>>;
    try { snapshot = await readLiveWorkEdit(session, id); }
    catch { await editScratch(selectedText() ?? ""); return; }
    let outcome: EditorOutcome;
    let stopped = false;
    try {
      tui.stop(); stopped = true;
      outcome = await composeInEditor(snapshot.text);
    } catch (error) {
      outcome = { ok: false, error: errorText(error) };
    } finally {
      if (stopped && !shutdownRequested) resumeAfterEditor(tui);
      focusCurrent();
      tui.requestRender();
    }
    if (!outcome.ok) { pushStatus(`editor failed: ${outcome.error}`); return; }
    if (outcome.text === snapshot.text) return;
    try {
      if (state.session !== session || state.collapsing) throw new Error("The session changed while the editor was open.");
      await editLiveWork(session, snapshot, outcome.text);
      await rebuildTranscript();
      pushStatus("Edited the live context item.");
    } catch (error) {
      try {
        const dir = await mkdtemp(join(tmpdir(), "carto-edit-recovery-"));
        const path = join(dir, snapshot.kind === "call" ? "work.json" : "work.txt");
        await writeFile(path, outcome.text, { encoding: "utf8", mode: 0o600 });
        pushStatus(`Edit failed: ${errorText(error)} Draft saved at ${path}`);
      } catch (saveError) {
        pushStatus(`Edit failed: ${errorText(error)}; saving the draft failed: ${errorText(saveError)}`);
      }
    }
    tui.requestRender();
  };

  const selectedSourcePath = (): string | undefined => {
    if (state.layer !== "context") return undefined;
    if (state.view === "tree" && !treeView.isFiltering()) {
      const entry = treeView.selectedEntry();
      return entry === undefined || entry.directory ? undefined : entry.path;
    }
    if (state.view === "context") {
      const node = contextView.selectedEntry();
      const target = node?.target;
      if (target?.part === "files") return resolve(options.root, String(target.id));
      if (node?.kind === "system") return fileURLToPath(new URL("../../src/runtime/carto-extension.ts", import.meta.url));
      if (target?.part === "tools" && ["create", "chat", "atlas", "ledger", "skill", "collapse", "sleep"].includes(String(target.id))) {
        return fileURLToPath(new URL("../../src/runtime/tools.ts", import.meta.url));
      }
      if (target?.part === "tools" && String(target.id) === "bash") {
        return fileURLToPath(new URL("../../src/runtime/carto-extension.ts", import.meta.url));
      }
    }
    return undefined;
  };

  /** Give the terminal to the person's editor, and take it back when it closes. */
  const openInEditor = async (path: string): Promise<void> => {
    let stopped = false;
    try {
      tui.stop(); stopped = true;
      const result = await editSourceFile(path);
      pushStatus(result.ok ? `Editor closed: ${path}` : `Editor: ${result.error}`);
    } catch (error) {
      pushStatus(`Editor failed: ${errorText(error)}`);
    } finally {
      if (stopped && !shutdownRequested) resumeAfterEditor(tui);
      focusCurrent();
      await refreshBrainViews().catch(() => undefined);
      tui.requestRender();
    }
  };

  const editSource = (path: string) => {
    if (state.overlayOpen) return;
    state.overlayOpen = true;
    const dialog = new SourceEditConfirmation(path);
    dialog.onClose = closeOverlay;
    dialog.onConfirm = () => {
      closeOverlay();
      void openInEditor(path);
    };
    state.overlayHandle = tui.showOverlay(dialog, { width: 78, anchor: "center" });
    tui.setFocus(dialog);
    tui.requestRender();
  };

  // -> SPEC.md -- §8: what has no writable record opens as a scratch copy
  /** The selected state row, job output or folder path; undefined for any other selection. */
  const selectedScratchText = (): string | undefined => {
    if (state.layer !== "context") return undefined;
    if (state.view === "context" && contextView.selectedEntry()?.kind === "state") return contextView.selectedText();
    if (state.view === "jobs" && !jobsView.isTyping()) return jobsView.selectedText();
    if (state.view === "tree" && !treeView.isFiltering() && treeView.selectedEntry()?.directory) return treeView.selectedText();
    return undefined;
  };

  const editScratch = async (text: string) => {
    const dir = await mkdtemp(join(tmpdir(), "carto-scratch-"));
    const path = join(dir, "scratch.txt");
    await writeFile(path, text, { encoding: "utf8", mode: 0o600 });
    let stopped = false;
    try {
      tui.stop(); stopped = true;
      const result = await editSourceFile(path);
      pushStatus(result.ok ? `Scratch copy saved at ${path}; the original is unchanged.` : `Scratch at ${path}: ${result.error}`);
    } finally {
      if (stopped && !shutdownRequested) resumeAfterEditor(tui);
      focusCurrent();
      tui.requestRender();
    }
  };

  const copySelected = async (text: string) => {
    try {
      const result = await copyWithFallback(text, "selection", clipboardOptions);
      pushStatus(`selection — ${result.where}; ${describeFallback(result)}`);
    } catch (error) {
      pushStatus(`selection copy failed: ${errorText(error)}`);
    }
  };

  const commands = new Registry([
    {
      id: "help",
      group: "anywhere",
      label: "shortcuts",
      key: "f1",
      run: () => showHelp(),
      available: () => true,
    },
    {
      id: "palette",
      group: "anywhere",
      label: "palette",
      key: "ctrl+p",
      run: () => showPalette(),
      available: () => true,
    },
    {
      id: "jump",
      brief: "jump",
      group: "anywhere",
      label: "jump to a view",
      key: "ctrl+o",
      run: () => showJump(),
      available: () => true,
    },
    {
      // -> ADR-0010 -- §5: both presses are one command, and stopping is another
      id: "ctrl-c",
      brief: "clear, twice leaves",
      group: "the message",
      label: "clear the line, twice to leave",
      key: "ctrl+c",
      run: () => pressCtrlC(),
      available: () => true,
    },
    {
      id: "compose",
      brief: "editor",
      group: "the message",
      label: "write the message in your editor",
      hint: "$VISUAL, else $EDITOR",
      key: "ctrl+g",
      run: () => void composeInPrompt(),
      // -> ADR-0010 -- §6: an editor over an overlay would fight it for the screen
      available: () => inChat() && !transcript.isSelecting() && !state.overlayOpen,
    },
    {
      id: "edit-record",
      brief: "edit",
      group: "the record",
      label: "edit selected record",
      hint: "$VISUAL, else $EDITOR; JSON",
      key: "ctrl+g",
      run: () => void editSelectedBookRecord().catch((error: unknown) => { pushStatus(`edit failed: ${errorText(error)}`); tui.requestRender(); }),
      available: () => !state.overlayOpen && (
        (state.layer === "archive" && !archiveView.isFiltering() && archiveView.selectedItem()?.record !== undefined) ||
        (state.layer === "context" && (
          (state.view === "atlas" && !atlasView.isFiltering() && atlasView.selectedId() !== undefined) ||
          (state.view === "ledger" && !ledgerView.isFiltering() && ledgerView.selectedId() !== undefined) ||
          (state.view === "context" && ["atlas", "ledger", "chat"].includes(contextView.selectedEntry()?.target?.part ?? "")) ||
          (state.view === "chat" && transcript.selectedTarget()?.part === "chat")
        ))
      ),
    },
    {
      id: "edit-archived-ephemeral",
      brief: "edit",
      group: "the record",
      label: "edit selected archived item",
      hint: "tool-call arguments use JSON",
      key: "ctrl+g",
      run: () => void editArchivedEphemeral().catch((error: unknown) => { pushStatus(`edit failed: ${errorText(error)}`); tui.requestRender(); }),
      available: () => !state.overlayOpen && state.layer === "archive" && !archiveView.isFiltering() && archiveView.selectedItem()?.ephemeral !== undefined,
    },
    {
      id: "edit-live-work",
      brief: "edit",
      group: "the record",
      label: "edit selected live work",
      hint: "tool-call arguments use JSON",
      key: "ctrl+g",
      run: () => { const id = selectedLiveWorkId(); if (id !== undefined) void editSelectedLiveWork(id).catch((error: unknown) => { pushStatus(`edit failed: ${errorText(error)}`); tui.requestRender(); }); },
      available: () => !state.overlayOpen && selectedLiveWorkId() !== undefined,
    },
    {
      id: "edit-source",
      brief: "edit source",
      group: "the record",
      label: "edit selected source file",
      hint: "asks first, but not in the Tree",
      key: "ctrl+g",
      run: () => { const path = selectedSourcePath(); if (path !== undefined) { if (inView("tree")) void openInEditor(path); else editSource(path); } },
      available: () => !state.overlayOpen && selectedSourcePath() !== undefined,
    },
    {
      id: "edit-scratch",
      brief: "open a copy",
      group: "the record",
      label: "open a scratch copy",
      hint: "does not change runtime state",
      key: "ctrl+g",
      run: () => { const text = selectedScratchText(); if (text !== undefined) void editScratch(text).catch((error: unknown) => { pushStatus(`scratch failed: ${errorText(error)}`); tui.requestRender(); }); },
      available: () => !state.overlayOpen && selectedScratchText() !== undefined,
    },
    {
      id: "edit-unavailable",
      brief: "open a copy",
      group: "the record",
      label: "open selected item as a scratch copy",
      hint: "does not change the original",
      key: "ctrl+g",
      run: () => { const text = selectedText(); if (text !== undefined) void editScratch(text).catch((error: unknown) => { pushStatus(`scratch failed: ${errorText(error)}`); tui.requestRender(); }); },
      available: () => !state.overlayOpen && selectedText() !== undefined,
    },
    {
      id: "quit",
      group: "anywhere",
      label: "quit",
      // -> ADR-0010 -- §5: no key: a second way to quit would lose a run by accident
      run: () => void shutdown(0),
      available: () => true,
    },
    {
      id: "wipe",
      group: "the workspace",
      label: "wipe project session and start fresh",
      hint: "permanently delete .brain; confirmation required",
      run: () => showWipeConfirmation(),
      available: () => true,
    },
    {
      id: "clear-scratch",
      group: "the workspace",
      label: "clear the agent's scratch folder",
      hint: "delete everything in .scratch/carto; confirmation required",
      run: () => showClearScratchConfirmation(),
      available: () => true,
    },
    stopCommand(() => {
      // -> ADR-0010 -- §5: a stop waits its turn, and sends what was queued behind the run
      void admitting(() => {
        // -> ADR-0010 -- §18: when the stop has its turn, because a collapse before it may have started a run
        bellArmed = false;
        return stopRun(state.session);
      })
        .then(
          ({ interrupted, released }) => {
            const sent = released === 0 ? "" : ` · ${released} queued message(s) sent`;
            pushStatus((interrupted ? "interrupt sent — the run stops" : "no run to stop") + sent);
          },
          (error: unknown) => pushStatus(`interrupt failed: ${errorText(error)}`),
        )
        .then(() => rebuildTranscript())
        .catch(() => undefined);
    }),
    {
      id: "resume",
      group: "the run",
      label: "resume",
      hint: "start or resume with a fresh state block (or let a held reply finish)",
      key: "ctrl+r",
      run: () => void runResume(),
      available: () => !state.running || state.session.state.paused,
    },
    {
      id: "pause",
      brief: "pause",
      group: "the run",
      label: state.session.state.paused ? "let the run go on" : "pause the run",
      hint: "holds the reply where it is; a line you send ends it",
      key: "ctrl+v",
      run: () => void runPause(),
      available: () => true,
    },
    {
      id: "send-mode",
      group: "the run",
      label: "send mode",
      hint: "steer · after run · now",
      key: "shift+tab",
      run: () => {
        state.sendMode = nextSendMode(state.sendMode);
        flash(`send mode: ${sendModeLabel(state.sendMode)}`, 1_200);
        tui.requestRender();
      },
      available: () => inChat(),
    },
    {
      id: "collapse",
      group: "the run",
      label: "collapse now",
      run: () => void runCollapse("person requested (palette)"),
      available: () => true,
    },
    {
      id: "model",
      group: "the run",
      label: "switch model",
      hint: "pick a model from the provider catalog",
      key: "ctrl+l",
      quiet: true,
      run: () => showModelPicker(),
      available: () => true,
    },
    {
      id: "prompt-fold",
      brief: "fold all",
      group: "the context",
      label: "fold every entry",
      hint: "in the split it folds every section to its heading; enter on a heading folds that one",
      key: "shift+e",
      run: () => {
        contextView.toggleAll();
        tui.requestRender();
      },
      available: () => contextIsOpen(),
    },
    {
      id: "fold-all",
      brief: "fold",
      group: "the transcript",
      label: "fold the cards",
      key: "ctrl+e",
      run: () => {
        transcript.toggleAllCards();
        tui.requestRender();
      },
      available: () => inChat(),
    },
    // -> ADR-0010 -- §2: the acts on a block are in the list; the cursor keys are the view's own
    {
      id: "block-select",
      brief: "select",
      group: "the transcript",
      label: "select a block",
      hint: "walk with j/k; enter or space folds or opens the selection; y copies; escape leaves",
      key: "escape",
      run: () => enterBlockSelection(),
      // -> ADR-0010 -- §3: escape closes the completion list first
      available: () => inChat() && !transcript.isSelecting() && !editor.isShowingAutocomplete(),
    },
    {
      id: "block-leave",
      brief: "back",
      group: "the transcript",
      label: "back to the prompt",
      key: "escape",
      run: () => leaveBlockSelection(),
      available: () => inChat() && transcript.isSelecting(),
    },
    {
      id: "block-pin",
      brief: "pin",
      group: "the transcript",
      label: "pin or unpin the block",
      hint: "a pinned card goes on into the next collapse; a pinned Chat block cannot be archived or deleted by the agent",
      key: "p",
      run: () => transcript.pinSelected(),
      available: () => inChat() && (transcript.selectedPart() === "tool-work" || transcript.selectedPart() === "ephemera" || transcript.selectedPart() === "chat"),
    },
    // -> SPEC.md -- §2.3: the one way plain text becomes Chat
    // -> ADR-0010 -- §2: the command exists only while its card is selected
    {
      id: "block-promote",
      group: "the transcript",
      label: "promote to chat",
      hint: "writes the selected text card as a real Chat record the agent sees",
      key: "c",
      run: () => {
        const text = transcript.promoteSelected();
        if (text === undefined) return;
        const at = Date.now();
        void brain.apply({ kind: "chat.record", record: { id: `chat:promote:${randomUUID()}`, author: "agent", text, createdAt: at, updatedAt: at } }, at)
          .then(() => {
            pushStatus("promoted to Chat");
            return rebuildTranscript();
          })
          .catch((error) => pushStatus(`promote failed: ${errorText(error)}`));
      },
      available: () => inChat() && transcript.promoteSelected() !== undefined,
    },
    {
      id: "block-mark-archive",
      brief: "mark archive",
      group: "the transcript",
      label: "mark for archive",
      hint: "the next collapse moves it to the archive; `!` first applies it now",
      key: "a",
      run: () => transcript.markSelected("archive"),
      available: () => inChat() && transcript.selectedPart() !== undefined,
    },
    {
      id: "block-mark-delete",
      brief: "mark delete",
      group: "the transcript",
      label: "mark for delete",
      hint: "the next collapse removes it for good; `!` first applies it now",
      key: "d",
      run: () => transcript.markSelected("delete"),
      available: () => inChat() && transcript.selectedPart() !== undefined,
    },
    {
      id: "block-apply-now",
      brief: "now",
      group: "the transcript",
      label: "apply now",
      hint: "the next mark is applied at once, rebuilding in place",
      key: "!",
      run: () => {
        transcript.toggleApplyNow();
        tui.requestRender();
      },
      available: () => inChat() && transcript.isSelecting(),
    },
    {
      id: "block-withdraw",
      group: "the transcript",
      label: "withdraw the mark",
      key: "u",
      quiet: true,
      run: () => transcript.withdrawSelected(),
      available: () => inChat() && transcript.isSelecting(),
    },
    {
      id: "read-only",
      group: "the workspace",
      label: "read only mode",
      hint: "flips whether the agent may change files",
      run: () => toggleReadOnly(),
      available: () => true,
    },
    {
      id: "path-scope",
      group: "the workspace",
      label: "strict / relaxed file scope",
      hint: "relaxed lets read and edit use paths outside the project",
      run: () => togglePathScope(),
      available: () => true,
    },
    {
      id: "sleep",
      group: "the workspace",
      label: "sleep on / off",
      hint: "whether the agent has the sleep tool; it changes at the next collapse",
      run: () => toggleSleep(),
      available: () => true,
    },
    {
      id: "sidebar",
      group: "the workspace",
      label: "sidebar",
      key: "ctrl+h",
      run: () => {
        state.sidebarChoice = !sidebarShown(terminal.columns);
        focusCurrent();
        tui.requestRender();
      },
      available: () => true,
    },
    {
      id: "pin-context-row",
      brief: "pin",
      group: "the workspace",
      label: "pin or unpin the entry under the cursor",
      hint: "a pinned item in the live context goes on into the next collapse; a pinned Chat record cannot be archived or deleted by the agent; Atlas and Ledger are pinned only in the archive",
      key: "p",
      // -> ADR-0010 -- §3: the view matches the key too, and this is the same act
      run: () => contextView.pinSelected(),
      available: () => contextIsOpen(),
    },
    // -> ADR-0010 -- §3: the views match these keys too, and a filter makes them letters
    ...treeCommands(treeView, treeHost),
    {
      id: "book-mark-archive",
      brief: "mark archive",
      group: "the context",
      label: "mark for archive",
      hint: "the next collapse moves it to the archive; `!` first applies it now",
      key: "a",
      run: () => bookOf()?.controls.mark(bookOf()?.selectedId(), "archive"),
      available: () => bookIsOpen(),
    },
    {
      id: "book-mark-delete",
      brief: "mark delete",
      group: "the context",
      label: "mark for delete",
      hint: "the next collapse removes it for good; `!` first applies it now",
      key: "d",
      run: () => bookOf()?.controls.mark(bookOf()?.selectedId(), "delete"),
      available: () => bookIsOpen(),
    },
    {
      id: "book-apply-now",
      brief: "now",
      group: "the context",
      label: "apply now",
      hint: "the next mark is applied at once, rebuilding in place",
      key: "!",
      run: () => {
        bookOf()?.controls.toggleApplyNow();
        tui.requestRender();
      },
      available: () => bookIsOpen(),
    },
    {
      id: "book-withdraw",
      group: "the context",
      label: "withdraw the mark",
      key: "u",
      quiet: true,
      run: () => bookOf()?.controls.withdraw(bookOf()?.selectedId()),
      available: () => bookIsOpen(),
    },
    {
      id: "collapse-from-view",
      brief: "collapse",
      group: "the run",
      label: "collapse now (applies the marks)",
      hint: "the same collapse the Context view's `c` runs",
      key: "c",
      run: () => void runCollapse("context surgery"),
      available: () => bookIsOpen() || (inView("tree") && !treeView.isFiltering()),
    },
    {
      id: "context-filter",
      group: "the context",
      label: "filter",
      hint: "show the entries that hold every word typed: a handle, a tool, a kind, text; esc clears it",
      key: "/",
      run: () => {
        contextView.startFilter();
        tui.requestRender();
      },
      available: () => contextIsOpen(),
    },
    {
      id: "context-size-order",
      group: "the context",
      label: "largest first",
      hint: "order the entries by token cost, or put them back in the prompt's order",
      key: "s",
      run: () => {
        contextView.toggleSizeOrder();
        tui.requestRender();
      },
      available: () => contextIsOpen(),
    },
    {
      id: "context-next-section",
      group: "the context",
      label: "next section",
      hint: "head, body: on a heading, enter folds the section; ctrl+d and ctrl+u move half a pane",
      key: "]",
      quiet: true,
      run: () => {
        contextView.jumpSection(1);
        tui.requestRender();
      },
      available: () => contextIsOpen(),
    },
    {
      id: "context-previous-section",
      group: "the context",
      label: "previous section, or this one's heading",
      key: "[",
      quiet: true,
      run: () => {
        contextView.jumpSection(-1);
        tui.requestRender();
      },
      available: () => contextIsOpen(),
    },
    {
      id: "context-next-message",
      group: "the context",
      label: "your next message",
      key: "}",
      quiet: true,
      run: () => {
        contextView.jumpPerson(1);
        tui.requestRender();
      },
      available: () => contextIsOpen(),
    },
    {
      id: "context-previous-message",
      group: "the context",
      label: "your previous message",
      key: "{",
      quiet: true,
      run: () => {
        contextView.jumpPerson(-1);
        tui.requestRender();
      },
      available: () => contextIsOpen(),
    },
    // -> ADR-0010 -- §2: the person can find here every mark the agent can place
    {
      id: "context-mark-archive",
      brief: "mark archive",
      group: "the context",
      label: "mark for archive",
      hint: "the next collapse moves it to the archive; `!` first applies it now",
      key: "a",
      run: () => contextView.markSelected("archive"),
      available: () => contextIsOpen(),
    },
    {
      id: "context-mark-delete",
      brief: "mark delete",
      group: "the context",
      label: "mark for delete",
      hint: "the next collapse removes it for good; `!` first applies it now",
      key: "d",
      run: () => contextView.markSelected("delete"),
      available: () => contextIsOpen(),
    },
    {
      id: "context-apply-now",
      brief: "now",
      group: "the context",
      label: "apply now",
      hint: "the next mark is applied at once, rebuilding in place",
      key: "!",
      run: () => {
        contextView.toggleApplyNow();
        tui.requestRender();
      },
      available: () => contextIsOpen(),
    },
    {
      id: "context-withdraw",
      group: "the context",
      label: "withdraw the mark",
      key: "u",
      // -> ADR-0010 -- §2: the quiet half of the pair, left to `f1` and the palette
      quiet: true,
      run: () => contextView.withdrawSelected(),
      available: () => contextIsOpen(),
    },
    {
      id: "archive",
      brief: "layer",
      group: "the workspace",
      label: "the archive layer",
      hint: "the person's, never the agent's",
      key: "ctrl+t",
      run: () => void toggleLayer(),
      available: () => true,
    },
    {
      id: "archive-filter",
      brief: "filter",
      group: "the archive",
      label: "filter the archive",
      hint: "search content and metadata; enter or escape ends editing",
      key: "/",
      run: () => { archiveView.handleInput("/"); tui.requestRender(); },
      available: onArchive,
    },
    {
      id: "archive-detail",
      brief: "open",
      group: "the archive",
      label: "open or close full item",
      hint: "scroll to read the complete content and stored fields",
      key: "enter",
      run: () => { archiveView.handleInput("\r"); tui.requestRender(); },
      available: onArchive,
    },
    {
      id: "archive-now",
      brief: "now",
      group: "the archive",
      label: "apply restore now",
      hint: "then r; deleting now always takes two d presses",
      key: "!",
      run: () => { archiveView.handleInput("!"); tui.requestRender(); },
      available: onArchive,
    },
    {
      id: "archive-pin",
      brief: "pin",
      group: "the archive",
      label: "pin or unpin the item",
      hint: "a pinned item is never dropped",
      // -> ADR-0010 -- §3: the view matches the key too, and this is the same act
      key: "p",
      run: () => archiveView.pinSelected(),
      available: onArchive,
    },
    {
      id: "archive-restore",
      brief: "restore",
      group: "the archive",
      label: "mark it for restore",
      hint: "at the next collapse; `!r` restores it now",
      key: "r",
      run: () => {
        archiveView.restoreSelected();
        tui.requestRender();
      },
      available: onArchive,
    },
    {
      id: "archive-withdraw",
      brief: "withdraw",
      group: "the archive",
      label: "withdraw the mark",
      key: "u",
      run: () => {
        if (!archiveView.withdrawSelected()) pushStatus("nothing is marked here");
        tui.requestRender();
      },
      available: onArchive,
    },
    {
      id: "archive-delete",
      brief: "delete",
      group: "the archive",
      label: "mark it for delete",
      hint: "takes a second press to delete now",
      key: "d",
      run: () => {
        // -> ADR-0010 -- §15: one implementation, so the two presses have no second route
        if (archiveView.deleteSelected() === "marked") pushStatus("marked for delete; `d` again applies it now");
        tui.requestRender();
      },
      available: onArchive,
    },
    {
      id: "view-chat",
      group: "go to",
      label: "the transcript",
      run: () => void switchToView("chat"),
      available: () => !inChat(),
    },
    {
      id: "view-jobs",
      group: "go to",
      label: "jobs",
      hint: "persistent piped processes and live console",
      run: () => void switchToView("jobs"),
      available: () => !inView("jobs"),
    },
    {
      id: "jobs-send",
      brief: "type into it",
      group: "jobs",
      label: "send stdin",
      key: "i",
      run: () => {
        jobsView.enterSend();
        tui.requestRender();
      },
      available: () => inView("jobs") && !jobsView.isTyping() && jobsView.selectedJob()?.status === "running",
    },
    {
      id: "jobs-start",
      brief: "new job",
      group: "jobs",
      label: "start job",
      key: "n",
      run: () => {
        jobsView.enterStart();
        tui.requestRender();
      },
      available: () => inView("jobs") && !jobsView.isTyping(),
    },
    {
      id: "jobs-signal",
      group: "jobs",
      label: "SIGINT",
      key: "s",
      run: () => {
        jobsView.signalSelected("SIGINT");
        tui.requestRender();
      },
      available: () => inView("jobs") && !jobsView.isTyping() && jobsView.selectedJob()?.status === "running",
    },
    {
      id: "jobs-stop",
      brief: "stop job",
      group: "jobs",
      label: "stop job",
      key: "d",
      run: () => {
        jobsView.stopSelected();
        tui.requestRender();
      },
      available: () => inView("jobs") && !jobsView.isTyping() && jobsView.selectedJob() !== undefined,
    },
    {
      id: "view-atlas",
      group: "go to",
      label: "the atlas",
      run: () => void switchToView("atlas"),
      available: () => !inView("atlas"),
    },
    {
      id: "view-ledger",
      group: "go to",
      label: "the ledger",
      run: () => void switchToView("ledger"),
      available: () => !inView("ledger"),
    },
    {
      id: "view-tree",
      group: "go to",
      label: "the tree",
      hint: "the project under its handles, as the harness sees it",
      run: () => void switchToView("tree"),
      available: () => !inView("tree"),
    },
    {
      id: "view-skills",
      group: "go to",
      label: "the skills",
      hint: "pages you turn on for the agent, or call once",
      run: () => void switchToView("skills"),
      available: () => !inView("skills"),
    },
    {
      id: "skill-toggle",
      brief: "on/off",
      group: "skills",
      label: "turn on or off",
      key: "space",
      run: () => { skillsView.activate(); tui.requestRender(); },
      available: () => inView("skills"),
    },
    {
      id: "skill-use",
      brief: "use once",
      group: "skills",
      label: "use once, with your next message",
      key: "u",
      run: () => skillsView.useSelected(),
      available: () => inView("skills") && skillsView.selectedSkill() !== undefined,
    },
    {
      id: "view-context",
      group: "go to",
      label: "the context",
      hint: "what the model reads, and surgery on it",
      run: () => void switchToView("context"),
      available: () => !inView("context"),
    },
    copySelectionCommand(selectedText, (text) => void copySelected(text)),
    {
      id: "copy",
      brief: "copy all",
      group: "the record",
      label: "copy the transcript",
      key: "ctrl+y",
      run: () => void copyTranscript().catch((error: unknown) => pushStatus(`copy failed: ${errorText(error)}`)),
      available: () => true,
    },
    {
      id: "copy-session",
      group: "the record",
      label: "copy a full session dump",
      run: () => void copySession().catch((error: unknown) => pushStatus(`copy failed: ${errorText(error)}`)),
      available: () => true,
    },
    backCommand(
      () => void switchToView("chat"),
      () => state.layer === "context" && state.view !== "chat",
      () => (state.view === "jobs" && jobsView.isTyping())
        || (state.view === "context" && contextView.holdsEscape())
        || (state.view === "tree" && treeView.holdsEscape())
        || bookOf()?.holdsEscape() === true,
    ),
  ] satisfies Command[]);

  function footerHints(): Array<{ key: string; label: string }> {
    return commands.footer().map((command) => ({
      key: keyText(command.key ?? ""),
      label: command.key === "shift+tab" ? sendModeLabel(state.sendMode) : command.brief ?? command.label,
      always: command.id === "help" || command.id === "palette" || command.id === "jump",
    }));
  }

  const helpExtras = (): HelpExtra[] => [
    { group: "type it", key: "ctrl+shift+f", label: "search the viewport" },
    { group: "type it", key: "/copy", label: "copy the transcript" },
    { group: "type it", key: "/copy-session", label: "full diagnostic dump of the session" },
    { group: "type it", key: "/help", label: "the command list in the transcript" },
    { group: "type it", key: "/model", label: "pick or switch the model (/model <name>)" },
    { group: "type it", key: "/resume", label: "start or resume the agent with a fresh state block" },
    { group: "type it", key: "/wipe", label: "confirm permanent deletion of this project's Carto state" },
    { group: "type it", key: "/pause", label: "hold the run where it is (/pause off lets it go on)" },
    { group: "type it", key: "/rule", label: "send a message as a standing rule: pinned, the agent cannot archive or delete it (/rule <message>)" },
  ];

  const showHelp = () => {
    if (state.overlayOpen) return;
    state.overlayOpen = true;
    const shortcuts = new HelpPanel(commands.all(), helpExtras, () => Math.floor(terminal.rows * 0.8));
    shortcuts.onClose = closeOverlay;
    state.overlayHandle = tui.showOverlay(shortcuts, { width: 88, maxHeight: "80%", anchor: "center" });
    tui.setFocus(shortcuts);
    tui.requestRender();
  };

  const paletteCommands = (): PaletteCommand[] => {
    const list: PaletteCommand[] = commands.all()
      .filter((command) => {
        try {
          return command.available();
        } catch {
          return false;
        }
      })
      .map((command) => ({
        id: command.id,
        group: command.group,
        label: command.id === "model" ? `Model: ${modelLabel()}` : command.label,
        ...(command.key === undefined ? {} : { key: command.key }),
        ...(command.hint === undefined ? {} : { hint: command.hint }),
        run: () => command.run(),
      }));
    // -> ADR-0010 -- §4: entries whose name is made when the palette opens
    list.push({
      id: "layer-name",
      group: "the workspace",
      label: state.layer === "archive" ? "Layer: back to the context" : "Layer: the archive",
      run: () => void toggleLayer(),
    });
    list.push({
      id: "send-mode-name",
      group: "the run",
      label: `Send: ${sendModeLabel(state.sendMode)}`,
      run: () => {
        state.sendMode = nextSendMode(state.sendMode);
        tui.requestRender();
      },
    });
    list.push({
      id: "read-only-name",
      group: "the workspace",
      label: state.session.state.readOnly ? "Mode: back to editing" : "Mode: read only",
      run: () => toggleReadOnly(),
    });
    list.push({
      id: "path-scope-name",
      group: "the workspace",
      label: state.session.state.pathScope === "relaxed" ? "File scope: strict" : "File scope: relaxed",
      run: () => togglePathScope(),
    });
    {
      // -> ADR-0010 -- §4: the generation keeps its own snapshot until the next collapse
      const now = state.session.state.sleep !== false;
      const next = state.session.state.sleepSetting !== false;
      list.push({
        id: "sleep-name",
        group: "the workspace",
        label: next ? "Sleep: off" : "Sleep: on",
        hint: now === next
          ? "takes effect at the next collapse"
          : `the agent ${now ? "has" : "lacks"} sleep until the next collapse`,
        run: () => toggleSleep(),
      });
    }
    for (const skill of scanSkills()) {
      const on = state.session.state.skills?.includes(skill.name) === true;
      list.push({
        id: `skill-${skill.name}`,
        group: "skills",
        label: `Skill: turn ${skill.name} ${on ? "off" : "on"}`,
        ...(skill.description === "" ? {} : { hint: skill.description }),
        run: () => toggleSkill(skill.name),
      });
    }
    return list;
  };

  const showPalette = () => {
    if (state.overlayOpen) return;
    state.overlayOpen = true;
    const palette = new Palette(paletteCommands());
    palette.onClose = closeOverlay;
    state.overlayHandle = tui.showOverlay(palette, { width: 76, anchor: "bottom-center", offsetY: -5 });
    tui.setFocus(palette);
    tui.requestRender();
  };

  const showWipeConfirmation = () => {
    if (state.overlayOpen || shutdownRequested) return;
    state.overlayOpen = true;
    const dialog = new WipeConfirmation(options.root);
    dialog.onClose = closeOverlay;
    dialog.onConfirm = () => { closeOverlay(); void shutdown(WIPE_REQUESTED); };
    state.overlayHandle = tui.showOverlay(dialog, { width: 78, anchor: "center" });
    tui.setFocus(dialog);
    tui.requestRender();
  };

  const showClearScratchConfirmation = () => {
    if (state.overlayOpen || shutdownRequested) return;
    state.overlayOpen = true;
    const dialog = new ClearScratchConfirmation(options.root);
    dialog.onClose = closeOverlay;
    dialog.onConfirm = () => {
      closeOverlay();
      void clearScratch(options.root, options.scratch).then((result) => {
        if (shutdownRequested) return;
        pushStatus(result.error === undefined
          ? "scratch cleared — the folder is empty again"
          : `clear scratch: ${result.error}`);
        tui.requestRender();
      });
    };
    state.overlayHandle = tui.showOverlay(dialog, { width: 78, anchor: "center" });
    tui.setFocus(dialog);
    tui.requestRender();
  };

  const showModelPicker = (initialQuery?: string) => {
    if (state.overlayOpen) return;
    state.overlayOpen = true;
    const picker = new ModelPicker({
      models: listIndexedModels(options.models, state.model),
      activeLabel: modelLabel(),
      running: state.running,
      loading: true,
      ...(initialQuery === undefined ? {} : { initialQuery }),
    });
    activeModelPicker = picker;
    const refreshCatalog = () => {
      picker.setLoading(true);
      tui.requestRender();
      void indexModels(options.models, { refresh: true, active: state.model }).then((result) => {
        if (shutdownRequested || activeModelPicker !== picker) return;
        const failed = refreshErrorLine(result.errors);
        picker.setModels(result.models, {
          activeLabel: modelLabel(),
          running: state.running,
          loading: false,
          ...(failed === undefined ? {} : { error: failed }),
        });
        tui.requestRender();
      });
    };
    picker.onClose = closeOverlay;
    picker.onRefresh = refreshCatalog;
    picker.onSelect = (picked) => {
      void switchModel({ provider: picked.provider, modelId: picked.modelId });
    };
    state.overlayHandle = tui.showOverlay(picker, { width: 76, anchor: "bottom-center", offsetY: -5 });
    tui.setFocus(picker);
    refreshCatalog();
  };

  const showJump = () => {
    if (state.overlayOpen) return;
    state.overlayOpen = true;
    const jump = new JumpOverlay(JUMP_TARGETS);
    jump.onClose = closeOverlay;
    jump.onJump = (key) => {
      const target = JUMP_TARGETS.find((candidate) => candidate.key === key);
      if (target === undefined) return;
      if (state.layer === "archive") void switchLayer("context");
      void switchToView(target.view);
    };
    state.overlayHandle = tui.showOverlay(jump, { width: 62, anchor: "center" });
    tui.setFocus(jump);
    tui.requestRender();
  };

  tui.addInputListener((data) => {
    // -> ADR-0010 -- §3: pi sends motion only to the pane under the pointer
    const mouse = /^\x1b\[<\d+;(\d+);(\d+)[Mm]$/.exec(data);
    if (mouse !== null && sidebar.pointerMoved(Number(mouse[1]) - 1, Number(mouse[2]) - 1)) tui.requestRender();
    if (state.overlayOpen) return undefined;
    keepFromDeleting(treeView, data);
    // -> ADR-0010 -- §3: the registry sees a key before the view does
    if (commands.dispatch(data)) return { consume: true };
    return undefined;
  });

  // -> ADR-0010 -- §13: the timer catches what no event announced
  const fileStamp = (path: string): Promise<string> => stat(path).then((file) => `${file.mtimeMs}:${file.size}`, () => "");
  const refreshIfChanged = whenChanged(async () => {
    const session = state.session;
    const live = session.state;
    const brainState = await brain.read();
    return [
      session,
      await sessionTranscript(session),
      JSON.stringify(brainState),
      // -> ADR-0010 -- §13: a table that cannot be read must not stop the rest
      JSON.stringify([...await pinnedFileHandles(brain, options.root, brainState.files).catch(() => [])]),
      await fileStamp(session.markdownPath),
      await fileStamp(snapshotPaths(options.root, session.generation).sidecar),
      state.collapsing,
      state.pending.map((item) => item.text).join("\u0001"),
      state.notes.join("\u0002"),
      live.lastReportedInput,
      live.contextWindow,
      live.person,
      live.sleep,
      live.atlasMode,
      state.layer,
      state.view,
    ];
  }, rebuildTranscript);

  liveTimer = setInterval(() => {
    if (!shutdownRequested && !state.collapsing) void refreshIfChanged().catch(() => undefined);
    // -> ADR-0010 -- §13: a run changes files while the person watches the Tree
    if (state.view === "tree" && Date.now() >= treeDueAt) {
      void refreshGit();
      if (!projectFiles.walking && projectFiles.walkAge > Math.max(30_000, 20 * projectFiles.walkTook)) walkProject();
      void brain
        .read()
        .then(async (brainState) => {
          await loadTreeView(brainState);
          tui.requestRender();
        })
        .catch(() => undefined);
    }
  }, 1_500);

  void startLiveWatch();
  await rebuildTranscript();
  walkProject();
  if (options.startupNotice !== undefined) flash(options.startupNotice, 6_000);
  return runDone;
}
