// -> ADR-0005 -- §13: nothing starts it, but a stored session may hold an unfinished one
import { defineTask } from "@earendil-works/pi-durable";

import { STATE_BLOCK_MARKER } from "../domain/state-block.js";

export const TreeReadTask = defineTask<Record<string, never>, { phase: "queue" }, Record<string, never>, object>({
  name: "carto.tree-read",
  version: 1,
  initial: () => ({ phase: "queue" }),
  phases: {
    queue: async (_task, runtime, context) => {
      const conversation = await runtime.conversation(runtime.conversationId, context);
      await runtime.commit(async (tx) => {
        // -> ADR-0005 -- §13: queued and ended in one commit, so neither is lost or done twice
        if (conversation !== undefined) {
          await conversation.admit(tx, { type: "input", content: STATE_BLOCK_MARKER, whenBusy: "followUp" });
        }
        return { status: "terminal" as const, outcome: { status: "completed" as const, result: {} } };
      }, context);
    },
  },
  abort: async (_task, runtime, context) => {
    await runtime.commit(
      () => ({ status: "terminal" as const, outcome: { status: "aborted" as const } }),
      context,
    );
  },
});
