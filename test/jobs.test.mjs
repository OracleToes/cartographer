import "./agent-reminder.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createModels } from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

import { emptyBrain } from "../dist/domain/records.js";
import { renderStateBlock } from "../dist/domain/state-block.js";
import { openBrain } from "../dist/runtime/brain-store.js";
import {
  createJobTable,
  onJobsChange,
  readJob,
  sendJob,
  snapshotJobs,
  startJob,
  stopAllJobs,
  stopJob,
  summarizeJobs,
} from "../dist/runtime/jobs.js";
import { createTools } from "../dist/runtime/tools.js";
import { closeLiveSession, collapseLiveSession, openLiveSession, submitInput, waitForRunEnd } from "../dist/runtime/live-session.js";
import { JobsView } from "../dist/ui/jobs-view.js";
import { Sidebar } from "../dist/ui/sidebar.js";
import { JUMP_TARGETS } from "../dist/ui/jump.js";

const stripAnsi = (value) => value.replace(/\u001b\[[0-9;]*m/g, "");

function tempDir() {
  return mkdtempSync(join(tmpdir(), "carto-jobs-"));
}

// Tiny interactive line-echo REPL running over stdin/stdout pipes.
const REPL_CMD = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
  "const rl = require('readline').createInterface({ input: process.stdin });" +
  "process.stdout.write('ready\\n');" +
  "rl.on('line', (line) => {" +
  "  if (line === 'quit') { console.log('bye'); process.exit(0); }" +
  "  if (line === 'err') { console.error('boom'); return; }" +
  "  console.log('echo:' + line);" +
  "});",
)}`;

// A one-shot command that prints and exits at once.
const DONE_CMD = `${JSON.stringify(process.execPath)} -e ${JSON.stringify("console.log('done')")}`;

/** Start a one-shot job and wait until it has exited. */
async function exitedJob(table, label) {
  const started = await startJob(table, { command: DONE_CMD, label, waitMs: 2000 });
  for (let i = 0; i < 400; i++) {
    if (summarizeJobs(table).find((job) => job.handle === started.handle)?.status === "exited") return started.handle;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`${started.handle} did not exit`);
}

/** Start a one-shot job without reading it, and wait until it has exited with its output unread. */
async function unreadExitedJob(table, label) {
  const started = await startJob(table, { command: DONE_CMD, label, waitMs: 0 });
  for (let i = 0; i < 400; i++) {
    const job = summarizeJobs(table).find((candidate) => candidate.handle === started.handle);
    if (job?.status === "exited") {
      assert.ok(job.unreadLines > 0, `${started.handle} exited with its output unread`);
      return started.handle;
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`${started.handle} did not exit`);
}

const labelsOf = (table) => summarizeJobs(table).map((job) => job.label);

test("jobs runtime shares input and output, handles aborts, and stops the process", async () => {
  const root = tempDir();
  const table = createJobTable({ root });
  try {
    const started = await startJob(table, { command: REPL_CMD, label: "echo repl", waitMs: 2000 });
    assert.equal(started.handle, "J1");
    assert.equal(started.label, "echo repl");
    assert.equal(started.status, "running");
    assert.match(started.output, /ready/);

    const sent = await sendJob(table, { handle: "J1", input: "hello world", waitMs: 2000 });
    assert.equal(sent.status, "running");
    assert.match(sent.output, /echo:hello world/);

    // Subsequent delta read returns nothing when no new output arrived.
    const emptyRead = await readJob(table, { handle: "J1" });
    assert.equal(emptyRead.output, "");

    // stderr is prefixed cleanly.
    const errRes = await sendJob(table, { handle: "J1", input: "err", waitMs: 2000 });
    assert.match(errRes.output, /\[stderr\] boom/);

    // A bounded tail excludes older history; a larger tail can replay it.
    const shortTail = await readJob(table, { handle: "J1", tailLines: 2 });
    assert.match(shortTail.output, /\[stderr\] boom/);
    assert.doesNotMatch(shortTail.output, /ready|hello world/);
    const tail = await readJob(table, { handle: "J1", tailLines: 10 });
    assert.match(tail.output, /ready/);
    assert.match(tail.output, /> hello world/);
    assert.match(tail.output, /echo:hello world/);

    // Person types into the TUI (source: "user", non-blocking): both the echoed
    // stdin and the child's reply remain unread for the agent.
    await sendJob(table, { handle: "J1", input: "from-person", source: "user", waitMs: 0 });
    const summary = summarizeJobs(table);
    assert.ok(summary[0].unreadLines > 0);
    assert.doesNotMatch(JSON.stringify(summary), /from-person/, "state summary must not expose job scrollback");
    // Wait briefly via readJob for the child's reply to arrive.
    const agentRead = await readJob(table, { handle: "J1", waitMs: 1500 });
    assert.match(agentRead.output, /> from-person/);
    assert.match(agentRead.output, /echo:from-person/);

    // Aborting a read wait cancels the wait immediately without killing the job.
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    const aborted = await readJob(table, { handle: "J1", waitMs: 5000, abortSignal: ac.signal });
    assert.equal(aborted.status, "running");
    assert.equal(aborted.settled, false);

    // Job is still alive and responsive after the aborted wait.
    const afterAbort = await sendJob(table, { handle: "J1", input: "still-here", waitMs: 2000 });
    assert.match(afterAbort.output, /echo:still-here/);

    const stopped = await stopJob(table, "J1");
    assert.equal(stopped.status, "exited");
    assert.equal(summarizeJobs(table).length, 0);
  } finally {
    await stopAllJobs(table);
    rmSync(root, { recursive: true, force: true });
  }
});

test("proc jobs run with TMPDIR pointed at the scratch folder and fall back without one", async () => {
  // The break this catches: the job redirect missing from the spawn, or
  // leaking into the host's own environment. The check itself is shared with
  // bash (tested in 01-live-session); here both doors of the job table matter:
  // with a scratch folder the job sees it, without one the job keeps the
  // host's environment.
  const root = tempDir();
  // The host's own value the fallback must preserve. The test never mutates
  // process.env: its commands write no temp files, and a mutated TMPDIR has
  // been seen landing in a neighboring test's fixture mid-run.
  const hostTmp = process.env.TMPDIR ?? "";
  const scratchDir = join(root, ".scratch", "carto");
  mkdirSync(scratchDir, { recursive: true });
  const command = 'echo "$TMPDIR|$TMP|$TEMP"; test -d "$TMPDIR" && echo dir-ok';
  let table;
  let plain;
  try {
    table = createJobTable({ root, scratchDir });
    const started = await startJob(table, { command, label: "scratch probe", waitMs: 2000 });
    assert.ok(started.output.includes(`${scratchDir}|${scratchDir}|${scratchDir}`), started.output);
    assert.ok(started.output.includes("dir-ok"), started.output);
    assert.equal(process.env.TMPDIR ?? "", hostTmp, "the host's own environment is unchanged");
    await stopJob(table, started.handle);

    plain = createJobTable({ root });
    const plainStarted = await startJob(plain, { command, label: "plain probe", waitMs: 2000 });
    assert.ok(plainStarted.output.split("\n")[0].startsWith(`${hostTmp}|`), plainStarted.output);
    assert.ok(!plainStarted.output.includes(scratchDir), plainStarted.output);
    await stopJob(plain, plainStarted.handle);
  } finally {
    if (table) await stopAllJobs(table);
    if (plain) await stopAllJobs(plain);
    rmSync(root, { recursive: true, force: true });
  }
});

test("state block renders compact jobs summary only when jobs exist", () => {
  const base = {
    person: "OracleToes",
    contextWindow: 100_000,
    systemTokens: 1000,
    transcriptTokens: 500,
    toolWorkTokens: 200,
    toolWorkSince: 0,
    sizes: { atlas: 0, ledger: 0, chat: 0, ephemera: 0 },
    mode: "edit",
    pending: [],
    stale: [],
    resolveHandle: () => undefined,
    pinned: [],
    marks: [],
    tree: { root: "/project", depth: 1, lines: [] },
  };

  const withoutJobs = renderStateBlock(base);
  assert.doesNotMatch(withoutJobs, /^jobs:/m);

  const withJobs = renderStateBlock({
    ...base,
    jobs: [
      { handle: "J1", label: "dev server", status: "running", exitCode: null, exitSignal: null, unreadLines: 5, quietMs: 4000, active: false },
      { handle: "J2", label: "repl", status: "running", exitCode: null, exitSignal: null, unreadLines: 0, quietMs: 2000, active: false },
      { handle: "J3", label: "build", status: "exited", exitCode: 0, exitSignal: null, unreadLines: 1, quietMs: 100, active: false },
    ],
  });
  assert.match(withJobs, /^jobs:\n/m);
  assert.match(withJobs, /J2 "repl" · running · idle/);
  assert.match(withJobs, /J3 "build" · exited\(0\) · 1 unread line · `proc read`/);
  assert.match(withJobs, /J1 "dev server" · running · 5 unread lines \(quiet 4s\) · `proc read`/);
  assert.doesNotMatch(withJobs, /J2 "repl" · running · idle · `proc read`|`proc stop`/);
  const withoutProc = renderStateBlock({ ...base, capabilities: [], jobs: [{ handle: "J1", label: "test", status: "exited", exitCode: 1, exitSignal: null, unreadLines: 1, quietMs: 0, active: false }] });
  assert.match(withoutProc, /exited\(1\) · 1 unread line/);
  assert.doesNotMatch(withoutProc, /`proc read`|`proc stop`/);
});

test("proc tool drives persistent jobs", async () => {
  const root = tempDir();
  const jobs = createJobTable({ root });
  try {
    const tools = createTools({
      root,
      brain: { read: async () => emptyBrain() },
      session: {
        person: "OracleToes",
        pending: [],
        tree: { anchor: root, depth: 2 },
        collapseRequested: null,
        generation: "gen-test",
        readOnly: false,
      },
      jobs,
    });
    const proc = tools.find((tool) => tool.name === "proc");
    assert.ok(proc, "proc tool is registered");
    assert.match(proc.description, /OracleToes/);

    const started = await proc.execute(
      { action: "start", command: REPL_CMD, label: "tool repl", waitMs: 2000 },
      {},
      { abortSignal: new AbortController().signal },
    );
    assert.match(started.output[0].text, /Started J1 "tool repl" \[running\]/);
    assert.match(started.output[0].text, /ready/);

    const sent = await proc.execute(
      { action: "send", handle: "J1", input: "ping", waitMs: 2000 },
      {},
      { abortSignal: new AbortController().signal },
    );
    assert.match(sent.output[0].text, /echo:ping/);

    const read = await proc.execute(
      { action: "read", handle: "J1", tailLines: 2 },
      {},
      { abortSignal: new AbortController().signal },
    );
    assert.match(read.output[0].text, /echo:ping/);
    assert.doesNotMatch(read.output[0].text, /ready/);

    const stopped = await proc.execute(
      { action: "stop", handle: "J1" },
      {},
      { abortSignal: new AbortController().signal },
    );
    assert.match(stopped.output[0].text, /Stopped J1/);
  } finally {
    await stopAllJobs(jobs);
    rmSync(root, { recursive: true, force: true });
  }
});

test("persistent jobs survive context collapse and the host can stop them", async () => {
  const root = tempDir();
  mkdirSync(join(root, ".brain"), { recursive: true });
  const brain = await openBrain(join(root, ".brain/brain.db"));
  const faux = fauxProvider({
    provider: "fake",
    models: [{ id: "m", contextWindow: 64_000, maxTokens: 4_000 }],
  });
  const models = createModels();
  models.setProvider(faux.provider);
  const jobs = createJobTable({ root });
  const options = { root, brain, models, model: { provider: "fake", modelId: "m" }, jobs };
  let session = await openLiveSession(options);
  try {
    await startJob(session.jobs, { command: REPL_CMD, label: "survivor", waitMs: 2000 });
    await exitedJob(session.jobs, "finished");
    const unread = await unreadExitedJob(session.jobs, "unread");
    await unreadExitedJob(session.jobs, "ignored");
    assert.deepEqual(labelsOf(session.jobs), ["survivor", "finished", "unread", "ignored"]);

    // The person viewing the job in the jobs view does not read it for the agent.
    const view = new JobsView();
    view.setData(snapshotJobs(session.jobs));
    view.handleInput("\x1b[B");
    view.handleInput("\x1b[B");
    assert.match(stripAnsi(view.detailPane.render(80).join("\n")), /done/);
    assert.ok(summarizeJobs(session.jobs).find((job) => job.handle === unread).unreadLines > 0, "viewing is not reading");

    // The person's collapse sweeps the read exited job; the running one stays, and the unread ones are spared once.
    let outcome = await collapseLiveSession(session, options, "test collapse");
    session = outcome.session;
    assert.deepEqual(labelsOf(session.jobs), ["survivor", "unread", "ignored"]);

    // The next collapse removes both: the one the agent read, and the one still unread.
    await readJob(session.jobs, { handle: unread });
    outcome = await collapseLiveSession(session, options, "test collapse again");
    session = outcome.session;
    assert.deepEqual(labelsOf(session.jobs), ["survivor"]);

    // Process is still alive after collapse!
    const ping = await sendJob(session.jobs, { handle: "J1", input: "post-collapse", waitMs: 2000 });
    assert.match(ping.output, /echo:post-collapse/);
  } finally {
    await stopAllJobs(jobs);
    await closeLiveSession(session);
    await brain.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("the agent's collapse sweeps exited jobs; a J in keep stays one collapse; the state block and jobs view follow", async () => {
  const root = tempDir();
  mkdirSync(join(root, ".brain"), { recursive: true });
  const brain = await openBrain(":memory:");
  const faux = fauxProvider({ provider: "fake", models: [{ id: "m", contextWindow: 64_000, maxTokens: 4_000 }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const captured = [];
  const capture = (build) => async (context) => { captured.push(structuredClone(context.messages)); return build(context); };
  const collapseCall = (keep) => capture(() => fauxAssistantMessage([fauxToolCall("collapse", { message: "Collapsing.", next: "Go on.", keep, archive: [] }, { id: `collapse-${Math.random()}` })], { stopReason: "toolUse" }));
  const sleepCall = () => capture(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: `sleep-${Math.random()}` })], { stopReason: "toolUse" }));
  faux.setResponses([collapseCall(["J3"]), sleepCall(), collapseCall(["J4"]), sleepCall(), collapseCall([]), sleepCall()]);
  const jobs = createJobTable({ root });
  const view = new JobsView();
  const unsubscribe = onJobsChange(jobs, () => view.setData(snapshotJobs(jobs)));
  const viewText = () => stripAnsi(view.listPane.render(40).join("\n"));
  const blockText = () => {
    for (const message of captured.at(-1) ?? []) {
      if (message.role !== "user") continue;
      const text = typeof message.content === "string" ? message.content : message.content.map((part) => part.text ?? "").join("");
      if (text.includes("<carto-state>")) return text;
    }
    return "";
  };
  const options = { root, brain, models, model: { provider: "fake", modelId: "m" }, jobs };
  let session = await openLiveSession(options);
  const round = async (text) => {
    const submission = await submitInput(session, text);
    await submission.wait(BACKGROUND_CONTEXT);
    await waitForRunEnd(session);
    const verdict = session.reviewCollapseRequest();
    assert.equal(verdict.kind, "collapse");
    const outcome = await collapseLiveSession(session, options, verdict.reason, {}, { automatic: true, trigger: verdict.trigger });
    session = outcome.session;
    await waitForRunEnd(session);
  };
  try {
    await startJob(jobs, { command: REPL_CMD, label: "runner", waitMs: 2000 });
    await exitedJob(jobs, "swept-one");
    await exitedJob(jobs, "kept-one");
    await unreadExitedJob(jobs, "unread-one");
    assert.match(viewText(), /swept-one/);

    await round("collapse, keeping J3");
    assert.deepEqual(labelsOf(jobs), ["runner", "kept-one", "unread-one"], "an exited job with unread output is spared once");
    const block = blockText();
    assert.match(block, /runner/);
    assert.match(block, /kept-one/);
    assert.doesNotMatch(block, /swept-one/, "the new generation's state block no longer lists the swept job");
    assert.doesNotMatch(viewText(), /swept-one/, "the jobs view no longer shows the swept job");
    assert.match(viewText(), /kept-one/);

    // Not kept again: the next collapse removes it. Keep extends the spared unread job one more collapse.
    await round("collapse again, keeping J4");
    assert.deepEqual(labelsOf(jobs), ["runner", "unread-one"]);
    assert.doesNotMatch(blockText(), /kept-one/);
    assert.match(blockText(), /unread-one/);
    assert.doesNotMatch(viewText(), /kept-one/);

    // Spared and no longer kept: the next collapse removes it, still unread.
    await round("collapse once more");
    assert.deepEqual(labelsOf(jobs), ["runner"]);
    assert.doesNotMatch(blockText(), /unread-one/);
    assert.doesNotMatch(viewText(), /unread-one/);
  } finally {
    unsubscribe();
    await stopAllJobs(jobs);
    await closeLiveSession(session);
    await brain.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a forced automatic collapse sweeps exited jobs too", async () => {
  const root = tempDir();
  mkdirSync(join(root, ".brain"), { recursive: true });
  const brain = await openBrain(":memory:");
  const faux = fauxProvider({ provider: "fake", models: [{ id: "m", contextWindow: 64_000, maxTokens: 4_000 }] });
  faux.setResponses([
    fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "sleep-auto" })], { stopReason: "toolUse" }),
    fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "sleep-auto-2" })], { stopReason: "toolUse" }),
  ]);
  const models = createModels();
  models.setProvider(faux.provider);
  const jobs = createJobTable({ root });
  const options = { root, brain, models, model: { provider: "fake", modelId: "m" }, jobs };
  let session = await openLiveSession(options);
  try {
    await startJob(jobs, { command: REPL_CMD, label: "runner", waitMs: 2000 });
    await exitedJob(jobs, "finished");
    await unreadExitedJob(jobs, "unread");
    let outcome = await collapseLiveSession(session, options, "context overflow", {}, { automatic: true, trigger: "automatic" });
    session = outcome.session;
    await waitForRunEnd(session);
    assert.deepEqual(labelsOf(jobs), ["runner", "unread"]);
    assert.ok(summarizeJobs(jobs).find((job) => job.label === "unread").unreadLines > 0);

    // Spared once: the next collapse removes it, still unread.
    outcome = await collapseLiveSession(session, options, "context overflow", {}, { automatic: true, trigger: "automatic" });
    session = outcome.session;
    await waitForRunEnd(session);
    assert.deepEqual(labelsOf(jobs), ["runner"]);
  } finally {
    await stopAllJobs(jobs);
    await closeLiveSession(session);
    await brain.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("collapse keep: a J that does not exist fails the whole call and writes nothing; a running J is accepted", async () => {
  const root = tempDir();
  const jobs = createJobTable({ root });
  const applied = [];
  const session = {
    person: "OracleToes",
    pending: [],
    tree: { anchor: root, depth: 2 },
    collapseRequested: null,
    generation: "gen-test",
    readOnly: false,
  };
  try {
    const tools = createTools({
      root,
      brain: { read: async () => emptyBrain(), apply: async (write) => { applied.push(write); } },
      session,
      jobs,
    });
    const collapse = tools.find((tool) => tool.name === "collapse");
    const api = { callId: "call-1", now: () => 1_700_000_000_000 };
    await assert.rejects(
      collapse.execute({ message: "Collapsing.", next: "Go on.", keep: ["J9"], archive: [] }, api, {}),
      /keep J9: No job has the handle J9\. No jobs are running\./,
    );
    await startJob(jobs, { command: REPL_CMD, label: "runner", waitMs: 2000 });

    await assert.rejects(
      collapse.execute({ message: "Collapsing.", next: "Go on.", keep: ["J1", "J9"], archive: [] }, api, {}),
      (error) => /Nothing was written/.test(error.message) && /keep J9: No job has the handle J9\. Active jobs: J1\./.test(error.message) && !/keep J1/.test(error.message),
    );
    assert.deepEqual(applied, [], "nothing is written");
    assert.equal(session.collapseRequested, null, "no collapse is requested");
    assert.equal(session.collapseKeepJobs, undefined);

    await collapse.execute({ message: "Collapsing.", next: "Go on.", keep: ["j1"], archive: [] }, api, {});
    assert.equal(session.collapseRequested, "the agent collapsed");
    assert.deepEqual(session.collapseKeepJobs, ["J1"]);
    assert.ok(!applied.some((write) => write.kind === "ephemeral.pin" || write.kind === "file.pin"), "a J is not pinned");
  } finally {
    await stopAllJobs(jobs);
    rmSync(root, { recursive: true, force: true });
  }
});

test("JobsView, Sidebar, and JumpOverlay wire the jobs book cleanly", async () => {
  const root = tempDir();
  const table = createJobTable({ root });
  try {
    await startJob(table, { command: REPL_CMD, label: "dev harness", waitMs: 2000 });
    await sendJob(table, { handle: "J1", input: "hi", source: "user", waitMs: 0 });

    const view = new JobsView();
    const events = [];
    view.onSend = (handle, text) => events.push(["send", handle, text]);
    view.onStart = (cmd) => events.push(["start", cmd]);
    view.onSignal = (handle, sig) => events.push(["signal", handle, sig]);
    view.onStop = (handle) => events.push(["stop", handle]);

    view.setData(snapshotJobs(table));
    const listText = stripAnsi(view.listPane.render(32).join("\n"));
    const detailText = stripAnsi(view.detailPane.render(80).join("\n"));
    assert.match(listText, /J1/);
    assert.match(listText, /dev harness/);
    assert.match(detailText, /ready/);
    assert.match(detailText, /> hi/);

    // Enter send mode, type a line, submit, then escape back to browse.
    view.handleInput("i");
    assert.equal(view.isTyping(), true);
    assert.equal(view.inputMode(), "send");
    for (const ch of "status") view.handleInput(ch);
    view.handleInput("\r");
    assert.deepEqual(events[0], ["send", "J1", "status"]);
    view.handleInput("\x1b");
    assert.equal(view.isTyping(), false);

    // Start mode via `n`.
    view.handleInput("n");
    assert.equal(view.inputMode(), "start");
    for (const ch of "echo ok") view.handleInput(ch);
    view.handleInput("\r");
    assert.deepEqual(events[1], ["start", "echo ok"]);
    assert.equal(view.isTyping(), false);

    // Signal (`s`) and stop (`d`).
    view.handleInput("s");
    view.handleInput("d");
    assert.deepEqual(events[2], ["signal", "J1", "SIGINT"]);
    assert.deepEqual(events[3], ["stop", "J1"]);

    // Sidebar renders the jobs book with count + unread dot, and JUMP_TARGETS maps `j`.
    const sidebar = new Sidebar();
    sidebar.setCounts({
      chat: 1,
      jobs: 1,
      jobsUnread: 1,
      contextTokens: 1000,
      atlas: 0,
      ledger: 0,
      marked: {},
      stale: {},
      staleTotal: 0,
      treeDirs: 0,
      treeFiles: 0,
      archive: 0,
      archivePinned: 0,
    });
    const sidebarText = stripAnsi(sidebar.render(28).join("\n"));
    assert.match(sidebarText, /jobs/);
    assert.ok(JUMP_TARGETS.some((target) => target.key === "j" && target.view === "jobs"));
  } finally {
    await stopAllJobs(table);
    rmSync(root, { recursive: true, force: true });
  }
});
