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
import { defineDoc, defineTask } from "@earendil-works/pi-durable";

import { STATE_BLOCK_MARKER } from "../domain/state-block.js";
import { STATE_BLOCK_ENTRY_KIND, blockEntryData, type StateSnapshot } from "../domain/state-footer.js";

/** What a wake admits: a compact delta (or a full block when there is no baseline), and the snapshot kept with the entry. */
export interface WakeBlock {
  text: string;
  snapshot?: StateSnapshot | undefined;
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
 */
export const createSleepTask = (render?: () => Promise<WakeBlock>) => defineTask<
  // `job` (and `until`, a text in its output) make it a rest on a job: `seconds` is then the longest it lasts.
  { seconds: number; tracked?: boolean; job?: string; until?: string },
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
      await runtime.commit(
        () => ({ status: "sleeping" as const, until, checkpoint: { phase: "wake" as const } }),
        context,
      );
    },
    wake: async (task, runtime, context) => {
      const conversation = await runtime.conversation(runtime.conversationId, context);
      // Rendered now, at fire time.
      const block = render === undefined ? undefined : await render();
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
    await runtime.commit(
      () => ({ status: "terminal" as const, outcome: { status: "aborted" as const, reason: "the host stopped the rest" } }),
      context,
    );
  },
});

export const SleepTask = createSleepTask();
