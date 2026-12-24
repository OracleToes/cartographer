// -> ADR-0006 -- §13: lines are read while the agent works, and carried out in order
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc, SessionFailed } from "@earendil-works/pi-durable";

import {
  closeWithJobs,
  collapseLiveSession,
  dropQueuedMessage,
  leanRebuildStatus,
  openLiveSession,
  interruptRun,
  queuedInputs,
  queuedMessages,
  steerQueuedMessage,
  setProjectModes,
  resumeSession,
  ruleMessageOf,
  ruleSentLine,
  submitInput,
  submitSkillInput,
  switchSessionModel,
  togglePause,
  waitForRunEnd,
  type LiveSession,
  type LiveSessionOptions,
} from "./live-session.js";
import { runEndText } from "./run-end.js";
import { userText } from "../domain/chat-identity.js";
import { drawable } from "../ui/tokens.js";
import { clearScratch } from "./paths.js";
import type { ModelRef } from "./config.js";
import { advertisesCapacity, findModel, formatModelRef, indexModels } from "./model-catalog.js";
import { createLineQueue, type Question, type WaitingLine } from "./line-queue.js";
import { createJobTable, formatExit, stopAllJobs, summarizeJobs } from "./jobs.js";
import { scanSkills, skillRoots, toggledSkills } from "./skills.js";

export interface HeadlessOptions extends LiveSessionOptions {
  input: Readable;
  output: Writable;
  error?: Writable;
  // -> ADR-0008 -- §4: a server knows its capacity only after it has loaded the model
  /** Refresh the model's window before the session opens and after a settled run. A failure is silent. */
  refreshCapacity?: boolean;
  /** Called after `/model` switches models so the host can persist or track the selection. */
  onModelChange?: (model: ModelRef) => Promise<void> | void;
  /** The host closes, wipes and replaces its Brain after the session is closed. */
  resetProjectBrain?: () => Promise<{ brain: LiveSessionOptions["brain"]; error?: string }>;
}

const HELP = [
  "Type to the agent; it answers in `chat`, and its plain text stays its own thinking.",
  "  /model     list provider models (/model <name> switches at the next step)",
  "  /jobs      list persistent piped jobs",
  "  /resume    start or resume the agent with a fresh state block (no message)",
  "  /collapse  collapse the context now — the Brain rebuilds it",
  "  /steer     /steer <message> reaches the agent while it works; any other line waits until it is done",
  "  /waiting   list the lines that the agent has not read yet; /waiting drop <number> takes one back, /waiting drop all",
  "             takes back all of them, and /waiting steer <number> sends one now, as /steer does",
  "  /pause     hold the run where it is, also while the agent works (/pause off lets it go on)",
  "  /mode      show modes; /mode edit, read-only, strict, relaxed, sleep-on or sleep-off changes them",
  "  /skill     list skills; /skill <name> turns one on or off for this project",
  "  /use       /use <skill> <message> sends the message with that skill's page in front of it",
  "  /rule      /rule <message> sends the message as a standing rule: pinned, so the agent cannot archive or delete it",
  "  /wipe      permanently delete this project’s .brain after confirmation and start fresh",
  "  /scratch clear  clear the agent's scratch folder after confirmation",
  "  /help      see this",
  "  /quit      end the session",
].join("\n");

/** Lines that are not for the agent: typed during a pause, they are carried out at once and do not end it. */
const COMMAND = /^\/(help|jobs|skills?|wipe|wipe confirm|scratch clear|scratch confirm|(mode|model|skill)( .*)?)$/;

/** Lines that act on the session or bring more than a message, so that they cannot be sent as a steer. */
const NOT_PLAIN = /^\/(quit|exit|collapse|resume)$|^\/(use|rule)(\s|$)/;
const isPlainMessage = (line: string): boolean => !COMMAND.test(line) && !NOT_PLAIN.test(line);

/** How much of a line `/waiting` shows, in characters. */
const WAITING_TEXT_MAX = 80;
function startOf(text: string): string {
  const row = drawable(text).replace(/\s+/g, " ").trim();
  return row.length > WAITING_TEXT_MAX ? `${row.slice(0, WAITING_TEXT_MAX)}…` : row;
}

/** The message of a `/steer <message>` line: empty when there is none, undefined for any other line. */
function steerMessageOf(line: string): string | undefined {
  return line === "/steer" || /^\/steer\s/.test(line) ? line.slice("/steer".length).trim() : undefined;
}

function writeLine(stream: Writable, line: string): void {
  stream.write(`${line}\n`);
}

/** New agent- or system-authored chat records since `seen`; adds them to `seen`. */
async function drainVisibleChat(
  brain: LiveSessionOptions["brain"],
  seen: Set<string>,
): Promise<Array<{ author: "agent" | "system"; text: string }>> {
  const lines: Array<{ author: "agent" | "system"; text: string }> = [];
  for (const record of (await brain.read()).chat) {
    if ((record.author !== "agent" && record.author !== "system") || seen.has(record.id)) continue;
    seen.add(record.id);
    lines.push({ author: record.author, text: record.text });
  }
  return lines;
}

// -> ADR-0008 -- §2: the catalog is the one source of the active window
/** Refreshes the catalog and takes over a changed window, saying so. Exported for the tests. */
export async function applyCapacityRefresh(
  session: LiveSession,
  refresh: () => Promise<void>,
  models: LiveSessionOptions["models"],
  providerId: string,
  modelId: string,
  output: Writable,
): Promise<void> {
  await refresh();
  // -> ADR-0006 -- §14: the answer is about the model that was active when a slow server was asked
  const active = session.state.activeModel;
  if (active.provider !== providerId || active.modelId !== modelId) return;
  const next = models.getModel(providerId, modelId)?.contextWindow;
  if (next === undefined || next === session.state.contextWindow) return;
  const from = session.state.contextWindow > 0 ? session.state.contextWindow.toLocaleString() : "unknown";
  if (next > 0) {
    writeLine(output, `context window ${from} → ${next.toLocaleString()} (advertised by the server)`);
  } else {
    writeLine(output, `context window ${from} → unknown (the server stopped advertising one)`);
  }
  session.state.contextWindow = next;
}

async function runCollapse(
  session: LiveSession,
  options: HeadlessOptions,
  output: Writable,
  reason: string,
  automatic = false,
  trigger?: "agent" | "automatic",
): Promise<LiveSession> {
  const previousGeneration = session.generation;
  const outcome = await collapseLiveSession(
    session,
    options,
    reason,
    {},
    { automatic, ...(trigger === undefined ? {} : { trigger }) },
  ).catch(async (err: unknown) => {
    // -> ADR-0006 -- §14: with the old session closed there is none to go back to
    const closed = await Promise.race([session.harness.closed.then(() => true), new Promise<false>((resolve) => setImmediate(resolve, false))]);
    throw closed && !(err instanceof SessionFailed) ? new SessionFailed(err) : err;
  });
  const swept = outcome.report.swept === undefined ? "" : `; swept ${outcome.report.swept}`;
  const archived = outcome.report.archived.length === 0 ? "" : `; archived ${outcome.report.archived.length}`;
  const dropped = outcome.report.dropped.length === 0 ? "" : `; dropped ${outcome.report.dropped.length} past grace`;
  writeLine(output, `context collapsed and rebuilt from the Brain (${previousGeneration} → ${outcome.report.generation}${swept}${archived}${dropped}).`);
  if (automatic) {
    const carried = outcome.carried === 0 ? "" : `; ${outcome.carried} unanswered message(s) carried over`;
    writeLine(output, `(${reason}${carried}${outcome.resumed ? " — the agent goes on" : " — paused, so it waits"})`);
  }
  if (outcome.lean) writeLine(output, `(${leanRebuildStatus(outcome.removedPins)})`);
  return outcome.session;
}

export async function runHeadless(options: HeadlessOptions): Promise<number> {
  const output = options.output;
  const error = options.error ?? options.output;
  let activeModel: ModelRef = { ...options.model };
  let brain = options.brain;
  let jobs = options.jobs ?? createJobTable({ root: options.root, ...(options.now === undefined ? {} : { now: options.now }) });
  const sessionOptions = (): HeadlessOptions => ({ ...options, brain, model: activeModel, jobs });
  const refresh = async () => {
    if (!advertisesCapacity(activeModel.provider)) return;
    // -> ADR-0006 -- §14: an unreachable server leaves the last known window standing
    await options.models.refresh({ providers: [activeModel.provider] }).catch(() => undefined);
  };
  if (options.refreshCapacity === true) await refresh();
  let session = await openLiveSession(sessionOptions());
  let capacityRefreshFlight: Promise<void> | undefined;
  const refreshWindow = async () => {
    if (options.refreshCapacity !== true) return;
    if (capacityRefreshFlight !== undefined) return capacityRefreshFlight;
    const work = applyCapacityRefresh(session, refresh, options.models, activeModel.provider, activeModel.modelId, output);
    capacityRefreshFlight = work;
    try {
      await work;
    } finally {
      if (capacityRefreshFlight === work) capacityRefreshFlight = undefined;
    }
  };
  const bindSession = (target: LiveSession) => {
    // -> ADR-0006 -- §14: the agent is heard when it speaks, not when the run ends
    target.state.onChat = () => printVisibleChat().catch(() => undefined);
    target.state.onResponse = () => {
      if (options.refreshCapacity === true && target === session && target.state.contextWindow <= 0) {
        void refreshWindow().catch(() => undefined);
      }
    };
  };
  const seenChat = new Set<string>(
    (await brain.read()).chat
      .filter((record) => record.author === "agent" || record.author === "system")
      .map((record) => record.id),
  );
  const printVisibleChat = async (): Promise<void> => {
    for (const item of await drainVisibleChat(brain, seenChat)) {
      writeLine(output, `${item.author === "system" ? "system" : "carto"}: ${item.text}`);
    }
  };
  bindSession(session);

  writeLine(output, `carto · ${options.model.provider}/${options.model.modelId} · ${options.root}`);
  writeLine(output, HELP);

  const inputIsTTY = (options.input as Readable & { isTTY?: boolean }).isTTY === true;
  // -> ADR-0006 -- §13: without readline a person at a terminal has no echo and no line editing
  const rl = createInterface({ input: options.input, terminal: inputIsTTY });
  const lines = createLineQueue(() => tellWaiting());
  let linesSeen = 0;
  /** The question that the last nonempty line asked. */
  let openQuestion: Question | undefined;
  let closing = false;
  let sessionClosed = false;
  let failure: SessionFailed | undefined;
  /** Nothing more can run: leave the loop below, which ends Carto with this error. */
  const fail = (err: SessionFailed): void => {
    failure ??= err;
    rl.close();
    lines.stop();
  };

  // -> ADR-0006 -- §13: `/pause` and `/steer` do not take a turn: they must reach a run in progress
  let queue: Promise<unknown> = Promise.resolve();
  /** How many pieces of work have a turn or wait for one. */
  let turns = 0;
  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    turns += 1;
    const run = queue.then(work, work).finally(() => { turns -= 1; });
    queue = run.catch(() => undefined);
    return run;
  };

  let replacing: Promise<void> | undefined;
  /** A line that acts beside the worker, such as `/pause` or `/steer`, for as long as it touches the session. */
  let acting: Promise<unknown> = Promise.resolve();
  /** Mark the session as being replaced for as long as `work` takes. */
  const whileReplacing = async <T>(work: () => Promise<T>): Promise<T> => {
    let over = (): void => undefined;
    replacing = new Promise((resolve) => { over = resolve; });
    try {
      await acting.catch(() => undefined);
      return await work();
    } finally {
      replacing = undefined;
      over();
    }
  };

  // -> ADR-0006 -- §14: a message and a steer can end in the same failed run
  let endsReported = 0;
  /** Messages that the person took back from the session: nothing went wrong with them. */
  const takenBack = new Set<unknown>();
  const reportEnd = (settled: Parameters<typeof runEndText>[0] & { id: unknown }, reportedBefore: number): void => {
    if (takenBack.has(settled.id)) return;
    // -> ADR-0006 -- §14: when the context ran out, the collapse that follows is the answer
    if (settled.status === "done" || session.state.collapseRequested !== null || endsReported !== reportedBefore) return;
    endsReported += 1;
    writeLine(error, `(${runEndText(settled)})`);
  };

  // -> SPEC.md -- §4: the agent goes on by itself until the bound says stop
  /** Lets the runs end, prints the chat, and carries out each collapse they ask for. */
  const settleRuns = async (): Promise<void> => {
    if (closing) return;
    for (;;) {
      await waitForRunEnd(session);
      if (closing) break;
      // -> ADR-0006 -- §14: an agent that says nothing gets no remark
      await printVisibleChat();
      const verdict = await session.reviewCollapseRequest();
      // -> ADR-0006 -- §14: closing may have begun while the review read the Brain
      if (verdict.kind === "none" || closing) break;
      if (verdict.kind === "stop") {
        writeLine(error, `(${verdict.explanation})`);
        break;
      }
      try {
        await whileReplacing(async () => {
          session = await runCollapse(session, sessionOptions(), output, verdict.reason, true, verdict.trigger);
          unanswered.clear();
        });
        await printVisibleChat();
      } catch (err) {
        if (err instanceof SessionFailed) return fail(err);
        writeLine(error, `(the collapse failed: ${err instanceof Error ? err.message : String(err)})`);
        break;
      }
      if (closing) break;
      await watchSession();
    }
  };
  /** `settleRuns`, and then the model's window: the server can say it now. */
  const settle = async (): Promise<void> => {
    await settleRuns();
    if (!closing) await refreshWindow();
  };

  // -> ADR-0006 -- §14: a timed rest wakes the agent without a line
  let watch: { stop(): Promise<unknown> } | undefined;
  const stopWatch = async (): Promise<void> => {
    const current = watch;
    watch = undefined;
    await current?.stop().catch(() => undefined);
  };
  const watchSession = async (): Promise<void> => {
    const previous = watch;
    watch = undefined;
    await previous?.stop().catch(() => undefined);
    if (closing) return;
    const mine = session;
    live = false;
    bindSession(mine);
    // -> ADR-0006 -- §14: a failed session ends headless, also when no line waits
    void mine.harness.closed.then((end) => {
      if (end.kind === "failed" && mine === session && !closing) fail(new SessionFailed(end.error));
    });
    const next = await mine.harness.watchDoc(LiveDoc, mine.conversation.id, BACKGROUND_CONTEXT).catch(() => undefined);
    if (next === undefined) return;
    watch = next;
    next.start(async (call) => {
      if (call.kind !== "value" || mine !== session) return;
      live = call.value.run !== undefined;
      lines.notify();
      if (closing || live) return;
      // -> ADR-0006 -- §14: only an idle moment: a line in progress settles its own runs
      void exclusive(async () => {
        if (mine === session) await settle();
      }).catch((err: unknown) => writeLine(error, `(the run failed: ${err instanceof Error ? err.message : String(err)})`));
    });
  };
  /** Steers sent during a pause; they go out when it ends. */
  const pausedSteers: WaitingLine[] = [];
  /** A run was started that no line waits for: the next line does. */
  let owed = false;
  /** Messages whose run has not ended; with `live`, whether there is a run to steer. */
  const unanswered = new Set<unknown>();
  /** The session has a run now, also one that the agent started itself. */
  let live = false;

  // -> ADR-0006 -- §13: a number is given once, so a late command never reaches another line
  /** The numbers of what waits, by line, and by Chat record or submission once the session has the message. */
  const numbers = new Map<unknown, number>();
  let lastNumber = 0;
  const numberOf = (key: unknown): number => {
    const known = numbers.get(key);
    if (known !== undefined) return known;
    lastNumber += 1;
    numbers.set(key, lastNumber);
    return lastNumber;
  };
  /** The `/collapse` that the worker takes next without waiting for a run. */
  let coming: WaitingLine | undefined;
  const tell = (line: WaitingLine): void => {
    if (numbers.has(line)) return;
    const number = numberOf(line);
    const now = isPlainMessage(line.text) ? ` · /waiting steer ${number} sends it now, as /steer <message> does` : "";
    writeLine(output, `(line ${number} waits until the run has ended: ${startOf(line.text)}${now} · /waiting drop ${number} takes it back)`);
  };
  // -> ADR-0006 -- §14: said when it is known that a run is in the way, and once
  const tellWaiting = (): void => {
    if (lines.busy() || lines.held() || (!live && unanswered.size === 0)) return;
    for (const line of lines.list()) if (line !== coming) tell(line);
  };

  /** Lets go of a line that waits for an answer the wiped session will not give. */
  let abandonAnswer = (): void => undefined;

  const wipeSession = async (): Promise<void> => {
    if (options.resetProjectBrain === undefined) {
      writeLine(error, "(wipe unavailable: this host cannot replace the project Brain)");
      return;
    }
    // -> SPEC.md -- §9: a wipe during a pause drops what waited, and says so
    const held = pausedSteers.splice(0).length + (lines.held() ? lines.drop() : 0);
    // -> ADR-0006 -- §12: nothing that watches may start a collapse while the old session is drained
    closing = true;
    const waited = held + (await queuedInputs(session).catch(() => 0));
    if (waited > 0) writeLine(output, `(${waited} waiting line${waited === 1 ? " is" : "s are"} dropped with the session)`);
    await stopWatch();
    await interruptRun(session);
    abandonAnswer();
    await queue;
    // -> ADR-0006 -- §12: a watch that was being set when the wipe began
    await stopWatch();
    await interruptRun(session);
    await capacityRefreshFlight?.catch(() => undefined);
    await closeWithJobs(session, jobs, true);
    sessionClosed = true;
    const result = await options.resetProjectBrain();
    brain = result.brain;
    jobs = createJobTable({ root: options.root, ...(options.now === undefined ? {} : { now: options.now }) });
    session = await openLiveSession(sessionOptions());
    sessionClosed = false;
    seenChat.clear();
    for (const record of (await brain.read()).chat) {
      if (record.author === "agent" || record.author === "system") seenChat.add(record.id);
    }
    closing = false;
    owed = false;
    unanswered.clear();
    await watchSession();
    if (result.error !== undefined) writeLine(error, `(wipe failed: ${result.error}; reopened the remaining project state)`);
    else writeLine(output, `carto: wiped ${options.root}/.brain; fresh session ready.`);
  };

  type Submission = Awaited<ReturnType<typeof submitInput>>;
  /** Wait until the message's run has ended, and say why when it failed. */
  const answered = async (submission: Submission): Promise<void> => {
    const reported = endsReported;
    unanswered.add(submission);
    const gone = new Promise<undefined>((resolve) => { abandonAnswer = () => resolve(undefined); });
    const settled = await Promise.race([submission.wait(BACKGROUND_CONTEXT), gone]).finally(() => unanswered.delete(submission));
    if (settled !== undefined) reportEnd(settled, reported);
  };
  /** `answered`, for a run that no line waits for: the next line does. */
  const answeredLater = (submission: Submission): void => {
    owed = true;
    unanswered.add(submission);
    const reported = endsReported;
    void submission.wait(BACKGROUND_CONTEXT).then((settled) => reportEnd(settled, reported)).catch(() => undefined).finally(() => {
      unanswered.delete(submission);
      lines.notify();
    });
  };

  // -> ADR-0006 -- §13: not while a line is half handed over or the session is replaced
  /** Acts on the session beside the worker, once nothing is in the way. Undefined when headless ends. */
  const beside = async <T>(act: () => Promise<T>, inTheWay = (): boolean => false): Promise<T | undefined> => {
    while (lines.busy() || replacing !== undefined || inTheWay()) await (replacing ?? lines.changed());
    if (closing || failure !== undefined) return undefined;
    // -> ADR-0006 -- §13: in the same step as the check, so nothing comes between them
    const work = act();
    acting = work;
    return work;
  };

  /** The session has the line's message now. When it still waits there, it keeps its number, and the person is told. */
  const handedOver = async (submission: Submission, line: WaitingLine): Promise<void> => {
    const message = (await queuedMessages(session)).find((candidate) => candidate.id === submission.id);
    if (message === undefined) return;
    if (message.whenBusy === "followUp") tell(line);
    if (numbers.has(line)) numbers.set(message.recordId ?? message.id, numberOf(line));
  };

  const sendSteer = async (line: WaitingLine): Promise<void> => {
    const submission = await submitInput(session, line.text, "steer");
    answeredLater(submission);
    if (numbers.has(line)) await handedOver(submission, line);
  };
  const sendPausedSteers = async (): Promise<void> => {
    for (const line of pausedSteers.splice(0)) await sendSteer(line);
  };

  /** Start the agent without a message, unless it is at work. */
  const startAgent = async (): Promise<void> => {
    const outcome = await resumeSession(session);
    if (outcome.submission !== undefined) answeredLater(outcome.submission);
  };

  // -> SPEC.md -- §9: what ended the pause decides what the agent goes on with
  /** Ends the pause so that the agent goes on. `always`: start it also when nothing was cut off. */
  const goOn = async (always: boolean): Promise<void> => {
    // -> ADR-0006 -- §13: before the held reply goes on, so that they join its run
    if (session.freeze.frozen()) await sendPausedSteers();
    const steered = pausedSteers.length > 0;
    // -> ADR-0006 -- §13: the steers start the agent, not the end of the pause
    if (steered) session.state.cutByPause = false;
    const outcome = await togglePause(session, false);
    owed = true;
    if (outcome.submission !== undefined) answeredLater(outcome.submission);
    writeLine(output, outcome.line);
    await sendPausedSteers();
    if (always && !outcome.resumed && !outcome.released && !steered && outcome.submission === undefined) await startAgent();
  };
  /** Ends the pause for a line that takes its place. A held reply is dropped, and the steers go out. */
  const endPause = async (): Promise<void> => {
    if (session.freeze.frozen()) {
      writeLine(output, "(the held reply ends here)");
      // -> ADR-0006 -- §13: stops the run and not only the stream, because pi asks for a broken stream again
      await interruptRun(session);
    }
    // -> ADR-0006 -- §13: the line that ends the pause is what comes next
    session.state.cutByPause = false;
    await togglePause(session, false);
    owed = true;
    await sendPausedSteers();
  };

  const pause = async (to: boolean | undefined): Promise<void> => {
    const want = to ?? !session.state.paused;
    // -> ADR-0006 -- §13: held first: the pause can end the run, and the next line would go out
    if (want) lines.hold();
    try {
      if (!want && session.state.paused) {
        await goOn(false);
      } else {
        const outcome = await togglePause(session, want);
        writeLine(output, outcome.line.replaceAll("^v", "/pause off").replace("a line you send ends the pause", "a message you send ends it"));
      }
    } catch (err) {
      writeLine(error, `(the pause failed: ${err instanceof Error ? err.message : String(err)})`);
    }
    if (!session.state.paused) lines.release();
  };

  const steer = async (line: WaitingLine): Promise<void> => {
    if (!session.state.paused) return sendSteer(line);
    pausedSteers.push(line);
    writeLine(output, "(the agent is paused: it gets this at /pause off)");
  };

  interface WaitingItem {
    readonly number: number;
    readonly text: string;
    /** False when the line was sent or taken back meanwhile. */
    drop(): Promise<boolean> | boolean;
    /** Send it now. Undefined when it is a steer already, or cannot be one. */
    readonly steer?: () => Promise<boolean>;
  }
  // -> ADR-0006 -- §13: a line waits in one of three places
  /** All that the agent has not read yet, in the order in which it gets it. */
  const waitingItems = async (): Promise<WaitingItem[]> => {
    const messages = await queuedMessages(session);
    const inSession = (whenBusy: "steer" | "followUp"): WaitingItem[] => messages.filter((message) => message.whenBusy === whenBusy).map((message) => ({
      number: numberOf(message.recordId ?? message.id),
      text: `${whenBusy === "steer" ? "/steer " : ""}${userText(message.content)}`,
      drop: async () => {
        takenBack.add(message.id);
        const dropped = await dropQueuedMessage(session, message);
        if (!dropped) takenBack.delete(message.id);
        return dropped;
      },
      ...(whenBusy === "steer" ? {} : { steer: () => steerQueuedMessage(session, message) }),
    }));
    const inPause = pausedSteers.map((line): WaitingItem => ({
      number: numberOf(line),
      text: `/steer ${line.text}`,
      drop: () => {
        const index = pausedSteers.indexOf(line);
        return index >= 0 && pausedSteers.splice(index, 1).length > 0;
      },
    }));
    const inQueue = lines.list().map((line): WaitingItem => ({
      number: numberOf(line),
      text: line.text,
      drop: () => {
        if (!lines.remove(line)) return false;
        // -> ADR-0006 -- §13: a confirmation whose question was dropped must not wipe
        if (line.question !== undefined) line.question.calledOff = true;
        return true;
      },
      ...(isPlainMessage(line.text) ? { steer: async () => {
        if (!lines.remove(line)) return false;
        await steer(line);
        return true;
      } } : {}),
    }));
    return [...inSession("steer"), ...inPause, ...inSession("followUp"), ...inQueue];
  };
  const notWaiting = (number: number): void => writeLine(error, `(no line ${number} waits: it was sent or dropped, or there was none; /waiting lists the lines that wait)`);
  const listWaiting = async (): Promise<void> => {
    const items = await waitingItems();
    if (items.length === 0) writeLine(output, "(no line waits)");
    for (const item of items) writeLine(output, `line ${item.number} waits: ${startOf(item.text)}`);
  };
  /** Takes back the line with this number, or all of them. */
  const dropWaiting = async (number?: number): Promise<void> => {
    let dropped = 0;
    for (const item of await waitingItems()) {
      if ((number !== undefined && item.number !== number) || !(await item.drop())) continue;
      dropped += 1;
      writeLine(output, `(line ${item.number} is dropped: ${startOf(item.text)})`);
    }
    if (dropped > 0) return;
    if (number === undefined) writeLine(output, "(no line waits)");
    else notWaiting(number);
  };
  const steerWaiting = async (number: number): Promise<void> => {
    const item = (await waitingItems()).find((candidate) => candidate.number === number);
    if (item === undefined) return notWaiting(number);
    if (item.steer === undefined) return writeLine(error, `(line ${number} stays as it is: it is a steer already, or not a plain message)`);
    if (await item.steer()) writeLine(output, `(line ${number} is a steer now: ${startOf(item.text)})`);
    else notWaiting(number);
  };

  // -> ADR-0006 -- §13: a steer does not overtake the line that is about to start a run
  /** No run to steer, and a line waits that will start one. */
  const nothingToSteer = (): boolean => !session.state.paused && !live && unanswered.size === 0 && lines.waiting() > 0 && !closing && failure === undefined;

  // -> ADR-0006 -- §13: called for each nonempty line as it is read, so no other line can come between
  /** The question this line asks or confirms. A line that does neither calls off the one before it. */
  const questionOf = (line: string): Question | undefined => {
    const before = openQuestion;
    openQuestion = undefined;
    if (before !== undefined) {
      if (line === (before.about === "wipe" ? "/wipe confirm" : "/scratch confirm")) return before;
      before.calledOff = true;
      if (before.asked) writeLine(output, `(${before.about} cancelled)`);
    }
    if (line === "/wipe") openQuestion = { about: "wipe", asked: false, calledOff: false };
    if (line === "/scratch clear") openQuestion = { about: "scratch clear", asked: false, calledOff: false };
    return openQuestion;
  };
  /** Asks the person. When a later line has already called it off, that is said right under it. */
  const ask = (question: Question | undefined, words: string): void => {
    writeLine(output, words);
    if (question === undefined) return;
    question.asked = true;
    if (question.calledOff) writeLine(output, `(${question.about} cancelled)`);
  };

  /** Carry out a line that is not for the agent (`COMMAND`). */
  const command = async (line: string, question: Question | undefined): Promise<void> => {
    if (line === "/wipe") {
      ask(question, `Wipe ${options.root}/.brain? This permanently deletes the Brain, archive, history and project settings, and removes the scratch folder .scratch/carto; project files and global config remain. Type /wipe confirm to delete and start fresh; any other line cancels.`);
      return;
    }
    if (line === "/wipe confirm") {
      if (question === undefined || question.calledOff) { writeLine(error, "(run /wipe first; confirmation was not armed)"); return; }
      await wipeSession();
      return;
    }
    if (line === "/scratch clear") {
      ask(question, `Clear ${options.root}/.scratch/carto? This deletes everything in the agent's scratch folder — probes, captured output and spill files — and recreates the folder empty. Project files stay. Type /scratch confirm to delete; any other line cancels.`);
      return;
    }
    if (line === "/scratch confirm") {
      if (question === undefined || question.calledOff) { writeLine(error, "(run /scratch clear first; confirmation was not armed)"); return; }
      const result = await clearScratch(options.root, options.scratch);
      if (result.error !== undefined) writeLine(error, `(clear scratch: ${result.error})`);
      else writeLine(output, `carto: cleared ${options.root}/.scratch/carto; the folder is empty again.`);
      return;
    }
    if (line === "/help") {
      writeLine(output, HELP);
      return;
    }
    if (line === "/jobs") {
      const list = summarizeJobs(jobs);
      if (list.length === 0) {
        writeLine(output, "(no persistent jobs)");
      } else {
        for (const job of list) {
          const state =
            job.status === "exited"
              ? `exited(${formatExit(job.exitCode, job.exitSignal)})${job.leftovers > 0 ? ` · ${job.leftovers} program${job.leftovers === 1 ? "" : "s"} left` : ""}`
              : job.unreadLines > 0
                ? `running · ${job.unreadLines} unread`
                : "running · idle";
          writeLine(output, `${job.handle} "${job.label}" · ${state}`);
        }
      }
      return;
    }
    if (line === "/mode" || line.startsWith("/mode ")) {
      const argument = line.slice("/mode".length).trim();
      try {
        if (argument === "edit" || argument === "read-only") setProjectModes(session, { readOnly: argument === "read-only" });
        else if (argument === "strict" || argument === "relaxed") setProjectModes(session, { pathScope: argument });
        else if (argument === "sleep-on" || argument === "sleep-off") {
          // -> SPEC.md -- §10: saved now; the tools and the prompt change at the next collapse
          const on = setProjectModes(session, { sleep: argument === "sleep-on" }).sleep;
          writeLine(output, on ? "sleep on — the agent gets it at the next collapse" : "sleep off — the agent loses it at the next collapse");
        } else if (argument !== "") { writeLine(error, "(/mode edit, read-only, strict, relaxed, sleep-on, or sleep-off)"); return; }
        const sleepNow = session.state.sleep !== false;
        const sleepNext = session.state.sleepSetting !== false;
        writeLine(output, `mode: ${session.state.readOnly ? "read-only" : "edit"} · file scope: ${session.state.pathScope ?? "strict"} · sleep: ${sleepNow ? "on" : "off"}${sleepNow === sleepNext ? "" : ` (${sleepNext ? "on" : "off"} at the next collapse)`}`);
      } catch (err) { writeLine(error, `(mode not changed: ${err instanceof Error ? err.message : String(err)})`); }
      return;
    }
    if (line === "/skill" || line === "/skills" || line.startsWith("/skill ")) {
      const name = line.startsWith("/skill ") ? line.slice("/skill".length).trim() : "";
      const known = scanSkills();
      try {
        if (name !== "") {
          if (!known.some((skill) => skill.name === name)) { writeLine(error, `(no skill named ${name}; /skill lists them)`); return; }
          const on = setProjectModes(session, { skills: toggledSkills(session.state.skills, name) }).skills.includes(name);
          writeLine(output, `skill ${name}: ${on ? "on" : "off"}`);
          return;
        }
        if (known.length === 0) writeLine(output, `(no skills found in ${skillRoots().join(" or ")})`);
        for (const skill of known) writeLine(output, `${session.state.skills?.includes(skill.name) === true ? "on " : "off"} ${skill.name}${skill.description === "" ? "" : ` · ${skill.description}`}`);
      } catch (err) { writeLine(error, `(skill not changed: ${err instanceof Error ? err.message : String(err)})`); }
      return;
    }
    if (line === "/model" || line.startsWith("/model ")) {
      const argument = line.slice("/model".length).trim();
      if (argument === "") {
        const indexed = await indexModels(options.models, { refresh: true, active: activeModel });
        if (indexed.errors.length > 0) {
          for (const err of indexed.errors) writeLine(error, `(model refresh ${err.provider}: ${err.message})`);
        }
        for (const entry of indexed.models) {
          const mark = entry.active ? "*" : " ";
          const window = entry.contextWindow > 0 ? entry.contextWindow.toLocaleString() : "window unknown";
          writeLine(output, `${mark} ${entry.provider}/${entry.modelId} (${window})`);
        }
        return;
      }
      const { model: resolved, problem } = await findModel(options.models, argument, activeModel, { refreshKnown: true });
      if (resolved === undefined) {
        writeLine(error, `(${problem}; run /model to list indexed models)`);
        return;
      }
      try {
        await switchSessionModel(session, options.models, resolved);
        activeModel = { ...resolved };
        try {
          await options.onModelChange?.(resolved);
        } catch (persistErr) {
          writeLine(error, `(model switched, could not save config: ${persistErr instanceof Error ? persistErr.message : String(persistErr)})`);
        }
        writeLine(output, `model → ${formatModelRef(resolved)}`);
      } catch (err) {
        writeLine(error, `(model switch failed: ${err instanceof Error ? err.message : String(err)})`);
      }
      return;
    }
  };

  /** Carry out a line for the agent and wait for the run it starts. */
  const forAgent = async (taken: WaitingLine): Promise<void> => {
    const line = taken.text;
    if (line === "/collapse") {
      await whileReplacing(async () => {
        session = await runCollapse(session, sessionOptions(), output, "person requested (/collapse)");
        unanswered.clear();
      });
      await watchSession();
      return printVisibleChat();
    }
    if (line === "/resume") {
      try {
        const { submission } = await resumeSession(session);
        const answer = submission === undefined ? undefined : answered(submission);
        lines.waitsForRun();
        await answer;
      } catch (err) {
        writeLine(error, `(resume failed: ${err instanceof Error ? err.message : String(err)})`);
      }
      return settle();
    }
    // -> SPEC.md -- §7: the skill's page goes in front of the message
    let message = line;
    let called: ReturnType<typeof scanSkills>[number] | undefined;
    if (line === "/use" || line.startsWith("/use ")) {
      const [, name = "", rest = ""] = /^\/use\s+(\S+)\s*([\s\S]*)$/.exec(line) ?? [];
      called = scanSkills().find((skill) => skill.name === name);
      if (called === undefined || rest.trim() === "") {
        writeLine(error, called === undefined && name !== "" ? `(no skill named ${name}; /skill lists them)` : "(/use <skill> <message>)");
        return;
      }
      message = rest.trim();
    }
    // -> SPEC.md -- §3.2: the Chat record is written already pinned by the person
    const ruleText = ruleMessageOf(line);
    const rule = ruleText !== undefined;
    if (ruleText !== undefined) {
      if (ruleText === "") {
        writeLine(error, "(/rule <message>)");
        return;
      }
      message = ruleText;
    }
    try {
      const submission = called === undefined ? await submitInput(session, message, "followUp", { rule }) : await submitSkillInput(session, called, message);
      if (rule) writeLine(output, `(${await ruleSentLine(session.brain, message)})`);
      await handedOver(submission, taken);
      const answer = answered(submission);
      lines.waitsForRun();
      await answer;
    } catch (err) {
      writeLine(error, `(the run failed: ${err instanceof Error ? err.message : String(err)})`);
    }
    await settle();
  };

  /** One line, as it is read: what must reach a run acts here, the rest waits its turn. */
  const accept = async (raw: string): Promise<void> => {
    if (failure !== undefined) return;
    linesSeen += 1;
    const line = raw.trim();
    if (line === "") return;
    const question = questionOf(line);
    if (line === "/pause" || line.startsWith("/pause ")) {
      const argument = line.slice("/pause".length).trim();
      const to = argument === "on" ? true : argument === "off" ? false : argument === "" ? undefined : null;
      if (to === null) return writeLine(error, "(/pause, /pause on, or /pause off)");
      return beside(() => pause(to));
    }
    if (line === "/waiting" || line.startsWith("/waiting ")) {
      const [, how, number] = /^\/waiting(?: +(drop|steer) +(\d+|all))?$/.exec(line) ?? [];
      if (how === undefined && line === "/waiting") return beside(listWaiting);
      if (how === "drop") return beside(() => dropWaiting(number === "all" ? undefined : Number(number)));
      if (how === "steer" && number !== "all") return beside(() => steerWaiting(Number(number)), nothingToSteer);
      return writeLine(error, "(/waiting, /waiting drop <number>, /waiting drop all, or /waiting steer <number>)");
    }
    const steered = steerMessageOf(line);
    if (steered === "") return writeLine(error, "(/steer <message>)");
    if (steered !== undefined) return beside(() => steer({ text: steered }), nothingToSteer);
    if (!lines.held()) return lines.add(line, question);
    // -> ADR-0006 -- §13: the worker takes nothing during a pause, so these act as they are read
    if (COMMAND.test(line)) await beside(() => command(line, question));
    else {
      await beside(async () => {
        if (line === "/resume") return goOn(true);
        await endPause();
        lines.add(line);
      });
    }
    if (!session.state.paused) lines.release();
  };
  let intake: Promise<void> = Promise.resolve();
  const takeIn = (work: () => Promise<void> | void): void => {
    intake = intake.then(work).catch((err: unknown) => {
      if (failure === undefined && !closing) writeLine(error, `(the line failed: ${err instanceof Error ? err.message : String(err)})`);
    });
  };
  rl.on("line", (raw) => takeIn(() => accept(raw)));
  // -> ADR-0006 -- §13: nobody is left to end a pause
  rl.on("close", () => takeIn(async () => {
    if (lines.held()) await beside(endPause).catch(() => undefined);
    lines.end();
  }));

  await watchSession();
  try {
    for (;;) {
      const next = await lines.next();
      if (failure !== undefined) break;
      await acting.catch(() => undefined);
      if (owed) {
        coming = undefined;
        lines.waitsForRun();
        await exclusive(async () => {
          owed = false;
          await settle();
        });
        continue;
      }
      if (next === undefined) break;
      const line = next.text;
      if (line === "/quit" || line === "/exit" || COMMAND.test(line)) {
        if (!lines.take(next)) continue;
        if (!COMMAND.test(line)) break;
        await command(line, next.question);
        continue;
      }
      // -> ADR-0006 -- §13: does nothing during a run, and must not wait for it and then start another
      if (line === "/resume" && (await session.harness.snapshot(LiveDoc, session.conversation.id, BACKGROUND_CONTEXT).catch(() => undefined))?.run !== undefined) {
        lines.take(next);
        continue;
      }
      // -> ADR-0006 -- §14: with no turn in the way it stops a run that the agent went on with by itself
      coming = turns === 0 && line === "/collapse" ? next : undefined;
      lines.waitsForRun();
      await exclusive(async () => {
        // -> ADR-0006 -- §13: `/pause` could not act while the page waits for a step of the run to end
        if (/^\/use\s/.test(line)) await settleRuns();
        // -> ADR-0006 -- §12: the wipe waits for this step, so this step must not wait for the wipe
        if (closing) return;
        await acting.catch(() => undefined);
        if (owed || !lines.take(next)) return;
        await forAgent(next);
      });
    }
  } finally {
    closing = true;
    rl.close();
    lines.stop();
    await watch?.stop().catch(() => undefined);
    await queue;
    // -> ADR-0006 -- §14: what a failed session says about closing is not the first error
    if (sessionClosed) await stopAllJobs(jobs);
    else await closeWithJobs(session, jobs).catch((err: unknown) => { if (failure === undefined) throw err; });
  }
  if (failure !== undefined) throw failure;
  if (linesSeen === 0 && !inputIsTTY) {
    writeLine(error, "(nothing arrived on stdin and there was no terminal to type into. Pipe the person's messages in, or run carto in a terminal.)");
  }
  return 0;
}
