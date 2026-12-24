// -> ADR-0006 -- §4: a rest lives in the store and belongs to the conversation, not to the run
import { defineDoc, defineSignal, defineTask } from "@earendil-works/pi-durable";
import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";

import { watchJob, type JobTable, type JobWatchEnd } from "./jobs.js";

import { STATE_BLOCK_MARKER } from "../domain/state-block.js";
import { STATE_BLOCK_ENTRY_KIND, blockEntryData, type StateSnapshot } from "../domain/state-footer.js";

/** What a wake admits: a delta, or a full block without a baseline. `snapshot` is kept with the entry. */
export interface WakeBlock {
  text: string;
  snapshot?: StateSnapshot | undefined;
}

/** Ends a rest on a job before its seconds. `gone`: not in the job table, as after a restart. */
export const JobWake = defineSignal({
  name: "carto.job-wake",
  version: 1,
  schema: obj({ kind: oneOf(["exited", "seen", "gone"] as const), exit: opt(str()), line: opt(str()) }),
});
// -> ADR-0006 -- §4: one key, because a rest waits for one job
export const JOB_WAKE_KEY = "job";

/** What ended a rest on a job: the job (`JobWatchEnd`), or its seconds passed. */
export type Woke = JobWatchEnd | { kind: "time" };

/** The rest's own input. With `job` (and `until`, a text in its output) `seconds` is the longest it lasts. */
export interface RestInput { seconds: number; tracked?: boolean; job?: string; until?: string }

/** The longest a job's line is quoted in a wake: the whole line is in the job's output. */
export const WOKE_LINE_LIMIT = 300;

// -> SPEC.md -- §10: the wake says which end of the rest came first
/** The line that the turn of a wake from a rest on a job opens with. */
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

// -> ADR-0006 -- §4: inside the tags, so whoever takes the block as Carto's takes the line too
/** The block or delta with `line` as its first line inside the tags. */
export function withWokeLine(block: string, line: string): string {
  const open = block.indexOf("\n");
  return open < 0 ? `${block}\n${line}` : `${block.slice(0, open)}\n${line}${block.slice(open)}`;
}

// -> ADR-0006 -- §4: the bridge from the job table in memory to the rest in the store
/** The watches of resting tasks on the job table. Each one signals the store once. */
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
      // -> ADR-0006 -- §4: an end that is already true is told before `watchJob` returns
      cancels.set(taskId, watchJob(jobs, input.job, input.until, (end) => {
        // -> ADR-0006 -- §4: the rest may be over, and then there is nobody to tell
        void Promise.resolve().then(() => signal(taskId, end)).catch(() => undefined);
      }));
    },
    disarm,
    disarmAll() {
      for (const taskId of [...cancels.keys()]) disarm(taskId);
    },
  };
}

/** The one timed rest that may wake the conversation. `legacyAllowed`: one from before this document may too. */
export const RestDoc = defineDoc<{ active: number | null; legacyAllowed: boolean }>({
  kind: "carto.rest",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({ active: null, legacyAllowed: true }),
  checkpointWhen: () => true,
});

// -> ADR-0006 -- §4: a replay must not make a second rest
/** The receipt of a `sleep` call with a time, committed together with its rest. */
export const RestCallDoc = defineDoc<{ handled: boolean }>({
  kind: "carto.rest-call",
  version: 1,
  scope: "task",
  initial: () => ({ handled: false }),
  checkpointWhen: () => true,
});

// -> ADR-0006 -- §4: each session builds its own, with a renderer that knows the session
/** `render` gives the wake its turn when it fires. `watch` is asked when the task runs, not before. */
export const createSleepTask = (render?: (woke?: Woke, input?: RestInput) => Promise<WakeBlock>, watch?: () => RestWatch | undefined) => defineTask<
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
      // -> ADR-0006 -- §4: set after the sleep is committed, and neither order loses the wake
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
      // -> ADR-0006 -- §4: rendered when it fires, so a late wake is not stale
      const block = render === undefined ? undefined : woke === undefined ? await render() : await render(woke, task.input);
      await runtime.commit(async (tx) => {
        const rest = await tx.doc(RestDoc, runtime.conversationId);
        // -> ADR-0006 -- §4: a rest from before `RestDoc` may still be sleeping
        const active = task.input.tracked === true ? rest.active === runtime.taskId : rest.legacyAllowed;
        if (active && conversation !== undefined) {
          // -> ADR-0006 -- §4: the next turn and the end of the task are one commit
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

/** What `sleep` creates. A stored task has only a name and version, so the session's own instance runs it. */
export const SleepTask = createSleepTask();
