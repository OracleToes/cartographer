/**
 * A dormant Pi tool that drives a single task-owned child. The host must
 * collapse main on return and provide controls and recovery before installing
 * it in an orchestration session.
 */
import { defineTool, type Extension, type ToolRegistration } from "@earendil-works/pi-durable";
import { obj, oneOf, str } from "@earendil-works/pi-schema";
import { admitDelegateInput, delegateInputRequestId, ensureDelegateConversation } from "./delegate-conversation.js";
import { DelegateReportExtension, DelegateReportTool } from "./delegate-report.js";
import { DelegateMainBarrierDoc, DelegationDoc, prepareDelegation, returnDelegation, type DelegateRole } from "./delegation-record.js";
import { requireSoleDelegateCall } from "./delegate-round.js";
import { DelegateInputCheckpointDoc } from "./delegate-inputs.js";
import { clearedChildArchiveMarker, clearedChildReturnAnswer, clearedInputCheckpoint, clearedInputReplay, DelegateChildArchiveMarkerDoc, DelegateChildReturnAnswerDoc, DelegateInputReplayDoc } from "./delegate-input-replay.js";
import { hasDelegateLimitMarker } from "./delegate-limit.js";

type Profile = { extensions: readonly Extension[]; tools: readonly ToolRegistration[] };

/** The host passes its existing, explicitly selected tool registrations. */
export function createDelegateTool(options: { cwd: string; profiles?: Partial<Record<DelegateRole, Profile>> }): ToolRegistration {
  return defineTool({
    name: "delegate",
    description: "Delegate one focused capture, implementation, or verification task. Supply the instruction and done-when. The delegate returns a report to main.",
    parameters: obj({
      role: oneOf(["capture", "implementation", "verification"] as const),
      instruction: str({ minLength: 1 }),
      doneWhen: str({ minLength: 1 }),
    }),
    replay: "safe",
    callers: ["model"],
    executionMode: "sequential",
    execute: async (args, api, context) => {
      const model = (await api.agent(context)).model;
      if (model === undefined) throw new Error("A delegate requires a selected model.");
      const profile = options.profiles?.[args.role] ?? { extensions: [], tools: [] };
      if (profile.tools.some((tool) => tool.name === DelegateReportTool.name) ||
          profile.extensions.some((extension) => extension.name === DelegateReportExtension.name)) {
        throw new Error("The delegate report extension is supplied by Carto, not the role profile.");
      }
      if (args.role === "capture" && profile.tools.some((tool) => !["read", "search", "grep", "glob"].includes(tool.name))) {
        throw new Error("Capture can only select read/search tools.");
      }
      const id = `delegate:${api.taskId}`;
      const input = { id, role: args.role, instruction: args.instruction, doneWhen: args.doneWhen };
      const alreadyReturned = await api.commit(async (tx) => {
        await requireSoleDelegateCall(tx, api.conversationId, api.taskId, api.callId, "delegate");
        const record = await tx.doc(DelegationDoc, api.conversationId);
        if (record.active === null) {
          const checkpoint = await tx.doc(DelegateInputCheckpointDoc, api.conversationId);
          const replay = await tx.doc(DelegateInputReplayDoc, api.conversationId);
          const childArchive = await tx.doc(DelegateChildArchiveMarkerDoc, api.conversationId);
          const answer = await tx.doc(DelegateChildReturnAnswerDoc, api.conversationId);
          if (!clearedInputCheckpoint(checkpoint) || !clearedInputReplay(replay) || !clearedChildArchiveMarker(childArchive) || !clearedChildReturnAnswer(answer)) {
            throw new Error("Delegate inputs are still awaiting reconciliation; they were preserved.");
          }
          prepareDelegation(record, input);
        } else if (record.active.input.id !== id || record.active.input.role !== input.role ||
                 record.active.input.instruction !== input.instruction || record.active.input.doneWhen !== input.doneWhen) {
          throw new Error("Another delegation is already recorded; it was preserved.");
        }
        const barrier = await tx.doc(DelegateMainBarrierDoc, api.conversationId);
        if ((barrier.sourceId !== null && barrier.sourceId !== id) || barrier.admittedId !== null || barrier.submissionId !== null) {
          throw new Error("The main delegation barrier conflicts with this handoff; it was preserved.");
        }
        barrier.sourceId = id;
        return record.active?.phase === "returned" || record.active?.phase === "ending";
      }, context);
      if (!alreadyReturned) {
        const guidance = args.role === "capture"
          ? "Investigate existing behavior, dependencies, impacts and unknowns. Do not modify the project or specification; report evidence with source references."
          : args.role === "implementation"
            ? "Work on the requested implementation, not the project specification. If an unrequested behavior must change, stop and report blocked; preserve partial work."
            : "Verify the focused task and report the checks actually performed, results, gaps and uncertainty.";
        const childId = await api.commit(async (tx) => {
          const active = (await tx.doc(DelegationDoc, api.conversationId)).active;
          if (active?.input.id === id && (active.phase === "returned" || active.phase === "ending")) return null;
          return ensureDelegateConversation(tx, api.conversationId, api.taskId, id, {
            model, cwd: options.cwd,
            instructions: `${guidance} Return via delegate_report. Do not invent findings, changes or checks.`,
            extensions: [...profile.extensions, DelegateReportExtension],
            tools: [...profile.tools, DelegateReportTool],
          });
        }, context);
        if (childId === null) return { output: [{ type: "text" as const, text: "Delegation is ending or returned; the host must stop it and collapse before main continues." }], control: { terminate: true } };
        await api.details({ conversationId: childId }, context);
        const child = await api.conversation(childId, context);
        if (child === undefined) throw new Error("The delegate conversation is unavailable; the handoff was preserved.");
        const submissionId = await api.commit((tx) => admitDelegateInput(tx, api.conversationId, api.taskId, id, child), context);
        if (submissionId === null) return { output: [{ type: "text" as const, text: "Delegation is ending or returned; the host must stop it and collapse before main continues." }], control: { terminate: true } };
        // The invocation-bound handle exposes waits only through submit(). The
        // same request ID retrieves the already-admitted submission, even if
        // the handoff returned between this commit and this lookup.
        const submitted = await child.submit({
          type: "input", content: JSON.stringify(input), requestId: delegateInputRequestId(api.taskId),
        }, context);
        if (submitted.id !== submissionId) throw new Error("Delegate input identity changed; the handoff was preserved.");
        const settled = await submitted.wait(context);
        await api.commit(async (tx) => {
          const record = await tx.doc(DelegationDoc, api.conversationId);
          if (record.active === null || record.active.input.id !== id) throw new Error("The delegation handoff changed; it was preserved.");
          if (record.active.phase !== "returned" && record.active.phase !== "ending") {
            const limit = await hasDelegateLimitMarker(tx, api.conversationId, childId, api.taskId, id);
            const prefix = limit ? "Delegate reached its estimated context reporting threshold and ended without a report" : "Delegate ended without a report";
            const explanation = settled.status === "unanswered"
              ? `${prefix} (${settled.reason}${settled.detail === undefined ? "" : `: ${typeof settled.detail === "string" ? settled.detail : JSON.stringify(settled.detail)}`}).`
              : `${prefix}.`;
            returnDelegation(record, id, { kind: "failure", explanation });
          }
        }, context);
      }
      return { output: [{ type: "text" as const, text: "Delegation is ending or returned; the host must stop it and collapse before main continues." }], control: { terminate: true } };
    },
  });
}
