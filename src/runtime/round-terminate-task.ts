/**
 * The honest-terminate task for a mixed tool round.
 *
 * `sleep` and `collapse` each return `control: { terminate: true }`, but
 * pi-durable ends a run only when *every* call in the round asked to
 * terminate. A round mixing one of them with a non-terminating tool (e.g.
 * `chat`) therefore continues immediately, even though the terminating tool's
 * output promised a stop — `sleep` would commit a rest the run never honored.
 *
 * The escape hatch is the `afterTools` decision: an `afterTools` hook may ask
 * for a task that completes with `{ terminate: true }`, which ends the run as
 * if every call had asked to. This task is that request; the afterTools hook
 * in the Carto extension asks for it exactly when a round mixes terminating
 * and non-terminating calls.
 */
import { defineTask } from "@earendil-works/pi-durable";

export const RoundTerminateTask = defineTask<Record<string, never>, { phase: "run" }, { terminate: true }, object>({
  name: "carto.terminate-round",
  version: 1,
  initial: () => ({ phase: "run" }),
  phases: {
    run: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({
          status: "terminal" as const,
          outcome: { status: "completed" as const, result: { terminate: true } as const },
        }),
        context,
      );
    },
  },
  abort: async (_task, runtime, context) => {
    // Aborting drops the request: the phase never completes, so the round is
    // not ended and the conversation simply continues.
    await runtime.commit(
      () => ({ status: "terminal" as const, outcome: { status: "aborted" as const, reason: "the host stopped the terminate request" } }),
      context,
    );
  },
});