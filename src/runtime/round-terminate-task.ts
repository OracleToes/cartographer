// -> ADR-0005 -- §13: pi-durable ends a run only when every call of the round asked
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
    // -> ADR-0005 -- §13: aborted is not completed, so the round does not end the run
    await runtime.commit(
      () => ({ status: "terminal" as const, outcome: { status: "aborted" as const, reason: "the host stopped the terminate request" } }),
      context,
    );
  },
});