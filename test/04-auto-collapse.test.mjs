/**
 * The agent keeps its own context small: the 75% warning, a collapse the agent
 * or the model's limits ask for being carried out and resumed without a person,
 * the bound on repeating it, and the person's messages surviving it. Offline:
 * the faux provider scripts every response, and each case owns its project.
 */
import "./agent-reminder.mjs";
import assert from "node:assert/strict";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import test, { describe } from "node:test";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { LiveDoc } from "@earendil-works/pi-durable";
import { Registry, stopCommand } from "../dist/ui/commands.js";
import { RunActivity } from "../dist/ui/run-activity.js";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

import { openBrain } from "../dist/runtime/brain-store.js";
import { createTools } from "../dist/runtime/tools.js";
import { isStateBlockText, userText } from "../dist/domain/chat-identity.js";
import { runHeadless } from "../dist/runtime/headless.js";
import { formatCollapseHistory, readCollapseLog } from "../dist/runtime/collapse-log.js";
import { contextFillPercent } from "../dist/domain/state-block.js";
import { stopAllJobs } from "../dist/runtime/jobs.js";
import { generationPaths, readGenerationEphemera } from "../dist/runtime/collapse.js";
import {
  applyEphemeralActionNow,
  applyRecordActionNow,
  togglePersonEphemeralPin,
  closeLiveSession,
  collapseLiveSession,
  interruptRun,
  openLiveSession,
  restoreEphemeral,
  resumeSession,
  sessionTranscript,
  submitInput,
  waitForRunEnd,
} from "../dist/runtime/live-session.js";

const OVERFLOW = "400 request (70000 tokens) exceeds the available context size (64000 tokens), try increasing it";
const NOW = () => 1_700_000_000_000;

const fixture = async () => {
  const root = mkdtempSync(join(tmpdir(), "carto-auto-"));
  mkdirSync(join(root, ".brain"), { recursive: true });
  const brain = await openBrain(":memory:");
  return { root, brain, cleanup: async () => { await brain.close(); rmSync(root, { recursive: true, force: true }); } };
};
const fauxFor = ({ contextWindow = 100_000, maxTokens } = {}) => {
  const faux = fauxProvider({ provider: "faux-test", models: [{ id: "faux-model", contextWindow, ...(maxTokens === undefined ? {} : { maxTokens }) }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const captured = [];
  const factory = (build) => async (context) => {
    captured.push(structuredClone(context.messages));
    return build(context);
  };
  return { faux, models, captured, factory, ref: { provider: "faux-test", modelId: "faux-model" } };
};
const sleepCall = (factory) => factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: `sleep-${Math.random()}` })], { stopReason: "toolUse" }));
const collapseCall = (factory, message = "Collapsing context and continuing from the Brain.") =>
  factory(() => fauxAssistantMessage([fauxToolCall("collapse", { message, next: "Go on from the Ledger.", keep: [], archive: [] }, { id: `collapse-${Math.random()}` })], { stopReason: "toolUse" }));
// A provider that refuses the request: the scripted factory throws, and faux turns that into the error message pi sees.
const overflow = (factory) => factory(() => { throw new Error(OVERFLOW); });
const flat = (messages) => JSON.stringify(messages);
const blockOf = (messages) => {
  for (const message of messages) {
    if (message.role !== "user") continue;
    const text = typeof message.content === "string" ? message.content : message.content.filter((part) => part.type === "text").map((part) => part.text).find((part) => part.includes("<carto-state>\n"));
    if (typeof text === "string" && text.includes("<carto-state>\n")) return { ...message, content: text.slice(text.indexOf("<carto-state>")) };
  }
  return undefined;
};
const textOf = (message) => typeof message.content === "string" ? message.content : message.content.filter((part) => part.type === "text").map((part) => part.text).join("");

/** Open, send one line, wait for the whole chain of runs to end. */
const ask = async (session, text) => {
  const submission = await submitInput(session, text);
  const settled = await submission.wait(BACKGROUND_CONTEXT);
  await waitForRunEnd(session);
  return settled;
};
const options = ({ root, brain, models, ref }, extra = {}) => ({ root, brain, models, model: ref, now: NOW, ...extra });
/** Carry out the collapse the session asked for, as a host does. */
const carryOut = async (session, opts) => {
  const verdict = await session.reviewCollapseRequest();
  assert.equal(verdict.kind, "collapse", `expected a collapse, got ${JSON.stringify(verdict)}`);
  const outcome = await collapseLiveSession(session, opts, verdict.reason, {}, { automatic: true, trigger: verdict.trigger });
  await waitForRunEnd(outcome.session);
  return { ...outcome, verdict };
};
const userTexts = async (session) =>
  (await session.conversation.context(BACKGROUND_CONTEXT)).messages.filter((message) => message.role === "user").map((message) => userText(message.content)).filter((text) => !isStateBlockText(text));

describe("automatic collapse", { concurrency: 4 }, () => {
  test("Ctrl-X can stop an autonomously resumed post-collapse run", async () => {
    const env = await fixture();
    const { faux, models, factory, ref } = fauxFor();
    faux.setResponses([
      collapseCall(factory),
      factory(() => fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 30" }, { id: "post-collapse-bash" })], { stopReason: "toolUse" })),
    ]);
    const opts = options({ ...env, models, ref });
    const first = await openLiveSession(opts);
    let next;
    try {
      await ask(first, "collapse then work");
      const verdict = await first.reviewCollapseRequest();
      assert.equal(verdict.kind, "collapse");
      const outcome = await collapseLiveSession(first, opts, verdict.reason, {}, { automatic: true, trigger: verdict.trigger });
      next = outcome.session;
      assert.equal(outcome.resumed, true);
      let live;
      for (let i = 0; i < 200; i++) {
        live = await next.harness.snapshot(LiveDoc, next.conversation.id, BACKGROUND_CONTEXT);
        if (live?.run !== undefined) break;
        await new Promise((resolve) => setTimeout(resolve, 5));
      }
      assert.ok(live?.run, "the new generation has a run without a UI submission");
      const activity = new RunActivity();
      activity.observeRun(true);
      assert.equal(activity.running, true);
      let stopped;
      const registry = new Registry([stopCommand(() => { stopped = interruptRun(next); })]);
      assert.equal(registry.dispatch("\x18"), true);
      assert.equal(await stopped, true);
      await waitForRunEnd(next);
      assert.equal((await next.harness.snapshot(LiveDoc, next.conversation.id, BACKGROUND_CONTEXT))?.run, undefined);
    } finally {
      // A stopped call's command is a job, never killed: a live one would keep this file's process alive.
      for (const session of new Set([first, next])) if (session !== undefined) await stopAllJobs(session.jobs);
      await closeLiveSession(next ?? first).catch(() => undefined);
      await env.cleanup();
    }
  });

  test("the block warns at 75 percent of a known window and shows no fill lines below it or with an unknown window", async () => {
    for (const [contextWindow, expect] of [[600, "warn"], [1_000_000, "fill"], [0, "unknown"]]) {
      const env = await fixture();
      const { faux, models, captured, factory, ref } = fauxFor({ contextWindow });
      faux.setResponses([sleepCall(factory)]);
      const session = await openLiveSession(options({ ...env, models, ref }));
      try {
        assert.equal(session.state.contextWindow, contextWindow);
        await ask(session, "how full are you");
        const block = blockOf(captured[0]).content;
        if (expect === "warn") assert.match(block, /context fill: ~\d+% · \[COLLAPSE NEEDED\] Write down what you need to continue/);
        // Below the warning, and with no window, the model sees no fill lines (§5.3).
        if (expect === "fill" || expect === "unknown") assert.doesNotMatch(block, /context: |context fill|after collapse|COLLAPSE NEEDED/);
      } finally {
        await closeLiveSession(session);
        await env.cleanup();
      }
    }
  });

  test("a configured collapseWarningPercent drives both the state block warning and the stall bound", async () => {
    const env = await fixture();
    // With a 4,000-token window, the baseline system/tool prompt is well under 75% (around 15-30%).
    const { faux, models, captured, factory, ref } = fauxFor({ contextWindow: 4_000 });
    faux.setResponses([
      collapseCall(factory),
      factory(() => fauxAssistantMessage([fauxToolCall("chat", { text: "did a step" }, { id: "chat-step" })], { stopReason: "toolUse" })),
      collapseCall(factory),
    ]);
    const opts = options({ ...env, models, ref }, { collapseWarningPercent: 10, treePageSize: 7 });
    const first = await openLiveSession(opts);
    let second;
    try {
      assert.equal(first.state.collapseWarningPercent, 10);
      assert.equal(first.state.tree.limit, 7);
      await ask(first, "check the lower threshold");
      assert.match(blockOf(captured[0]).content, /context fill: ~\d+% · \[COLLAPSE NEEDED\]/, "warns at the configured 10% threshold, well below 75%");
      // After automatic collapse, the new generation starts above the configured 10% warning fill,
      // so even after doing a step, asking to collapse again is caught by the stall bound.
      second = (await carryOut(first, opts)).session;
      assert.equal(second.state.collapseWarningPercent, 10, "the configured threshold survives collapse");
      assert.equal(second.state.tree.limit, 7, "the configured tree page size survives collapse");
      assert.equal((await second.reviewCollapseRequest()).kind, "stop");
    } finally {
      await closeLiveSession(second ?? first).catch(() => undefined);
      await env.cleanup();
    }
  });

  test("an agent-requested collapse rebuilds from the Brain and resumes on a state block, no message needed", async () => {
    const env = await fixture();
    const { faux, models, captured, factory, ref } = fauxFor();
    faux.setResponses([
      collapseCall(factory),
      factory(() => fauxAssistantMessage([fauxToolCall("chat", { text: "back, from the Brain alone" }, { id: "chat-after" })], { stopReason: "toolUse" })),
      sleepCall(factory),
    ]);
    const opts = options({ ...env, models, ref });
    const session = await openLiveSession(opts);
    let next;
    try {
      await ask(session, "please reset the context, zebra");
      assert.equal(captured.length, 1, "the collapse tool ends the run; nothing continues in the old context");
      const outcome = await carryOut(session, opts);
      next = outcome.session;
      assert.equal(outcome.resumed, true);
      assert.equal(outcome.carried, 0);
      assert.notEqual(outcome.session.generation, session.generation);
      assert.equal(captured.length, 3, "the new generation worked on its own: a chat, then a rest");
      assert.ok(blockOf(captured[1]), "the first request after the rebuild is a state block");
      // The old context's turns are gone, but what the person said is Chat: it
      // is a Brain record and the rebuilt head holds it, once (§2.3, §3.2).
      assert.equal(flat(captured[1]).split("zebra").length - 1, 1, "the person's words come back once, from the Brain");
      assert.deepEqual((await env.brain.read()).chat.map((record) => [record.author, record.text]), [
        ["user", "please reset the context, zebra"],
        ["agent", "Collapsing context and continuing from the Brain."],
        ["agent", "back, from the Brain alone"],
      ]);
      assert.equal(next.state.rebuiltAutomatically, true);
      // Agent collapse writes its required agent Chat message, not a duplicate System notice,
      // and appends a diagnostic collapse-log entry with last <carto-state> and body trace.
      const { appendCollapseLog, collapseLogPath, collectCollapseBodyEntries, readCollapseLog, formatCollapseHistory } = await import("../dist/runtime/collapse-log.js");
      const history = readCollapseLog(env.root);
      assert.equal(history.length, 1);
      assert.equal(history[0].trigger, "agent");
      assert.equal(history[0].fromGeneration, session.generation);
      assert.equal(history[0].toGeneration, next.generation);
      assert.match(history[0].lastStateBlock ?? "", /<carto-state>/);
      assert.ok(history[0].bodyEntries.some((entry) => entry.body.includes("please reset the context, zebra")));
      assert.ok(history[0].bodyEntries.every((entry) => entry.role !== "system" && entry.body.trim() !== "<carto-state/>"), "the old head and transient markers do not pollute the body trace");
      const formatted = formatCollapseHistory(history);
      assert.match(formatted, /trigger: agent/);
      assert.match(formatted, /last <carto-state> before collapse/);
      assert.match(formatted, /please reset the context, zebra/, "the trace survives formatting for the session dump");

      // A damaged diagnostic line must not hide valid history or block later logging.
      appendFileSync(collapseLogPath(env.root), "not json\n");
      assert.equal(readCollapseLog(env.root).length, 1);
      for (let i = 0; i < 21; i++) appendCollapseLog(env.root, { ...history[0], fromGeneration: `gen-extra-${i}` });
      const bounded = readCollapseLog(env.root);
      assert.equal(bounded.length, 20, "history keeps only the most recent collapses");
      assert.equal(bounded[0].fromGeneration, "gen-extra-1");
      assert.equal(bounded.at(-1).fromGeneration, "gen-extra-20");
      const body = collectCollapseBodyEntries([{ id: 1, kind: "result", model: [{ role: "toolResult", content: [{ type: "text", text: `START${"x".repeat(4000)}END` }] }] }]);
      assert.match(body[0].body, /^START/);
      assert.match(body[0].body, /chars omitted/);
      assert.match(body[0].body, /END$/);
    } finally {
      await closeLiveSession(next ?? session).catch(() => undefined);
      await env.cleanup();
    }
  });

  // Break caught: the log added the baseline `toolWorkAtLastReport` (tool work
  // the provider's reported input already holds) to that input, so a context
  // the agent saw at 80% was logged at 133%.
  test("the collapse log's fill is the state block's figure: tool work the report already holds is not added again", async () => {
    const env = await fixture();
    const { faux, models, factory, ref } = fauxFor({ contextWindow: 20_000 });
    faux.setResponses([
      factory(() => fauxAssistantMessage([fauxToolCall("chat", { text: "tool work the next report holds. ".repeat(250) }, { id: "chat-big" })], { stopReason: "toolUse" })),
      collapseCall(factory),
      sleepCall(factory),
    ]);
    const opts = options({ ...env, models, ref });
    const session = await openLiveSession(opts);
    let next;
    try {
      await ask(session, "say a lot, then collapse");
      const { lastReportedInput, lastReportedOutput, toolWorkAtLastReport, contextWindow } = session.state;
      assert.ok(lastReportedInput > 0, "precondition: the provider reported the request that held the long call");
      assert.ok(toolWorkAtLastReport / contextWindow > 0.05, `precondition: the baseline (${toolWorkAtLastReport}) is large enough to move the percentage if it were added`);
      next = (await carryOut(session, opts)).session;
      const [entry] = readCollapseLog(env.root);
      assert.equal(entry.lastReportedInput, lastReportedInput);
      assert.equal(entry.lastReportedOutput, lastReportedOutput);
      assert.ok(entry.toolWorkSince < toolWorkAtLastReport, `only work after the report counts as since (${entry.toolWorkSince}), not the baseline (${toolWorkAtLastReport})`);
      const shown = contextFillPercent({ contextWindow, lastReportedInput, lastReportedOutput, toolWorkSince: entry.toolWorkSince });
      assert.equal(entry.fillPercent, Math.round(shown), "the log records the figure the state block computes from the same report");
      assert.notEqual(entry.fillPercent, Math.round(((lastReportedInput + toolWorkAtLastReport) / contextWindow) * 100), "not the report plus its own tool work");
      assert.match(formatCollapseHistory([entry]), new RegExp(`fill: ${entry.fillPercent}% \\(${lastReportedInput.toLocaleString("en-US")} input \\+`), "the session dump prints the same figure and names its parts");
    } finally {
      await closeLiveSession(next ?? session).catch(() => undefined);
      await env.cleanup();
    }
  });

  // Break caught: a log written before the fix keeps its wrong stored figure;
  // the dump must not repeat it (VoidRoids: 104,782 input in a 131,072 window, stored as 133%).
  test("the session dump recomputes the fill of an entry logged before the fix, from the reported input", () => {
    const old = {
      at: "2026-12-18T20:32:07.509Z", fromGeneration: "gen-a", toGeneration: "gen-b", trigger: "agent", reason: "the agent collapsed",
      model: "llama-swap/Qwen4", contextWindow: 131_072, lastReportedInput: 104_782, toolWorkAtLastReport: 69_177, fillPercent: 133,
      work: { requests: 24, steps: 23, startFill: 24 }, pendingWrites: 0,
      brainBefore: { atlas: 0, ledger: 0, chat: 0, files: 0, ephemera: 0 }, brainAfter: { atlas: 0, ledger: 0, chat: 0, files: 0, ephemera: 0 },
      swept: null, archivedCount: 0, droppedCount: 0, carried: 0, resumed: true, lastStateBlock: null, bodyEntries: [],
    };
    const formatted = formatCollapseHistory([old]);
    assert.match(formatted, /fill: 80% \(104,782 input \+0 output \+0 tool work since \/ 131,072\)/);
    assert.doesNotMatch(formatted, /133%|69,177/);
  });

  test("a person's own collapse starts nothing: only an automatic one resumes", async () => {
    const env = await fixture();
    const { faux, models, captured, ref } = fauxFor();
    void faux;
    const opts = options({ ...env, models, ref });
    const session = await openLiveSession(opts);
    const outcome = await collapseLiveSession(session, opts, "person requested");
    try {
      assert.equal(outcome.resumed, false);
      assert.equal(outcome.carried, 0);
      assert.equal(outcome.session.state.rebuiltAutomatically, false);
      assert.equal(captured.length, 0);
      assert.equal((await env.brain.read()).chat.filter((record) => record.author === "system").length, 0, "manual collapse writes no system Chat notice");
    } finally {
      await closeLiveSession(outcome.session);
      await env.cleanup();
    }
  });

  test("a length stop below the output limit is the one bounded recovery: collapse, then resume", async () => {
    const env = await fixture();
    const { faux, models, captured, factory, ref } = fauxFor();
    faux.setResponses([
      factory(() => fauxAssistantMessage([fauxText("The")], { stopReason: "length" })),
      sleepCall(factory),
    ]);
    const opts = options({ ...env, models, ref });
    const session = await openLiveSession(opts);
    let next;
    try {
      await ask(session, "work on the thing");
      assert.equal(captured.length, 1, "no marker continuation after a length stop that may be the context");
      assert.match(session.state.collapseRequested, /length limit with room left in its output/);
      const outcome = await carryOut(session, opts);
      next = outcome.session;
      assert.equal(captured.length, 2);
      assert.equal(outcome.carried, 0, "the person's message was answered; only a state block resumes");
      assert.ok(blockOf(captured[1]));
    } finally {
      await closeLiveSession(next ?? session).catch(() => undefined);
      await env.cleanup();
    }
  });

  test("a length stop at the intended limit is an ordinary answer and continues without a collapse", async () => {
    const env = await fixture();
    const { faux, models, captured, factory, ref } = fauxFor({ maxTokens: 5 });
    faux.setResponses([
      factory(() => fauxAssistantMessage([fauxText("a long enough line to reach the limit of five tokens")], { stopReason: "length" })),
      sleepCall(factory),
    ]);
    const session = await openLiveSession(options({ ...env, models, ref }));
    try {
      assert.equal(session.state.desiredMaxOutput, 5);
      await ask(session, "write a lot");
      assert.equal(captured.length, 2, "continued with a state block, as any answer is");
      assert.equal(session.state.collapseRequested, null);
      assert.equal((await session.reviewCollapseRequest()).kind, "none");
    } finally {
      await closeLiveSession(session);
      await env.cleanup();
    }
  });

  test("a provider overflow error asks for a collapse, and the message it killed is carried, not lost", async () => {
    const env = await fixture();
    const { faux, models, captured, factory, ref } = fauxFor();
    faux.setResponses([overflow(factory), sleepCall(factory)]);
    const opts = options({ ...env, models, ref });
    const session = await openLiveSession(opts);
    let next;
    try {
      const settled = await ask(session, "ask about the quokka");
      assert.equal(settled.status, "unanswered");
      assert.match(session.state.collapseRequested, /the context overflowed: .*exceeds the available context size/);
      const outcome = await carryOut(session, opts);
      next = outcome.session;
      assert.equal(outcome.carried, 1);
      assert.equal(captured.length, 2);
      assert.match(flat(captured[1]), /ask about the quokka/);
      assert.deepEqual((await userTexts(next)).filter((text) => text.includes("quokka")), ["ask about the quokka"]);
      // Forced automatic collapse records a System Chat notice before freezing the new head.
      const systemChats = (await env.brain.read()).chat.filter((record) => record.author === "system");
      assert.equal(systemChats.length, 1, "automatic overflow collapse records one system Chat message");
      assert.match(systemChats[0].text, /Automatic context collapse \(the context overflowed:/);
      assert.match(flat(captured[1]), /\[system\]/, "the rebuilt frozen head carries the [system] Chat notice");
    } finally {
      await closeLiveSession(next ?? session).catch(() => undefined);
      await env.cleanup();
    }
  });

  test("messages queued behind a failing run are carried in order, once each", async () => {
    const env = await fixture();
    const { faux, models, captured, factory, ref } = fauxFor();
    let live;
    faux.setResponses([
      factory(async () => {
        await submitInput(live, "second, queued while it failed", "followUp");
        throw new Error(OVERFLOW);
      }),
      sleepCall(factory),
      sleepCall(factory),
    ]);
    const opts = options({ ...env, models, ref });
    const session = await openLiveSession(opts);
    live = session;
    let next;
    try {
      await ask(session, "first, the one that failed");
      const outcome = await carryOut(session, opts);
      next = outcome.session;
      assert.equal(outcome.carried, 2);
      assert.equal(captured.length, 3);
      assert.deepEqual(
        (await userTexts(next)).filter((text) => /first|second/.test(text)),
        ["first, the one that failed", "second, queued while it failed"],
      );
      const records = (await env.brain.read()).chat.filter((record) => record.author === "user");
      const identities = (await sessionTranscript(next)).filter((entry) => entry.kind === "carto.user").map((entry) => entry.data.chatRecordId);
      assert.deepEqual(identities, records.map((record) => record.id), "failed and queued inputs retain their original identities");
      const sidecar = JSON.parse(readFileSync(next.markdownPath.replace(/\.md$/, ".json"), "utf8"));
      assert.ok(records.every((record) => !sidecar.chat.includes(record.id)), "carried records are in the body, not duplicated in the head");
    } finally {
      await closeLiveSession(next ?? session).catch(() => undefined);
      await env.cleanup();
    }
  });

  test("a pause is kept through the collapse: the person's message is delivered, a state block is not", async () => {
    const env = await fixture();
    const { faux, models, captured, factory, ref } = fauxFor();
    faux.setResponses([overflow(factory), sleepCall(factory)]);
    const opts = options({ ...env, models, ref });
    const session = await openLiveSession(opts);
    let next;
    try {
      await ask(session, "a question from before the pause");
      session.state.paused = true;
      const outcome = await carryOut(session, opts);
      next = outcome.session;
      assert.equal(next.state.paused, true);
      assert.equal(outcome.carried, 1, "the person's own words are never held back");
      assert.equal(captured.length, 2);
    } finally {
      await closeLiveSession(next ?? session).catch(() => undefined);
      await env.cleanup();
    }
  });

  test("a rebuilt generation that works may collapse again; one that does nothing is stopped", async () => {
    const env = await fixture();
    const { faux, models, captured, factory, ref } = fauxFor();
    faux.setResponses([
      collapseCall(factory),
      factory(() => fauxAssistantMessage([fauxToolCall("chat", { text: "did something" }, { id: "chat-work" })], { stopReason: "toolUse" })),
      collapseCall(factory),
      collapseCall(factory),
    ]);
    const opts = options({ ...env, models, ref });
    const first = await openLiveSession(opts);
    const sessions = [first];
    try {
      await ask(first, "reset");
      const second = (await carryOut(first, opts)).session;
      sessions.push(second);
      // The second generation did a step before asking again: allowed.
      assert.equal((await second.reviewCollapseRequest()).kind, "collapse");
      assert.equal(captured.length, 3);
      second.state.collapseRequested = "the agent collapsed";
      const third = (await carryOut(second, opts)).session;
      sessions.push(third);
      // The third did nothing before asking: stopped, with the reason said.
      const verdict = await third.reviewCollapseRequest();
      assert.equal(verdict.kind, "stop");
      assert.match(verdict.explanation, /^Collapse stopped: the context was rebuilt from the Brain, then ended again/);
      assert.match(verdict.explanation, /the agent collapsed/);
      assert.equal(third.state.collapseRequested, null);
      assert.equal((await third.reviewCollapseRequest()).kind, "none", "the request is taken once");
      assert.equal(captured.length, 4, "nothing more was requested of the model after the stop");
    } finally {
      for (const session of sessions) await closeLiveSession(session).catch(() => undefined);
      await env.cleanup();
    }
  });

  test("a rebuilt context that still overflows stops after the one retry instead of looping", async () => {
    const env = await fixture();
    const { faux, models, captured, factory, ref } = fauxFor();
    faux.setResponses([overflow(factory), overflow(factory), sleepCall(factory)]);
    const opts = options({ ...env, models, ref });
    const first = await openLiveSession(opts);
    let second;
    try {
      await ask(first, "a request that is too big");
      second = (await carryOut(first, opts)).session;
      assert.equal(captured.length, 2, "exactly one retry in the rebuilt context");
      const verdict = await second.reviewCollapseRequest();
      assert.equal(verdict.kind, "stop", "no agent pin to drop: no pointless lean rebuild");
      assert.match(verdict.reason, /exceeds the available context size/);
      assert.match(verdict.explanation, /The agent has no pin that Carto could drop\./);
      assert.match(verdict.explanation, /\nThe largest items left in the head:\n- C\d+ · Chat · ~\d+ tokens\n/, "what is left in the head is named, with its size");
      assert.equal(captured.length, 2);
      assert.equal(faux.getPendingResponseCount(), 1, "the model was not asked again");
      // The stop is in the collapse log beside the one collapse that happened.
      const log = readCollapseLog(env.root);
      assert.deepEqual(log.map((entry) => entry.kind), [undefined, "stop"]);
      assert.equal(log[1].afterLean, false);
      assert.equal(log[1].fromGeneration, second.generation);
      assert.match(formatCollapseHistory(log), /### collapse stopped · .*\n.* stays live · .*after a lean rebuild: no\n/);
    } finally {
      await closeLiveSession(second ?? first).catch(() => undefined);
      await env.cleanup();
    }
  });

  test("the person speaking again clears the stall, so the next collapse is judged afresh", async () => {
    const env = await fixture();
    const { faux, models, factory, ref } = fauxFor();
    faux.setResponses([collapseCall(factory), collapseCall(factory), collapseCall(factory)]);
    const opts = options({ ...env, models, ref });
    const first = await openLiveSession(opts);
    let second;
    try {
      await ask(first, "reset");
      second = (await carryOut(first, opts)).session;
      assert.equal(second.state.rebuiltAutomatically, true);
      await submitInput(second, "try again, I changed something").then((submission) => submission.wait(BACKGROUND_CONTEXT));
      await waitForRunEnd(second);
      assert.equal(second.state.rebuiltAutomatically, false);
      // A lean verdict that was never carried out does not outlive the next review.
      second.state.collapseLean = true;
      const verdict = await second.reviewCollapseRequest();
      assert.equal(verdict.kind, "collapse");
      assert.equal(verdict.lean, undefined);
      assert.equal(second.state.collapseLean, undefined, "an ordinary collapse is not made lean by a stale verdict");
    } finally {
      await closeLiveSession(second ?? first).catch(() => undefined);
      await env.cleanup();
    }
  });
});

describe("a stalled rebuild drops the agent's pins once, then stops", { concurrency: 4 }, () => {
  // Pins placed before the first generation: the agent's on a big file, the person's on a small one.
  const pinned = async () => {
    const env = await fixture();
    const big = join(env.root, "big.rs");
    const small = join(env.root, "small.rs");
    writeFileSync(big, "fn big_one() {}\n".repeat(2_000));
    writeFileSync(small, "fn small_one() {}\n");
    await env.brain.apply({ kind: "file.pin", path: big, pinned: "agent" }, NOW());
    await env.brain.apply({ kind: "file.pin", path: small, pinned: "user" }, NOW());
    return { ...env, big, small };
  };

  test("the agent's pins are removed and named, the person's pins and the Brain stay, the run goes on; a second stall stops and names what is left", async () => {
    const env = await pinned();
    const { faux, models, captured, factory, ref } = fauxFor();
    faux.setResponses([overflow(factory), overflow(factory), overflow(factory), overflow(factory), sleepCall(factory)]);
    const opts = options({ ...env, models, ref });
    const first = await openLiveSession(opts);
    const sessions = [first];
    try {
      await ask(first, "a question zebra");
      const second = (await carryOut(first, opts)).session;
      sessions.push(second);
      assert.match(readFileSync(second.markdownPath, "utf8"), /fn big_one\(\)/, "an ordinary rebuild keeps the agent's pin");
      // The second generation got nowhere: Carto rebuilds once more, without the agent's pins.
      const lean = await carryOut(second, opts);
      const third = lean.session;
      sessions.push(third);
      assert.equal(lean.verdict.lean, true);
      assert.equal(lean.lean, true, "the session carries its own verdict to the collapse; the host passes nothing more");
      assert.equal(third.state.rebuiltLean, true);
      assert.deepEqual((await env.brain.read()).files.map((file) => [file.path, file.pinned]), [[env.small, "user"]], "the agent's pin is really gone; the person's stays");
      const head = readFileSync(third.markdownPath, "utf8");
      assert.doesNotMatch(head, /fn big_one\(\)/);
      assert.match(head, /fn small_one\(\)/);
      assert.match(head, /\[system\][^]*Rebuilt from the Brain\./, "Brain records stay in the head: the earlier System Chat");
      assert.ok((await env.brain.read()).chat.some((record) => record.text === "a question zebra"), "the person's Chat stays (carried as the turn, not the head)");
      // The agent is told, in its head, which pins went and how large each was.
      assert.equal(lean.removedPins.length, 1);
      assert.match(lean.removedPins[0].name, /big\.rs$/);
      const told = flat(captured[2]);
      assert.match(told, /The last rebuilt context got nowhere: it asked to collapse again before it did any work\./);
      assert.match(told, /So Carto rebuilt the context from the Brain without your pins\. These pins are removed, and they do not come back:\\n- (F\d+ )?\S*big\.rs · pinned file · ~\d{1,2},\d{3} tokens\\n/);
      assert.match(told, /Read only the lines you need, when you need them\./);
      assert.doesNotMatch(told, /small\.rs · pinned file · ~/, "the person's pin is not listed as removed");
      assert.equal(captured.length, 3, "the run went on in the lean generation without the person");
      // The agent pins the big file again in the lean generation, which also
      // gets nowhere: the chain has had its one lean rebuild, so stop.
      await env.brain.apply({ kind: "file.pin", path: env.big, pinned: "agent" }, NOW());
      const verdict = await third.reviewCollapseRequest();
      assert.equal(verdict.kind, "stop", "one lean rebuild per chain, even with agent pins again");
      assert.match(verdict.explanation, /^Collapse stopped: the context was rebuilt from the Brain without the agent's pins, then ended again/);
      assert.match(verdict.explanation, /Carto already dropped the agent's pins once in this chain/);
      assert.match(verdict.explanation, /\n- (F\d+ )?\S*big\.rs · pinned file · ~[\d,]+ tokens\n/, "the re-placed agent pin is named among what is left");
      assert.match(verdict.explanation, /\nThe largest items left in the head:\n/);
      assert.match(verdict.explanation, /\n- (F\d+ )?\S*small\.rs · pinned file · ~\d+ tokens \(your pin\)\n/);
      assert.ok(verdict.largest.length > 0 && verdict.largest.length <= 5);
      assert.equal(captured.length, 3, "no third collapse: the model was not asked again");
      // The log has both collapses, the lean one marked with what it removed, and the stop.
      const log = readCollapseLog(env.root);
      assert.deepEqual(log.map((entry) => entry.kind), [undefined, "lean", "stop"]);
      assert.match(log[1].removedPins[0].name, /big\.rs$/);
      assert.equal(log[2].afterLean, true);
      assert.ok(log[2].largest.some((item) => item.pinnedByPerson === true && /small\.rs$/.test(item.name)));
      const history = formatCollapseHistory(log);
      assert.match(history, /### collapse #2 \(lean rebuild: the agent's pins removed\) · .*\n[^]*?pins removed:\n- \S*.*big\.rs · pinned file · ~[\d,]+ tokens\n/);
      assert.match(history, /### collapse stopped · [^]*after a lean rebuild: yes\n[^]*largest items left in the head:\n[^]*small\.rs · pinned file · ~\d+ tokens \(pinned by the person\)/);
      // The person starting the agent also ends the chain.
      await resumeSession(third);
      await waitForRunEnd(third);
      assert.equal(third.state.rebuiltLean, false);
      assert.equal(third.state.rebuiltAutomatically, false);
    } finally {
      for (const session of sessions.reverse()) await closeLiveSession(session).catch(() => undefined);
      await env.cleanup();
    }
  });

  test("a lean collapse that fails leaves the Brain and the archive as they were, and is logged", async () => {
    const env = await pinned();
    const { faux, models, factory, ref } = fauxFor();
    faux.setResponses([overflow(factory), overflow(factory), sleepCall(factory)]);
    const opts = options({ ...env, models, ref });
    const first = await openLiveSession(opts);
    const sessions = [first];
    try {
      await ask(first, "go");
      const second = (await carryOut(first, opts)).session;
      sessions.push(second);
      const verdict = await second.reviewCollapseRequest();
      assert.equal(verdict.lean, true);
      const brainBefore = await env.brain.read();
      const archiveBefore = await env.brain.readArchive();
      const failing = new Proxy(env.brain, {
        get(target, key) {
          if (key === "applyCollapse") return async () => { throw new Error("disk full"); };
          const value = target[key];
          return typeof value === "function" ? value.bind(target) : value;
        },
      });
      await assert.rejects(collapseLiveSession(second, { ...opts, brain: failing }, verdict.reason, {}, { automatic: true, trigger: verdict.trigger }), /disk full/);
      const brainAfter = await env.brain.read();
      for (const part of ["files", "ephemera", "chat", "atlas", "ledger"]) assert.deepEqual(brainAfter[part], brainBefore[part], `${part} as before`);
      assert.deepEqual(await env.brain.readArchive(), archiveBefore);
      const log = readCollapseLog(env.root);
      assert.equal(log.at(-1).kind, "failed");
      assert.equal(log.at(-1).lean, true);
      assert.match(log.at(-1).error, /disk full/);
      assert.match(formatCollapseHistory(log), /### collapse failed \(lean rebuild\) · [^]*error: disk full/);
    } finally {
      for (const session of sessions.reverse()) await closeLiveSession(session).catch(() => undefined);
      await env.cleanup();
    }
  });

  test("the agent's pinned items go to the archive, restorable, whatever generation pinned them; the person's item stays", async () => {
    const env = await fixture();
    const small = join(env.root, "slice.rs");
    writeFileSync(small, Array.from({ length: 40 }, (_, i) => `fn line_${i}() {}`).join("\n"));
    await env.brain.apply({ kind: "ephemeral.pin", item: { id: "eph:earlier", text: "EARLIER_ITEM ".repeat(200), kind: "toolResult", entity: { callId: "c-earlier", tool: "bash" }, createdAt: NOW(), pinned: "agent", handle: "S90" } }, NOW());
    await env.brain.apply({ kind: "ephemeral.pin", item: { id: "eph:slice", text: "old slice", kind: "readResult", entity: { callId: "c-slice", tool: "read", path: small, offset: 3, limit: 2 }, createdAt: NOW(), pinned: "agent", handle: "R90" } }, NOW());
    await env.brain.apply({ kind: "ephemeral.pin", item: { id: "eph:person", text: "PERSON_ITEM kept", kind: "toolResult", createdAt: NOW(), pinned: "user", handle: "S91" } }, NOW());
    const { faux, models, captured, factory, ref } = fauxFor();
    // A 1% warning: every rebuilt generation starts above it, so one that works still gets nowhere.
    faux.setResponses([
      overflow(factory),
      factory(() => fauxAssistantMessage([fauxToolCall("bash", { command: "printf CURRENT_ITEM" }, { id: "bash-current" })], { stopReason: "toolUse" })),
      factory((context) => {
        const result = [...context.messages].reverse().find((message) => message.role === "toolResult");
        const handle = /\bS\d+\b/.exec(textOf(result))[0];
        return fauxAssistantMessage([fauxToolCall("pin", { action: "pin", handle }, { id: "pin-current" })], { stopReason: "toolUse" });
      }),
      overflow(factory),
      sleepCall(factory),
    ]);
    const opts = options({ ...env, models, ref }, { collapseWarningPercent: 1 });
    const first = await openLiveSession(opts);
    const sessions = [first];
    try {
      await ask(first, "go");
      const second = (await carryOut(first, opts)).session;
      sessions.push(second);
      const current = (await env.brain.read()).ephemera.find((item) => item.pinned === "agent" && item.text.includes("CURRENT_ITEM"));
      assert.ok(current, "the agent pinned an item of the stalled generation");
      const lean = await carryOut(second, opts);
      sessions.push(lean.session);
      assert.equal(lean.lean, true);
      const after = await env.brain.read();
      assert.deepEqual(after.ephemera.map((item) => [item.id, item.pinned]), [["eph:person", "user"]], "every agent item is unpinned; the person's stays");
      const head = readFileSync(lean.session.markdownPath, "utf8");
      assert.match(head, /PERSON_ITEM kept/);
      assert.doesNotMatch(head, /EARLIER_ITEM|CURRENT_ITEM|fn line_3/);
      assert.equal(lean.removedPins.length, 3);
      assert.ok(lean.removedPins.every((item) => item.kind === "pinned item"));
      const told = flat(captured.at(-1));
      assert.match(told, /Keep pinned only what the next step needs\./);
      assert.doesNotMatch(told, /Do not pin whole files/, "no file pin was removed");
      assert.doesNotMatch(told, /Carto stops and waits/);
      // All three are in the archive once each, and an earlier generation's can be put back.
      const archive = (await env.brain.readArchive()).items;
      for (const id of ["eph:earlier", "eph:slice", current.id]) assert.equal(archive.filter((item) => item.id === id).length, 1, `${id} archived once`);
      assert.equal(archive.filter((item) => item.ephemeral?.kind === "toolResult" && item.ephemeral.text.includes("CURRENT_ITEM")).length, 1, "the current generation's item is not archived twice");
      assert.ok(!archive.some((item) => item.id === "eph:person"));
      const slice = archive.find((item) => item.id === "eph:slice");
      assert.deepEqual(slice.ephemeral.model[0].content[0].arguments, { path: small, offset: 3, limit: 2 });
      assert.equal(await restoreEphemeral(lean.session, archive.find((item) => item.id === "eph:earlier")), true, "the person can restore it");
      assert.match(flat((await lean.session.conversation.context(BACKGROUND_CONTEXT)).messages), /EARLIER_ITEM/);
    } finally {
      for (const session of sessions.reverse()) await closeLiveSession(session).catch(() => undefined);
      await env.cleanup();
    }
  });

  test("the agent's `pin` unpin of an earlier generation's item keeps it in this head; the next collapse archives it, restorable", async () => {
    const env = await fixture();
    await env.brain.apply({ kind: "ephemeral.pin", item: { id: "eph:mid", text: "MID_ITEM ".repeat(20), kind: "toolResult", entity: { callId: "c-mid", tool: "bash" }, createdAt: NOW(), pinned: "agent", handle: "S90" } }, NOW());
    const { faux, models, captured, factory, ref } = fauxFor();
    faux.setResponses([
      factory(() => fauxAssistantMessage([fauxToolCall("pin", { action: "unpin", handle: "S90" }, { id: "unpin-mid" })], { stopReason: "toolUse" })),
      sleepCall(factory),
    ]);
    const opts = options({ ...env, models, ref });
    const first = await openLiveSession(opts);
    const sessions = [first];
    try {
      const headBefore = readFileSync(first.markdownPath, "utf8");
      assert.match(headBefore, /MID_ITEM/);
      await ask(first, "go");
      assert.match(flat(captured.at(-1)), /S90 is unpinned/);
      const brain = await env.brain.read();
      assert.deepEqual(brain.ephemera, [], "the pin is gone");
      assert.deepEqual(brain.releasedEphemera.map((item) => item.id), ["eph:mid"], "the item waits for the collapse");
      assert.equal(readFileSync(first.markdownPath, "utf8"), headBefore, "this generation's head is unchanged");
      assert.match(flat(captured.at(-1)), /MID_ITEM/, "the model still reads it in this generation");

      const outcome = await collapseLiveSession(first, opts, "the person collapsed");
      sessions.push(outcome.session);
      assert.doesNotMatch(readFileSync(outcome.session.markdownPath, "utf8"), /MID_ITEM/, "not in the next head");
      assert.equal("releasedEphemera" in await env.brain.read(), false);
      const archived = (await env.brain.readArchive()).items.filter((item) => item.id === "eph:mid");
      assert.equal(archived.length, 1, "archived once");
      assert.equal(archived[0].ephemeral.model[0].provider, "faux-test", "stamped with the session's model");
      assert.equal(await restoreEphemeral(outcome.session, archived[0]), true, "the person can restore it");
      assert.match(flat((await outcome.session.conversation.context(BACKGROUND_CONTEXT)).messages), /MID_ITEM/);
    } finally {
      for (const session of sessions.reverse()) await closeLiveSession(session).catch(() => undefined);
      await env.cleanup();
    }
  });

  test("the person's actions on pinned and unpinned items: delete-now deletes, archive-now archives once and restorably, a re-pin keeps, an apply-now rebuild keeps a released item in place", async () => {
    const env = await fixture();
    const item = (id, text, kind, handle) => ({ id, text, kind, entity: { callId: `c-${id}`, tool: "bash" }, createdAt: NOW(), pinned: "agent", handle });
    const doomed = item("eph:del", "DELETE_NOW_ITEM", "toolResult", "S90");
    const archived = item("eph:arc", "ARCHIVE_NOW_ITEM", "toolResult", "S91");
    const repinned = item("eph:repin", "REPIN_ITEM", "toolResult", "S92");
    const stays = item("eph:stay", "STAY_ITEM", "toolResult", "S93");
    for (const pin of [doomed, archived, repinned, stays]) await env.brain.apply({ kind: "ephemeral.pin", item: pin }, NOW());
    await env.brain.apply({ kind: "ledger.upsert", entry: { id: "l-goal", kind: "goal", text: "GOAL_TEXT", status: "open", answer: null, createdAt: NOW(), updatedAt: NOW() } }, NOW());
    const { faux, models, factory, ref } = fauxFor();
    faux.setResponses([
      factory(() => fauxAssistantMessage([fauxToolCall("bash", { command: "printf LIVE_ITEM" }, { id: "bash-live" })], { stopReason: "toolUse" })),
      sleepCall(factory),
    ]);
    const opts = options({ ...env, models, ref });
    const first = await openLiveSession(opts);
    const sessions = [first];
    try {
      await ask(first, "go");
      for (const pin of [archived, repinned, stays]) await env.brain.apply({ kind: "ephemeral.unpin", id: pin.id, author: "agent" }, NOW());
      const frozenOf = (pin) => first.state.headEphemera.get(pin.handle);

      // An apply-now rebuild changes only the entry acted on: the released items stay in place.
      const headBefore = readFileSync(first.markdownPath, "utf8");
      assert.equal(await applyRecordActionNow(first, env.brain, env.root, "ledger", "l-goal", "archive"), true);
      const rebuilt = readFileSync(first.markdownPath, "utf8");
      assert.doesNotMatch(rebuilt, /GOAL_TEXT/);
      for (const text of ["DELETE_NOW_ITEM", "ARCHIVE_NOW_ITEM", "REPIN_ITEM", "STAY_ITEM"]) assert.match(rebuilt, new RegExp(`S9\\d \\[toolResult\\] ${text}`), `${text} is still in the head`);
      assert.equal(rebuilt.slice(rebuilt.indexOf("S90 ")), headBefore.slice(headBefore.indexOf("S90 ")), "the pinned part is byte for byte the same");

      // Delete-now of a pinned earlier item: deleted, not archived.
      assert.equal(await applyEphemeralActionNow(first, doomed.id, "head", "delete", true, frozenOf(doomed)), "deleted");
      assert.doesNotMatch(readFileSync(first.markdownPath, "utf8"), /DELETE_NOW_ITEM/);
      // Archive-now of a released earlier item: archived from its pin, now, and not again at the collapse.
      assert.equal(await applyEphemeralActionNow(first, archived.id, "head", "archive", true, frozenOf(archived)), "archived");
      assert.doesNotMatch(readFileSync(first.markdownPath, "utf8"), /ARCHIVE_NOW_ITEM/);
      const archivedNow = (await env.brain.readArchive()).items.filter((candidate) => candidate.id === archived.id);
      assert.equal(archivedNow.length, 1, "archived now, once");
      assert.equal(archivedNow[0].ephemeral.model[0].provider, "faux-test", "from its pin, stamped with the session's model");
      assert.equal(await restoreEphemeral(first, archivedNow[0]), true, "the person can restore what they archived now");
      assert.match(flat((await first.conversation.context(BACKGROUND_CONTEXT)).messages), /ARCHIVE_NOW_ITEM/);
      // The person re-pins a released item before the collapse: carried, not archived.
      assert.equal(await togglePersonEphemeralPin(env.brain, repinned.id, async () => frozenOf(repinned), NOW()), "pinned");
      // A live item: the person pins it, unpins it, then archives it now.
      const live = (await readGenerationEphemera(generationPaths(env.root, first.generation).store, first.generation)).find((candidate) => candidate.ephemeral?.kind === "toolResult" && candidate.ephemeral.text.includes("LIVE_ITEM"));
      assert.ok(live, "the bash result is in the live store");
      const liveItem = { id: live.id, text: live.ephemeral.text, kind: "toolResult", createdAt: NOW(), pinned: "agent" };
      assert.equal(await togglePersonEphemeralPin(env.brain, live.id, async () => liveItem, NOW()), "pinned");
      assert.equal(await togglePersonEphemeralPin(env.brain, live.id, async () => liveItem, NOW()), "unpinned");
      assert.ok((await env.brain.read()).releasedEphemera.some((candidate) => candidate.id === live.id), "the person's unpin releases it");
      assert.equal(await applyEphemeralActionNow(first, live.id, "live", "archive", true), "archived");
      const waiting = (await env.brain.read()).releasedEphemera.map((candidate) => candidate.id);
      assert.deepEqual(waiting, [stays.id], "only the untouched released item still waits");

      const outcome = await collapseLiveSession(first, opts, "the person collapsed");
      sessions.push(outcome.session);
      const archive = (await env.brain.readArchive()).items;
      assert.ok(!archive.some((candidate) => candidate.id === doomed.id), "deleted now: not archived");
      for (const id of [stays.id]) assert.equal(archive.filter((candidate) => candidate.id === id).length, 1, `${id} archived once`);
      // Archived now, between collapses: its grace ends at this collapse (§3.3), and the collapse does not archive it a second time.
      for (const id of [archived.id, live.id]) assert.equal(archive.filter((candidate) => candidate.id === id).length, 0, `${id} is not swept again`);
      assert.ok(!archive.some((candidate) => candidate.id === repinned.id), "re-pinned: not archived");
      const head = readFileSync(outcome.session.markdownPath, "utf8");
      assert.match(head, /REPIN_ITEM/);
      assert.doesNotMatch(head, /STAY_ITEM|DELETE_NOW_ITEM/);
    } finally {
      for (const session of sessions.reverse()) await closeLiveSession(session).catch(() => undefined);
      await env.cleanup();
    }
  });

  test("a person's message during the review drops the stalled request: no lean rebuild, no stop", async () => {
    const env = await pinned();
    const { faux, models, factory, ref } = fauxFor();
    faux.setResponses([overflow(factory), overflow(factory)]);
    const opts = options({ ...env, models, ref });
    const first = await openLiveSession(opts);
    const sessions = [first];
    try {
      await ask(first, "go");
      const second = (await carryOut(first, opts)).session;
      sessions.push(second);
      const pending = second.reviewCollapseRequest();
      // What submitInput does when the person speaks.
      second.state.rebuiltAutomatically = false;
      second.state.rebuiltLean = false;
      assert.deepEqual(await pending, { kind: "none" });
      assert.equal(second.state.collapseLean, undefined);
      assert.deepEqual(readCollapseLog(env.root).map((entry) => entry.kind), [undefined], "no stop was logged");
      assert.equal((await env.brain.read()).files.length, 2, "no pin was removed");
    } finally {
      for (const session of sessions.reverse()) await closeLiveSession(session).catch(() => undefined);
      await env.cleanup();
    }
  });

  test("a person's message ends the stall chain, so a later stall drops the agent's pins again", async () => {
    const env = await pinned();
    const { faux, models, factory, ref } = fauxFor();
    faux.setResponses([overflow(factory), overflow(factory), sleepCall(factory), overflow(factory), overflow(factory), sleepCall(factory)]);
    const opts = options({ ...env, models, ref });
    const first = await openLiveSession(opts);
    const sessions = [first];
    try {
      await ask(first, "first");
      const second = (await carryOut(first, opts)).session;
      sessions.push(second);
      const third = (await carryOut(second, opts)).session;
      sessions.push(third);
      assert.equal(third.state.rebuiltLean, true);
      // The agent pins the file again, and the person speaks.
      await env.brain.apply({ kind: "file.pin", path: env.big, pinned: "agent" }, NOW());
      await ask(third, "I changed something, go on");
      assert.equal(third.state.rebuiltLean, false);
      assert.equal(third.state.rebuiltAutomatically, false);
      // Its overflow is an ordinary collapse; the stall after it may drop the pins again.
      const fourth = await carryOut(third, opts);
      sessions.push(fourth.session);
      assert.notEqual(fourth.verdict.lean, true);
      const fifth = await carryOut(fourth.session, opts);
      sessions.push(fifth.session);
      assert.equal(fifth.verdict.lean, true, "a fresh chain gets its one lean rebuild");
      assert.deepEqual((await env.brain.read()).files.map((file) => file.pinned), ["user"]);
    } finally {
      for (const session of sessions.reverse()) await closeLiveSession(session).catch(() => undefined);
      await env.cleanup();
    }
  });
});

describe("the head limit of the agent's collapse", { concurrency: 4 }, () => {
  // A 20,000-token window: at the default warning (75%) the limit is 65%,
  // 13,000 tokens. BIG is ~20,000 tokens on its own; the rest of the head and
  // the system are well under it.
  const WINDOW = 20_000;
  const BIG = "fn big() {}\n".repeat(6_000);
  const agentCollapse = (factory, id, keep) =>
    factory(() => fauxAssistantMessage([fauxToolCall("collapse", { message: "Tidy, then go on.", next: "Go on from the Ledger.", keep, archive: [] }, { id })], { stopReason: "toolUse" }));
  const resultOf = (messages, id) => {
    const message = messages.find((candidate) => candidate.role === "toolResult" && candidate.toolCallId === id);
    assert.ok(message, `the result of ${id} reached the model`);
    return { text: textOf(message), isError: message.isError === true };
  };
  const pinnedFixture = async (author) => {
    const env = await fixture();
    writeFileSync(join(env.root, "big.rs"), BIG);
    writeFileSync(join(env.root, "small.rs"), "fn small() {}\n");
    return { ...env, big: join(env.root, "big.rs"), small: join(env.root, "small.rs"), author };
  };

  test("a collapse whose head would start above the limit is refused, writes nothing, and names the big pinned file first; without the pin it goes through", async () => {
    const env = await pinnedFixture("agent");
    const { faux, models, captured, factory, ref } = fauxFor({ contextWindow: WINDOW });
    faux.setResponses([
      agentCollapse(factory, "collapse-over", [env.big, env.small]),
      sleepCall(factory),
      agentCollapse(factory, "collapse-under", [env.small]),
      sleepCall(factory),
    ]);
    const opts = options({ ...env, models, ref });
    const session = await openLiveSession(opts);
    let next;
    try {
      // Pinned after the head froze: the live context is small, the next head is not.
      await env.brain.apply({ kind: "file.pin", path: env.big, pinned: "agent" }, NOW());
      await env.brain.apply({ kind: "file.pin", path: env.small, pinned: "agent" }, NOW());
      const head = readFileSync(session.markdownPath, "utf8");
      const before = await env.brain.read();
      await ask(session, "tidy up, then collapse");
      const refusal = resultOf(captured[1], "collapse-over");
      assert.equal(refusal.isError, true);
      assert.match(refusal.text, /(?:^|\n)The context did not collapse, and nothing was written\. After this collapse, the new head would start the next context at ~(\d+)% of the window \(~[\d,]+ of 20,000 tokens\)\. The limit is 65%: 10 points under the 75% collapse warning, so you have room to work after the collapse\.\n/);
      assert.ok(Number(/at ~(\d+)%/.exec(refusal.text)[1]) > 100, "the forecast counts the whole pinned file");
      // The largest item comes first: the big file, by its handle and path, with its size.
      assert.match(refusal.text, /\nWhat takes the space, largest first:\n- (F\d+ )?\S*big\.rs · pinned file · ~(\d{2},\d{3}) tokens\n/);
      assert.match(refusal.text, /\nParts: pinned files ~[\d,]+ · .*system, tools and state ~[\d,]+\.\n/);
      assert.match(refusal.text, /Leave out of `keep` each file you do not need whole\./);
      assert.match(refusal.text, /cannot archive it or unpin it\./);
      // Nothing changed: no collapse asked, same generation and head bytes, and the Brain as it was but for the person's words.
      assert.equal((await session.reviewCollapseRequest()).kind, "none");
      assert.equal(readFileSync(session.markdownPath, "utf8"), head);
      const after = await env.brain.read();
      for (const part of ["atlas", "ledger", "files", "ephemera"]) assert.deepEqual(after[part], before[part], `${part} unchanged`);
      assert.deepEqual(after.chat.filter((record) => record.author !== "user"), before.chat.filter((record) => record.author !== "user"), "no Chat message from the refused call");
      assert.equal(after.chat.length, before.chat.length + 1, "only the person's message was recorded");

      // The same collapse without the big file goes through.
      await ask(session, "now without the big file");
      const outcome = await carryOut(session, opts);
      next = outcome.session;
      assert.notEqual(next.generation, session.generation);
      assert.deepEqual((await env.brain.read()).files.map((file) => file.path), [env.small]);
      assert.doesNotMatch(readFileSync(next.markdownPath, "utf8"), /fn big\(\)/);
    } finally {
      await closeLiveSession(next ?? session).catch(() => undefined);
      await env.cleanup();
    }
  });

  test("the person's collapse is never refused, however large the head", async () => {
    const env = await pinnedFixture("agent");
    const { models, ref } = fauxFor({ contextWindow: WINDOW });
    const opts = options({ ...env, models, ref });
    const session = await openLiveSession(opts);
    let next;
    try {
      await env.brain.apply({ kind: "file.pin", path: env.big, pinned: "agent" }, NOW());
      next = (await collapseLiveSession(session, opts, "the person collapsed")).session;
      assert.notEqual(next.generation, session.generation);
      const head = readFileSync(next.markdownPath, "utf8");
      assert.match(head, /fn big\(\)/, "the big file is in the new head");
      assert.ok(head.length / 3.5 > WINDOW * 0.65, "the new head is above the agent's limit");
    } finally {
      await closeLiveSession(next ?? session).catch(() => undefined);
      await env.cleanup();
    }
  });

  test("when what the agent cannot remove is itself above the limit, its collapse goes through instead of looping", async () => {
    const env = await pinnedFixture("user");
    const { faux, models, factory, ref } = fauxFor({ contextWindow: WINDOW });
    faux.setResponses([agentCollapse(factory, "collapse-stuck", []), sleepCall(factory)]);
    const opts = options({ ...env, models, ref });
    const session = await openLiveSession(opts);
    let next;
    try {
      // The person's pin: the agent cannot unpin it, so no refusal could be answered.
      await env.brain.apply({ kind: "file.pin", path: env.big, pinned: "user" }, NOW());
      await ask(session, "collapse");
      // Not refused: the collapse was asked for, and it is carried out.
      next = (await carryOut(session, opts)).session;
      assert.match(readFileSync(next.markdownPath, "utf8"), /fn big\(\)/);
    } finally {
      await closeLiveSession(next ?? session).catch(() => undefined);
      await env.cleanup();
    }
  });
});
describe("the head limit sits 10 points under the collapse warning", { concurrency: 4 }, () => {
  // The tool alone, on a real Brain, with nothing beside the head: the
  // forecast is the head itself. A 100,000-token window, so a percent is
  // 1,000 tokens; a pinned file of N percent is N,000 tokens (3.5 chars each).
  const WINDOW = 100_000;
  const fileOf = (percent) => "fn a() {}\n".repeat(Math.round((percent * 1_000 * 3.5) / 10));
  const attempt = async ({ percent, warning, pinnedBy = "agent" }) => {
    const env = await fixture();
    try {
      const path = join(env.root, "big.rs");
      writeFileSync(path, fileOf(percent));
      await env.brain.apply({ kind: "file.pin", path, pinned: pinnedBy }, NOW());
      const session = {
        person: "OracleToes", pending: [], tree: { anchor: env.root, depth: 2 }, collapseRequested: null,
        generation: "gen-limit", readOnly: false, contextWindow: WINDOW, collapseBesideHeadTokens: 0,
        ...(warning === undefined ? {} : { collapseWarningPercent: warning }),
      };
      const collapse = createTools({ root: env.root, brain: env.brain, session }).find((tool) => tool.name === "collapse");
      const result = await collapse.execute({ message: "Tidy.", next: "Go on.", keep: pinnedBy === "agent" ? [path] : [], archive: [] }, { callId: "c-limit", now: NOW }, {});
      return { refused: result.isError === true, text: result.output.map((part) => part.text).join(""), asked: session.collapseRequested };
    } finally {
      await env.cleanup();
    }
  };

  test("with a 70% warning, a head at ~65% is refused and one at ~55% goes through", async () => {
    const over = await attempt({ percent: 65, warning: 70 });
    assert.equal(over.refused, true);
    assert.equal(over.asked, null);
    assert.match(over.text, /new head would start the next context at ~6[56]% of the window .* The limit is 60%: 10 points under the 70% collapse warning, so you have room to work after the collapse\.\n/);
    assert.match(over.text, /\n- (F\d+ )?\S*big\.rs · pinned file · ~65,\d{3} tokens\n/);
    const under = await attempt({ percent: 55, warning: 70 });
    assert.equal(under.refused, false, under.text);
    assert.equal(under.asked, "the agent collapsed");
  });

  test("the configured warning moves the limit: the same ~65% head goes through under a 90% warning, and the default 75% warning refuses ~70%", async () => {
    const high = await attempt({ percent: 65, warning: 90 });
    assert.equal(high.refused, false, high.text);
    const byDefault = await attempt({ percent: 70 });
    assert.equal(byDefault.refused, true);
    assert.match(byDefault.text, /The limit is 65%: 10 points under the 75% collapse warning/);
    const low = await attempt({ percent: 25, warning: 25 });
    assert.equal(low.refused, true);
    assert.match(low.text, /The limit is 20%: the lowest limit Carto uses\. The collapse warning is 25%\./);
  });

  test("a head over the limit that the agent cannot shrink goes through instead of deadlocking", async () => {
    const stuck = await attempt({ percent: 65, warning: 70, pinnedBy: "user" });
    assert.equal(stuck.refused, false, stuck.text);
    assert.equal(stuck.asked, "the agent collapsed");
  });
});

describe("the estimate counts the tool declarations", () => {
  test("the first block's estimate matches the request the model receives, tools included, and a later footer forecasts the same head", async () => {
    const { estimateMessageTokens, estimateTextTokens } = await import("@earendil-works/pi-ai/utils/estimate");
    const { toToolDeclaration } = await import("@earendil-works/pi-ai/utils/transcript");
    const env = await fixture();
    // A small window, so each percent is 200 tokens and missing tools (~3k) would be ~15 points.
    const { faux, models, factory, ref } = fauxFor({ contextWindow: 20_000 });
    const contexts = [];
    const keep = (build) => factory((context) => { contexts.push(structuredClone({ messages: context.messages, tools: context.tools, systemPrompt: context.systemPrompt })); return build(context); });
    faux.setResponses([
      keep(() => fauxAssistantMessage([fauxToolCall("bash", { command: "echo hi" }, { id: "b-est" })], { stopReason: "toolUse" })),
      keep(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "s-est" })], { stopReason: "toolUse" })),
    ]);
    const session = await openLiveSession(options({ ...env, models, ref }, { collapseWarningPercent: 1 }));
    try {
      await ask(session, "go");
      const [first, second] = contexts;
      // What the model received, estimated the way pi-ai estimates it: every
      // message, plus the tools wherever the provider sends them.
      const toolsInSystem = first.messages.some((message) => message.role === "system" && (message.toolsAdded?.length ?? 0) > 0);
      const offered = toolsInSystem ? first.messages.filter((message) => message.role === "system").flatMap((message) => message.toolsAdded ?? []) : (first.tools ?? []).map(toToolDeclaration);
      const toolTokens = estimateTextTokens(JSON.stringify(offered));
      const block = blockOf(first.messages);
      assert.ok(block, "the first request carries a block");
      const blockText = textOf(block);
      const received = first.messages.reduce((sum, message) => sum + estimateMessageTokens(message), 0)
        + (toolsInSystem ? 0 : toolTokens) + (first.systemPrompt === undefined ? 0 : estimateTextTokens(first.systemPrompt));
      // The block counts everything before it: the request less the block itself.
      const expected = received - estimateTextTokens(blockText);
      const estimated = Number(/^context: ~([\d,]+) \/ 20,000 tokens/m.exec(blockText)[1].replace(/,/g, ""));
      assert.ok(toolTokens > 2_000, `the product tools are a real cost (~${toolTokens} tokens)`);
      assert.ok(Math.abs(estimated - expected) <= expected * 0.03, `start estimate ~${estimated} vs the request's ~${expected} tokens (tools ~${toolTokens})`);
      // A footer later in the generation forecasts the same head (± 2 points), so the tools are counted there too.
      const after = (text) => Number(/^after collapse: ~(\d+)%/m.exec(text)[1]);
      const footer = second.messages.filter((message) => message.role === "toolResult").map(textOf).find((text) => text.includes("<carto-state-delta>"));
      assert.ok(footer, "the bash result carries a footer");
      assert.ok(Math.abs(after(footer) - after(blockText)) <= 2, `block forecast ~${after(blockText)}% vs footer forecast ~${after(footer)}%`);
    } finally {
      await closeLiveSession(session).catch(() => undefined);
      await env.cleanup();
    }
  });
});

describe("automatic collapse in the headless driver", { concurrency: 4 }, () => {
  const captureStream = (onWrite = () => {}) => {
    let text = "";
    const stream = new Writable({ write(chunk, _encoding, callback) { text += chunk.toString(); onWrite(text); callback(); } });
    return { stream, text: () => text };
  };
  const lines = (list) => { const stream = new PassThrough(); stream.end(`${list.join("\n")}\n`); return stream; };
  const chat = (factory, text) => factory(() => fauxAssistantMessage([fauxToolCall("chat", { text }, { id: `chat-${text}` })], { stopReason: "toolUse" }));

  test("the agent's collapse is carried out and it goes on by itself", async () => {
    const env = await fixture();
    const { faux, models, captured, factory, ref } = fauxFor();
    faux.setResponses([collapseCall(factory), chat(factory, "resumed after the collapse"), sleepCall(factory)]);
    const out = captureStream();
    try {
      const code = await runHeadless({ ...options({ ...env, models, ref }), input: lines(["begin", "/quit"]), output: out.stream });
      assert.equal(code, 0);
      assert.match(out.text(), /context collapsed and rebuilt from the Brain/);
      assert.match(out.text(), /the agent collapsed — the agent goes on/);
      assert.match(out.text(), /carto: resumed after the collapse/);
      assert.equal(captured.length, 3);
    } finally {
      await env.cleanup();
    }
  });

  test("an overflow is recovered once, says so, and carries the message instead of reporting a dead run", async () => {
    const env = await fixture();
    const { faux, models, captured, factory, ref } = fauxFor();
    faux.setResponses([overflow(factory), chat(factory, "recovered"), sleepCall(factory)]);
    const out = captureStream();
    const err = captureStream();
    try {
      await runHeadless({ ...options({ ...env, models, ref }), input: lines(["a heavy question", "/quit"]), output: out.stream, error: err.stream });
      assert.match(out.text(), /the context overflowed: .*exceeds the available context size.*1 unanswered message\(s\) carried over — the agent goes on/);
      assert.match(out.text(), /system: Automatic context collapse \(the context overflowed:/);
      assert.match(out.text(), /carto: recovered/);
      assert.doesNotMatch(err.text(), /nothing was left to do/);
      assert.match(flat(captured[1]), /a heavy question/);
    } finally {
      await env.cleanup();
    }
  });

  test("a rebuild that gets nowhere is reported and not repeated", async () => {
    const env = await fixture();
    const { faux, models, captured, factory, ref } = fauxFor();
    faux.setResponses([overflow(factory), overflow(factory), sleepCall(factory)]);
    const out = captureStream();
    const err = captureStream();
    try {
      const code = await runHeadless({ ...options({ ...env, models, ref }), input: lines(["too big", "/quit"]), output: out.stream, error: err.stream });
      assert.equal(code, 0);
      assert.match(err.text(), /Collapse stopped: the context was rebuilt from the Brain, then ended again/);
      assert.equal(captured.length, 2);
      assert.equal(out.text().match(/context collapsed and rebuilt/g).length, 1);
    } finally {
      await env.cleanup();
    }
  });

  test("a stall drops the agent's pins and goes on, and a second stall stops, as in the terminal UI", async () => {
    const env = await fixture();
    const big = join(env.root, "big.rs");
    writeFileSync(big, "fn big_one() {}\n".repeat(2_000));
    await env.brain.apply({ kind: "file.pin", path: big, pinned: "agent" }, NOW());
    const { faux, models, captured, factory, ref } = fauxFor();
    faux.setResponses([overflow(factory), overflow(factory), overflow(factory), sleepCall(factory)]);
    const out = captureStream();
    const err = captureStream();
    try {
      const code = await runHeadless({ ...options({ ...env, models, ref }), input: lines(["too big", "/quit"]), output: out.stream, error: err.stream });
      assert.equal(code, 0);
      assert.match(out.text(), /\(the last rebuild got nowhere, so Carto rebuilt without the agent's pins: removed (F\d+ )?\S*big\.rs \(~[\d,]+ tokens\)\)/);
      assert.match(out.text(), /system: Automatic context collapse \([^]*So Carto rebuilt the context from the Brain without your pins/);
      assert.match(err.text(), /Collapse stopped: the context was rebuilt from the Brain without the agent's pins/);
      assert.equal(out.text().match(/context collapsed and rebuilt/g).length, 2);
      assert.equal(captured.length, 3);
      assert.deepEqual((await env.brain.read()).files, []);
      const { readCollapseLog } = await import("../dist/runtime/collapse-log.js");
      assert.deepEqual(readCollapseLog(env.root).map((entry) => entry.kind), [undefined, "lean", "stop"]);
    } finally {
      await env.cleanup();
    }
  });

  test("a timed wake that asks to collapse is carried out with no line from the person", async () => {
    const env = await fixture();
    let clock = 1_700_000_000_000;
    let armed;
    const alarm = new Promise((resolve) => { armed = resolve; });
    const setTimer = (callback, delayMs) => {
      const timer = { due: clock + delayMs, callback, cancelled: false };
      if (delayMs === 10_000) armed(timer);
      return () => { timer.cancelled = true; };
    };
    const { faux, models, captured, factory, ref } = fauxFor();
    let notifyContinued;
    const continued = new Promise((resolve) => { notifyContinued = resolve; });
    const finalSleep = sleepCall(factory);
    faux.setResponses([
      factory(() => fauxAssistantMessage([fauxToolCall("sleep", { seconds: 10 }, { id: "rest" })], { stopReason: "toolUse" })),
      collapseCall(factory),
      chat(factory, "woke, collapsed, and went on"),
      (context) => { notifyContinued(); return finalSleep(context); },
    ]);
    const input = new PassThrough();
    let heard;
    const answer = new Promise((resolve) => { heard = resolve; });
    const out = captureStream((text) => { if (text.includes("carto: woke, collapsed, and went on")) heard(); });
    const done = runHeadless({ ...options({ ...env, models, ref }, { now: () => clock, setTimer }), input, output: out.stream });
    const prematureExit = done.then(() => { throw new Error("headless exited before the timed wake finished"); });
    try {
      input.write("rest a while\n");
      const timer = await Promise.race([alarm, prematureExit]);
      assert.equal(timer.cancelled, false);
      clock = timer.due;
      timer.callback();
      await Promise.race([answer, prematureExit]);
      await Promise.race([continued, prematureExit]);
      assert.match(out.text(), /carto: woke, collapsed, and went on/);
      assert.match(out.text(), /context collapsed and rebuilt from the Brain/);
      assert.equal(captured.length, 4);
    } finally {
      input.end("/quit\n");
      await done;
      await env.cleanup();
    }
  });
});
