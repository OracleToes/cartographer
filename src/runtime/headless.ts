/**
 * The headless driver: a bare line-based stdin/stdout loop, for driving the
 * agent where there is no screen.
 *
 * Lines are read at once, also while the agent works. `/pause` and `/steer` act
 * when they are read; every other line waits for the run to end, and then they
 * are carried out in the order they were written, so a script can send a
 * message and `/quit` and still get its answer.
 *
 * Line semantics:
 *   /steer     — /steer <message> gives the run the message at its next step.
 *   /collapse  — the person collapses the context on the spot: run the
 *                ceremony, print the plain report, keep going.
 *   /pause     — /pause holds the run where it is and /pause off lets it go on
 *                (§9): nothing is committed or discarded, and the agent is not
 *                told. What waited when the pause came goes on waiting until
 *                /pause off. A message, /collapse or /quit typed during the pause
 *                ends it, and drops a held reply; /resume ends it and goes on.
 *   /help      — the commands.
 *   /quit      — end the session (also on stdin EOF).
 *   anything else — a person message to the agent.
 *
 * The only words the person sees are the agent's `chat` tool calls: plain
 * model text never reaches the person, and a turn with nothing to say ends
 * with nothing to print. When the agent asks to collapse (the collapse tool),
 * or the model's limits force one, the driver performs the ceremony at once,
 * says what happened, carries any unanswered message of the person's into the
 * rebuilt context, and the agent goes on by itself — until the bound on
 * automatic collapse says the rebuild got nowhere, which it reports and stops.
 *
 * If `capacity` is given, the window is re-discovered after every settled run;
 * the active window follows the provider's catalog — the configured pin
 * always wins; without one, the advertised capacity (unknown until the
 * server has loaded and is telling the truth).
 */
import { createInterface } from "node:readline";
import type { Readable, Writable } from "node:stream";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { LiveDoc, SessionFailed } from "@earendil-works/pi-durable";

import {
  closeLiveSession,
  collapseLiveSession,
  leanRebuildStatus,
  openLiveSession,
  interruptRun,
  queuedInputs,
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
import { clearScratch } from "./paths.js";
import type { ModelRef } from "./config.js";
import { advertisesCapacity, findModel, formatModelRef, indexModels } from "./model-catalog.js";
import { createLineQueue } from "./line-queue.js";
import { createJobTable, formatExit, stopAllJobs, summarizeJobs } from "./jobs.js";
import { scanSkills, skillRoots, toggledSkills } from "./skills.js";

export interface HeadlessOptions extends LiveSessionOptions {
  input: Readable;
  output: Writable;
  error?: Writable;
  /**
   * When true, Pi's provider-catalog refresh runs before the session opens
   * and after every settled run (llama-swap advertises a model's capacity
   * only once it has loaded). The active window then follows the provider's
   * catalog: a configured pin always wins; without one, the advertised
   * capacity is used. Refresh failures are silent by design — the last
   * known window stands.
   */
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

/** The message of a `/steer <message>` line; undefined when the line is not one. */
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

/** Exported for the tests. The provider's catalog is the single source of the active window: the configured pin, else the advertised capacity, else 0 (unknown). */
export async function applyCapacityRefresh(
  session: LiveSession,
  refresh: () => Promise<void>,
  models: LiveSessionOptions["models"],
  providerId: string,
  modelId: string,
  output: Writable,
): Promise<void> {
  await refresh();
  // The person may have switched models while a slow server was asked: its
  // answer is about the model that was active then, not the one that is now.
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
    // Past the point where the old session closed there is none to go back to: that is a failed session.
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
    // Silent on failure: an unreachable server leaves the last known window standing.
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
    // A run can last for many minutes: whoever reads the output hears the agent when it speaks.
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
  // Interactive mode on a TTY: readline manages the terminal (echo, line
  // editing); without it a person may reach a promptless screen with no way
  // to type. Piped use stays non-terminal.
  const rl = createInterface({ input: options.input, terminal: inputIsTTY });
  const lines = createLineQueue();
  let linesSeen = 0;
  let wipeArmed = false;
  let scratchClearArmed = false;
  let closing = false;
  let sessionClosed = false;
  let failure: SessionFailed | undefined;
  /** Nothing more can run: leave the loop below, which ends Carto with this error. */
  const fail = (err: SessionFailed): void => {
    failure ??= err;
    rl.close();
    lines.stop();
  };

  // Everything that touches the session runs one at a time: a line, and the
  // collapse a run ended in. `/pause` and `/steer` are the exceptions: they must
  // reach a run in progress, and wait only while a collapse replaces the session.
  let queue: Promise<unknown> = Promise.resolve();
  const exclusive = <T>(work: () => Promise<T>): Promise<T> => {
    const run = queue.then(work, work);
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

  // A message and a steer can end in the same failed run: the reason is said once.
  let endsReported = 0;
  const reportEnd = (settled: Parameters<typeof runEndText>[0], reportedBefore: number): void => {
    // A run that ended because the context ran out is not "nothing left
    // to do": the collapse that follows is the answer.
    if (settled.status === "done" || session.state.collapseRequested !== null || endsReported !== reportedBefore) return;
    endsReported += 1;
    writeLine(error, `(${runEndText(settled)})`);
  };

  /**
   * Let the current chain of runs end, say what the agent said, and carry out
   * the collapse it ended in — the agent's own, or one forced by the model's
   * limits — then keep going with the run that collapse starts, until nothing
   * more is asked or the bound on automatic collapse says stop.
   */
  const settleRuns = async (): Promise<void> => {
    if (closing) return;
    for (;;) {
      await waitForRunEnd(session);
      if (closing) break;
      // Silence is a real answer: an agent with nothing to say ends its turn
      // without a chat call, and that needs no remark from the driver.
      await printVisibleChat();
      const verdict = await session.reviewCollapseRequest();
      // The review reads the Brain: the driver may have begun closing meanwhile.
      if (verdict.kind === "none" || closing) break;
      if (verdict.kind === "stop") {
        writeLine(error, `(${verdict.explanation})`);
        break;
      }
      try {
        await whileReplacing(async () => {
          session = await runCollapse(session, sessionOptions(), output, verdict.reason, true, verdict.trigger);
          unanswered.clear();
          // The rebuilt session waits because of the pause, not because the work is over.
          if (session.state.paused) cutByPause = true;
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
  /** The same after a run that a line started: the server can say the model's window now. */
  const settle = async (): Promise<void> => {
    await settleRuns();
    if (!closing) await refreshWindow();
  };

  // The agent also runs without a line: a timed rest wakes it. Watching the
  // live run is how its chat is heard and its collapse is carried out then.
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
    // A failed session runs nothing more, also when the agent was working on its own and no line waits for it.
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
      // Only an idle moment: a line in progress settles its own runs.
      void exclusive(async () => {
        if (mine === session) await settle();
      }).catch((err: unknown) => writeLine(error, `(the run failed: ${err instanceof Error ? err.message : String(err)})`));
    });
  };
  /** Steers sent during a pause; they go out when it ends. */
  const pausedSteers: string[] = [];
  /** The pause ended a run, or kept one from starting: the end of the pause starts the agent again. */
  let cutByPause = false;
  /** A run was started that no line waits for: the next line does. */
  let owed = false;
  /** Messages whose run has not ended; with `live`, whether there is a run to steer. */
  const unanswered = new Set<unknown>();
  /** The session has a run now, also one that the agent started itself. */
  let live = false;
  /** Lets go of a line that waits for an answer the wiped session will not give. */
  let abandonAnswer = (): void => undefined;

  const wipeSession = async (): Promise<void> => {
    if (options.resetProjectBrain === undefined) {
      writeLine(error, "(wipe unavailable: this host cannot replace the project Brain)");
      return;
    }
    // What waited behind the pause was meant for the session that goes.
    const held = pausedSteers.splice(0).length + (lines.held() ? lines.drop() : 0);
    // Prevent wake/watch callbacks from scheduling another collapse while we
    // interrupt and drain any work already admitted against the old session.
    closing = true;
    const waited = held + (await queuedInputs(session).catch(() => 0));
    if (waited > 0) writeLine(output, `(${waited} waiting line${waited === 1 ? " is" : "s are"} dropped with the session)`);
    await stopWatch();
    await interruptRun(session);
    abandonAnswer();
    await queue;
    // A watch already being installed when reset began must also be stopped.
    await stopWatch();
    await interruptRun(session);
    await capacityRefreshFlight?.catch(() => undefined);
    await stopAllJobs(jobs);
    await closeLiveSession(session, true);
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
    cutByPause = false;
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
  /** The same for a run no line waits for now. */
  const answeredLater = (submission: Submission): void => {
    owed = true;
    unanswered.add(submission);
    const reported = endsReported;
    void submission.wait(BACKGROUND_CONTEXT).then((settled) => reportEnd(settled, reported)).catch(() => undefined).finally(() => {
      unanswered.delete(submission);
      lines.notify();
    });
  };

  /** Act on the session beside the worker, once no line is half handed over, no session half replaced, and nothing else is in the way. */
  const beside = async <T>(act: () => Promise<T>, inTheWay = (): boolean => false): Promise<T | undefined> => {
    while (lines.busy() || replacing !== undefined || inTheWay()) await (replacing ?? lines.changed());
    if (closing || failure !== undefined) return undefined;
    // In the same step as the check: nothing comes between them.
    const work = act();
    acting = work;
    return work;
  };

  const sendSteer = async (message: string): Promise<void> => answeredLater(await submitInput(session, message, "steer"));
  const sendPausedSteers = async (): Promise<void> => {
    for (const message of pausedSteers.splice(0)) await sendSteer(message);
  };

  /** Start the agent without a message, unless it is at work. */
  const startAgent = async (): Promise<void> => {
    const outcome = await resumeSession(session);
    if (outcome.submission !== undefined) answeredLater(outcome.submission);
  };

  /** End the pause so that the agent goes on: with the reply that was held, with what was sent meanwhile, or by itself. */
  const goOn = async (always: boolean): Promise<void> => {
    const start = always || cutByPause;
    // Before the held reply ends, so that they join the run it belongs to.
    if (session.freeze.frozen()) await sendPausedSteers();
    const outcome = await togglePause(session, false);
    owed = true;
    cutByPause = false;
    writeLine(output, outcome.line);
    const steered = pausedSteers.length > 0;
    await sendPausedSteers();
    if (start && !outcome.resumed && !outcome.released && !steered) await startAgent();
  };
  /** End the pause for a line that takes its place: a held reply is dropped, and what was sent meanwhile goes out. */
  const endPause = async (): Promise<void> => {
    if (session.freeze.frozen()) {
      writeLine(output, "(the held reply ends here)");
      // Stopping the run, not only its stream: a stream that breaks off is asked for again.
      await interruptRun(session);
    }
    await togglePause(session, false);
    owed = true;
    cutByPause = false;
    await sendPausedSteers();
  };

  const pause = async (to: boolean | undefined): Promise<void> => {
    const want = to ?? !session.state.paused;
    // First of all: the pause can end the run, and then the next line would go out.
    if (want) lines.hold();
    cancelConfirmation();
    try {
      if (!want && session.state.paused) {
        await goOn(false);
      } else {
        const outcome = await togglePause(session, want);
        if (outcome.interrupted) cutByPause = true;
        writeLine(output, outcome.line.replaceAll("^v", "/pause off").replace("a line or command you send ends it", "a message you send ends it"));
      }
    } catch (err) {
      writeLine(error, `(the pause failed: ${err instanceof Error ? err.message : String(err)})`);
    }
    if (!session.state.paused) lines.release();
  };

  const steer = async (message: string): Promise<void> => {
    cancelConfirmation();
    if (!session.state.paused) return sendSteer(message);
    pausedSteers.push(message);
    writeLine(output, "(the agent is paused: it gets this at /pause off)");
  };

  /** With no run to steer, a steer does not overtake the line that is about to go out: it joins the run that line starts. */
  const nothingToSteer = (): boolean => !session.state.paused && !live && unanswered.size === 0 && lines.waiting() > 0 && !closing && failure === undefined;

  /** Any line but the confirmation itself calls off a wipe or a clear that waits for one. */
  const cancelConfirmation = (): void => {
    if (wipeArmed) { wipeArmed = false; writeLine(output, "(wipe cancelled)"); }
    if (scratchClearArmed) { scratchClearArmed = false; writeLine(output, "(scratch clear cancelled)"); }
  };

  /** Carry out a line that is not for the agent (`COMMAND`). */
  const command = async (line: string): Promise<void> => {
    if (line === "/wipe") {
      wipeArmed = true;
      writeLine(output, `Wipe ${options.root}/.brain? This permanently deletes the Brain, archive, history and project settings, and removes the scratch folder .scratch/carto; project files and global config remain. Type /wipe confirm to delete and start fresh; any other line cancels.`);
      return;
    }
    if (line === "/wipe confirm") {
      if (!wipeArmed) { writeLine(error, "(run /wipe first; confirmation was not armed)"); return; }
      wipeArmed = false;
      await wipeSession();
      return;
    }
    if (line === "/scratch clear") {
      scratchClearArmed = true;
      writeLine(output, `Clear ${options.root}/.scratch/carto? This deletes everything in the agent's scratch folder — probes, captured output and spill files — and recreates the folder empty. Project files stay. Type /scratch confirm to delete; any other line cancels.`);
      return;
    }
    if (line === "/scratch confirm") {
      if (!scratchClearArmed) { writeLine(error, "(run /scratch clear first; confirmation was not armed)"); return; }
      scratchClearArmed = false;
      const result = await clearScratch(options.root, options.scratch);
      if (result.error !== undefined) writeLine(error, `(clear scratch: ${result.error})`);
      else writeLine(output, `carto: cleared ${options.root}/.scratch/carto; the folder is empty again.`);
      return;
    }
    cancelConfirmation();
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
          // Saved now; the agent's tools and prompt change at the next collapse (§10).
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
  const forAgent = async (line: string): Promise<void> => {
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
    // `/use <skill> <message>`: the message goes in with that skill's page in front of it.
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
    // `/rule <message>`: the message goes in as any other, and its Chat record
    // is written already pinned by the person (§3.2), so it stays in the head
    // through every collapse until the person unpins or retires it.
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
    if (line === "/pause" || line.startsWith("/pause ")) {
      const argument = line.slice("/pause".length).trim();
      const to = argument === "on" ? true : argument === "off" ? false : argument === "" ? undefined : null;
      if (to === null) return writeLine(error, "(/pause, /pause on, or /pause off)");
      return beside(() => pause(to));
    }
    const steered = steerMessageOf(line);
    if (steered === "") return writeLine(error, "(/steer <message>)");
    if (steered !== undefined) return beside(() => steer(steered), nothingToSteer);
    if (!lines.held()) return lines.add(line);
    // During a pause the worker takes nothing, so what is not for the agent is carried out here.
    if (COMMAND.test(line)) await beside(() => command(line));
    else {
      await beside(async () => {
        cancelConfirmation();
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
  // Nobody is left to end a pause.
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
        if (!COMMAND.test(line)) {
          cancelConfirmation();
          break;
        }
        await command(line);
        continue;
      }
      // Strict non-action when already running.
      if (line === "/resume" && (await session.harness.snapshot(LiveDoc, session.conversation.id, BACKGROUND_CONTEXT).catch(() => undefined))?.run !== undefined) {
        lines.take(next);
        continue;
      }
      lines.waitsForRun();
      await exclusive(async () => {
        // A skill's page is placed only between two steps of a run, and `/pause` could not act until then: the line waits here.
        if (/^\/use\s/.test(line)) await settleRuns();
        // A wipe waits for this step to end, so this step does not wait for the wipe.
        if (closing) return;
        await acting.catch(() => undefined);
        if (owed || !lines.take(next)) return;
        cancelConfirmation();
        await forAgent(line);
      });
    }
  } finally {
    closing = true;
    rl.close();
    lines.stop();
    await watch?.stop().catch(() => undefined);
    await queue;
    await stopAllJobs(jobs);
    // What a session that already failed says about closing is not the first error.
    if (!sessionClosed) await closeLiveSession(session).catch((err: unknown) => { if (failure === undefined) throw err; });
  }
  if (failure !== undefined) throw failure;
  if (linesSeen === 0 && !inputIsTTY) {
    writeLine(error, "(nothing arrived on stdin and there was no terminal to type into. Pipe the person's messages in, or run carto in a terminal.)");
  }
  return 0;
}
