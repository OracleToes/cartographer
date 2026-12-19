/**
 * The timed rest (§10).
 *
 * A rest has to survive a restart, so the wait lives in the store and not in a
 * host's timer. `sleep` creates one of these tasks when it is given a time; the
 * task commits a real sleep on itself, and a reopened harness wakes it with
 * everything intact.
 *
 * It belongs to the conversation, not to the run that asked for it. That is the
 * whole point: a run that waited on its own rest would be a conversation that
 * could not hear the person until the rest was over, and §10 says a message
 * ends a rest early. So the run ends, the conversation goes idle, and the rest
 * goes on sleeping beside it.
 *
 * When the rest is over the task puts the next turn in the conversation — the
 * state block, which is how any turn starts (§5.7). If the person wrote before
 * that, their message was the turn and the rest stays quiet (§10: "A rest that
 * is over is over ... no second start").
 */
import { defineDoc, defineSignal, defineTask } from "@earendil-works/pi-durable";
import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";

import { watchJob, type JobTable, type JobWatchEnd } from "./jobs.js";

import { STATE_BLOCK_MARKER } from "../domain/state-block.js";
import { STATE_BLOCK_ENTRY_KIND, blockEntryData, type StateSnapshot } from "../domain/state-footer.js";

/** What a wake admits: a compact delta (or a full block when there is no baseline), and the snapshot kept with the entry. */
export interface WakeBlock {
  text: string;
  snapshot?: StateSnapshot | undefined;
}

/**
 * What ends a rest on a job before its seconds: the job exited, printed a line
 * with the text, or is not in the job table (a restart lost it). One key, since
 * a rest waits on one job.
 */
export const JobWake = defineSignal({
  name: "carto.job-wake",
  version: 1,
  schema: obj({ kind: oneOf(["exited", "seen", "gone"] as const), exit: opt(str()), line: opt(str()) }),
});
export const JOB_WAKE_KEY = "job";

/** What ended a rest on a job: the job (`JobWatchEnd`), or its seconds passed. */
export type Woke = JobWatchEnd | { kind: "time" };

/** The rest's own input, as the wake's renderer needs it. */
export interface RestInput { seconds: number; tracked?: boolean; job?: string; until?: string }

/** The longest a job's line is quoted in a wake: the whole line is in the job's output. */
export const WOKE_LINE_LIMIT = 300;

/**
 * Why a rest on a job ended, as the one line its wake's turn opens with. The
 * job's state line beside it says what the job is now; this says which of the
 * rest's ends came first, so the agent need not work it out.
 */
export function wokeLine(woke: Woke, input: RestInput): string {
  const job = input.job ?? "the job";
  const text = input.until === undefined ? undefined : `"${input.until}"`;
  if (woke.kind === "exited") return `woke: ${job} exited (${woke.exit})${text === undefined ? "" : ` without printing ${text}`}`;
  if (woke.kind === "seen") {
    const line = woke.line.length > WOKE_LINE_LIMIT ? `${woke.line.slice(0, WOKE_LINE_LIMIT)}…` : woke.line;
    return `woke: ${job} printed ${text ?? "the text"} — ${line}`;
  }
  if (woke.kind === "gone") return `woke: ${job} no longer exists (Carto was restarted during the rest); start it again if it is still needed`;
  const seconds = `the ${String(input.seconds)} second${input.seconds === 1 ? "" : "s"} passed`;
  return `woke: ${seconds}; ${job} has not exited${text === undefined ? "" : ` and has not printed ${text}`}`;
}

/**
 * A wake's block or delta with the reason as its first line inside the tags,
 * so every reader that takes the block as Carto's own takes the line with it.
 */
export function withWokeLine(block: string, line: string): string {
  const open = block.indexOf("\n");
  return open < 0 ? `${block}\n${line}` : `${block.slice(0, open)}\n${line}${block.slice(open)}`;
}

/**
 * The watches of resting tasks on the session's job table. The job table lives
 * in memory and a rest lives in the store, so this is the host's bridge: a
 * watch tells the store (`signal`) once, and the sleeping task wakes on it.
 */
export interface RestWatch {
  /** Watch the job for the rest `taskId`; an earlier watch of that task is removed first. */
  arm(taskId: number, input: { job: string; until?: string | undefined }): void;
  /** Remove the task's watch from its job; nothing when it has none. */
  disarm(taskId: number): void;
  disarmAll(): void;
}

export function createRestWatch(jobs: JobTable, signal: (taskId: number, end: JobWatchEnd) => Promise<unknown>): RestWatch {
  const cancels = new Map<number, () => void>();
  const disarm = (taskId: number): void => {
    const cancel = cancels.get(taskId);
    cancels.delete(taskId);
    cancel?.();
  };
  return {
    arm(taskId, input) {
      disarm(taskId);
      // An end that is already true is told before `watchJob` returns; its
      // cancel then does nothing, and the wake's `disarm` drops it.
      cancels.set(taskId, watchJob(jobs, input.job, input.until, (end) => {
        // The rest may be over already (its seconds passed, the person wrote,
        // a collapse closed the store): then there is nobody to tell.
        void Promise.resolve().then(() => signal(taskId, end)).catch(() => undefined);
      }));
    },
    disarm,
    disarmAll() {
      for (const taskId of [...cancels.keys()]) disarm(taskId);
    },
  };
}

/** The one timed rest allowed to resume this conversation. */
export const RestDoc = defineDoc<{ active: number | null; legacyAllowed: boolean }>({
  kind: "carto.rest",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ active: null, legacyAllowed: true }),
  checkpointWhen: () => true,
});

/** The tool call's durable receipt prevents a replay from creating a second rest. */
export const RestCallDoc = defineDoc<{ handled: boolean }>({
  kind: "carto.rest-call",
  version: 1,
  scope: "task",
  initial: () => ({ handled: false }),
  checkpointWhen: () => true,
});

/**
 * The rest task, built around the way its wake gets a block. A task definition
 * is static, so the session builds its own with a renderer closed over that
 * session: the wake calls it when it fires, never earlier, so a late wake is
 * not stale. Stored tasks carry only the name and version, so `SleepTask`
 * (no renderer) is what `sleep` creates and the session's instance is what runs.
 * Without a renderer a wake admits the legacy marker, which is stripped from
 * every payload.
 *
 * A rest on a job sleeps on `JobWake` beside its clock. `watch` gives the
 * session's `RestWatch` when the phase runs (the host makes it after the
 * harness is open); the wake tells the renderer what ended the rest.
 */
export const createSleepTask = (render?: (woke?: Woke, input?: RestInput) => Promise<WakeBlock>, watch?: () => RestWatch | undefined) => defineTask<
  // `job` (and `until`, a text in its output) make it a rest on a job: `seconds` is then the longest it lasts.
  RestInput,
  { phase: "rest" | "wake" },
  { restedAt: number },
  object
>({
  name: "carto.sleep",
  version: 1,
  initial: () => ({ phase: "rest" }),
  phases: {
    rest: async (task, runtime, context) => {
      const until = runtime.now() + task.input.seconds * 1000;
      const job = task.input.job;
      await runtime.commit(
        () => ({
          status: "sleeping" as const,
          until,
          ...(job === undefined ? {} : { signals: [JobWake.key(JOB_WAKE_KEY)] }),
          checkpoint: { phase: "wake" as const },
        }),
        context,
      );
      // Armed after the sleep is committed. A job that ended since the tool
      // looked is told at once, and the store keeps a signal until a sleep on
      // its key wakes on it, so neither order loses the wake.
      if (job !== undefined) watch?.()?.arm(runtime.taskId, { job, until: task.input.until });
    },
    wake: async (task, runtime, context) => {
      watch?.()?.disarm(runtime.taskId);
      const conversation = await runtime.conversation(runtime.conversationId, context);
      let woke: Woke | undefined;
      if (task.input.job !== undefined) {
        const signal = await runtime.readSignal(JobWake, JOB_WAKE_KEY, context);
        woke = signal?.kind !== "value" ? { kind: "time" }
          : signal.value.kind === "exited" ? { kind: "exited", exit: signal.value.exit ?? "" }
          : signal.value.kind === "seen" ? { kind: "seen", line: signal.value.line ?? "" }
          : { kind: "gone" };
      }
      // Rendered now, at fire time.
      const block = render === undefined ? undefined : woke === undefined ? await render() : await render(woke, task.input);
      await runtime.commit(async (tx) => {
        const rest = await tx.doc(RestDoc, runtime.conversationId);
        // Legacy tasks created before RestDoc existed may still be sleeping
        // when the program is upgraded. A person's message invalidates them too.
        const active = task.input.tracked === true ? rest.active === runtime.taskId : rest.legacyAllowed;
        if (active && conversation !== undefined) {
          // Admission and completion are the same durable commit: neither a
          // crash nor a retry can commit one without the other.
          await conversation.admit(tx, {
            type: "input",
            content: block === undefined ? STATE_BLOCK_MARKER : block.text,
            whenBusy: "followUp",
            ...(block?.snapshot === undefined ? {} : { entry: { kind: STATE_BLOCK_ENTRY_KIND, data: blockEntryData(block.snapshot) as never } }),
          });
        }
        if (active) {
          rest.active = null;
          rest.legacyAllowed = false;
        }
        return {
          status: "terminal" as const,
          outcome: { status: "completed" as const, result: { restedAt: runtime.now() } },
        };
      }, context);
    },
  },
  abort: async (_task, runtime, context) => {
    watch?.()?.disarm(runtime.taskId);
    await runtime.commit(
      () => ({ status: "terminal" as const, outcome: { status: "aborted" as const, reason: "the host stopped the rest" } }),
      context,
    );
  },
});

export const SleepTask = createSleepTask();
