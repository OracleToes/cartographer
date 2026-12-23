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
const LEAVES_PAUSE = /^\/(help|jobs|mode|model|skills?|scratch|wipe)( |$)/;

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
  /** The same for a line: what is ahead of it can be a long run, and `/pause` and `/steer` must reach that one too. */
  const exclusiveLine = (work: () => Promise<void>): Promise<void> => {
    lines.waitsForRun();
    return exclusive(() => {
      lines.goesOn();
      return work();
    });
  };

  let replacing: Promise<void> | undefined;
  /** A `/pause` or `/steer` that is acting on the session right now. */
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
  const settle = async (): Promise<void> => {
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
    if (!closing && options.refreshCapacity === true) {
      await refreshWindow();
    }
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
    bindSession(mine);
    // A failed session runs nothing more, also when the agent was working on its own and no line waits for it.
    void mine.harness.closed.then((end) => {
      if (end.kind === "failed" && mine === session && !closing) fail(new SessionFailed(end.error));
    });
    const next = await mine.harness.watchDoc(LiveDoc, mine.conversation.id, BACKGROUND_CONTEXT).catch(() => undefined);
    if (next === undefined) return;
    watch = next;
    next.start(async (call) => {
      if (closing || call.kind !== "value" || call.value.run !== undefined) return;
      // Only an idle moment: a line in progress settles its own runs.
      void exclusive(async () => {
        if (mine === session) await settle();
      }).catch((err: unknown) => writeLine(error, `(the run failed: ${err instanceof Error ? err.message : String(err)})`));
    });
  };
  /** Steers sent during a pause that left no run to give them to; they go out when the pause ends. */
  const pausedSteers: string[] = [];

  const wipeSession = async (): Promise<void> => {
    if (options.resetProjectBrain === undefined) {
      writeLine(error, "(wipe unavailable: this host cannot replace the project Brain)");
      return;
    }
    // What waited behind the pause was meant for the session that goes.
    const waited = pausedSteers.splice(0).length + (lines.held() ? lines.drop() : 0);
    if (waited > 0) writeLine(output, `(${waited} waiting line${waited === 1 ? " is" : "s are"} dropped with the session)`);
    // Prevent wake/watch callbacks from scheduling another collapse while we
    // interrupt and drain any work already admitted against the old session.
    closing = true;
    await stopWatch();
    await interruptRun(session);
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
    lines.release();
    await watchSession();
    if (result.error !== undefined) writeLine(error, `(wipe failed: ${result.error}; reopened the remaining project state)`);
    else writeLine(output, `carto: wiped ${options.root}/.brain; fresh session ready.`);
  };

  /** Resolves when `/pause` or `/steer` may act: no line is half handed over and no session half replaced. */
  const agentReachable = async (): Promise<void> => {
    for (;;) {
      await lines.settled();
      if (replacing === undefined) return;
      await replacing;
    }
  };
  /** A steer or the end of a pause can have started a run that no line waits for: the next line does. */
  let owed = false;
  const sendSteer = async (message: string): Promise<void> => {
    const reported = endsReported;
    const sent = submitInput(session, message, "steer");
    acting = sent;
    const submission = await sent;
    // With nothing running it starts a run of its own, and the next line waits for that too.
    owed = true;
    void submission.wait(BACKGROUND_CONTEXT).then((settled) => reportEnd(settled, reported)).catch(() => undefined);
  };

  /** End the pause: the held reply goes on, or what was sent to the agent meanwhile starts it. */
  const unpause = async (): Promise<string> => {
    const toggled = togglePause(session, false);
    acting = toggled;
    const { line } = await toggled;
    owed = true;
    for (const message of pausedSteers.splice(0)) await sendSteer(message);
    return line;
  };
  /** The same for a line that does not let a held reply go on. */
  const endPause = async (): Promise<void> => {
    if (session.freeze.frozen()) {
      writeLine(output, "(the held reply ends here)");
      // Stopping the run, not only its stream: a stream that breaks off is asked for again.
      acting = interruptRun(session);
      await acting;
    }
    await unpause();
  };

  const pause = async (to: boolean | undefined): Promise<void> => {
    await agentReachable();
    if (closing) return;
    const want = to ?? !session.state.paused;
    try {
      if (want) {
        // Before the pause itself: it can end the run, and then the next line would go out.
        lines.hold();
        const toggled = togglePause(session, true);
        acting = toggled;
        writeLine(output, (await toggled).line.replaceAll("^v", "/pause off").replace("a line or command you send ends it", "a message you send ends it"));
      } else {
        writeLine(output, await unpause());
      }
    } catch (err) {
      writeLine(error, `(the pause failed: ${err instanceof Error ? err.message : String(err)})`);
    }
    if (!session.state.paused) lines.release();
  };

  const steer = async (message: string): Promise<void> => {
    await agentReachable();
    if (closing) return;
    if (session.state.paused && !session.freeze.frozen()) {
      pausedSteers.push(message);
      return writeLine(output, "(the agent is paused: it gets this at /pause off)");
    }
    await sendSteer(message);
  };

  const resumeFromPause = async (): Promise<void> => {
    const goesOn = session.freeze.frozen();
    const line = await unpause();
    const live = goesOn || (await session.harness.snapshot(LiveDoc, session.conversation.id, BACKGROUND_CONTEXT))?.run !== undefined;
    if (live) writeLine(output, line);
    // Nothing goes on by itself: start the agent, before the lines that wait.
    else lines.addFirst("/resume");
    lines.release();
  };

  /** Carry out a line that is not for the agent; false when it is one of the others. */
  const command = async (line: string): Promise<boolean> => {
    if (line === "/wipe") {
      wipeArmed = true;
      writeLine(output, `Wipe ${options.root}/.brain? This permanently deletes the Brain, archive, history and project settings, and removes the scratch folder .scratch/carto; project files and global config remain. Type /wipe confirm to delete and start fresh; any other line cancels.`);
      return true;
    }
    if (line === "/wipe confirm") {
      if (!wipeArmed) { writeLine(error, "(run /wipe first; confirmation was not armed)"); return true; }
      wipeArmed = false;
      await wipeSession();
      return true;
    }
    if (line === "/scratch clear") {
      scratchClearArmed = true;
      writeLine(output, `Clear ${options.root}/.scratch/carto? This deletes everything in the agent's scratch folder — probes, captured output and spill files — and recreates the folder empty. Project files stay. Type /scratch confirm to delete; any other line cancels.`);
      return true;
    }
    if (line === "/scratch confirm") {
      if (!scratchClearArmed) { writeLine(error, "(run /scratch clear first; confirmation was not armed)"); return true; }
      scratchClearArmed = false;
      const result = await clearScratch(options.root, options.scratch);
      if (result.error !== undefined) writeLine(error, `(clear scratch: ${result.error})`);
      else writeLine(output, `carto: cleared ${options.root}/.scratch/carto; the folder is empty again.`);
      return true;
    }
    if (wipeArmed) { wipeArmed = false; writeLine(output, "(wipe cancelled)"); }
    if (scratchClearArmed) { scratchClearArmed = false; writeLine(output, "(scratch clear cancelled)"); }
    if (line === "/help") {
      writeLine(output, HELP);
      return true;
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
      return true;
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
        } else if (argument !== "") { writeLine(error, "(/mode edit, read-only, strict, relaxed, sleep-on, or sleep-off)"); return true; }
        const sleepNow = session.state.sleep !== false;
        const sleepNext = session.state.sleepSetting !== false;
        writeLine(output, `mode: ${session.state.readOnly ? "read-only" : "edit"} · file scope: ${session.state.pathScope ?? "strict"} · sleep: ${sleepNow ? "on" : "off"}${sleepNow === sleepNext ? "" : ` (${sleepNext ? "on" : "off"} at the next collapse)`}`);
      } catch (err) { writeLine(error, `(mode not changed: ${err instanceof Error ? err.message : String(err)})`); }
      return true;
    }
    if (line === "/skill" || line === "/skills" || line.startsWith("/skill ")) {
      const name = line.startsWith("/skill ") ? line.slice("/skill".length).trim() : "";
      const known = scanSkills();
      try {
        if (name !== "") {
          if (!known.some((skill) => skill.name === name)) { writeLine(error, `(no skill named ${name}; /skill lists them)`); return true; }
          const on = setProjectModes(session, { skills: toggledSkills(session.state.skills, name) }).skills.includes(name);
          writeLine(output, `skill ${name}: ${on ? "on" : "off"}`);
          return true;
        }
        if (known.length === 0) writeLine(output, `(no skills found in ${skillRoots().join(" or ")})`);
        for (const skill of known) writeLine(output, `${session.state.skills?.includes(skill.name) === true ? "on " : "off"} ${skill.name}${skill.description === "" ? "" : ` · ${skill.description}`}`);
      } catch (err) { writeLine(error, `(skill not changed: ${err instanceof Error ? err.message : String(err)})`); }
      return true;
    }
    return false;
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
      return pause(to);
    }
    const steered = steerMessageOf(line);
    if (steered === "") return writeLine(error, "(/steer <message>)");
    if (steered !== undefined) return steer(steered);
    if (lines.held()) {
      await agentReachable();
      // Here, not with the lines that wait: a held reply keeps those waiting.
      if (LEAVES_PAUSE.test(line)) return void await command(line);
      if (line === "/resume") return resumeFromPause();
      await endPause();
      lines.add(line);
      return lines.release();
    }
    lines.add(line);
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
    if (failure === undefined && lines.held()) {
      await agentReachable();
      if (lines.held()) await endPause().catch(() => undefined);
    }
    lines.end();
  }));

  const nextLine = async (): Promise<string | undefined> => {
    const line = await lines.next();
    if (owed) {
      owed = false;
      await exclusiveLine(async () => {
        lines.waitsForRun();
        await settle();
      });
      lines.goesOn();
    }
    return line;
  };

  await watchSession();
  try {
    for (let line = await nextLine(); line !== undefined; line = await nextLine()) {
      if (failure !== undefined) break;
      if (await command(line)) continue;
      if (line === "/quit" || line === "/exit") break;
      if (line === "/resume") {
        // Strict non-action when already running.
        const live = await session.harness.snapshot(LiveDoc, session.conversation.id, BACKGROUND_CONTEXT).catch(() => undefined);
        if (live?.run !== undefined) continue;
        await exclusiveLine(async () => {
          try {
            const outcome = await resumeSession(session);
            if (outcome.kind !== "started" || outcome.submission === undefined) return;
            lines.waitsForRun();
            const reported = endsReported;
            reportEnd(await outcome.submission.wait(BACKGROUND_CONTEXT), reported);
            await waitForRunEnd(session);
          } catch (err) {
            writeLine(error, `(resume failed: ${err instanceof Error ? err.message : String(err)})`);
          }
          await settle();
        });
        continue;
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
          continue;
        }
        const { model: resolved, problem } = await findModel(options.models, argument, activeModel, { refreshKnown: true });
        if (resolved === undefined) {
          writeLine(error, `(${problem}; run /model to list indexed models)`);
          continue;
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
        continue;
      }
      if (line === "/collapse") {
        await exclusiveLine(async () => {
          session = await runCollapse(session, sessionOptions(), output, "person requested (/collapse)");
          await watchSession();
          await printVisibleChat();
        });
        continue;
      }
      // `/use <skill> <message>`: the message goes in with that skill's page in front of it.
      let message = line;
      let called: ReturnType<typeof scanSkills>[number] | undefined;
      if (line === "/use" || line.startsWith("/use ")) {
        const [, name = "", rest = ""] = /^\/use\s+(\S+)\s*([\s\S]*)$/.exec(line) ?? [];
        called = scanSkills().find((skill) => skill.name === name);
        if (called === undefined || rest.trim() === "") {
          writeLine(error, called === undefined && name !== "" ? `(no skill named ${name}; /skill lists them)` : "(/use <skill> <message>)");
          continue;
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
          continue;
        }
        message = ruleText;
      }

      await exclusiveLine(async () => {
        try {
          const submission = called === undefined ? await submitInput(session, message, "followUp", { rule }) : await submitSkillInput(session, called, message);
          if (rule) writeLine(output, `(${await ruleSentLine(session.brain, message)})`);
          lines.waitsForRun();
          const reported = endsReported;
          reportEnd(await submission.wait(BACKGROUND_CONTEXT), reported);
          await waitForRunEnd(session);
        } catch (err) {
          writeLine(error, `(the run failed: ${err instanceof Error ? err.message : String(err)})`);
        }
        await settle();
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
