import { browser, keepWith } from "./tree-help.mjs";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import test from "node:test";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { InboxDoc, LiveDoc } from "@earendil-works/pi-durable";
import { compile } from "@earendil-works/pi-schema";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

import { openBrain } from "../dist/runtime/brain-store.js";
import { handleOf } from "../dist/domain/handles.js";
import { personChatBindings, userText } from "../dist/domain/chat-identity.js";
import {
  applyOmitNow,
  applyRecordActionNow,
  readLiveWorkEdit,
  editLiveWork,
  readLiveChatEdit,
  editLiveChat,
  chatRecordForLiveWork,
  collapseLiveSession,
  closeLiveSession,
  closeWithJobs,
  interruptRun,
  stopRun,
  releaseQueuedInputs,
  openLiveSession,
  resumeSession,
  restoreEphemeral,
  sessionTranscript,
  submitInput,
  submitSkillInput,
  togglePause,
  waitForRunEnd,
  sendAndGoOn,
} from "../dist/runtime/live-session.js";
import { configuredModels } from "../dist/runtime/llama-swap-model.js";
import { ephemeralItemId, generationPaths, readGenerationEphemera } from "../dist/runtime/collapse.js";
import { createTools, refusingRepeatedParameters } from "../dist/runtime/tools.js";
import { promptHandles, promptItemsOf } from "../dist/ui/prompt-handles.js";
import { bashTool } from "../dist/runtime/carto-extension.js";
import { createStreamFreeze } from "../dist/runtime/stream-freeze.js";
import { createJobTable, sendJob, startJob, stopAllJobs, summarizeJobs } from "../dist/runtime/jobs.js";
import { STATE_BLOCK_MARKER } from "../dist/domain/state-block.js";
import { RestCallDoc, RestDoc, SleepTask, WOKE_LINE_LIMIT, withWokeLine, wokeLine } from "../dist/runtime/sleep-task.js";

const fixture = async () => {
  const root = mkdtempSync(join(tmpdir(), "carto-live-"));
  mkdirSync(join(root, ".brain"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "verify-me.ts"), "export const answer = 42;\n");
  // These cases reopen the durable session, not the Brain. Persistence of the
  // Brain itself is exercised separately; keep the real live store on disk.
  const brain = await openBrain(":memory:");
  return { root, brain, cleanup: async () => { await brain.close(); rmSync(root, { recursive: true, force: true }); } };
};
const fauxSetup = () => {
  const faux = fauxProvider({ provider: "faux-test", models: [{ id: "faux-model", contextWindow: 100_000 }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const captured = [];
  const factory = (build) => (context) => {
    captured.push(structuredClone(context.messages));
    return build(context);
  };
  return { faux, models, captured, factory, ref: { provider: "faux-test", modelId: "faux-model" } };
};



const blockOf = (messages) => {
  for (const message of messages) {
    if (message.role !== "user") continue;
    const text = typeof message.content === "string" ? message.content : message.content.filter((part) => part.type === "text").map((part) => part.text).find((part) => part.includes("<carto-state>\n"));
    if (typeof text === "string" && text.includes("<carto-state>\n")) return { ...message, content: text.slice(text.indexOf("<carto-state>")) };
  }
  return undefined;
};
const flatten = (messages) => JSON.stringify(messages);
const joinText = (content) => typeof content === "string" ? content : content.map((part) => part.text ?? "").join("");
/** Every kept state text (a full block or a compact delta) in a payload, standing alone or leading a message. */
const stateTextsOf = (messages) => messages.filter((message) => message.role === "user").flatMap((message) =>
  (typeof message.content === "string" ? [message.content] : message.content.map((part) => part.text ?? ""))
    .flatMap((text) => { const at = text.search(/<carto-state(-delta)?>/); return at >= 0 && text.slice(0, at).replace(/^<carto-frozen-context>[\s\S]*<\/carto-frozen-context>\s*/, "").trim() === "" ? [text.slice(at)] : []; }));

const waitUntil = async (predicate, label) => {
  for (const end = Date.now() + 5_000; Date.now() < end;) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(`timed out waiting for ${label}`);
};
/** A command that runs until the test lets it go or its project is removed: `begun` says that it started. */
const heldCommand = (root) => ({
  command: "touch .begun; until [ -e .go ] || [ ! -e .begun ]; do sleep 0.02; done; echo done",
  begun: () => waitUntil(() => existsSync(join(root, ".begun")), "the command"),
  letGo: () => writeFileSync(join(root, ".go"), ""),
});

// Independent cases own separate projects and harnesses.
test.describe("live session (continued)", { concurrency: 3 }, () => {
test("a one-off skill call places the page as its own entry, ahead of the person's message", async () => {
  const { root, brain, cleanup } = await fixture();
  const { faux, models, captured, factory, ref } = fauxSetup();
  faux.setResponses([factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "call-skill-sleep" })], { stopReason: "toolUse" }))]);
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes", now: () => 1_700_000_000_000 });
  try {
    const skill = { name: "demo", description: "A demo.", path: "/nowhere/demo/SKILL.md", body: "Run `demo --now`.", group: "" };
    const submission = await submitSkillInput(session, skill, "use it on this");
    assert.equal((await submission.wait(BACKGROUND_CONTEXT)).status, "done");
    const said = captured.at(-1).filter((message) => message.role === "user").map((message) => flatten(message.content));
    const page = said.findIndex((text) => text.includes("Skill page: demo") && text.includes("Run `demo --now`."));
    const word = said.findIndex((text) => text.includes("use it on this"));
    assert.ok(page >= 0 && word > page, "the page is its own user entry and the message follows it");
    assert.ok(!said[word].includes("demo --now"), "the message does not contain the page");
    // Only the person's own words are a Chat record; the page is ephemeral.
    assert.deepEqual((await brain.read()).chat.filter((record) => record.author === "user").map((record) => record.text), ["use it on this"]);
    assert.equal(session.state.skills?.includes("demo") ?? false, false, "calling a skill once does not turn it on");
    assert.ok((await sessionTranscript(session)).some((entry) => entry.kind === "carto.skill"));
  } finally {
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

test("bash runs with TMPDIR pointed at the scratch folder and falls back when it is not usable", async () => {
  // The break this catches: the scratch redirect missing, leaking into the
  // Carto process's own environment, or a failed check throwing or following
  // a symlink. Cases: redirect while scratch is on; a folder the agent
  // removed is recreated with its .gitignore; a symlinked folder falls back
  // to the host's own environment; scratch off falls back the same way.
  const root = mkdtempSync(join(tmpdir(), "carto-bash-tmp-"));
  // The host's own value the fallback must preserve. The test never mutates
  // process.env: its commands write no temp files, and a mutated TMPDIR has
  // been seen landing in a neighboring test's fixture mid-run.
  const hostTmp = process.env.TMPDIR ?? "";
  const scratchDir = join(root, ".scratch", "carto");
  mkdirSync(scratchDir, { recursive: true });
  const runBash = async (scratch) => {
    const api = { env: new NodeExecutionEnv({ cwd: root }), diagnostic: () => {} };
    const result = await bashTool(10, createJobTable({ root }), scratch).execute(
      { command: 'echo "$TMPDIR|$TMP|$TEMP"; test -d "$TMPDIR" && echo dir-ok' },
      api,
      BACKGROUND_CONTEXT,
    );
    return result.output[0].text;
  };
  try {
    // Scratch on: all three variables point at the folder, which exists.
    const redirected = await runBash({ on: true, scratchDir });
    assert.ok(redirected.includes(`${scratchDir}|${scratchDir}|${scratchDir}`), redirected);
    assert.ok(redirected.includes("dir-ok"), redirected);
    assert.equal(process.env.TMPDIR ?? "", hostTmp, "the Carto process's own environment is unchanged");

    // The agent removed the folder: the command recreates it with its
    // .gitignore, and the redirect still applies.
    rmSync(scratchDir, { recursive: true, force: true });
    const recreated = await runBash({ on: true, scratchDir });
    assert.ok(recreated.includes(`${scratchDir}|${scratchDir}|${scratchDir}`), recreated);
    assert.equal(readFileSync(join(scratchDir, ".gitignore"), "utf8"), "*\n");

    // A symlink where the folder must be: the check fails, the command still
    // runs with the host's own environment (inheritEnv), and nothing is
    // written at the link's target. The recreated folder from the case above
    // must go first, or the link collides with it.
    rmSync(scratchDir, { recursive: true, force: true });
    const target = join(root, "target");
    mkdirSync(target);
    symlinkSync(target, scratchDir);
    const symlinked = await runBash({ on: true, scratchDir });
    assert.ok(symlinked.split("\n")[0].startsWith(`${hostTmp}|`), symlinked);
    assert.ok(!symlinked.includes(scratchDir), symlinked);
    assert.equal(existsSync(join(target, ".gitignore")), false, "the symlink's target gets no .gitignore");

    // Scratch off: the same fallback, with nothing thrown.
    rmSync(scratchDir, { recursive: true, force: true });
    const off = await runBash({ on: false, reason: "test" });
    assert.ok(off.split("\n")[0].startsWith(`${hostTmp}|`), off);
    assert.ok(!off.includes(scratchDir), off);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a bash call still running at the limit returns its output and becomes a job; the process is not killed", async () => {
  const { root, brain, cleanup } = await fixture();
  const { faux, models, captured, factory, ref } = fauxSetup();
  faux.setResponses([
    factory(() => fauxAssistantMessage([fauxToolCall("bash", { command: "printf partial-output; sleep 30 & child=$!; printf ' childpid=%s' \"$child\"; wait \"$child\"", wait: 300 }, { id: "timed-bash" })], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "timed-bash-end" })], { stopReason: "toolUse" })),
  ]);
  // Both waits come from the session's options: a `wait` of 300 is capped at the longest wait, 0.4 s
  // (long enough for the shell to print the child's pid when the suite loads the machine).
  const session = await openLiveSession({ root, brain, models, model: ref, bashTimeoutSeconds: 0.2, bashMaxWaitSeconds: 0.4 });
  try {
    assert.equal((await (await submitInput(session, "run a hanging command")).wait(BACKGROUND_CONTEXT)).status, "done");
    assert.equal(captured.length, 2, "the next model request happens after the wait");
    const result = captured[1].find((message) => message.role === "toolResult" && message.toolCallId === "timed-bash");
    assert.notEqual(result?.isError, true, "still running is not an error");
    const resultText = JSON.stringify(result);
    assert.match(resultText, /partial-output/);
    assert.match(resultText, /still running as J1/);
    assert.equal(summarizeJobs(session.jobs)[0]?.status, "running", "the command is job J1");
    if (process.platform === "linux") {
      const pid = resultText.match(/childpid=(\d+)/)?.[1];
      assert.ok(pid, "the shell started a child before the wait ended");
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      assert.doesNotMatch(stat, /\) Z /, "the child is still running");
    }
  } finally {
    await stopAllJobs(session.jobs);
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

test("a steering message ends a bash call's long wait, so the agent reads it at once; the command stays a job", async () => {
  const { root, brain, cleanup } = await fixture();
  const { faux, models, captured, factory, ref } = fauxSetup();
  faux.setResponses([
    factory(() => fauxAssistantMessage([fauxToolCall("bash", { command: "printf started > .bash-started; exec sleep 30", until: "exit" }, { id: "call-long-wait" })], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "call-after-steer" })], { stopReason: "toolUse" })),
  ]);
  // The default longest wait (600 s): without the steer this test would never end.
  const session = await openLiveSession({ root, brain, models, model: ref });
  try {
    const submission = await submitInput(session, "build it and wait");
    await waitUntil(() => existsSync(join(root, ".bash-started")), "the command");
    void submitInput(session, "stop, look at this first", "steer");
    assert.equal((await submission.wait(BACKGROUND_CONTEXT)).status, "done");
    const result = captured[1].find((message) => message.role === "toolResult" && message.toolCallId === "call-long-wait");
    assert.notEqual(result?.isError, true);
    assert.match(JSON.stringify(result), /still running as J1 .*The wait ended early: a new message arrived\./);
    assert.match(JSON.stringify(captured[1]), /stop, look at this first/, "the request after the wait carries the person's message");
    assert.equal(summarizeJobs(session.jobs)[0]?.status, "running");
  } finally {
    await stopAllJobs(session.jobs);
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

test("interrupting a run whose bash call is open keeps the command as a job, its output unread, and the next state names it", async () => {
  const { root, brain, cleanup } = await fixture();
  const { faux, models, captured, factory, ref } = fauxSetup();
  faux.setResponses([
    factory(() => fauxAssistantMessage([fauxToolCall("bash", { command: "echo before-abort-output; exec sleep 30" }, { id: "call-bash-interrupt" })], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "call-after-interrupt" })], { stopReason: "toolUse" })),
  ]);
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes", now: () => 1_700_000_000_000 });
  try {
    const submission = await submitInput(session, "wait on something long");
    // The output reaches the job before the interrupt, so only an undone read can leave it unread.
    await waitUntil(() => session.jobs.entries.get("J1")?.unreadFlag === true, "the command's output");
    assert.equal(await interruptRun(session), true);
    const settled = await submission.wait(BACKGROUND_CONTEXT);
    assert.notEqual(settled.status, "running");
    const [job] = summarizeJobs(session.jobs);
    assert.equal(job?.status, "running", "the interrupted call's command is a job, not an orphan");
    assert.ok(job.unreadLines > 0, "the output the agent never received is still unread");
    // The agent's next request names the job and that it has output to read.
    assert.equal((await (await submitInput(session, "what happened?")).wait(BACKGROUND_CONTEXT)).status, "done");
    assert.match(stateTextsOf(captured.at(-1)).join("\n"), /job: J1 "echo before-abort-output[^"]*" · running · \d+ unread lines?/);
  } finally {
    await stopAllJobs(session.jobs);
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

// Breaks caught: closing waits for the command of an open bash call, and the terminal stays blank for as long as it
// runs; the agent takes the stopped command for an answer and goes on; a command starts after the jobs were stopped.
test("closing while a bash call is open stops its command at once, and nothing more starts", async () => {
  const { root, brain, cleanup } = await fixture();
  const { faux, models, captured, factory, ref } = fauxSetup();
  faux.setResponses([
    factory(() => fauxAssistantMessage([fauxToolCall("bash", { command: "echo $$ > .pid; mv .pid .started; exec sleep 15" }, { id: "open-at-close" })], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "after-close" })], { stopReason: "toolUse" })),
  ]);
  const session = await openLiveSession({ root, brain, models, model: ref });
  try {
    await submitInput(session, "run something long");
    await waitUntil(() => existsSync(join(root, ".started")), "the command");
    const from = performance.now();
    await closeWithJobs(session, session.jobs);
    assert.ok(performance.now() - from < 5_000, "closing does not wait for the command to end by itself");
    assert.throws(() => process.kill(Number(readFileSync(join(root, ".started"), "utf8")), 0), { code: "ESRCH" });
    assert.equal(captured.length, 1, "the agent does not go on");
    await assert.rejects(startJob(session.jobs, { command: "true" }), /not run/);
  } finally {
    await cleanup();
  }
});

test("the live footer reminds of a running job at the configured interval", async () => {
  const { root, brain, cleanup } = await fixture();
  const { faux, models, captured, factory, ref } = fauxSetup();
  let clock = 1_700_000_000_000;
  faux.setResponses([
    factory(() => fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 30" }, { id: "start-job" })], { stopReason: "toolUse" })),
    factory(() => { clock += 2 * 60_000 + 1_000; return fauxAssistantMessage([fauxToolCall("bash", { command: "true" }, { id: "later" })], { stopReason: "toolUse" }); }),
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "rest" })], { stopReason: "toolUse" })),
  ]);
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes", now: () => clock, jobReminderMinutes: 2, bashTimeoutSeconds: 0.05 });
  try {
    assert.equal((await (await submitInput(session, "start it")).wait(BACKGROUND_CONTEXT)).status, "done");
    const later = captured.at(-1).find((message) => message.role === "toolResult" && message.toolCallId === "later");
    assert.match(joinText(later.content), /\nJ1 "sleep 30" running 2 min\n/);
  } finally {
    await stopAllJobs(session.jobs);
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

test("a live agent that did other work since the job started waits for it at the first call", async () => {
  const { root, brain, cleanup } = await fixture();
  const { faux, models, captured, factory, ref } = fauxSetup();
  const step = (id, name, args) => factory(() => fauxAssistantMessage([fauxToolCall(name, args, { id })], { stopReason: "toolUse" }));
  faux.setResponses([
    step("start-1", "bash", { command: "sleep 30" }),
    step("wait-1", "bash", { job: "J1", until: "exit", wait: 0.1 }),
    step("start-2", "bash", { command: "sleep 30" }),
    step("work", "bash", { command: "true" }),
    step("wait-2", "bash", { job: "J2", until: "exit", wait: 0.1 }),
    step("rest", "sleep", {}),
  ]);
  const session = await openLiveSession({ root, brain, models, model: ref, bashTimeoutSeconds: 0.05 });
  try {
    assert.equal((await (await submitInput(session, "build it")).wait(BACKGROUND_CONTEXT)).status, "done");
    const said = (id) => joinText(captured.at(-1).find((message) => message.role === "toolResult" && message.toolCallId === id).content);
    assert.match(said("wait-1"), /Not waiting: J1 /, "nothing was done since J1 started, and J1's own call is not work");
    assert.match(said("wait-2"), /still running as J2 .*It did not exit within the 0\.1 s wait/);
  } finally {
    await stopAllJobs(session.jobs);
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

test("a command still inside its own call is no job: a sibling's footer does not list it, and none says it went", async () => {
  const { root, brain, cleanup } = await fixture();
  const { faux, models, captured, factory, ref } = fauxSetup();
  faux.setResponses([
    factory(() => fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 0.3; echo slow" }, { id: "slow" }), fauxToolCall("bash", { command: "echo fast" }, { id: "fast" })], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxToolCall("bash", { command: "echo third" }, { id: "third" })], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "rest" })], { stopReason: "toolUse" })),
  ]);
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
  try {
    assert.equal((await (await submitInput(session, "go")).wait(BACKGROUND_CONTEXT)).status, "done");
    const results = captured.at(-1).filter((message) => message.role === "toolResult").map((message) => joinText(message.content));
    assert.equal(results.length, 3);
    for (const [index, said] of ["slow", "fast", "third"].entries()) assert.match(results[index], new RegExp(`^${said}$`, "m"), "the command's own output reaches the agent");
    for (const text of results) assert.doesNotMatch(text, /job( gone)?: J/, text);
    assert.deepEqual(summarizeJobs(session.jobs), []);
  } finally {
    await stopAllJobs(session.jobs);
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

// feature/update-inherits: an update keeps what the call leaves out.
// Break: a small model sends {handle, status} or {handle, text}; when the
// schema refuses that, it loses a turn and retypes the whole record.
test("an atlas update keeps the title, text, links and attachments it leaves out; [] clears a set", async () => {
  const { root, brain, cleanup } = await fixture();
  const session = { pending: [], collapseRequested: null, generation: "gen-test", person: "OracleToes", readOnly: false };
  const atlas = createTools({ root, brain, session }).find((tool) => tool.name === "atlas");
  const api = { callId: "atlas-contract", now: () => 123, conversationId: "c", taskId: "t" };
  try {
    const validate = compile(atlas.parameters);
    assert.equal(validate.check({ handle: "A1", append: "line" }), true, "the schema lets an update name only what changes");
    assert.equal(validate.check({ title: "title", text: "body" }), true);
    assert.match(atlas.description, /A new node needs `title` and `text`/);
    assert.match(atlas.description, /everything left out stays as it is/);
    assert.doesNotMatch(atlas.description, /Every call requires|clears that set/);
    await assert.rejects(atlas.execute({ text: "body" }, api, BACKGROUND_CONTEXT), /A new Atlas node needs `title`/);
    await assert.rejects(atlas.execute({ title: "title" }, api, BACKGROUND_CONTEXT), /A new Atlas node needs `text`/);
    assert.equal((await brain.read()).atlas.length, 0, "a refused create writes nothing");
    await brain.apply({ kind: "atlas.upsert", node: { id: "linked", title: "linked", text: "", links: [], attachments: [], createdAt: 1, updatedAt: 1 } }, 1);
    const linkedHandle = handleOf((await brain.read()).handles, "atlas", "linked");
    await atlas.execute({ title: "original", text: "body", links: [linkedHandle], attachments: [{ kind: "file", path: "src/verify-me.ts" }] }, api, BACKGROUND_CONTEXT);
    const current = await brain.read();
    const id = "atlas:atlas-contract";
    const handle = handleOf(current.handles, "atlas", id);
    assert.deepEqual(current.atlas.find((node) => node.id === id).links, ["linked"]);
    assert.equal(current.atlas.find((node) => node.id === id).attachments.length, 1);
    const node = async () => (await brain.read()).atlas.find((candidate) => candidate.id === id);
    await atlas.execute({ handle, text: "new body" }, api, BACKGROUND_CONTEXT);
    let updated = await node();
    assert.equal(updated.title, "original", "the title is kept");
    assert.equal(updated.text, "new body");
    assert.deepEqual(updated.links, ["linked"], "links left out are kept");
    assert.equal(updated.attachments.length, 1, "attachments left out are kept");
    await atlas.execute({ handle, title: "revised" }, api, BACKGROUND_CONTEXT);
    updated = await node();
    assert.equal(updated.title, "revised");
    assert.equal(updated.text, "new body", "the text is kept");
    await atlas.execute({ handle, append: "Step 1 is done." }, api, BACKGROUND_CONTEXT);
    assert.equal((await node()).text, "new body\nStep 1 is done.", "append adds a line after the text");
    await assert.rejects(atlas.execute({ handle, text: "a", append: "b" }, api, BACKGROUND_CONTEXT), /`text` .* or `append` .*, not both/);
    await assert.rejects(atlas.execute({ title: "new", append: "b" }, api, BACKGROUND_CONTEXT), /`append` adds to an existing Atlas node/);
    assert.equal((await node()).text, "new body\nStep 1 is done.", "a refused call writes nothing");
    await atlas.execute({ handle, links: [], attachments: [] }, api, BACKGROUND_CONTEXT);
    updated = await node();
    assert.deepEqual(updated.links, [], "an empty list clears the links");
    assert.deepEqual(updated.attachments, [], "an empty list clears the attachments");
    assert.equal(updated.title, "revised");
  } finally { await cleanup(); }
});

// feature/atlas-index. Break: an index head holds a node's first line only.
// Qwen's first move to get the rest was `atlas({"handle":"A2"})`; since
// update-inherits that was a write of nothing answered "is written", so it
// got no text and went on without the plan.
test("an atlas call that gives only a handle writes nothing and returns the node's whole text", async () => {
  const { root, brain, cleanup } = await fixture();
  const session = { pending: [], collapseRequested: null, generation: "gen-test", person: "OracleToes", readOnly: false };
  const atlas = createTools({ root, brain, session }).find((tool) => tool.name === "atlas");
  const api = { callId: "handle-only", now: () => 999, conversationId: "c", taskId: "t" };
  try {
    await brain.apply({ kind: "atlas.upsert", node: { id: "other", title: "Other", text: "x", links: [], attachments: [], createdAt: 1, updatedAt: 1 } }, 1);
    await brain.apply({ kind: "atlas.upsert", node: { id: "plan", title: "The plan", text: "Step one.\nStep two.\nStep three, the last line.", links: ["other"], attachments: [], createdAt: 5, updatedAt: 5 } }, 5);
    const before = await brain.read();
    const handle = handleOf(before.handles, "atlas", "plan");
    const result = await atlas.execute({ handle }, api, BACKGROUND_CONTEXT);
    const text = result.output.map((part) => part.text).join("\n");
    assert.match(text, new RegExp(`^Nothing was changed.*use \`read\` with its handle\\. ${handle} in full:\n${handle} The plan — `));
    assert.match(text, /\n {2}Step one\.\nStep two\.\nStep three, the last line\.\n {2}link: A\d+$/, "every line of the text, then the links");
    assert.doesNotMatch(text, /is written/);
    const after = await brain.read();
    assert.equal(after.atlas.find((node) => node.id === "plan").updatedAt, 5, "the node was not written again");
    assert.deepEqual(session.pending, [], "no write is reported in the next state block");
    // One field given is an update, as before.
    await atlas.execute({ handle, links: [] }, api, BACKGROUND_CONTEXT);
    assert.equal((await brain.read()).atlas.find((node) => node.id === "plan").updatedAt, 999);
  } finally { await cleanup(); }
});

// feature/atlas-index. Break: with an index head the agent has no way to the
// text of a node, or it reads `A2` and is told no such file exists.
test("read with an Atlas handle returns the node; an unknown or deleted handle says so; only an index head's description names it", async () => {
  const { root, brain, cleanup } = await fixture();
  const session = { pending: [], collapseRequested: null, generation: "gen-test", person: "OracleToes", readOnly: false };
  const read = createTools({ root, brain, session }).find((tool) => tool.name === "read");
  const api = { callId: "read-node", now: () => 999, conversationId: "c", taskId: "t" };
  try {
    await brain.apply({ kind: "atlas.upsert", node: { id: "plan", title: "The plan", text: "Step one.\nStep two.", links: [], attachments: [{ kind: "file", path: "src/verify-me.ts" }], createdAt: 5, updatedAt: 5 } }, 5);
    const handle = handleOf((await brain.read()).handles, "atlas", "plan");
    // Offset and limit are the file read's: a node comes whole.
    for (const path of [handle, ` ${handle.toLowerCase()} `]) {
      const result = await read.execute({ path, offset: 2, limit: 1 }, api, BACKGROUND_CONTEXT);
      assert.notEqual(result.isError, true);
      assert.equal(result.output.map((part) => part.text).join("\n"), `${handle} The plan — ${new Date(5).toISOString()}\n  Step one.\nStep two.\n  attach: src/verify-me.ts`);
    }
    await assert.rejects(read.execute({ path: "A77" }, api, BACKGROUND_CONTEXT), /No Atlas node here has the handle A77, and no file is named A77/);
    await brain.apply({ kind: "delete", target: "atlas", id: "plan" }, 6);
    await assert.rejects(read.execute({ path: handle }, api, BACKGROUND_CONTEXT), new RegExp(`No Atlas node here has the handle ${handle}`), "a deleted node's handle is unknown");
    assert.doesNotMatch(read.description, /Atlas/, "a full head's tool words are as they were");
    const indexed = createTools({ root, brain, session: { ...session, atlasMode: "index" } }).find((tool) => tool.name === "read");
    assert.match(indexed.description, /An Atlas handle \(such as A3\) returns that node's full text\.$/);
    // `collapse` names the A handle only for an index head too. Breaks
    // caught: the words leaking into a full head's tools (its bytes must stay as
    // they were), and an index head whose `keep` never says it takes a node, so
    // the agent's pin is removed at its first collapse.
    const words = (mode) => {
      const tools = createTools({ root, brain, session: { ...session, ...(mode === undefined ? {} : { atlasMode: mode }) } });
      const collapse = tools.find((tool) => tool.name === "collapse");
      const atlas = tools.find((tool) => tool.name === "atlas");
      return { collapse: collapse.description, keep: JSON.stringify(collapse.parameters), atlas: atlas.description };
    };
    const full = words(undefined);
    const index = words("index");
    assert.deepEqual(words("full"), full);
    for (const text of [full.collapse, full.keep]) assert.doesNotMatch(text, /Atlas node|or A for/, "a full head's tool words are as they were");
    // `atlas` tells an index head what the index shows of a node and that
    // `text` replaces it all. Breaks caught: a first line that says nothing
    // (the index is then a list of titles), and a rewrite from the index
    // entry alone that drops the text the agent never saw.
    const ATLAS_WORDS = " The index in your context shows a node's title and the first line of its text: make that line say what the node holds. `text` on an update replaces the whole text, so `read` the node first; `append` keeps what is there.";
    assert.doesNotMatch(full.atlas, /index/, "a full head's `atlas` words are as they were");
    assert.equal(index.atlas, full.atlas + ATLAS_WORDS);
    const KEEP_WORDS = ", or A for an Atlas node the head must hold whole";
    assert.equal(index.collapse.replace(KEEP_WORDS, ""), full.collapse);
    assert.equal(index.keep.replace(KEEP_WORDS, ""), full.keep);
    assert.notEqual(index.collapse, full.collapse);
    assert.notEqual(index.keep, full.keep);
  } finally { await cleanup(); }
});

test("a ledger update keeps the kind, text, status and answer it leaves out; a new record needs kind and text", async () => {
  const { root, brain, cleanup } = await fixture();
  const session = { pending: [], collapseRequested: null, generation: "gen-test", person: "OracleToes", readOnly: false };
  const ledger = createTools({ root, brain, session }).find((tool) => tool.name === "ledger");
  const api = (callId) => ({ callId, now: () => 123, conversationId: "c", taskId: "t" });
  try {
    const validate = compile(ledger.parameters);
    // The VoidRoids break: this call was refused by the schema, twice.
    assert.equal(validate.check({ handle: "L1", text: "new text", status: "closed" }), true, "an update without `kind` passes the schema");
    assert.equal(validate.check({ handle: "L1", status: "closed" }), true);
    assert.doesNotMatch(ledger.description, /Every call requires/);
    await assert.rejects(ledger.execute({ text: "no kind" }, api("a"), BACKGROUND_CONTEXT), /A new Ledger record needs `kind`/);
    await assert.rejects(ledger.execute({ kind: "note" }, api("b"), BACKGROUND_CONTEXT), /A new Ledger record needs `text`/);
    assert.equal((await brain.read()).ledger.length, 0, "a refused create writes nothing");

    await ledger.execute({ kind: "progress", text: "Building the parser." }, api("work"), BACKGROUND_CONTEXT);
    const entry = async (id) => (await brain.read()).ledger.find((candidate) => candidate.id === id);
    const work = handleOf((await brain.read()).handles, "ledger", "ledger:work");
    assert.equal((await entry("ledger:work")).status, "open", "a new record is open");
    await ledger.execute({ handle: work, status: "closed" }, api("c"), BACKGROUND_CONTEXT);
    assert.deepEqual(
      (({ kind, text, status }) => ({ kind, text, status }))(await entry("ledger:work")),
      { kind: "progress", text: "Building the parser.", status: "closed" },
      "only the status changed",
    );
    await ledger.execute({ handle: work, append: "Parser merged." }, api("d"), BACKGROUND_CONTEXT);
    assert.equal((await entry("ledger:work")).text, "Building the parser.\nParser merged.");
    assert.equal((await entry("ledger:work")).status, "closed", "append keeps the status");
    assert.equal((await brain.read()).ledger.length, 1, "an update writes no second record");

    await ledger.execute({ kind: "question", text: "Which port?" }, api("ask"), BACKGROUND_CONTEXT);
    const ask = handleOf((await brain.read()).handles, "ledger", "ledger:ask");
    await ledger.execute({ handle: ask, answer: "8080" }, api("e"), BACKGROUND_CONTEXT);
    assert.equal((await entry("ledger:ask")).status, "answered", "an answer with no status marks the question answered");
    await ledger.execute({ handle: ask, text: "Which port does the server use?" }, api("f"), BACKGROUND_CONTEXT);
    const asked = await entry("ledger:ask");
    assert.deepEqual(asked.answer, { text: "8080" }, "a later update keeps the answer");
    assert.equal(asked.status, "answered");
    assert.equal(asked.kind, "question");
  } finally { await cleanup(); }
});

test("a call whose argument repeats a parameter is refused and writes nothing; file text and a shell line are not checked", async () => {
  const { root, brain, cleanup } = await fixture();
  const session = { pending: [], collapseRequested: null, generation: "gen-test", person: "OracleToes", readOnly: false };
  const tools = createTools({ root, brain, session });
  const tool = (name) => tools.find((candidate) => candidate.name === name);
  const api = (callId) => ({ callId, now: () => 123, conversationId: "c", taskId: "t" });
  // The seam as the VoidRoids Brain holds it (C1476): the message, the closing tag, the opening tag, the message again.
  const seam = "\n</parameter>\n<parameter=text>\n";
  const repeated = `The proof is discarded.${seam}The proof is discarded.`;
  try {
    await assert.rejects(tool("chat").execute({ text: repeated }, api("a"), BACKGROUND_CONTEXT), /`chat` call was malformed: `text` holds .*parameter `text` was written more than once\. Nothing was done\./);
    await assert.rejects(tool("ledger").execute({ kind: "note", text: repeated }, api("b"), BACKGROUND_CONTEXT), /`ledger` call was malformed/);
    await assert.rejects(tool("atlas").execute({ title: "t", text: "body", links: [`A1</parameter><parameter name="links">A1`] }, api("c"), BACKGROUND_CONTEXT), /`links` holds .*parameter `links`/, "a seam inside a list is found, in the other tag form too");
    await assert.rejects(tool("collapse").execute({ message: "m", next: repeated, keep: [], archive: [] }, api("d"), BACKGROUND_CONTEXT), /`next` holds/);
    let current = await brain.read();
    assert.equal(current.chat.length + current.ledger.length + current.atlas.length, 0, "a refused call writes no record");
    assert.equal(session.collapseRequested, null, "a refused collapse is not requested");

    await tool("chat").execute({ text: "The parser dropped a </parameter> tag; <parameter=text> came later in the log." }, api("e"), BACKGROUND_CONTEXT);
    current = await brain.read();
    assert.equal(current.chat.length, 1, "the tags apart, as prose about them, are not a repeated parameter");

    // File text may be this markup: `create` passes the guard (it reaches its own check and fails there or writes).
    const created = await tool("create").execute({ path: "notes/seam.txt", content: repeated }, api("f"), BACKGROUND_CONTEXT).then(() => "ran", (error) => String(error.message));
    assert.doesNotMatch(created, /malformed/, "create's content is not checked");

    // `bash` is wrapped where the extension lists the tools: `command` is exempt, its other arguments are not.
    const ran = [];
    const bash = refusingRepeatedParameters({ name: "bash", description: "", parameters: {}, execute: async (args) => { ran.push(args); return { output: [] }; } });
    await bash.execute({ command: `grep -c '</parameter>\n<parameter=text>' log.txt` }, api("g"), BACKGROUND_CONTEXT);
    assert.equal(ran.length, 1, "a shell line holding the markup runs");
    await assert.rejects(bash.execute({ job: "J1</parameter>\n<parameter=job>J1" }, api("h"), BACKGROUND_CONTEXT), /`bash` call was malformed: `job` holds/);
    assert.equal(ran.length, 1, "a refused call does not reach the tool");
  } finally { await cleanup(); }
});

test("`keep` by path on a symlinked root: one pin per file, the person's pin is theirs, walls speak", async () => {
  const { root: real, brain, cleanup } = await fixture();
  writeFileSync(join(real, "src", "b.ts"), "export const b = 2;\n");
  const holder = mkdtempSync(join(tmpdir(), "carto-alias-"));
  const alias = join(holder, "proj");
  symlinkSync(real, alias);
  const session = { pending: [], collapseRequested: null, generation: "gen-test", person: "OracleToes", readOnly: false };
  const tools = Object.fromEntries(createTools({ root: alias, brain, session }).map((tool) => [tool.name, tool]));
  const keep = keepWith(tools);
  try {
    // The person pins under the root as given (the Tree view's form).
    await brain.apply({ kind: "file.pin", path: join(alias, "src", "verify-me.ts"), pinned: "user" }, 1);
    await keep();
    await keep("src/verify-me.ts");
    assert.deepEqual((await brain.read()).files.map((file) => file.pinned), ["user"], "no duplicate, and the person's pin stands");
    // The agent's own pin: by path, then by handle, is one pin under the root as given.
    await keep("src/b.ts");
    await browser({ root: alias, brain, session }).execute({ anchor: "src", depth: 1 });
    const handle = await (await brain.treeHandles(alias)).handleOfPath(join(alias, "src", "b.ts"));
    await keep(handle);
    const files = (await brain.read()).files;
    assert.deepEqual(files.map((f) => f.path).sort(), [join(alias, "src", "b.ts"), join(alias, "src", "verify-me.ts")].sort());
    await keep();
    assert.equal((await brain.read()).files.length, 1);
    // A pin stored under the real directory (another form of the same file) is the same pin.
    await brain.apply({ kind: "file.pin", path: join(real, "src", "b.ts"), pinned: "agent" }, 2);
    await keep("src/b.ts");
    assert.equal((await brain.read()).files.length, 2, "no second pin for the real form");
    await keep();
    assert.equal((await brain.read()).files.length, 1, "the real-form pin was the one removed");
    await assert.rejects(keep(".brain/brain.sqlite"), /`\.brain` is the Brain's own storage/);
    await assert.rejects(keep("../outside.txt"), /outside the project root/);
  } finally { rmSync(holder, { recursive: true, force: true }); await cleanup(); }
});

test("a real file named like a handle is read by its bare name, before and after a browse; handles are case and zero insensitive", async () => {
  const { root, brain, cleanup } = await fixture();
  writeFileSync(join(root, "F3"), "I am a file called F3\n");
  const session = { pending: [], collapseRequested: null, generation: "gen-test", person: "OracleToes", readOnly: false };
  const tools = Object.fromEntries(createTools({ root, brain, session }).map((tool) => [tool.name, tool]));
  const api = { callId: "call-f3", now: Date.now, conversationId: "c", taskId: "t", env: new NodeExecutionEnv({ cwd: root }) };
  const textOf = (result) => result.output.map((part) => part.text).join("");
  try {
    assert.match(textOf(await tools.read.execute({ path: "F3" }, api, {})), /called F3/, "no handle F3 yet: the file");
    const tree = textOf(await browser({ root, brain, session }).execute({ anchor: "src", depth: 1 }));
    const handle = /verify-me\.ts.*\b(F\d+)\b/.exec(tree)[1];
    const number = handle.slice(1);
    assert.notEqual(handle, "F3", "the file named F3 took F1, so F3 is still free");
    assert.match(textOf(await tools.read.execute({ path: "F3" }, api, {})), /called F3/, "F3 is not a handle: the file");
    assert.match(textOf(await tools.read.execute({ path: `f0${number}` }, api, {})), /answer = 42/, "case and leading zeros are ignored");
    assert.match(textOf(await tools.read.execute({ path: `F00${number}` }, api, {})), /answer = 42/);
    await assert.rejects(tools.read.execute({ path: "F9" }, api, {}), /unknown handle.*\.\/F9/s);
  } finally { await cleanup(); }
});

test("no product tool carries a bound its own description does not state", async () => {
  const { root, brain, cleanup } = await fixture();
  try {
    const tools = createTools({
      root,
      brain,
      session: { pending: [], collapseRequested: null, generation: "gen-test", person: "OracleToes", readOnly: false },
    });
    const BOUND_KEYS = ["minLength", "maxLength", "minimum", "maximum", "minItems", "maxItems"];
    const boundsOf = (schema, path, found = []) => {
      if (schema === null || typeof schema !== "object") return found;
      for (const [key, value] of Object.entries(schema)) {
        if (BOUND_KEYS.includes(key) && value !== undefined) found.push({ path, key, value });
        boundsOf(value, `${path}.${key}`, found);
      }
      return found;
    };

    // §1: a bound is part of how a tool works and is said so in that tool's own
    // description and nowhere else. So any bound left on a parameter has to be
    // a number the description states — and an empty string is not a length.
    for (const tool of tools) {
      for (const bound of boundsOf(tool.parameters, tool.name)) {
        assert.notEqual(bound.value, 0, `${tool.name}${bound.path} carries a ${bound.key} of 0, which asks nothing and only constrains`);
        assert.ok(
          (tool.description ?? "").includes(String(bound.value)),
          `${tool.name}${bound.path} carries ${bound.key}=${bound.value}, and its description does not state it`,
        );
      }
    }
  } finally {
    await cleanup();
  }
});

test("timed sleep creation survives replay and respects an already queued message", async () => {
  const tool = createTools({
    root: ".", brain: {},
    session: { person: "OracleToes", pending: [], collapseRequested: null, generation: "test", readOnly: false },
  }).find((item) => item.name === "sleep");
  const rest = { active: null, legacyAllowed: true };
  const receipts = new Map();
  const inbox = { items: [] };
  const created = [];
  let taskId = 1;
  const api = {
    get taskId() { return taskId; },
    conversationId: 2,
    commit: async (fn) => fn({
      doc: async (token, id) => {
        if (token === RestDoc) return rest;
        if (token === InboxDoc) return inbox;
        assert.equal(token, RestCallDoc);
        if (!receipts.has(id)) receipts.set(id, { handled: false });
        return receipts.get(id);
      },
      createTask: async (definition, input, taskOptions) => {
        assert.equal(definition, SleepTask);
        assert.equal(taskOptions?.background, true, "timed rests are background tasks so waitForIdle does not wait for them");
        created.push(input);
        return 40 + created.length;
      },
    }),
  };
  await tool.execute({ seconds: 5 }, api, BACKGROUND_CONTEXT);
  await tool.execute({ seconds: 5 }, api, BACKGROUND_CONTEXT);
  assert.deepEqual(created, [{ seconds: 5, tracked: true }], "replay did not create another task");
  assert.equal(rest.active, 41);

  // The person can write before the tool reaches its creation commit, even
  // with text that happens to equal Carto's internal marker.
  inbox.items.push({ mode: "followUp", content: STATE_BLOCK_MARKER });
  taskId = 2;
  await tool.execute({ seconds: 7 }, api, BACKGROUND_CONTEXT);
  assert.equal(created.length, 1);
  assert.equal(rest.active, null);
  inbox.items.length = 0;
  await tool.execute({ seconds: 7 }, api, BACKGROUND_CONTEXT);
  assert.equal(created.length, 1, "replay cannot revive a rest ended by the queued input");

  taskId = 3;
  await tool.execute({ seconds: 9 }, api, BACKGROUND_CONTEXT);
  assert.equal(created.length, 2, "a later sleep remains possible");
  assert.equal(rest.active, 42);
});

test("a timed wake commits admission and completion together and does not revive a cancelled rest", async () => {
  let rest = { active: 42, legacyAllowed: false };
  let messages = 0;
  let completed = false;
  let crash = true;
  const runtime = {
    taskId: 42,
    conversationId: 1,
    now: () => 123,
    conversation: async () => ({ admit: async (tx, submission) => {
      assert.equal(submission.content, STATE_BLOCK_MARKER);
      tx.messages += 1;
    } }),
    commit: async (callback) => {
      const candidate = { ...rest };
      const tx = { messages: 0, doc: async (token) => { assert.equal(token, RestDoc); return candidate; } };
      const result = await callback(tx);
      if (crash) throw new Error("crash before durable commit");
      rest = candidate;
      messages += tx.messages;
      completed = result.status === "terminal";
    },
  };
  const task = { input: { seconds: 10, tracked: true } };
  await assert.rejects(SleepTask.definition.phases.wake(task, runtime, BACKGROUND_CONTEXT), /crash/);
  assert.equal(messages, 0);
  assert.equal(completed, false);
  assert.equal(rest.active, 42);
  crash = false;
  await SleepTask.definition.phases.wake(task, runtime, BACKGROUND_CONTEXT);
  assert.equal(messages, 1);
  assert.equal(completed, true);
  assert.equal(rest.active, null);
  await SleepTask.definition.phases.wake(task, runtime, BACKGROUND_CONTEXT);
  assert.equal(messages, 1, "replay or a cancelled rest cannot queue another wake");
});

test("a timed rest is durable: it sleeps in the store, survives a reopen, and the agent goes on", async () => {
  const { root, brain, cleanup } = await fixture();
  // A clock the test moves and timers it fires, so a rest of ten seconds costs
  // nothing and the wait cannot be mistaken for a real timer (§10).
  let clock = 1_700_000_000_000;
  const clockNow = () => clock;
  let notifyTimer;
  const nextTimer = () => new Promise((resolve) => { notifyTimer = resolve; });
  const setTimer = (callback, delayMs) => {
    const timer = { due: clockNow() + delayMs, callback, cancelled: false };
    if (delayMs === 10_000) notifyTimer?.(timer);
    return () => { timer.cancelled = true; };
  };
  let timerArmed = nextTimer();
  let notifyContinuation;
  const continued = new Promise((resolve) => { notifyContinuation = resolve; });

  const { faux, models, captured, factory, ref } = fauxSetup();
  faux.setResponses([
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", { seconds: 10 }, { id: "call-rest" })], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxToolCall("read", { path: "src/verify-me.ts" }, { id: "call-after-rest" })], { stopReason: "toolUse" })),
    factory(() => { notifyContinuation(); return fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "call-done" })], { stopReason: "toolUse" }); }),
  ]);
  let session = await openLiveSession({ root, brain, models, model: ref, now: clockNow, setTimer });
  try {
    const submission = await submitInput(session, "rest for a while");
    await submission.wait(BACKGROUND_CONTEXT);

    // The scheduler arms the timer only after the sleep is committed.
    const firstTimer = await timerArmed;
    const sleeping = (await session.harness.inspect(BACKGROUND_CONTEXT)).tasks.filter((task) => task.state.kind === "sleeping" && task.record.kind === "carto.sleep");
    assert.equal(sleeping.length, 1, "the rest is a sleep in the store");
    assert.equal(captured.length, 1, "and the agent did not act again while it rested");
    const due = sleeping[0].state.until;
    assert.equal(due, clock + 10_000, "for as long as the call asked");

    // The host goes away and comes back mid-rest.
    await closeLiveSession(session);
    assert.equal(firstTimer.cancelled, true);
    timerArmed = nextTimer();
    session = await openLiveSession({ root, brain, models, model: ref, now: clockNow, setTimer });
    const reopenedTimer = await timerArmed;
    const reopened = (await session.harness.inspect(BACKGROUND_CONTEXT)).tasks.filter((task) => task.state.kind === "sleeping" && task.record.kind === "carto.sleep");
    assert.equal(reopened.length, 1, "the rest survives the reopen");
    assert.equal(reopened[0].record.id, sleeping[0].record.id);
    assert.equal(reopenedTimer.due, due);

    // Fire the actual scheduler timer, then wait for the wake receipt and the
    // model's tree continuation rather than sleeping or polling for them.
    clock = due;
    reopenedTimer.callback();
    await session.harness.waitForTask(sleeping[0].record.id, BACKGROUND_CONTEXT);
    await continued;
    await waitForRunEnd(session);
    assert.equal(captured.length, 3, "the rest ended and the run went on by itself");
    assert.match(blockOf(captured[1]).content, /<carto-state>/, "starting from the state block, as any turn does");
    assert.doesNotMatch(JSON.stringify(captured[1]), /woke:/, "a rest without a job says nothing about why it ended: its time passed");
    const wakeTree = captured[2].find((m) => m.role === "toolResult" && m.toolCallId === "call-after-rest");
    assert.match(JSON.stringify(wakeTree.content), /answer = 42/, "the wake's read is a result the agent reads");
    assert.doesNotMatch(blockOf(captured[2]).content, /tree: /, "and no state block carries a tree");
  } finally {
    await closeLiveSession(session);
    await cleanup();
  }
});



test("a message ends a rest early, and the rest does not then start a second turn", async () => {
  const { root, brain, cleanup } = await fixture();
  let clock = 1_700_000_000_000;
  const timers = [];
  let notifyRest;
  const restArmed = new Promise((resolve) => { notifyRest = resolve; });
  const setTimer = (callback, delayMs) => {
    const timer = { due: clock + delayMs, callback };
    timers.push(timer);
    if (delayMs === 600_000) notifyRest();
    return () => {
      const at = timers.indexOf(timer);
      if (at >= 0) timers.splice(at, 1);
    };
  };
  const { faux, models, captured, factory, ref } = fauxSetup();
  faux.setResponses([
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", { seconds: 600 }, { id: "call-rest" })], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "call-after" })], { stopReason: "toolUse" })),
  ]);
  let session = await openLiveSession({ root, brain, models, model: ref, now: () => clock, setTimer });
  try {
    await (await submitInput(session, "rest for ten minutes")).wait(BACKGROUND_CONTEXT);
    await restArmed;
    assert.equal(captured.length, 1);

    // The rest holds nothing: the conversation is free while the agent sleeps,
    // so the person's message is a turn of its own rather than a queued one.
    const inspection = await session.harness.inspect(BACKGROUND_CONTEXT);
    const queued = inspection.submissions;
    assert.equal(queued.length, 0, "nothing is waiting on the rest");
    const rest = inspection.tasks.find((task) => task.record.kind === "carto.sleep");
    assert.ok(rest, "the timed rest is actually pending before the message");

    const reply = await submitInput(session, "never mind, do this instead");
    assert.equal((await reply.wait(BACKGROUND_CONTEXT)).status, "done", "the message got its turn at once");
    assert.equal(captured.length, 2, "and the agent answered it");
    const receipt = await session.harness.waitForTask(rest.record.id, BACKGROUND_CONTEXT);
    assert.equal(receipt.state.outcome.status, "aborted");
    assert.ok(!(await session.harness.inspect(BACKGROUND_CONTEXT)).tasks.some((task) => task.record.kind === "carto.sleep"), "the rest is no longer pending");

    // The terminal receipt survives restart; advancing past the old due time
    // cannot revive a completed task. No elapsed-time guess is needed.
    await closeLiveSession(session);
    clock += 601_000;
    session = await openLiveSession({ root, brain, models, model: ref, now: () => clock, setTimer });
    const reopened = await session.harness.getTask(rest.record.id, BACKGROUND_CONTEXT);
    assert.equal(reopened.state.status, "terminal");
    assert.equal(reopened.state.outcome.status, "aborted");
    await waitForRunEnd(session);
    assert.equal(captured.length, 2, "the rest ended quietly, with no second start");
  } finally {
    await closeLiveSession(session);
    await cleanup();
  }
});

/**
 * A session whose agent rests on a job: the job is started on the session's own
 * job table, the first model call is `sleep` with `sleepArgs`, the second (the
 * turn after the rest) rests for good. The clock is the test's and no timer
 * fires unless the test fires it, so a rest that ends did not wait out its time.
 */
const restingOnJob = async (command, sleepArgs) => {
  const { root, brain, cleanup } = await fixture();
  let clock = 1_700_000_000_000;
  let notifyRest;
  const restArmed = new Promise((resolve) => { notifyRest = resolve; });
  const setTimer = (callback, delayMs) => {
    const timer = { delayMs, callback, cancelled: false };
    if (delayMs === sleepArgs.seconds * 1000) notifyRest(timer);
    return () => { timer.cancelled = true; };
  };
  let notifyContinuation;
  const continued = new Promise((resolve) => { notifyContinuation = resolve; });
  const { faux, models, captured, factory, ref } = fauxSetup();
  faux.setResponses([
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", sleepArgs, { id: "call-rest" })], { stopReason: "toolUse" })),
    factory(() => { notifyContinuation(); return fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "call-after" })], { stopReason: "toolUse" }); }),
  ]);
  const open = (jobs) => openLiveSession({ root, brain, models, model: ref, now: () => clock, setTimer, ...(jobs === undefined ? {} : { jobs }) });
  const session = await open();
  const jobs = session.jobs;
  await startJob(jobs, { command, label: "watched", waitMs: 0 });
  // These tests are about the rest itself: the one refusal of a wait on J1 (§10) is spent.
  jobs.waitsRefused.add("J1");
  await (await submitInput(session, "rest until the job is done")).wait(BACKGROUND_CONTEXT);
  const restTimer = await restArmed;
  const restOf = async (live) => (await live.harness.inspect(BACKGROUND_CONTEXT)).tasks.find((task) => task.record.kind === "carto.sleep");
  const rest = await restOf(session);
  assert.equal(rest?.state.kind, "sleeping", "the rest on the job is a sleep in the store");
  assert.equal(captured.length, 1, "and the agent did not act again while it rested");
  const type = (input) => sendJob(jobs, { handle: "J1", input, source: "user", waitMs: 0 });
  const watchers = () => { const record = jobs.entries.get("J1"); return record.taps.size + record.waiters.size; };
  return {
    session, jobs, rest, restTimer, captured, continued, type, watchers, open, restOf,
    // The turn the wake started: the last user message of the second request.
    wakeTurn: () => captured[1].filter((message) => message.role === "user").at(-1).content,
    passSeconds: () => { clock += sleepArgs.seconds * 1000; restTimer.callback(); },
    // The rest's receipt, or a failure that says so: a rest that does not end must not hang the suite.
    ended: (live = session) => {
      let timer;
      const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("the rest on the job did not end within 3 s")), 3000); });
      return Promise.race([live.harness.waitForTask(rest.record.id, BACKGROUND_CONTEXT), late]).finally(() => clearTimeout(timer));
    },
    close: async (live = session) => { await closeLiveSession(live).catch(() => undefined); await stopAllJobs(jobs); await cleanup(); },
  };
};

test("a rest on a job ends when the job exits, long before its seconds, and the agent goes on", async () => {
  const t = await restingOnJob("read go; exit 3", { seconds: 600, job: "J1" });
  try {
    assert.ok(t.watchers() > 0, "the rest watches the job");
    await t.type("go");
    const receipt = await t.ended();
    assert.equal(receipt.state.outcome.status, "completed", "the job's exit woke the rest: no timer was fired");
    await t.continued;
    await waitForRunEnd(t.session);
    assert.equal(t.captured.length, 2, "and the wake started exactly one turn");
    assert.match(t.wakeTurn(), /^job: J1 .*exited\(3\)/m, "whose state update shows the job's exit");
    assert.match(t.wakeTurn(), /^<carto-state-delta>\nwoke: J1 exited \(3\)\n/, "and opens, inside its tags, with why the rest ended");
    assert.equal(t.session.state.lastStateBlock, t.wakeTurn(), "the session's record of the last state sent is that same text, reason included");
    assert.equal(t.watchers(), 0, "nothing is left on the job");
  } finally {
    await t.close();
  }
});

test("a rest on a job with `until` ends at the line with the text, while the job runs on", async () => {
  const t = await restingOnJob("read go; echo server ready; read stop", { seconds: 600, job: "J1", until: "ready" });
  try {
    await t.type("go");
    const receipt = await t.ended();
    assert.equal(receipt.state.outcome.status, "completed");
    await t.continued;
    await waitForRunEnd(t.session);
    assert.equal(t.captured.length, 2);
    assert.equal(summarizeJobs(t.jobs)[0].status, "running", "the line woke the rest, not the job's end");
    assert.match(t.wakeTurn(), /^<carto-state-delta>\nwoke: J1 printed "ready" — server ready\n/, "the wake names the text and quotes the line that had it");
    assert.equal(t.watchers(), 0, "and the watch is off the job");
  } finally {
    await t.close();
  }
});

test("a rest on a job whose seconds pass first wakes then and leaves no watch on the job", async () => {
  const t = await restingOnJob("read go; exit 0", { seconds: 600, job: "J1", until: "never printed" });
  try {
    assert.ok(t.watchers() > 0);
    t.passSeconds();
    const receipt = await t.ended();
    assert.equal(receipt.state.outcome.status, "completed", "the seconds are still a cap");
    await t.continued;
    await waitForRunEnd(t.session);
    assert.equal(t.captured.length, 2);
    assert.equal(summarizeJobs(t.jobs)[0].status, "running");
    assert.match(t.wakeTurn(), /^<carto-state-delta>\nwoke: the 600 seconds passed; J1 has not exited and has not printed "never printed"\n/, "the wake says the cap ended the rest, not the job");
    assert.equal(t.watchers(), 0, "a rest that is over does not go on listening to the job");
  } finally {
    await t.close();
  }
});

test("a message ends a rest on a job: one turn, the rest is aborted, and the job is no longer watched", async () => {
  const t = await restingOnJob("read go; exit 0", { seconds: 600, job: "J1" });
  try {
    const reply = await submitInput(t.session, "never mind the job");
    assert.equal((await reply.wait(BACKGROUND_CONTEXT)).status, "done");
    const receipt = await t.ended();
    assert.equal(receipt.state.outcome.status, "aborted");
    assert.equal(t.watchers(), 0, "the person's message took the watch off the job");
    // The job ends afterwards: nobody is told, so no second turn starts.
    await t.type("go");
    await waitForRunEnd(t.session);
    assert.equal(t.captured.length, 2, "the message's turn is the only one");
    assert.doesNotMatch(JSON.stringify(t.captured[1]), /woke:/, "and it is the person's turn: no reason for a wake is in it");
  } finally {
    await t.close();
  }
});

test("a rest on a job wakes at once when Carto is reopened without the job", async () => {
  const t = await restingOnJob("read go; exit 0", { seconds: 600, job: "J1" });
  let reopened;
  try {
    await closeLiveSession(t.session);
    assert.equal(t.watchers(), 0, "closing the session takes its watch off the job");
    // A new process has a new, empty job table.
    reopened = await t.open();
    const receipt = await t.ended(reopened);
    assert.equal(receipt.state.outcome.status, "completed", "the rest did not wait 600 seconds for a job that is gone");
    await t.continued;
    await waitForRunEnd(reopened);
    assert.equal(t.captured.length, 2);
    assert.match(t.wakeTurn(), /^<carto-state(-delta)?>\nwoke: J1 no longer exists \(Carto was restarted during the rest\)/, "the wake says the job is gone, so the agent does not look for it");
  } finally {
    await t.close(reopened);
  }
});

test("the wake's reason line: each ending in its own words, a long line cut, and placed inside the block's tags", () => {
  const plain = { seconds: 600, tracked: true, job: "J3" };
  const text = { ...plain, until: "listening on" };
  // With a text, an exit and a passed cap both say the text never came: that is what the agent waited for.
  assert.equal(wokeLine({ kind: "exited", exit: "0" }, plain), "woke: J3 exited (0)");
  assert.equal(wokeLine({ kind: "exited", exit: "signal SIGTERM" }, text), 'woke: J3 exited (signal SIGTERM) without printing "listening on"');
  assert.equal(wokeLine({ kind: "time" }, plain), "woke: the 600 seconds passed; J3 has not exited");
  assert.equal(wokeLine({ kind: "time" }, { ...text, seconds: 1 }), 'woke: the 1 second passed; J3 has not exited and has not printed "listening on"');
  assert.equal(wokeLine({ kind: "gone" }, text), "woke: J3 no longer exists (Carto was restarted during the rest); start it again if it is still needed");
  // A job can print a line of any length; the wake quotes its start and the job's output holds the rest.
  const long = wokeLine({ kind: "seen", line: `listening on ${"x".repeat(5000)}` }, text);
  assert.equal(long.length, 'woke: J3 printed "listening on" — '.length + WOKE_LINE_LIMIT + 1);
  assert.ok(long.endsWith("x…"), "a cut line says it was cut");
  // Inside the tags: a reader that takes the block as Carto's own (by its opening tag) takes the line too.
  assert.equal(withWokeLine("<carto-state-delta>\njob: J3\n</carto-state-delta>", "woke: a"), "<carto-state-delta>\nwoke: a\njob: J3\n</carto-state-delta>");
  assert.equal(withWokeLine("<carto-state>\nstate unavailable: x\n</carto-state>", "woke: a"), "<carto-state>\nwoke: a\nstate unavailable: x\n</carto-state>");
});

test("chat and sleep in one round: the run ends and the rest stays pending; its wake renders its block when it fires, not when the rest was queued", async () => {
  const { root, brain, cleanup } = await fixture();
  // The every-call terminate rule used to let a non-terminating call in the
  // same round hand over immediately, so a `sleep` alongside `chat` never
  // rested even though its output said it was. The afterTools hook now ends
  // the mixed round; this pins that contract.
  let clock = 1_700_000_000_000;
  const timers = [];
  let notifyRest;
  const restArmed = new Promise((resolve) => { notifyRest = resolve; });
  const setTimer = (callback, delayMs) => {
    const timer = { due: clock + delayMs, callback };
    timers.push(timer);
    if (delayMs === 600_000) notifyRest();
    return () => {
      const at = timers.indexOf(timer);
      if (at >= 0) timers.splice(at, 1);
    };
  };
  const { faux, models, captured, factory, ref } = fauxSetup();
  faux.setResponses([
    factory(() => fauxAssistantMessage([
      fauxToolCall("chat", { text: "checking in, then resting" }, { id: "call-chat-sleep" }),
      fauxToolCall("sleep", { seconds: 600 }, { id: "call-rest" }),
    ], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "call-done" })], { stopReason: "toolUse" })),
  ]);
  const session = await openLiveSession({ root, brain, models, model: ref, now: () => clock, setTimer });
  try {
    const submission = await submitInput(session, "say something and rest");
    assert.equal((await submission.wait(BACKGROUND_CONTEXT)).status, "done", "the mixed round ends the run");
    await restArmed;

    // The run ends for good: no immediate successor generation while it rests.
    assert.equal(captured.length, 1, "the agent did not act again while it rested");
    const inspection = await session.harness.inspect(BACKGROUND_CONTEXT);
    const rest = inspection.tasks.find((task) => task.record.kind === "carto.sleep");
    assert.ok(rest, "the rest committed alongside the chat");
    assert.equal(rest.state.kind, "sleeping", "and is a sleep in the store");
    assert.equal(rest.state.until, clock + 600_000, "for as long as the call asked");

    // While it rests the Brain changes: a turn rendered at queue time could not know.
    await brain.apply({ kind: "atlas.upsert", node: { id: "grown", title: "Grown while resting", text: "x", links: [], attachments: [], createdAt: 2, updatedAt: 2 } }, 2);
    await brain.apply({ kind: "mark.set", target: "atlas", id: "grown", action: "archive", author: "user" }, 3);

    // Fire the scheduler timer; the wake continues from the state block.
    const restTimer = timers.find((timer) => timer.due === clock + 600_000);
    assert.ok(restTimer, "the scheduler armed the rest");
    clock = restTimer.due;
    restTimer.callback();
    await session.harness.waitForTask(rest.record.id, BACKGROUND_CONTEXT);
    await waitForRunEnd(session);
    assert.equal(captured.length, 2, "the wake continued once");
    const states = stateTextsOf(captured[1]);
    assert.equal(states.length, 2, "the start's block and the wake's own, both kept");
    assert.equal(states[0], stateTextsOf(captured[0])[0], "the earlier block did not change");
    assert.match(states[1], /^<carto-state-delta>\n/, "a wake with a baseline carries the compact delta");
    assert.match(states[1], /mark: A\d+ · archive/, "the wake's delta shows what changed while it rested, as of when it fired");
    assert.ok(!flatten(captured[1]).includes(STATE_BLOCK_MARKER));
    assert.ok(!(await session.harness.inspect(BACKGROUND_CONTEXT)).tasks.some((task) => task.record.kind === "carto.sleep"), "the rest is over");
  } finally {
    await closeLiveSession(session);
    await cleanup();
  }
});

test("a person's message brings its own kept block: a separate entry before it, no Chat record, not the person's words", async () => {
  const { root, brain, cleanup } = await fixture();
  const { faux, models, captured, factory, ref } = fauxSetup();
  faux.setResponses([
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "call-sleep" })], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "call-sleep-2" })], { stopReason: "toolUse" })),
  ]);
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
  try {
    await (await submitInput(session, "hello there")).wait(BACKGROUND_CONTEXT);
    await waitForRunEnd(session);
    // The Chat record is the person's words alone.
    const chat = (await brain.read()).chat;
    assert.deepEqual(chat.map((record) => [record.author, record.text]), [["user", "hello there"]]);
    // The block is kept as real text, in the same entry as the message, ahead of it.
    const entries = (await session.conversation.context(BACKGROUND_CONTEXT)).entries.filter((entry) => entry.model?.[0]?.role === "user");
    assert.deepEqual(entries.map((entry) => entry.kind), ["carto.user"], "one entry: the block rides in the message's own entry");
    const content = entries[0].model[0].content;
    assert.equal(content.length, 3);
    assert.match(content[0].text, /^<carto-state>\n/, "the block is a separate leading text part");
    assert.match(content[1].text, /^C1 \[OracleToes\] — \d{4}-\d\d-\d\dT[\d:.]+Z\n$/, "then the Chat handle stamp, a part of its own");
    assert.equal(content[2].text, "hello there", "the person's own text is a part of its own");
    assert.ok(content[0].text.endsWith("</carto-state>\n\n"), "the block part ends in a separator, so joined parts never read </carto-state>hello");
    assert.equal(userText(content), "hello there", "and the person's words are read without it");
    assert.ok(entries[0].data.cartoFooter && entries[0].data.chatRecordId, "the entry holds the snapshot and the Chat identity");
    // The model saw the block and the message in that order.
    const wire = captured[0].filter((message) => message.role === "user").map((message) => typeof message.content === "string" ? message.content : message.content.map((part) => part.text).join(""));
    const joined = wire.join("\n");
    assert.ok(joined.indexOf("<carto-state>") >= 0 && joined.indexOf("<carto-state>") < joined.indexOf("hello there"));
    // Person-facing item lists never offer the block as one of the person's messages.
    const items = promptItemsOf((await session.conversation.context(BACKGROUND_CONTEXT)).entries, session.generation);
    const people = items.filter((item) => item.kind === "person");
    assert.deepEqual(people.map((item) => [item.item.text, item.handle]), [["hello there", "C1"]], "the views read the stamp");
    assert.equal(promptHandles(items).ephemeral(people[0].key), undefined, "no X number is spent on it");
    // Block text sent through the person's door is still not the person's words.
    await (await submitInput(session, "<carto-state>\nnot from a person\n</carto-state>")).wait(BACKGROUND_CONTEXT);
    await waitForRunEnd(session);
    assert.deepEqual((await brain.read()).chat.map((record) => record.text), ["hello there"]);
    // Nor does a sweep archive it.
    await closeLiveSession(session);
    const swept = await readGenerationEphemera(generationPaths(root, session.generation).store, session.generation);
    assert.ok(!swept.some((item) => item.ephemeral?.text.includes("<carto-state>")), "a collapse does not archive the block as a person message");
  } finally {
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

test("a person's message that carries its block is swept, kept and restored as the person's words alone", async () => {
  const { root, brain, cleanup } = await fixture();
  const { faux, models, factory, ref } = fauxSetup();
  faux.setResponses([factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "call-sleep" })], { stopReason: "toolUse" }))]);
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
  try {
    // A message with no Chat record behind it (as a skill page or a legacy line has), carrying a block part.
    const block = "<carto-state>\n[EDIT MODE]\n</carto-state>\n\n";
    await (await session.conversation.submit({ type: "input", content: [{ type: "text", text: block }, { type: "text", text: "zebra words" }], whenBusy: "followUp" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
    await waitForRunEnd(session);
    const swept = (await readGenerationEphemera(generationPaths(root, session.generation).store, session.generation)).filter((item) => item.ephemeral?.kind === "personMessage");
    assert.equal(swept.length, 1, "the message is swept: the block part did not make it look like Carto's own");
    assert.equal(swept[0].ephemeral.text, "zebra words", "as the person's words alone");
    assert.deepEqual(swept[0].ephemeral.model[0].content, [{ type: "text", text: "zebra words" }], "its saved copy has no block");
    // Restoring it puts back the words, not a stale block.
    assert.equal(await restoreEphemeral(session, { id: swept[0].id, layer: "ephemeral", ephemeral: swept[0].ephemeral }), true);
    const restored = (await session.conversation.context(BACKGROUND_CONTEXT)).messages.filter((message) => message.role === "user").map((message) => userText(message.content));
    assert.equal(restored.filter((text) => text === "zebra words").length, 2, "the original and the restored copy");
    const last = (await session.conversation.context(BACKGROUND_CONTEXT)).messages.filter((message) => message.role === "user").at(-1);
    assert.ok(!JSON.stringify(last).includes("<carto-state>"), "the restored message carries no block");
  } finally {
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

test("a legacy stored marker never reaches the model as a literal", async () => {
  const { root, brain, cleanup } = await fixture();
  const { faux, models, captured, factory, ref } = fauxSetup();
  faux.setResponses([factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "call-sleep" })], { stopReason: "toolUse" }))]);
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
  try {
    for (const content of ["earlier question", STATE_BLOCK_MARKER]) {
      await session.conversation.submit({ type: "write", entry: { kind: "test.legacy", model: [{ role: "user", content, timestamp: 1 }] } }, BACKGROUND_CONTEXT);
    }
    await (await submitInput(session, "and now")).wait(BACKGROUND_CONTEXT);
    assert.ok(!flatten(captured[0]).includes(STATE_BLOCK_MARKER), "the old marker is stripped from the payload");
    assert.match(flatten(captured[0]), /earlier question/);
    assert.match(flatten(captured[0]), /and now/);
    // It stays out of the person's views and Chat as well.
    assert.deepEqual((await brain.read()).chat.map((record) => record.text), ["and now"]);
  } finally {
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

// A block belongs with the message it starts: every payload's state text is
// either a continuation's delta (alone) or the leading part of a person's message.
const assertBlocksAttached = (messages, label) => {
  for (const message of messages.filter((candidate) => candidate.role === "user")) {
    const parts = typeof message.content === "string" ? [message.content] : message.content.map((part) => part.text ?? "");
    const fulls = parts.filter((text) => /^<carto-state>\n/.test(text));
    if (fulls.length === 0) continue;
    assert.ok(parts.length >= 2, `${label}: a full block is never a message on its own mid-conversation`);
    assert.match(parts[0].replace(/^<carto-frozen-context>[\s\S]*<\/carto-frozen-context>\s*/, "") || parts[1], /^<carto-state>\n/, `${label}: the block leads the message`);
  }
};
const prefixStable = (requests) => {
  for (let index = 0; index < requests.length - 1; index += 1) {
    assert.deepEqual(requests[index + 1].slice(0, requests[index].length), requests[index], `request ${index + 2} extends request ${index + 1}`);
  }
};

for (const mode of ["followUp", "steer"]) {
  test(`a person's message arriving during a run (${mode}) brings no orphan block: the run's block stands, payloads stay prefix-stable`, async () => {
    const { root, brain, cleanup } = await fixture();
    const { faux, models, captured, factory, ref } = fauxSetup();
    const held = heldCommand(root);
    faux.setResponses([
      factory(() => fauxAssistantMessage([fauxToolCall("bash", { command: held.command }, { id: "slow" })], { stopReason: "toolUse" })),
      factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "s1" })], { stopReason: "toolUse" })),
      factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "s2" })], { stopReason: "toolUse" })),
    ]);
    const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
    try {
      const sent = [await submitInput(session, "first", mode)];
      await held.begun();
      sent.push(await submitInput(session, "second", mode), await submitInput(session, "third", mode));
      held.letGo();
      for (const each of sent) assert.equal((await each.wait(BACKGROUND_CONTEXT)).status, "done");
      await waitForRunEnd(session);
      prefixStable(captured);
      for (const [index, messages] of captured.entries()) assertBlocksAttached(messages, `request ${index + 1}`);
      const last = captured.at(-1);
      assert.equal(stateTextsOf(last).filter((text) => text.startsWith("<carto-state>")).length, 1, "one full block: the one the run started with");
      for (const [word, handle] of [["second", "C2"], ["third", "C3"]]) {
        const message = last.find((candidate) => candidate.role === "user" && joinText(candidate.content).includes(word));
        assert.ok(message, `${word} reached the model`);
        assert.equal(message.content.length, 2, `${word} brought no block of its own: its C stamp and its words`);
        assert.match(message.content[0].text, new RegExp(`^${handle} \\[OracleToes\\] — \\d{4}-[\\d-]+T[\\d:.]+Z\\n$`));
        assert.equal(message.content[1].text, word);
      }
      assert.deepEqual((await brain.read()).chat.map((record) => record.text), ["first", "second", "third"], "Chat holds only the person's words");
    } finally {
      await closeLiveSession(session).catch(() => undefined);
      await cleanup();
    }
  });
}

// Break caught: a line sent during a pause threw the held reply away. The server got the old request again and was asked to
// unload the model, and Carto went on counting as paused. The stand-in counts each of these as a request.
for (const how of ["steer", "followUp", "skill", "now"]) {
  test(`a message sent (${how}) while a reply is held ends the pause, and only "now" ends the reply`, async () => {
    const { root, brain, cleanup } = await fixture();
    const stand = await pausedServer(["The answer is "], ["forty-two."]);
    const ref = { provider: "llama-swap", modelId: "ByteShape" };
    const models = configuredModels({ version: 1, model: "llama-swap/ByteShape", llamaSwapEndpoint: stand.endpoint }, ref);
    const session = await openLiveSession({ root, brain, models, model: ref });
    try {
      const first = await submitInput(session, "what is the answer?");
      await waitUntil(() => session.freeze.live(), "the response body");
      assert.equal((await togglePause(session)).held, true);
      stand.release();
      const skill = { name: "probe", description: "", path: join(root, "SKILL.md"), body: "PROBE_PAGE" };
      const sent = how === "skill"
        ? await sendAndGoOn(session, "steer", () => submitSkillInput(session, skill, "and ANOTHER_LINE", "steer"))
        : await sendAndGoOn(session, how, async () => {
          // The reply must not go on, and end its run, before the message is in.
          await new Promise((resolve) => setTimeout(resolve, 60));
          return submitInput(session, "and ANOTHER_LINE", how === "followUp" ? "followUp" : "steer");
        });
      assert.deepEqual([session.state.paused, session.freeze.frozen()], [false, false], "the pause is over");
      await first.wait(BACKGROUND_CONTEXT);
      await sent.wait(BACKGROUND_CONTEXT);
      const bodies = stand.bodies().map((body) => JSON.stringify(body.messages));
      const read = bodies.findIndex((body) => body.includes("ANOTHER_LINE"));
      assert.equal(read, 1, "the next request has the line");
      if (how === "skill") assert.match(bodies[read], /PROBE_PAGE.*ANOTHER_LINE/);
      assert.equal(bodies[read].includes("forty-two."), how !== "now", "whether the held reply went on to its end");
      assert.equal(stand.requests(), read + 1, "nothing is asked twice, and no model is unloaded");
    } finally {
      await closeLiveSession(session);
      await stand.close();
      await cleanup();
    }
  });
}

// Breaks caught: the end of the pause sent the queue on by itself, and the new line waited for a whole reply to the old
// one. And a skill's page was waited for, but its run was stopped, so nothing was sent any more.
test("a message sent now, while a reply is held and another message waits, is read at once together with that one", async () => {
  const { root, brain, cleanup } = await fixture();
  const stand = await pausedServer(["The answer is "], ["forty-two."]);
  const ref = { provider: "llama-swap", modelId: "ByteShape" };
  const models = configuredModels({ version: 1, model: "llama-swap/ByteShape", llamaSwapEndpoint: stand.endpoint }, ref);
  const session = await openLiveSession({ root, brain, models, model: ref });
  try {
    await submitInput(session, "what is the answer?");
    await waitUntil(() => session.freeze.live(), "the response body");
    const skill = { name: "probe", description: "", path: join(root, "SKILL.md"), body: "PROBE_PAGE" };
    const waiting = await submitSkillInput(session, skill, "WAITING_LINE", "followUp");
    await togglePause(session);
    const sent = await sendAndGoOn(session, "now", () => submitInput(session, "NEW_LINE", "steer"));
    await Promise.all([waiting.wait(BACKGROUND_CONTEXT), sent.wait(BACKGROUND_CONTEXT)]);
    assert.match(JSON.stringify(stand.bodies()[1].messages), /PROBE_PAGE.*WAITING_LINE.*NEW_LINE/);
  } finally {
    await closeLiveSession(session);
    await stand.close();
    await cleanup();
  }
});

// Breaks caught: as above, and a line sent in the moment of the pause started the agent on a state block without it.
for (const [when, atOnce] of [["during a pause", false], ["in the same moment as the pause", true]]) {
  test(`a message sent ${when} that stopped a tool call is in the next request, with the message that waited`, async () => {
    const { root, brain, cleanup } = await fixture();
    const { faux, models, captured, ref } = fauxSetup();
    const answer = (name, args) => (context) => { captured.push(structuredClone(context.messages)); return fauxAssistantMessage([fauxToolCall(name, args, { id: `call-${captured.length}` })], { stopReason: "toolUse" }); };
    faux.setResponses([answer("bash", { command: "touch .command-began; exec sleep 5" }), answer("sleep", {}), answer("sleep", {})]);
    const session = await openLiveSession({ root, brain, models, model: ref });
    try {
      await submitInput(session, "start");
      await waitUntil(() => existsSync(join(root, ".command-began")), "the command");
      const waiting = await submitInput(session, "WAITING_LINE", "followUp");
      const pause = togglePause(session);
      if (!atOnce) assert.equal((await pause).interrupted, true);
      const sent = await sendAndGoOn(session, "steer", () => submitInput(session, "NEW_LINE", "steer"));
      await pause;
      await Promise.all([waiting.wait(BACKGROUND_CONTEXT), sent.wait(BACKGROUND_CONTEXT)]);
      await waitForRunEnd(session);
      assert.equal(session.state.paused, false);
      assert.match(JSON.stringify(captured[1]), /WAITING_LINE.*NEW_LINE/);
      assert.equal(captured.length, 2, "nothing else was asked");
    } finally {
      await stopAllJobs(session.jobs);
      await closeLiveSession(session).catch(() => undefined);
      await cleanup();
    }
  });
}

// Break caught: the stream broke before pi knew that the run was stopped, so llama-swap was asked to unload the model.
test("a held reply that is let go of breaks off only once its request is aborted", async () => {
  const freeze = createStreamFreeze();
  const request = new AbortController();
  const open = async () => new Response(new ReadableStream({ start: (body) => body.enqueue(new Uint8Array([1])) }));
  const models = { stream: (_model, _context, options) => options.fetch("http://127.0.0.1/", { signal: request.signal }), streamSimple: () => undefined, getModel: () => undefined };
  const response = await freeze.gate(models).stream({}, {}, { fetch: open });
  const reader = response.body.getReader();
  await reader.read();
  assert.equal(freeze.freeze(), true);
  const broken = reader.read().then(() => "went on", () => request.signal.aborted);
  freeze.abandon();
  await new Promise((resolve) => setTimeout(resolve, 30));
  request.abort();
  assert.equal(await broken, true);
});

test("a message sent during a pause that holds nothing ends the pause and is the one thing the agent starts on", async () => {
  const { root, brain, cleanup } = await fixture();
  const stand = await pausedServer(["first "], ["answer"]);
  const ref = { provider: "llama-swap", modelId: "ByteShape" };
  const models = configuredModels({ version: 1, model: "llama-swap/ByteShape", llamaSwapEndpoint: stand.endpoint }, ref);
  const session = await openLiveSession({ root, brain, models, model: ref });
  try {
    stand.release();
    assert.equal((await togglePause(session)).held, false);
    // As after a pause that cut a run off: without a message the end of the pause sends a state block.
    session.state.cutByPause = true;
    await assert.rejects(sendAndGoOn(session, "steer", async () => { throw new Error("no such skill"); }), /no such skill/);
    assert.deepEqual([session.state.paused, session.state.cutByPause], [true, true], "a message that was not sent leaves the pause");
    await (await sendAndGoOn(session, "steer", () => submitInput(session, "ONLY_LINE", "steer"))).wait(BACKGROUND_CONTEXT);
    assert.equal(session.state.paused, false);
    assert.match(JSON.stringify(stand.bodies()[0].messages), /ONLY_LINE/);
    const asked = stand.bodies().length;
    assert.equal((await sessionTranscript(session)).filter((entry) => JSON.stringify(entry).includes("ONLY_LINE")).length, 1);
    assert.equal(stateTextsOf((await sessionTranscript(session)).flatMap((entry) => entry.model ?? [])).filter((text) => text.startsWith("<carto-state>")).length, 1, "the message's own state block and no other");
    // The next pause cuts nothing off, so its end sends nothing.
    await togglePause(session);
    await togglePause(session);
    await waitForRunEnd(session);
    assert.equal(stand.bodies().length, asked, "the message took up the work that was cut off");
  } finally {
    await closeLiveSession(session);
    await stand.close();
    await cleanup();
  }
});

test("two messages sent at once each keep any block attached to their own message", async () => {
  const { root, brain, cleanup } = await fixture();
  const { faux, models, captured, factory, ref } = fauxSetup();
  faux.setResponses([
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "s1" })], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "s2" })], { stopReason: "toolUse" })),
  ]);
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
  try {
    const [one, two] = await Promise.all([submitInput(session, "alpha"), submitInput(session, "beta")]);
    await one.wait(BACKGROUND_CONTEXT);
    await two.wait(BACKGROUND_CONTEXT);
    await waitForRunEnd(session);
    prefixStable(captured);
    for (const [index, messages] of captured.entries()) assertBlocksAttached(messages, `request ${index + 1}`);
    const wire = captured.at(-1).filter((message) => message.role === "user");
    const order = wire.map((message) => joinText(message.content));
    assert.ok(order.some((text) => text.includes("alpha")) && order.some((text) => text.includes("beta")));
    assert.ok(order.findIndex((text) => text.includes("alpha")) < order.findIndex((text) => text.includes("beta")), "the messages keep their order");
    assert.ok(stateTextsOf(captured.at(-1)).length >= 1, "the run that began on the person's word began with a block");
  } finally {
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

test("a collapse carries the person's queued message, under the C its record has then, and never a queued wake or block", async () => {
  const { root, brain, cleanup } = await fixture();
  const { faux, models, captured, ref, factory } = fauxSetup();
  const held = heldCommand(root);
  faux.setResponses([
    factory(() => fauxAssistantMessage([fauxToolCall("bash", { command: held.command }, { id: "slow" })], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "s1" })], { stopReason: "toolUse" })),
  ]);
  const opts = { root, brain, models, model: ref, person: "OracleToes" };
  const session = await openLiveSession(opts);
  let next;
  try {
    await submitInput(session, "working");
    await held.begun();
    await session.conversation.submit({ type: "input", content: "<carto-state-delta>\ncontext fill: ~1%\n</carto-state-delta>", whenBusy: "followUp" }, BACKGROUND_CONTEXT);
    await submitInput(session, "a real follow-up", "followUp");
    const outcome = await collapseLiveSession(session, opts, "test", {}, { automatic: true, trigger: "automatic" });
    next = outcome.session;
    assert.equal(outcome.carried, 1, "only the person's follow-up is carried");
    await waitForRunEnd(next);
    const texts = (await next.conversation.context(BACKGROUND_CONTEXT)).messages.filter((message) => message.role === "user").map((message) => userText(message.content));
    assert.ok(texts.includes("a real follow-up"));
    assert.ok(!texts.some((text) => text.startsWith("<carto-state-delta>")), "the delta did not become a person's message");
    const current = await brain.read();
    assert.deepEqual(current.chat.filter((record) => record.author === "user").map((record) => record.text), ["working", "a real follow-up"]);
    const record = current.chat.find((candidate) => candidate.text === "a real follow-up");
    const handle = handleOf(current.handles, "chat", record.id);
    const carried = captured.at(-1).find((message) => message.role === "user" && Array.isArray(message.content) && message.content.at(-1).text === "a real follow-up");
    assert.ok(carried, "the carried message reached the model");
    assert.ok(carried.content.at(-2).text.startsWith(`${handle} [OracleToes] — `), "it carries the handle the new generation gave its record");
    const collapse = createTools({ root, brain, session: next.state }).find((tool) => tool.name === "collapse");
    await collapse.execute({ message: "m", next: "n", keep: [], archive: [], delete: [handle] }, { now: Date.now, callId: "call-delete" }, BACKGROUND_CONTEXT);
    assert.equal((await brain.read()).chat.find((candidate) => candidate.id === record.id).mark.action, "delete");
  } finally {
    await stopAllJobs(session.jobs);
    await closeLiveSession(next ?? session).catch(() => undefined);
    await cleanup();
  }
});

test("a render failure never stops a run from starting: resume, a person's message and a wake carry a block that says state is unavailable", async () => {
  const { root, brain, cleanup } = await fixture();
  let clock = 1_700_000_000_000;
  const timers = [];
  let notifyRest;
  const restArmed = new Promise((resolve) => { notifyRest = resolve; });
  const setTimer = (callback, delayMs) => {
    const timer = { due: clock + delayMs, callback };
    timers.push(timer);
    if (delayMs === 600_000) notifyRest();
    return () => { const at = timers.indexOf(timer); if (at >= 0) timers.splice(at, 1); };
  };
  const { faux, models, captured, ref } = fauxSetup();
  const realRead = brain.read.bind(brain);
  let broken = false;
  brain.read = async (...args) => { if (broken) throw new Error("brain unreadable"); return realRead(...args); };
  const respond = (build) => (context) => { broken = false; captured.push(structuredClone(context.messages)); return build(); };
  faux.setResponses([
    respond(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "s1" })], { stopReason: "toolUse" })),
    respond(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "s2" })], { stopReason: "toolUse" })),
    respond(() => fauxAssistantMessage([fauxToolCall("sleep", { seconds: 600 }, { id: "rest" })], { stopReason: "toolUse" })),
    respond(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "s3" })], { stopReason: "toolUse" })),
  ]);
  const session = await openLiveSession({ root, brain, models, model: ref, now: () => clock, setTimer });
  try {
    broken = true;
    const started = await resumeSession(session);
    await started.submission.wait(BACKGROUND_CONTEXT);
    await waitForRunEnd(session);
    assert.match(stateTextsOf(captured[0])[0], /^<carto-state>\nstate unavailable: .*brain unreadable/, "a resume with an unreadable state still starts, saying so");
    broken = true;
    await (await submitInput(session, "hello")).wait(BACKGROUND_CONTEXT);
    await waitForRunEnd(session);
    assert.equal(captured.length, 2, "the person's message started a run");
    assert.ok(stateTextsOf(captured[1]).some((text) => text.includes("state unavailable")));
    await (await submitInput(session, "rest now")).wait(BACKGROUND_CONTEXT);
    await restArmed;
    broken = true;
    const rest = (await session.harness.inspect(BACKGROUND_CONTEXT)).tasks.find((task) => task.record.kind === "carto.sleep");
    const timer = timers.find((candidate) => candidate.due === clock + 600_000);
    clock = timer.due;
    timer.callback();
    await session.harness.waitForTask(rest.record.id, BACKGROUND_CONTEXT);
    await waitForRunEnd(session);
    assert.equal(captured.length, 4, "the wake started a run despite the failed render");
    assert.ok(stateTextsOf(captured[3]).at(-1).includes("state unavailable"), "the wake's turn says state is unavailable");
    const inspection = await session.harness.inspect(BACKGROUND_CONTEXT);
    assert.ok(!inspection.tasks.some((task) => task.record.kind === "carto.sleep" && task.state.kind !== "terminal"), "the rest completed and is not left set");
  } finally {
    brain.read = realRead;
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

test("apply-now removes only the selected work row from the prompt, view and later sweep; its siblings keep their identity, equal text included", async () => {
  const { root, brain, cleanup } = await fixture();
  const { models, ref } = fauxSetup();
  const session = await openLiveSession({ root, brain, models, model: ref });
  const sweep = () => readGenerationEphemera(generationPaths(root, session.generation).store, session.generation);
  try {
    await session.conversation.submit({ type: "write", entry: { kind: "test.work", model: [fauxAssistantMessage([
      { type: "thinking", thinking: "remove this thought" }, fauxText("same"), fauxText("same"), fauxText("last"),
    ])] } }, BACKGROUND_CONTEXT);
    const entry = (await sessionTranscript(session)).find((item) => item.kind === "test.work");
    const id = (key) => ephemeralItemId(session.generation, entry.id, key);
    const parts = async () => (await sessionTranscript(session)).find((item) => item.id === entry.id).partKeys;
    // A pinned row that is not the selected one stays, though its text is the same.
    await brain.apply({ kind: "ephemeral.pin", item: { id: id("x1"), kind: "plainText", text: "same", pinned: "user", createdAt: Date.now() } }, Date.now());

    assert.equal(await applyOmitNow(session, id("t0")), true);
    assert.equal(await applyOmitNow(session, id("x0")), true);
    assert.deepEqual(await parts(), ["x1", "x2"]);
    assert.deepEqual((await sweep()).filter((item) => item.id.startsWith(id(""))).map((item) => [item.id, item.ephemeral.text]), [[id("x1"), "same"], [id("x2"), "last"]]);

    assert.equal(await applyOmitNow(session, id("x2")), true);
    assert.deepEqual(await parts(), ["x1"]);
    const view = await session.conversation.context(BACKGROUND_CONTEXT);
    assert.ok(!JSON.stringify(view.messages).includes("remove this thought") && !JSON.stringify(view.messages).includes("last"));
    assert.ok(JSON.stringify(view.messages).includes("same"));
    assert.ok(JSON.stringify(view.entries).includes("remove this thought"), "the store remains append-only");
    assert.deepEqual((await sweep()).filter((item) => item.id.startsWith(id(""))).map((item) => item.id), [id("x1")]);
  } finally {
    await closeLiveSession(session);
    await cleanup();
  }
});

test("a footer-carrying result: the editor shows its content, the stored footer stays, and the sweep, the pin and the next head hold none", async () => {
  const { root, brain, cleanup } = await fixture();
  const { models, ref } = fauxSetup();
  const options = { root, brain, models, model: ref };
  let session = await openLiveSession(options);
  const footer = "<carto-state-delta>\ncontext fill: ~10%\n</carto-state-delta>";
  try {
    await session.conversation.submit({ type: "write", entry: { kind: "test.foot-work", model: [fauxAssistantMessage([fauxToolCall("bash", { command: "ls" }, { id: "foot-call" })], { stopReason: "toolUse" })] } }, BACKGROUND_CONTEXT);
    await session.conversation.submit({ type: "write", entry: { kind: "test.foot-result", model: [{
      role: "toolResult", toolCallId: "foot-call", toolName: "bash", isError: false, timestamp: Date.now(),
      content: [{ type: "text", text: "first" }, { type: "text", text: `second\n${footer}` }],
      details: { cartoFooter: { version: 4 } },
    }] } }, BACKGROUND_CONTEXT);
    const entries = await sessionTranscript(session);
    const result = entries.find((item) => item.kind === "test.foot-result");
    const resultId = ephemeralItemId(session.generation, result.id, "r");
    const pinItems = promptItemsOf(entries, session.generation);
    assert.equal(pinItems.find((item) => item.kind === "result").item.text, "first\nsecond", "a pin takes the content, not the footer");
    const snapshot = await readLiveWorkEdit(session, resultId);
    assert.equal(snapshot.text, "first\nsecond");
    assert.ok(snapshot.expected.includes("carto-state-delta"), "the expected bytes are the stored ones, footer included");
    const swept = await readGenerationEphemera(generationPaths(root, session.generation).store, session.generation);
    const before = swept.find((item) => item.id === resultId).ephemeral;
    assert.equal(before.text, "first\nsecond");
    assert.ok(!JSON.stringify(before.model).includes("carto-state-delta") && !JSON.stringify(before.model).includes("cartoFooter"), "restore payload has no footer");
    await editLiveWork(session, snapshot, "edited");
    const stored = (await session.conversation.context(BACKGROUND_CONTEXT)).messages.find((m) => m.role === "toolResult");
    assert.deepEqual(stored.content, [{ type: "text", text: `edited\n${footer}` }], "the stored footer is kept on write-back");
    await assert.rejects(editLiveWork(session, snapshot, "again"), /changed/, "the expected-bytes check still works");
    const again = await readLiveWorkEdit(session, resultId);
    assert.equal(again.text, "edited");

    // Pinned: the edit changes the pin too, and neither the pin nor the head it goes into gets the footer.
    await brain.apply({ kind: "ephemeral.pin", item: { id: resultId, kind: "toolResult", text: "edited", createdAt: 1, pinned: "user" } }, 1);
    await editLiveWork(session, await readLiveWorkEdit(session, resultId), "PINNED EDIT");
    assert.equal((await brain.read()).ephemera[0].text, "PINNED EDIT", "the pin holds the edited content only");
    const pinned = (await session.conversation.context(BACKGROUND_CONTEXT)).messages.find((m) => m.role === "toolResult");
    assert.deepEqual(pinned.content, [{ type: "text", text: `PINNED EDIT\n${footer}` }]);
    assert.equal((await readLiveWorkEdit(session, resultId)).text, "PINNED EDIT", "the editor reopens without a pin mismatch");
    session = (await collapseLiveSession(session, options, "pin foot")).session;
    const head = readFileSync(session.markdownPath, "utf8");
    assert.match(head, /PINNED EDIT/);
    assert.ok(!head.includes("carto-state-delta"), "no footer in the head");
  } finally {
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

test("live work edits keep identities across further edits, removal, reopening and sweep", async () => {
  const { root, brain, cleanup } = await fixture();
  const { models, ref } = fauxSetup();
  let session = await openLiveSession({ root, brain, models, model: ref });
  try {
    await session.conversation.submit({ type: "write", entry: { kind: "test.edit-work", model: [fauxAssistantMessage([
      fauxText("same"), fauxText("same"), fauxToolCall("read", { path: "old" }, { id: "edit-call" }),
    ], { stopReason: "toolUse" })] } }, BACKGROUND_CONTEXT);
    await session.conversation.submit({ type: "write", entry: { kind: "test.edit-result", model: [{
      role: "toolResult", toolCallId: "edit-call", toolName: "read", content: [{ type: "text", text: "old result" }], isError: false, timestamp: Date.now(),
    }] } }, BACKGROUND_CONTEXT);
    const entries = await sessionTranscript(session);
    const entry = entries.find((item) => item.kind === "test.edit-work");
    const result = entries.find((item) => item.kind === "test.edit-result");
    const id = (key) => ephemeralItemId(session.generation, entry.id, key);
    const resultId = ephemeralItemId(session.generation, result.id, "r");
    const stale = await readLiveWorkEdit(session, id("x1"));
    await editLiveWork(session, stale, "changed sibling");
    await assert.rejects(editLiveWork(session, stale, "stale"), /changed/);
    await editLiveWork(session, await readLiveWorkEdit(session, id("c2")), '{"path":"new"}');
    await assert.rejects(editLiveWork(session, await readLiveWorkEdit(session, id("c2")), "[]"), /JSON object/);
    await editLiveWork(session, await readLiveWorkEdit(session, resultId), "new result");
    assert.equal(await applyOmitNow(session, id("x0")), true);
    await closeLiveSession(session);
    session = await openLiveSession({ root, brain, models, model: ref });
    const current = (await sessionTranscript(session)).find((item) => item.kind === "test.edit-work");
    assert.deepEqual(current.partKeys, ["x1", "c2"]);
    assert.equal(current.model[0].content[0].text, "changed sibling");
    const swept = await readGenerationEphemera(generationPaths(root, session.generation).store, session.generation);
    assert.ok(!swept.some((item) => item.id === id("x0")));
    assert.equal(swept.find((item) => item.id === id("x1")).ephemeral.text, "changed sibling");
    const saved = swept.find((item) => item.id === resultId).ephemeral.model;
    assert.equal(saved[0].content[0].arguments.path, "new");
    assert.equal(saved[1].content[0].text, "new result");
  } finally {
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

test("pinned live work edits update both the contribution and pin and recover after interruption", async () => {
  const { root, brain, cleanup } = await fixture();
  const { models, ref } = fauxSetup();
  const options = { root, brain, models, model: ref };
  let session = await openLiveSession(options);
  try {
    await session.conversation.submit({ type: "write", entry: { kind: "test.pinned", model: [fauxAssistantMessage([fauxText("first"), fauxText("second")])] } }, BACKGROUND_CONTEXT);
    const entry = (await sessionTranscript(session)).find((item) => item.kind === "test.pinned");
    const id = ephemeralItemId(session.generation, entry.id, "x1");
    const pin = { id, kind: "plainText", text: "second", createdAt: 1, pinned: "user" };
    await brain.apply({ kind: "ephemeral.pin", item: pin }, 1);
    const snapshot = await readLiveWorkEdit(session, id);
    await editLiveWork(session, snapshot, "changed");
    assert.equal((await brain.read()).ephemera[0].text, "changed");
    let current = (await sessionTranscript(session)).find((item) => item.id === entry.id);
    assert.deepEqual(current.partKeys, ["x0", "x1"]);
    assert.equal(current.model[0].content[1].text, "changed");
    const next = await readLiveWorkEdit(session, id);
    const messages = JSON.parse(next.expected);
    messages[0].content[1].text = "recovered";
    const journal = { kind: "work", operation: "work-recovery", generation: session.generation, entryId: entry.id, itemId: id, before: next.expected, messages, partJson: JSON.stringify(messages[0].content[1]) };
    await brain.beginWorkEdit(journal, next.pin, "recovered");
    await closeLiveSession(session);
    session = await openLiveSession(options);
    current = (await sessionTranscript(session)).find((item) => item.id === entry.id);
    assert.equal(current.model[0].content[1].text, "recovered");
    assert.deepEqual(current.partKeys, ["x0", "x1"]);
    assert.equal((await brain.read()).ephemera[0].text, "recovered");
    assert.equal(await brain.readPendingEdit(), undefined);
    const swept = await readGenerationEphemera(generationPaths(root, session.generation).store, session.generation);
    assert.equal(swept.find((item) => item.id === id).ephemeral.text, "recovered");
  } finally { await closeLiveSession(session).catch(() => undefined); await cleanup(); }
});

test("restored person messages can be edited without losing image parts", async () => {
  const { root, brain, cleanup } = await fixture();
  const { models, ref } = fauxSetup();
  const session = await openLiveSession({ root, brain, models, model: ref });
  try {
    await session.conversation.submit({ type: "write", entry: { kind: "carto.restored", model: [{
      role: "user", content: [{ type: "text", text: "old" }, { type: "image", data: "YWJj", mimeType: "image/png" }], timestamp: Date.now(),
    }] } }, BACKGROUND_CONTEXT);
    const entry = (await sessionTranscript(session)).find((item) => item.kind === "carto.restored");
    const id = ephemeralItemId(session.generation, entry.id, "x0");
    await editLiveWork(session, await readLiveWorkEdit(session, id), "edited");
    const content = (await sessionTranscript(session)).find((item) => item.id === entry.id).model[0].content;
    assert.deepEqual(content.map((part) => part.type), ["text", "image"]);
    assert.equal(content[0].text, "edited");
    const swept = await readGenerationEphemera(generationPaths(root, session.generation).store, session.generation);
    assert.equal(swept.find((item) => item.id === id).ephemeral.model[0].content[1].data, "YWJj");
  } finally { await closeLiveSession(session); await cleanup(); }
});

test("the head stays byte-identical across Brain writes and a projection read failure", async () => {
  const { root, brain, cleanup } = await fixture();
  const { faux, models, captured, factory, ref } = fauxSetup();
  faux.setResponses([
    factory(() => fauxAssistantMessage([fauxToolCall("chat", { text: "first note" }, { id: "call-head-1" })], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "call-head-2" })], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxToolCall("chat", { text: "second note" }, { id: "call-head-3" })], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "call-head-4" })], { stopReason: "toolUse" })),
  ]);
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes", now: () => 1_700_000_000_000 });
  // The head as pi carries it: every system entry's sections and tool set.
  const headOf = (messages) => JSON.stringify(
    messages.filter((message) => message.role === "system").map((message) => ({ sections: message.sections, tools: message.toolsAdded })),
  );
  try {
    const first = await submitInput(session, "first turn");
    await first.wait(BACKGROUND_CONTEXT);
    const head = headOf(captured[0]);
    const markdown = generationPaths(root, session.generation).markdown;
    const projection = readFileSync(markdown, "utf8");
    const system = captured[0].find((message) => message.role === "system" && message.sections?.["carto-instructions"] !== undefined);
    assert.match(system?.sections["carto-instructions"], /OracleToes/);
    assert.equal(system.sections["carto-context"], undefined, "the varying projection is outside the checkpointable system turn");
    const firstUser = captured[0].find((message) => message.role === "user");
    assert.ok(joinText(firstUser.content).startsWith(`<carto-frozen-context>\n${projection}\n</carto-frozen-context>\n\n`), "the model receives the frozen bytes before the person's turn");

    // The projection file goes away: the next read must keep the shown bytes,
    // not re-project the Brain (which the agent has since written to).
    chmodSync(markdown, 0o644);
    rmSync(markdown);

    const second = await submitInput(session, "second turn");
    await second.wait(BACKGROUND_CONTEXT);
    assert.equal(headOf(captured.at(-1)), head, "the system is byte-identical across Brain writes and a projection read failure");
    assert.ok(joinText(captured.at(-1).find((message) => message.role === "user").content).startsWith(`<carto-frozen-context>\n${projection}\n</carto-frozen-context>\n\n`), "the same frozen projection remains on the wire");
  } finally {
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

test("applying Chat actions removes only the selected live person or agent contribution", async () => {
  const { root, brain, cleanup } = await fixture();
  const { faux, models, factory, ref } = fauxSetup();
  faux.setResponses([
    factory(() => fauxAssistantMessage([
      fauxText("keep this sibling"),
      fauxToolCall("chat", { text: "same agent answer" }, { id: "chat-first" }),
      fauxToolCall("chat", { text: "same agent answer" }, { id: "chat-second" }),
    ], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "stop-first" })], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "stop-second" })], { stopReason: "toolUse" })),
  ]);
  let session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
  try {
    await (await submitInput(session, [{ type: "text", text: "same " }, { type: "text", text: "question" }])).wait(BACKGROUND_CONTEXT);
    await (await submitInput(session, "same question")).wait(BACKGROUND_CONTEXT);
    const people = (await brain.read()).chat.filter((record) => record.author === "user");
    assert.equal(people.length, 2);
    let entries = await sessionTranscript(session);
    let bindings = personChatBindings(entries, (await brain.read()).chat, new Set());
    const first = entries.find((entry) => bindings.get(entry.id) === people[0].id);
    const second = entries.find((entry) => bindings.get(entry.id) === people[1].id);
    assert.ok(first && second && first.id !== second.id, "equal text has separate durable identities");

    assert.equal(await applyRecordActionNow(session, brain, root, "chat", people[1].id, "delete"), true);
    entries = await sessionTranscript(session);
    assert.equal(entries.find((entry) => entry.id === second.id).model.length, 0);
    assert.equal(entries.find((entry) => entry.id === first.id).model[0].role, "user");
    assert.ok((await brain.read()).chat.some((record) => record.id === people[0].id));
    assert.ok(!(await brain.read()).chat.some((record) => record.id === people[1].id));

    assert.equal(await applyRecordActionNow(session, brain, root, "chat", "chat:chat-first", "delete"), true);
    entries = await sessionTranscript(session);
    const model = JSON.stringify(entries.map((entry) => entry.model));
    assert.ok(!model.includes('"id":"chat-first"'));
    assert.ok(model.includes('"id":"chat-second"'));
    assert.ok(model.includes("keep this sibling"));
    assert.ok((await brain.read()).chat.some((record) => record.id === "chat:chat-second"));

    await closeLiveSession(session);
    session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
    entries = await sessionTranscript(session);
    bindings = personChatBindings(entries, (await brain.read()).chat, new Set());
    assert.equal(bindings.get(first.id), people[0].id, "identity survives reopening");
    assert.equal(await applyRecordActionNow(session, brain, root, "chat", people[0].id, "archive"), true);
    assert.equal((await sessionTranscript(session)).find((entry) => entry.id === first.id).model.length, 0);
    assert.ok((await brain.readArchive()).items.some((item) => item.record?.value?.id === people[0].id));
  } finally {
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

test("live Chat edits update the Brain, the exact Pi contribution and its pin", async () => {
  const { root, brain, cleanup } = await fixture();
  const { faux, models, factory, ref } = fauxSetup();
  faux.setResponses([
    factory(() => fauxAssistantMessage([fauxText("sibling"), fauxToolCall("chat", { text: "agent original" }, { id: "edit-chat-call" })], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "edit-chat-sleep" })], { stopReason: "toolUse" })),
  ]);
  const options = { root, brain, models, model: ref };
  let session = await openLiveSession(options);
  try {
    const head = readFileSync(session.markdownPath, "utf8");
    await (await submitInput(session, [{ type: "text", text: "person original" }, { type: "image", data: "YWJj", mimeType: "image/png" }])).wait(BACKGROUND_CONTEXT);
    let records = (await brain.read()).chat;
    const person = records.find((item) => item.author === "user");
    const agent = records.find((item) => item.id === "chat:edit-chat-call");
    const snapshot = await readLiveChatEdit(session, person);
    await assert.rejects(editLiveChat(session, snapshot, JSON.stringify({ ...person, author: "agent" }), Date.now()), /author cannot/);
    await editLiveChat(session, snapshot, JSON.stringify({ ...person, text: "person edited" }), Date.now());
    await assert.rejects(editLiveChat(session, snapshot, JSON.stringify({ ...person, text: "stale" }), Date.now()), /changed/);
    let agentSnapshot = await readLiveChatEdit(session, agent);
    assert.equal((await chatRecordForLiveWork(session, agentSnapshot.itemId)).id, agent.id);
    const pin = { id: agentSnapshot.itemId, kind: "toolCall", text: 'chat {"text":"agent original"}', entity: { callId: "edit-chat-call", tool: "chat" }, pinned: "user", createdAt: 1 };
    await brain.apply({ kind: "ephemeral.pin", item: pin }, Date.now());
    await assert.rejects(editLiveChat(session, agentSnapshot, JSON.stringify({ ...agent, text: "bad pin" }), Date.now()), /pin/);
    agentSnapshot = await readLiveChatEdit(session, agent);
    await editLiveChat(session, agentSnapshot, JSON.stringify({ ...agent, text: "agent edited" }), Date.now());
    records = (await brain.read()).chat;
    assert.equal(records.find((item) => item.id === agent.id).text, "agent edited");
    assert.equal((await brain.read()).ephemera[0].text, 'chat {"text":"agent edited"}');
    const entries = await sessionTranscript(session);
    const personContent = entries.find((item) => item.id === snapshot.entryId).model[0].content;
    assert.match(personContent[0].text, /^<carto-state>\n[\s\S]*<\/carto-state>\n\n$/, "the block part survives the edit, with its separator");
    assert.ok(personContent[1].text.startsWith(`C1 [${userInfo().username}] — `), "and so does the Chat stamp, in the launching account's name");
    assert.equal(personContent[2].text, "person edited", "the edit lands on the person's text");
    assert.equal(personContent[3].data, "YWJj");
    const agentEntry = entries.find((item) => item.id === agentSnapshot.entryId);
    assert.equal(agentEntry.model[0].content[0].text, "sibling");
    assert.equal(agentEntry.model[0].content[1].arguments.text, "agent edited");
    assert.deepEqual(agentEntry.partKeys, ["x0", "c1"]);
    assert.equal(readFileSync(session.markdownPath, "utf8"), head, "frozen bytes stay unchanged");
    session = (await collapseLiveSession(session, options, "edit test")).session;
    assert.match(readFileSync(session.markdownPath, "utf8"), /person edited/);
    assert.match(readFileSync(session.markdownPath, "utf8"), /agent edited/);
    assert.ok(!(await brain.readArchive()).items.some((item) => item.ephemeral?.text === "person edited"));
  } finally { await closeLiveSession(session).catch(() => undefined); await cleanup(); }
});

test("Chat edit journal recovers an interrupted cross-store write and legacy identity", async () => {
  const { root, brain, cleanup } = await fixture();
  const { models, ref } = fauxSetup();
  const options = { root, brain, models, model: ref };
  let session = await openLiveSession(options);
  try {
    const record = { id: "legacy-person", author: "user", text: "legacy text", createdAt: 10, updatedAt: 10 };
    await brain.apply({ kind: "chat.record", record }, 10);
    await session.conversation.submit({ type: "write", entry: { kind: "legacy", model: [{ role: "user", content: "legacy text", timestamp: 10 }] } }, BACKGROUND_CONTEXT);
    const snapshot = await readLiveChatEdit(session, record);
    const messages = JSON.parse(snapshot.before);
    messages[0].content = "recovered text";
    const journal = { operation: "recovery-test", generation: session.generation, entryId: snapshot.entryId, itemId: snapshot.itemId, recordId: record.id, before: snapshot.before, messages };
    await brain.beginChatEdit(journal, record, JSON.stringify({ ...record, text: "recovered text" }), 20);
    await assert.rejects(brain.apply({ kind: "chat.update", id: record.id, text: "wrong", updatedAt: 21 }, 21), /awaiting recovery/);
    await closeLiveSession(session);
    session = await openLiveSession(options);
    assert.equal(await brain.readPendingEdit(), undefined);
    assert.equal((await brain.read()).chat[0].text, "recovered text");
    let entries = await sessionTranscript(session);
    assert.equal(entries.find((item) => item.id === snapshot.entryId).model[0].content, "recovered text");
    assert.equal(personChatBindings(entries, (await brain.read()).chat, new Set()).get(snapshot.entryId), record.id);
    assert.equal(entries.filter((item) => item.kind === "carto.edit-chat").length, 1);
    const updated = (await brain.read()).chat[0];
    const next = await readLiveChatEdit(session, updated);
    const secondMessages = JSON.parse(next.before);
    secondMessages[0].content = "already placed";
    const secondJournal = { operation: "already-placed", generation: session.generation, entryId: next.entryId, itemId: next.itemId, recordId: updated.id, before: next.before, messages: secondMessages };
    await brain.beginChatEdit(secondJournal, updated, JSON.stringify({ ...updated, text: "already placed" }), 30);
    await session.conversation.submit({ type: "write", requestId: "carto.edit-chat:already-placed", entry: {
      kind: "carto.edit-chat", data: { operation: "already-placed", entry: String(next.entryId), item: next.itemId, recordId: updated.id },
      edits: [{ target: next.entryId, action: "replace", messages: secondMessages }],
    } }, BACKGROUND_CONTEXT);
    await closeLiveSession(session);
    session = await openLiveSession(options);
    entries = await sessionTranscript(session);
    assert.equal(entries.filter((item) => item.kind === "carto.edit-chat").length, 2);
    assert.equal(entries.find((item) => item.id === next.entryId).model[0].content, "already placed");
    assert.equal(await brain.readPendingEdit(), undefined);
  } finally { await closeLiveSession(session).catch(() => undefined); await cleanup(); }
});

test("Chat edit recovery preserves a conflicting contribution instead of overwriting it", async () => {
  const { root, brain, cleanup } = await fixture();
  const { models, ref } = fauxSetup();
  const options = { root, brain, models, model: ref };
  const session = await openLiveSession(options);
  try {
    const record = { id: "conflict-person", author: "user", text: "original", createdAt: 1, updatedAt: 1 };
    await brain.apply({ kind: "chat.record", record }, 1);
    await session.conversation.submit({ type: "write", entry: { kind: "legacy", model: [{ role: "user", content: "original", timestamp: 1 }] } }, BACKGROUND_CONTEXT);
    const snapshot = await readLiveChatEdit(session, record);
    const message = { role: "user", content: "desired", timestamp: 1 };
    const journal = { operation: "conflict-test", generation: session.generation, entryId: snapshot.entryId, itemId: snapshot.itemId, recordId: record.id, before: snapshot.before, messages: [message] };
    await brain.beginChatEdit(journal, record, JSON.stringify({ ...record, text: "desired" }), 2);
    await session.conversation.submit({ type: "write", entry: { kind: "external.change", edits: [{ target: snapshot.entryId, action: "replace", messages: [{ ...message, content: "someone else" }] }] } }, BACKGROUND_CONTEXT);
    await closeLiveSession(session);
    await assert.rejects(openLiveSession(options), /conflicts with the live context/);
    assert.equal((await brain.readPendingEdit()).operation, "conflict-test");
    assert.equal((await brain.read()).chat[0].text, "desired");
  } finally { await closeLiveSession(session).catch(() => undefined); await cleanup(); }
});

// ---------- §4.1: a Brain record's action applies now, and the head follows ----------

test("applying a Brain record's mark now moves it out and re-freezes the head, with no collapse", async () => {
  const { root, brain, cleanup } = await fixture();
  const { models, ref } = fauxSetup();
  // Two notes, written before the session opens, so the frozen head is built
  // with both of them in it — the state the person is looking at.
  await brain.apply(
    {
      kind: "atlas.upsert",
      node: { id: "a1", title: "First note", text: "the first understanding", links: [], attachments: [], createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000 },
    },
    1_700_000_000_000,
  );
  await brain.apply(
    {
      kind: "atlas.upsert",
      node: { id: "a2", title: "Second note", text: "the second understanding", links: [], attachments: [], createdAt: 1_700_000_001_000, updatedAt: 1_700_000_001_000 },
    },
    1_700_000_001_000,
  );
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
  try {
    const before = await brain.read();
    const secondHandle = handleOf(before.handles, "atlas", "a2");
    assert.ok(secondHandle !== undefined, "the second note has a handle");
    const headBefore = readFileSync(session.markdownPath, "utf8");
    assert.ok(headBefore.includes("First note") && headBefore.includes("Second note"), "the frozen head holds both notes");

    // §4.1: the act applied now. The record leaves the Brain and the head is
    // re-frozen for the generation that is still open, so the person is shown
    // the prompt the model now reads.
    assert.equal(await applyRecordActionNow(session, brain, root, "atlas", "a1", "archive"), true);
    const after = await brain.read();
    assert.equal(after.atlas.length, 1, "the record left the Brain");
    assert.equal(handleOf(after.handles, "atlas", "a2"), secondHandle, "and the surviving record kept its handle");
    assert.ok((await brain.readArchive()).items.some((item) => item.record?.kind === "atlas"), "it is in the archive");
    const headAfter = readFileSync(session.markdownPath, "utf8");
    assert.ok(!headAfter.includes("First note"), "so it is out of the head the model reads");
    assert.ok(headAfter.includes(`${secondHandle} Second note`), "and the rest of the head is still there, under the handle it had");

    // A rebuild, not a collapse: the generation did not move.
    assert.equal(session.state.generation, session.generation, "no rotation");
  } finally {
    await closeLiveSession(session);
    await cleanup();
  }
});

// ---------- §9: the pause holds the reply, it does not interrupt it ----------
//
// The gate lives at the provider's response body, so the only honest way to test
// it is over a real socket: a stand-in server writes half a reply, the pause
// lands, and the same HTTP response has to finish the sentence afterwards. The
// faux provider never calls `fetch`, so it cannot show any of this.

/** One chat-completions frame; `finish` closes the reply the way the server does. */
const frame = (delta, finish = null) =>
  `data: ${JSON.stringify({ id: "chat-1", object: "chat.completion.chunk", created: 1, model: "ByteShape", choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
const sse = (pieces, { finish = true } = {}) => {
  const body = pieces.map((piece) => frame({ content: piece })).join("");
  return finish ? `${body}${frame({}, "stop")}data: [DONE]\n\n` : body;
};

/**
 * A llama-swap stand-in. The first request is a reply that stops mid-sentence:
 * it writes `before` and waits to be released before writing `after`, so the
 * pause has a live body to hold. Later requests — the turns the harness starts
 * on its own — answer with `sleep`, which is how a turn honestly ends (§10);
 * without that a stand-in that never calls a tool answers forever.
 */
const pausedServer = async (before, after) => {
  let release;
  const held = new Promise((resolve) => {
    release = resolve;
  });
  const seen = [];
  const bodies = [];
  const server = createServer((request, response) => {
    if (request.method !== "POST") {
      response.writeHead(404);
      response.end();
      return;
    }
    const number = seen.length + 1;
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => { bodies.push(JSON.parse(body)); });
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
    if (number > 1) {
      // A turn that ends: one tool call and a finish.
      const call = { tool_calls: [{ index: 0, id: `call-${number}`, type: "function", function: { name: "sleep", arguments: "{}" } }] };
      response.write(frame({ role: "assistant", content: "" }));
      response.write(frame(call));
      // Strata with include_usage sends timings on the finish chunk, then
      // a separate usage-only chunk with no choices or timings.
      response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }], timings: { prompt_per_second: 125, predicted_per_second: 25, predicted_n: 20 } })}\n\ndata: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 20, total_tokens: 1020, prompt_tokens_details: { cached_tokens: 700 } } })}\n\ndata: [DONE]\n\n`);
      seen.push(`turn ${number}: sleep`);
      return;
    }
    seen.push("turn 1: the paused reply");
    // The opening frame, the first half of the sentence, and then the wait: the
    // reply is open and unfinished, which is what a pause needs to find.
    response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: null }, finish_reason: null }], prompt_progress: { total: 1000, cache: 700, processed: 850, time_ms: 1000 } })}\n\n`);
    response.write(sse(before, { finish: false }));
    void held.then(() => response.end(sse(after)));
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  return {
    endpoint: `http://127.0.0.1:${server.address().port}/v1`,
    release: () => release(),
    requests: () => seen.length,
    bodies: () => bodies,
    // Keep-alive sockets from the client would otherwise hold close() open.
    close: () => new Promise((done) => {
      server.closeAllConnections();
      server.close(done);
    }),
  };
};

test("autonomous resumes keep the frozen head and landed body in place across bash, reopen, and a later person message", async () => {
  const { root, brain, cleanup } = await fixture();
  const requests = [];
  const names = ["bash", "bash", "sleep", "bash", "sleep", "bash", "sleep"];
  const server = createServer((request, response) => {
    if (request.method !== "POST") { response.writeHead(404); response.end(); return; }
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      requests.push(JSON.parse(body));
      const name = names[requests.length - 1] ?? "sleep";
      const args = name === "bash" ? { command: `printf round${requests.length}` } : {};
      const call = { tool_calls: [{ index: 0, id: `cache-call-${requests.length}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] };
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(frame({ role: "assistant", content: "" }));
      response.write(frame(call));
      response.end(`${frame({}, "tool_calls")}data: [DONE]\n\n`);
    });
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const ref = { provider: "llama-swap", modelId: "ByteShape" };
  const models = configuredModels({ version: 1, model: "llama-swap/ByteShape", llamaSwapEndpoint: `http://127.0.0.1:${server.address().port}/v1` }, ref);
  const options = { root, brain, models, model: ref, person: "OracleToes" };
  let session = await openLiveSession(options);
  try {
    const started = await resumeSession(session);
    await started.submission.wait(BACKGROUND_CONTEXT);
    await waitForRunEnd(session);
    assert.equal(requests.length, 3);
    await closeLiveSession(session);
    session = await openLiveSession(options);
    const resumed = await resumeSession(session);
    await resumed.submission.wait(BACKGROUND_CONTEXT);
    await waitForRunEnd(session);
    assert.equal(requests.length, 5);
    await (await submitInput(session, "a later person message")).wait(BACKGROUND_CONTEXT);
    await waitForRunEnd(session);
    assert.equal(requests.length, 7);

    const frozen = joinText(requests[0].messages.find((message) => message.role === "user").content).split("<carto-state>")[0];
    assert.match(frozen, /<carto-frozen-context>/);
    for (const request of requests) {
      assert.deepEqual(request.tools, requests[0].tools);
      assert.equal(request.cache_prompt, true);
      assert.ok(joinText(request.messages.find((message) => message.role === "user").content).startsWith(frozen));
      assert.ok(!JSON.stringify(request.messages).includes("<carto-state/>"), "no marker reaches the model");
    }
    // The blocks are kept entries of the body (one per run start); nothing is
    // stripped or re-appended, so every request is a byte-identical extension
    // of the one before it, with nothing trailing.
    for (let index = 0; index < requests.length - 1; index += 1) {
      const previous = requests[index].messages;
      assert.deepEqual(requests[index + 1].messages.slice(0, previous.length), previous, `body changed after request ${index + 1}`);
      assert.ok(requests[index + 1].messages.length > previous.length, `request ${index + 2} adds to the body`);
    }
    const blockCount = (request) => request.messages.filter((message) => message.role === "user").map((message) => joinText(message.content)).join("\n").split(/^<carto-state>$/m).length - 1;
    assert.equal(blockCount(requests[0]), 1, "the first run start brought one block");
    assert.equal(blockCount(requests[6]), 2, "the resume and the resume after reopen each kept a full block; the person message brought a delta");
    const deltaCount = requests[6].messages.filter((message) => message.role === "user").map((message) => joinText(message.content)).join("\n").split(/^<carto-state-delta>$/m).length - 1;
    assert.ok(deltaCount >= 1, "the person message after the reopen carries a compact delta");
    assert.match(JSON.stringify(requests[2].messages), /round1/);
    assert.match(JSON.stringify(requests[6].messages), /a later person message/);
  } finally {
    await closeLiveSession(session).catch(() => undefined);
    await new Promise((resolveClose) => { server.closeAllConnections(); server.close(resolveClose); });
    await cleanup();
  }
});

test("collapse keeps the wire system prefix stable and orders unchanged projection regions ahead of changes", async () => {
  const { root, brain, cleanup } = await fixture();
  const requests = [];
  const server = createServer((request, response) => {
    if (request.method !== "POST") { response.writeHead(404); response.end(); return; }
    let body = "";
    request.on("data", (chunk) => { body += chunk; });
    request.on("end", () => {
      requests.push(JSON.parse(body));
      const call = { tool_calls: [{ index: 0, id: `sleep-${requests.length}`, type: "function", function: { name: "sleep", arguments: "{}" } }] };
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(frame({ role: "assistant", content: "" }));
      response.write(frame(call));
      response.end(`${frame({}, "tool_calls")}data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 1000, completion_tokens: 10, total_tokens: 1010, prompt_tokens_details: { cached_tokens: 321 } } })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const endpoint = `http://127.0.0.1:${server.address().port}/v1`;
  const ref = { provider: "llama-swap", modelId: "ByteShape" };
  const models = configuredModels({ version: 1, model: "llama-swap/ByteShape", llamaSwapEndpoint: endpoint }, ref);
  const atlas = { id: "stable-atlas", title: "Stable map", text: "keep stable", links: [], attachments: [], createdAt: 1, updatedAt: 1 };
  const ledger = { id: "changing-ledger", kind: "goal", text: "old goal", status: "open", answer: null, createdAt: 2, updatedAt: 2 };
  await brain.apply({ kind: "atlas.upsert", node: atlas }, 1);
  await brain.apply({ kind: "ledger.upsert", entry: ledger }, 2);
  await brain.apply({ kind: "file.pin", path: "src/verify-me.ts", pinned: "user" }, 3);
  const options = { root, brain, models, model: ref, person: "OracleToes" };
  let session = await openLiveSession(options);
  try {
    await (await submitInput(session, "first question")).wait(BACKGROUND_CONTEXT);
    assert.equal(session.state.reportedCachedTokens, 321, "the cache count comes from the server's final usage");
    await brain.apply({ kind: "ledger.upsert", entry: { ...ledger, text: "new goal", updatedAt: 4 } }, 4);
    session = (await collapseLiveSession(session, options, "test")).session;
    const nextHead = readFileSync(session.markdownPath, "utf8");
    assert.ok(nextHead.indexOf("keep stable") < nextHead.indexOf("new goal"));
    assert.ok(nextHead.indexOf("new goal") < nextHead.indexOf("export const answer"), "the shared beginning of the changed ledger stays before the file");
    assert.doesNotMatch(nextHead, /old goal/);
    await (await submitInput(session, "second question")).wait(BACKGROUND_CONTEXT);
    assert.equal(requests.length, 2);
    const before = requests[0];
    const after = requests[1];
    assert.deepEqual(after.tools, before.tools, "tool declarations stay identical");
    assert.equal(before.cache_prompt, true, "llama.cpp is explicitly asked to reuse the prompt cache");
    assert.equal(after.cache_prompt, true);
    assert.equal(after.messages[0].role, "system");
    assert.equal(after.messages[0].content, before.messages[0].content, "the complete system turn survives the collapse");
    assert.doesNotMatch(after.messages[0].content, /Stable map|old goal|new goal/);
    const userBefore = joinText(before.messages.find((message) => message.role === "user").content);
    const userAfter = joinText(after.messages.find((message) => message.role === "user").content);
    let commonLength = 0;
    while (commonLength < userBefore.length && userBefore[commonLength] === userAfter[commonLength]) commonLength += 1;
    const common = userBefore.slice(0, commonLength);
    assert.match(common, /keep stable/, "the identical prefix also includes unchanged Brain content");
    assert.match(common, /Ledger — what you are working on/, "the unchanged beginning of a changed region is retained too");
    assert.match(userAfter, /new goal/);
    assert.doesNotMatch(userAfter, /old goal/);
  } finally {
    await closeLiveSession(session).catch(() => undefined);
    await new Promise((resolveClose) => { server.closeAllConnections(); server.close(resolveClose); });
    await cleanup();
  }
});

test("a message queued behind a run that fails is sent when it has failed, and the failure is kept with its place", async () => {
  const { root, brain, cleanup } = await fixture();
  const { faux, models, captured, ref } = fauxSetup();
  let fail;
  const failing = new Promise((resolve) => { fail = resolve; });
  const refused = () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "401 no such key" });
  faux.setResponses([
    async () => { await failing; return refused(); },
    (context) => { captured.push(structuredClone(context.messages)); return fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "rest" })], { stopReason: "toolUse" }); },
    refused,
    refused,
  ]);
  const session = await openLiveSession({ root, brain, models, model: ref });
  try {
    const first = await submitInput(session, "the first line");
    const queued = await submitInput(session, "the line sent meanwhile", "steer");
    fail();
    assert.equal((await first.wait(BACKGROUND_CONTEXT)).status, "unanswered");
    // Nobody presses anything: before, it stayed queued and the screen said that the agent worked.
    const settled = await Promise.race([queued.wait(BACKGROUND_CONTEXT), new Promise((resolve) => setTimeout(resolve, 3000, "still queued").unref())]);
    assert.equal(settled.status, "done", String(settled));
    assert.match(JSON.stringify(captured.at(-1)), /the first line.*the line sent meanwhile/, "and the agent reads both");
    await waitForRunEnd(session);
    const [failure, ...more] = session.state.runFailures;
    assert.deepEqual([failure.text, more], ["the model did not answer: 401 no such key", []]);
    const place = (text) => session.conversation.entries({}, 50, undefined, BACKGROUND_CONTEXT).then(({ items }) => Number(items.find((entry) => JSON.stringify(entry.model ?? "").includes(text)).id));
    assert.ok(failure.after >= await place("the first line") && failure.after < await place("the line sent meanwhile"), "it stands between the two");

    // Every message fails: each is tried once, and nothing goes round.
    const third = await submitInput(session, "a third line");
    assert.equal((await third.wait(BACKGROUND_CONTEXT)).status, "unanswered");
    await waitForRunEnd(session);
    assert.equal(session.state.runFailures.length, 2);
    // A context that overflowed is for the collapse, which carries what waits: no run comes before it.
    let overflow;
    const overflowing = new Promise((resolve) => { overflow = resolve; });
    faux.setResponses([async () => { await overflowing; return fauxAssistantMessage([], { stopReason: "error", errorMessage: "prompt is too long: 213462 tokens > 200000 maximum" }); }, refused]);
    const long = await submitInput(session, "a long line");
    const waits = await submitInput(session, "waits for the collapse", "steer");
    overflow();
    await long.wait(BACKGROUND_CONTEXT);
    await waitForRunEnd(session);
    assert.equal((await waits.status(BACKGROUND_CONTEXT)).status, "queued");
    assert.equal(session.state.runFailures.length, 2, "and the collapse says itself what happened");
  } finally {
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

test("a message queued behind a stopped run is sent by the stop, not by the next restart", async () => {
  const { root, brain, cleanup } = await fixture();
  const stand = await pausedServer(["started "], ["must not continue"]);
  const ref = { provider: "llama-swap", modelId: "ByteShape" };
  const models = configuredModels({ version: 1, model: "llama-swap/ByteShape", llamaSwapEndpoint: stand.endpoint }, ref);
  const session = await openLiveSession({ root, brain, models, model: ref });
  let timer;
  try {
    const first = await submitInput(session, "start then stop");
    await waitUntil(() => stand.requests() === 1, "the first request");
    const queued = await submitInput(session, "the line sent while it was busy", "followUp");
    assert.equal((await queued.status(BACKGROUND_CONTEXT)).status, "queued");
    const interrupted = await Promise.race([
      interruptRun(session),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("interrupt did not settle")), 5000); }),
    ]);
    assert.equal(interrupted, true);
    assert.equal((await first.wait(BACKGROUND_CONTEXT)).status, "unanswered");
    // Pi's abort left the line in the inbox: still queued, with no run to place it.
    assert.equal((await queued.status(BACKGROUND_CONTEXT)).status, "queued");
    assert.equal(await releaseQueuedInputs(session), 1);
    await waitUntil(() => stand.requests() === 2, "the run that answers the queued line");
    const body = JSON.stringify(stand.bodies()[1]);
    assert.match(body, /the line sent while it was busy/);
    assert.equal((await session.harness.snapshot(InboxDoc, session.conversation.id, BACKGROUND_CONTEXT))?.items.length ?? 0, 0);
    await waitForRunEnd(session);
    assert.equal(await releaseQueuedInputs(session), 0, "nothing queued: nothing to release");
  } finally {
    clearTimeout(timer);
    stand.release();
    await closeLiveSession(session).catch(() => undefined);
    await stand.close();
    await cleanup();
  }
});

test("interrupting a paused stream releases the gate and stops the run", async () => {
  const { root, brain, cleanup } = await fixture();
  const stand = await pausedServer(["started "], ["must not continue"]);
  const ref = { provider: "llama-swap", modelId: "ByteShape" };
  const models = configuredModels({ version: 1, model: "llama-swap/ByteShape", llamaSwapEndpoint: stand.endpoint }, ref);
  const session = await openLiveSession({ root, brain, models, model: ref });
  let timer;
  try {
    const submission = await submitInput(session, "start then stop");
    await waitUntil(() => session.freeze.live(), "the response body");
    assert.equal((await togglePause(session, true)).held, true);
    stand.release();
    const interrupted = await Promise.race([
      interruptRun(session),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("paused interrupt did not settle")), 5000); }),
    ]);
    assert.equal(interrupted, true);
    assert.equal(session.freeze.frozen(), false);
    const result = await submission.wait(BACKGROUND_CONTEXT);
    assert.notEqual(result.status, "running");
    await waitForRunEnd(session);
    assert.equal(stand.requests(), 1, "the interrupted reply did not resume into another turn");
    assert.doesNotMatch(JSON.stringify(await sessionTranscript(session)), /must not continue/);
    assert.equal(await interruptRun(session), false, "stopping an idle session is a no-op");
  } finally {
    clearTimeout(timer);
    stand.release();
    await closeLiveSession(session).catch(() => undefined);
    await stand.close();
    await cleanup();
  }
});

test("a pause holds the reply mid-sentence and the same response finishes it: nothing is re-requested", async () => {
  const { root, brain, cleanup } = await fixture();
  const stand = await pausedServer(["The answer is "], ["forty-two."]);
  const config = { version: 1, model: "llama-swap/ByteShape", llamaSwapEndpoint: stand.endpoint };
  const models = configuredModels(config, { provider: "llama-swap", modelId: "ByteShape" });
  const ref = { provider: "llama-swap", modelId: "ByteShape" };
  let session = await openLiveSession({ root, brain, models, model: ref });
  const progress = [];
  session.state.onTelemetry = () => progress.push({ active: session.state.prefillActive, total: session.state.prefillTotal, done: session.state.prefilledTokens, rate: session.state.prefillRate });
  try {
    const submission = await submitInput(session, "what is the answer?");
    // The response body is open: this is the moment ^v finds something to hold.
    await waitUntil(() => session.freeze.live(), "the response body");

    // Resume does nothing to a run that is going on, and lets go of one that is held.
    assert.equal((await resumeSession(session)).kind, "running");
    assert.equal((await togglePause(session, true)).held, true);
    assert.equal((await resumeSession(session)).kind, "unpaused");
    assert.equal(session.state.paused, false);
    assert.equal(session.freeze.frozen(), false);

    const paused = await togglePause(session);
    assert.equal(paused.held, true, "a live body is held, not interrupted");
    assert.equal(session.freeze.frozen(), true);
    assert.equal(session.state.paused, true);

    // §9: the pause commits and discards nothing. The reply's second half has
    // not been written yet, and while the gate is shut it must not reach the
    // context even once the server sends it.
    stand.release();
    await new Promise((resolve) => setTimeout(resolve, 30));
    const heldEntries = await sessionTranscript(session);
    assert.equal(
      JSON.stringify(heldEntries).includes("forty-two"),
      false,
      "while paused the reply has not gone on, even though the server has already sent the rest",
    );

    const resumed = await togglePause(session);
    assert.equal(resumed.resumed, true, "the held stream let go");
    assert.equal(session.state.paused, false);

    // With no tool call in the reply the run would end here, so the stand-in
    // answers a second turn too — but it must be the SAME request that carries
    // the second half of the sentence to the context.
    await submission.wait(BACKGROUND_CONTEXT);
    const entries = await sessionTranscript(session);
    const context = JSON.stringify(entries);
    assert.ok(context.includes("The answer is "), "the first half is in the context");
    assert.ok(context.includes("forty-two."), "and the same response carried the second half");
    assert.equal(stand.requests(), 2, "two requests in all: the paused one, and the turn that ended the run");
    assert.ok(!JSON.stringify(entries).includes("The answer is The answer is"), "the reply was not replayed");
    assert.equal(stateTextsOf(entries.flatMap((entry) => entry.model ?? [])).filter((text) => text.startsWith("<carto-state>")).length, 1, "the resume of a held reply brought no state block of its own");
    assert.ok(stand.bodies().every((body) => body.return_progress === true && body.timings_per_token === true));
    assert.ok(progress.some((event) => event.active && event.total === 1000 && event.done === 850 && event.rate === 150), "raw progress reaches the session");
    assert.equal(session.state.lastReportedInput, 1000, "cached tokens count toward the occupied context");
    assert.equal(session.state.lastReportedOutput, 20);
    assert.equal(session.state.prefillRate, 125);
    assert.equal(session.state.decodeRate, 25);
    await closeLiveSession(session);
    session = await openLiveSession({ root, brain, models, model: ref });
    assert.equal(session.state.lastReportedInput, 1000, "the measured fill survives reopening");
    assert.equal(session.state.lastReportedOutput, 20);
  } finally {
    await closeLiveSession(session);
    await stand.close();
    await cleanup();
  }
});

test("letting go of a pause that ended the run sends the message that waited behind it", async () => {
  const { root, brain, cleanup } = await fixture();
  const { faux, models, captured, ref } = fauxSetup();
  const dropped = () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "fetch failed" });
  const refused = () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "401 no such key" });
  const rests = (context) => { captured.push(structuredClone(context.messages)); return fauxAssistantMessage([fauxToolCall("sleep", {}, { id: `rest-${captured.length}` })], { stopReason: "toolUse" }); };
  faux.setResponses([dropped, rests, refused, rests]);
  const session = await openLiveSession({ root, brain, models, model: ref });
  const sent = async (submission) => (await Promise.race([submission.wait(BACKGROUND_CONTEXT), new Promise((resolve) => setTimeout(resolve, 3000, { status: "still queued" }).unref())])).status;
  try {
    let live;
    await submitInput(session, "the first line");
    // The request failed and waits to be tried again: no reply is there to hold.
    for (let i = 0; i < 200 && live?.generation?.retry === undefined; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 5));
      live = await session.harness.snapshot(LiveDoc, session.conversation.id, BACKGROUND_CONTEXT);
    }
    assert.ok(live?.generation?.retry !== undefined, "in the wait between two tries");
    const queued = await submitInput(session, "the line sent meanwhile", "steer");
    assert.equal((await togglePause(session)).interrupted, true);
    assert.equal((await queued.status(BACKGROUND_CONTEXT)).status, "queued", "nothing goes out during the pause");
    assert.equal(captured.length, 0);
    assert.match((await togglePause(session)).line, /what you sent goes to the agent now/);
    assert.equal(await sent(queued), "done");
    assert.match(JSON.stringify(captured.at(-1)), /the first line.*the line sent meanwhile/);
    await waitForRunEnd(session);
    // With nothing queued, letting go starts nothing.
    await togglePause(session);
    assert.match((await togglePause(session)).line, /may work again/);
    assert.equal(captured.length, 1);

    // A line sent during a pause runs as if there were none, also when that run fails.
    await togglePause(session);
    const during = await submitInput(session, "sent during the pause");
    const behind = await submitInput(session, "and one behind it", "steer");
    assert.equal((await during.wait(BACKGROUND_CONTEXT)).status, "unanswered");
    assert.equal(await sent(behind), "done");
  } finally {
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

// Breaks caught: the pause ended the run and nothing waited behind it, so letting go of the pause left the agent idle; or
// letting go starts the agent although a message took up the work, or although the person had stopped the run.
test("letting go of a pause that ended the run, with nothing waiting, starts the agent again", async () => {
  const { root, brain, cleanup } = await fixture();
  const { faux, models, captured, ref } = fauxSetup();
  const dropped = () => fauxAssistantMessage([], { stopReason: "error", errorMessage: "fetch failed" });
  const rests = (context) => { captured.push(structuredClone(context.messages)); return fauxAssistantMessage([fauxToolCall("sleep", {}, { id: `rest-${captured.length}` })], { stopReason: "toolUse" }); };
  faux.setResponses([dropped, rests, dropped, rests, dropped, rests]);
  const session = await openLiveSession({ root, brain, models, model: ref });
  const cut = async (line) => {
    await submitInput(session, line);
    // The request failed and waits to be tried again: no reply is there to hold.
    for (let i = 0; i < 200; i += 1) {
      if ((await session.harness.snapshot(LiveDoc, session.conversation.id, BACKGROUND_CONTEXT))?.generation?.retry !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
    assert.equal((await togglePause(session)).interrupted, true);
  };
  try {
    await cut("the first line");
    const on = await togglePause(session);
    assert.match(on.line, /goes on with its work/);
    assert.equal((await on.submission.wait(BACKGROUND_CONTEXT)).status, "done");
    await waitForRunEnd(session);
    assert.equal(captured.length, 1);
    assert.match(JSON.stringify(captured[0]), /the first line/);

    await cut("the second line");
    await (await submitInput(session, "sent during the pause")).wait(BACKGROUND_CONTEXT);
    await waitForRunEnd(session);
    const after = await togglePause(session);
    assert.equal(after.submission, undefined, "the message had taken up the work");
    assert.match(after.line, /may work again/);
    assert.equal(captured.length, 2);

    // Break caught: two presses in one burst; the second was done before the first had stopped the run, and the agent sat idle.
    await submitInput(session, "the line before two presses");
    const [first, second] = await Promise.all([togglePause(session), togglePause(session)]);
    assert.deepEqual([first.paused, second.paused, session.state.paused], [true, false, false]);
    assert.ok(second.resumed || second.submission !== undefined || !first.interrupted, "what the first press stopped goes on");
    assert.equal(session.state.cutByPause, false);
    await waitForRunEnd(session);
    faux.setResponses([dropped, rests]);
    captured.length = 2;

    await cut("the third line");
    await stopRun(session);
    assert.equal((await togglePause(session)).submission, undefined, "the person had stopped the work");
    assert.equal(captured.length, 2);
  } finally {
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

test("pausing while nothing is in flight lands on the next round, and unpausing lets go", async () => {
  const { root, brain, cleanup } = await fixture();
  const { models, ref } = fauxSetup();
  const session = await openLiveSession({ root, brain, models, model: ref });
  try {
    // §9 in the small: the flag, the same-state answer, and the words. No run
    // is in flight here, so the pause says the agent starts nothing of its own.
    const paused = await togglePause(session);
    assert.equal(paused.paused, true);
    assert.equal(paused.changed, true);
    assert.equal(paused.held, false, "no body was in flight to hold");
    assert.match(paused.line, /starts nothing of its own/);
    assert.equal(session.state.paused, true);

    const again = await togglePause(session, true);
    assert.equal(again.changed, false, "asking for the state it is already in changes nothing");
    assert.match(again.line, /already paused/);

    const resumed = await togglePause(session, false);
    assert.equal(resumed.resumed, false, "there was no held body");
    assert.match(resumed.line, /on again/);
    assert.equal(session.state.paused, false);

    // The pause is not told to the agent (§9). Nothing was written to the
    // context by pausing.
    const before = await sessionTranscript(session);
    await togglePause(session, true);
    await togglePause(session, false);
    const after = await sessionTranscript(session);
    assert.deepEqual(
      after.map((entry) => String(entry.id)),
      before.map((entry) => String(entry.id)),
      "a pause and an unpause write nothing to the context, so the agent is never told it happened",
    );
  } finally {
    await closeLiveSession(session);
    await cleanup();
  }
});
});
