import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { createModels } from "@earendil-works/pi-ai";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

import { emptyBrain } from "../dist/domain/records.js";
import { formatJobSummary, renderStateBlock } from "../dist/domain/state-block.js";
import { openBrain } from "../dist/runtime/brain-store.js";
import {
  createJobTable,
  endLongWaits,
  noteFileEdit,
  onJobsChange,
  runCommand,
  sendJob,
  holdsOutputBack,
  mayBeCutByHead,
  noteOtherWork,
  snapshotJobs,
  startJob,
  stopAllJobs,
  stopJob,
  summarizeJobs,
  sweepExitedJobs,
  typeIntoJob,
  watchJob,
} from "../dist/runtime/jobs.js";
import { createTools } from "../dist/runtime/tools.js";
import { InboxDoc } from "@earendil-works/pi-durable";
import { RestCallDoc, RestDoc } from "../dist/runtime/sleep-task.js";
import { BASH_HELD_NOTE_SECONDS, bashTool } from "../dist/runtime/carto-extension.js";
import { buildSnapshot, diffSnapshots, renderFooter } from "../dist/domain/state-footer.js";
import { parseConfig } from "../dist/runtime/config.js";
import { SpillExecutionEnv } from "../dist/runtime/spill.js";
import { closeLiveSession, collapseLiveSession, openLiveSession, submitInput, waitForRunEnd } from "../dist/runtime/live-session.js";
import { JobsView } from "../dist/ui/jobs-view.js";
import { Sidebar } from "../dist/ui/sidebar.js";
import { JUMP_TARGETS } from "../dist/ui/jump.js";

const stripAnsi = (value) => value.replace(/\u001b\[[0-9;]*m/g, "");

function tempDir() {
  return mkdtempSync(join(tmpdir(), "carto-jobs-"));
}

/**
 * Times in this file. A shell can take seconds to start on a busy machine or the phone, so no test asks for its
 * output or its exit within a short time. A call that must see one gets a long limit, which costs nothing: it
 * returns when that comes. A call that must run out gets a short limit and a command that outlives it.
 * `SOON` bounds what waits for a process; it only tells a call that returned by itself from one that waited `LONG`.
 * `OWN` bounds what waits for nothing but this process's own shorter timers: they fire in order, however slow it is.
 */
const SOON = 10_000;
const OWN = 1_500;
const LONG = 20;
/** A promise that loses a race after `ms`: a wait that is not capped fails the test instead of hanging it. */
/** Its timer is cleared when the race ends: a pending one would keep this file's process alive after its tests. */
const within = (promise, ms, what) => {
  let timer;
  const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} took longer than ${ms} ms`)), ms); });
  return Promise.race([promise, late]).finally(() => clearTimeout(timer));
};
const eventually = (condition, what) => within((async () => { while (!condition()) await new Promise((r) => setTimeout(r, 10)); })(), SOON, what);
/** Wait until a job has printed `text` as a line, without reading it for the agent. */
const printed = (table, text) => eventually(() => snapshotJobs(table).some((job) => job.lines.some((line) => line.text === text)), `the line ${text}`);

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
  const started = await startJob(table, { command: DONE_CMD, label, waitMs: SOON });
  for (let i = 0; i < SOON / 5; i++) {
    if (summarizeJobs(table).find((job) => job.handle === started.handle)?.status === "exited") return started.handle;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error(`${started.handle} did not exit`);
}

/** Start a one-shot job without reading it, and wait until it has exited with its output unread. */
async function unreadExitedJob(table, label) {
  const started = await startJob(table, { command: DONE_CMD, label, waitMs: 0 });
  for (let i = 0; i < SOON / 5; i++) {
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
    const started = await startJob(table, { command: REPL_CMD, label: "echo repl", waitMs: SOON });
    assert.equal(started.handle, "J1");
    assert.equal(started.label, "echo repl");
    assert.equal(started.status, "running");
    assert.match(started.output, /ready/);

    const sent = await sendJob(table, { handle: "J1", input: "hello world", waitMs: SOON });
    assert.equal(sent.status, "running");
    assert.match(sent.output, /echo:hello world/);

    // Subsequent delta read returns nothing when no new output arrived.
    const emptyRead = await typeIntoJob(table, { handle: "J1", command: "", waitMs: 0 });
    assert.equal(emptyRead.output, "");

    // stderr is prefixed cleanly.
    const errRes = await sendJob(table, { handle: "J1", input: "err", waitMs: SOON });
    assert.match(errRes.output, /\[stderr\] boom/);

    // Person types into the TUI (source: "user", non-blocking): both the echoed
    // stdin and the child's reply remain unread for the agent.
    await sendJob(table, { handle: "J1", input: "from-person", source: "user", waitMs: 0 });
    const summary = summarizeJobs(table);
    assert.ok(summary[0].unreadLines > 0);
    assert.doesNotMatch(JSON.stringify(summary), /from-person/, "state summary must not expose job scrollback");
    await printed(table, "echo:from-person");
    const from = performance.now();
    const agentRead = await typeIntoJob(table, { handle: "J1", command: "", waitMs: SOON });
    assert.ok(performance.now() - from > 140, "output that is already there is returned once it was quiet for 150 ms, so a burst comes whole");
    assert.match(agentRead.output, /> from-person/);
    assert.match(agentRead.output, /echo:from-person/);

    // Aborting a read wait cancels the wait immediately without killing the job.
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 30);
    const aborted = await within(typeIntoJob(table, { handle: "J1", command: "", waitMs: SOON, abortSignal: ac.signal }), OWN, "an aborted read");
    assert.equal(aborted.status, "running");
    assert.equal(aborted.settled, false);

    // Job is still alive and responsive after the aborted wait.
    const afterAbort = await sendJob(table, { handle: "J1", input: "still-here", waitMs: SOON });
    assert.match(afterAbort.output, /echo:still-here/);

    // Output that arrives during the wait is returned once it was quiet for 150 ms after it, with or without `until`.
    for (const until of [undefined, "echo:burst"]) {
      let first;
      const typed = await typeIntoJob(table, { handle: "J1", command: "burst", waitMs: SOON, onLine: () => { first ??= performance.now(); }, ...(until === undefined ? {} : { until }) });
      assert.match(typed.output, /echo:burst/);
      assert.ok(performance.now() - first > 140, `the call returned ${performance.now() - first} ms after the first output (until: ${until})`);
    }

    const stopped = await stopJob(table, "J1");
    assert.equal(stopped.status, "exited");
    assert.equal(summarizeJobs(table).length, 0);
  } finally {
    await stopAllJobs(table);
    rmSync(root, { recursive: true, force: true });
  }
});

test("jobs the person starts run with TMPDIR pointed at the scratch folder and fall back without one", async () => {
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
    const started = await startJob(table, { command, label: "scratch probe", waitMs: SOON });
    assert.ok(started.output.includes(`${scratchDir}|${scratchDir}|${scratchDir}`), started.output);
    assert.ok(started.output.includes("dir-ok"), started.output);
    assert.equal(process.env.TMPDIR ?? "", hostTmp, "the host's own environment is unchanged");
    await stopJob(table, started.handle);

    plain = createJobTable({ root });
    const plainStarted = await startJob(plain, { command, label: "plain probe", waitMs: SOON });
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
  assert.match(withJobs, /J3 "build" · exited\(0\) · 1 unread line · `bash` job J3 with an empty command reads it/);
  assert.match(withJobs, /J1 "dev server" · running · 5 unread lines \(quiet 4s\) · `bash` job J1 with an empty command reads it/);
  assert.doesNotMatch(withJobs, /J2 "repl" · running · idle · `bash`/);
  assert.doesNotMatch(withJobs, /proc/);
  const withoutBash = renderStateBlock({ ...base, capabilities: [], jobs: [{ handle: "J1", label: "test", status: "exited", exitCode: 1, exitSignal: null, unreadLines: 1, quietMs: 0, active: false }] });
  assert.match(withoutBash, /exited\(1\) · 1 unread line/);
  assert.doesNotMatch(withoutBash, /`bash`/);
});

/** Run the bash tool once; the result's text, error flag and diagnostics. */
async function bash(tool, args, env) {
  const diagnostics = [];
  const result = await tool.execute(args, { env, diagnostic: (d) => diagnostics.push(d) }, BACKGROUND_CONTEXT);
  return { text: result.output[0].text, isError: result.isError === true, diagnostics };
}

const HINT = "; no output yet: it may be waiting for input — type into it, or ^D closes its input";
const HINT_SINCE = "; no output since your input: it may be waiting for input — type into it, or ^D closes its input";
/** What a new command that became a job adds to its status line: the agent is sent on to other work. */
const GO_ON = (handle) => ` Go on with work that does not need its result: the state names ${handle} when it exits.`;
/** The one refusal of a wait on these jobs is spent: for a test about the wait itself, not about the refusal. */
const waitRefusedBefore = (jobs, ...handles) => { for (const handle of handles) jobs.waitsRefused.add(handle); };
/**
 * The still-running status line. `hint` true requires the "no output yet" clause, "since" the "no output since
 * your input" one, false neither; undefined allows any.
 */
const RUNNING = (handle, hint) => new RegExp(`still running as ${handle} \\(not an error: it keeps running${hint === undefined ? `(${escape(HINT)}|${escape(HINT_SINCE)})?` : hint === "since" ? escape(HINT_SINCE) : hint ? escape(HINT) : ""}\\)\\. Send more with job ${handle}; an empty command reads new output; \\^C interrupts\\.(${escape(GO_ON(handle))})?$`);
function escape(text) { return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }

// Independent cases, each with its own table and folder: they run side by side.
test.describe("the bash tool", { concurrency: true }, () => {
test("bash: a quick command returns its output and exit code and leaves no job", async () => {
  const root = tempDir();
  const jobs = createJobTable({ root });
  try {
    const tool = bashTool(10, jobs);
    assert.deepEqual(await bash(tool, { command: "printf ok" }), { text: "ok\nexited (0)", isError: false, diagnostics: [] });
    const failed = await bash(tool, { command: "echo out; sleep 0.05; echo err >&2; exit 3" });
    assert.equal(failed.text, "out\n[stderr] err\nexited (3)");
    assert.equal(failed.isError, true, "a new command that fails is an error, as the shell made it");
    assert.deepEqual(summarizeJobs(jobs), [], "no job is left behind");
    // A wait below the floor (0.5 s) still gives a command that moment to finish. The time is measured on a command
    // that outlives it: whether `echo` makes it in 0.5 s depends on the machine.
    // All three have returned before the first is judged: a call still waiting would outlive a failed test.
    const calls = await Promise.all([0, -5, 0.001].map(async (wait) => {
      const from = performance.now();
      const { text } = await bash(tool, { command: "sleep 30", wait });
      return { wait, text, took: performance.now() - from };
    }));
    for (const { wait, text, took } of calls) {
      assert.match(text, /^still running as J\d+ /, `wait ${wait}`);
      assert.ok(took > 490 && took < 9000, `wait ${wait} took ${took} ms: the floor, not the 10 s default`);
    }
  } finally {
    await stopAllJobs(jobs);
    rmSync(root, { recursive: true, force: true });
  }
});

test("bash: a command still running at its wait becomes a job, is not killed, and is driven by typing", async () => {
  const root = tempDir();
  const jobs = createJobTable({ root });
  try {
    // The longest wait is 0.25 s: a wait of 999 is capped at it.
    const tool = bashTool(0.25, jobs, undefined, undefined, 0.25);
    const started = await within(bash(tool, { command: REPL_CMD, wait: 999 }), OWN, "a wait of 999 under a 0.25 s longest wait");
    assert.match(started.text, RUNNING("J1"));
    assert.equal(started.isError, false, "still running is not an error");
    const [job] = summarizeJobs(jobs);
    assert.equal(job.status, "running");
    assert.equal(job.label, `${REPL_CMD.replace(/\s+/g, " ").slice(0, 39)}…`, "the label is the command, cut to 40 characters");

    // A line typed into the job returns its answer, not the agent's own input.
    // The first line is read before that, or the input would stay in the answer to keep the order clear.
    await printed(jobs, "ready");
    await bash(tool, { job: "J1" });
    const talk = bashTool(LONG, jobs);
    const typed = await bash(talk, { command: "hello", job: "J1" });
    assert.match(typed.text, /echo:hello\n/);
    assert.doesNotMatch(typed.text, /> hello/);
    assert.match(typed.text, RUNNING("J1"));

    // An empty command types nothing and returns what is new: here, what the person typed and its answer.
    await sendJob(jobs, { handle: "J1", input: "from-person", source: "user", waitMs: 0 });
    await printed(jobs, "echo:from-person");
    const read = await bash(talk, { command: "", job: "J1" });
    assert.match(read.text, /^> from-person\necho:from-person\n/);
    assert.match(read.text, RUNNING("J1"));

    // What the person typed is not skipped when the agent types next.
    await sendJob(jobs, { handle: "J1", input: "person-line", source: "user", waitMs: 0 });
    await printed(jobs, "echo:person-line");
    const after = await bash(talk, { command: "agent-line", job: "J1" });
    assert.match(after.text, /> person-line\n/);
    assert.match(after.text, /echo:agent-line\n/);

    // ^D closes stdin: the REPL ends. The job stays until a collapse sweeps it.
    const closed = await bash(talk, { command: "^D", job: "J1" });
    assert.match(closed.text, /exited \(0\)$/);
    assert.equal(closed.isError, false);
    assert.equal(summarizeJobs(jobs)[0].status, "exited");

    // An empty command reads an exited job: not an error.
    const finished = await bash(tool, { command: "", job: "J1" });
    assert.deepEqual([finished.text, finished.isError], ["exited (0)", false]);
    // Typing into an exited job is an error that says so and lists the jobs with their status.
    const late = await bash(tool, { command: "more", job: "J1" });
    assert.equal(late.isError, true);
    assert.equal(late.text, "J1 has exited (0) and takes no more input. Jobs: J1 (exited 0).");
    // A job that does not exist is an error that lists the jobs.
    await assert.rejects(bash(tool, { command: "x", job: "J9" }), /No job has the handle J9\. Jobs: J1 \(exited 0\)\. Nothing was run\. To start a new command, leave `job` out/);
    await assert.rejects(bash(tool, { command: "^C", job: "J9" }), /Jobs: J1 \(exited 0\)\.$/);
  } finally {
    await stopAllJobs(jobs);
    rmSync(root, { recursive: true, force: true });
  }
});

test("bash: a job is read with `job` alone, and a call with neither `command` nor `job` says what to give", async () => {
  const root = tempDir();
  const jobs = createJobTable({ root });
  try {
    assert.match((await bash(bashTool(0.05, jobs), { command: "sleep 0.2; echo late-line; sleep 30" })).text, RUNNING("J1"));
    // The shape a small model sends to read a job: no `command` at all. It was refused by the schema.
    const read = await within(bash(bashTool(LONG, jobs), { job: "J1" }), SOON, "a read with no command");
    assert.match(read.text, /^late-line\n/);
    assert.match(read.text, RUNNING("J1"));
    assert.equal(read.isError, false);
    for (const args of [{}, { wait: 1 }, { command: "  " }, { command: "", job: " " }]) {
      await assert.rejects(bash(bashTool(2, jobs), args), /Give `command` to run a new command, or `job` \(such as "J1"\) to read a running job's output\./, JSON.stringify(args));
    }
    assert.equal(summarizeJobs(jobs).length, 1, "a refused call starts nothing");
  } finally {
    await stopAllJobs(jobs);
    rmSync(root, { recursive: true, force: true });
  }
});

test("bash: `wait` may ask for more than the default wait, up to the longest wait", async () => {
  const root = tempDir();
  const jobs = createJobTable({ root });
  try {
    const patient = bashTool(0.05, jobs, undefined, undefined, LONG);
    // Under the default this command would have become a job; the agent would then poll it.
    assert.deepEqual(await bash(patient, { command: "sleep 0.3; echo done", wait: LONG }), { text: "done\nexited (0)", isError: false, diagnostics: [] });
    assert.match((await within(bash(patient, { command: "sleep 30" }), OWN, "a call with no `wait`")).text, RUNNING("J2"), "with no `wait`, the default still applies");
    // Default 0.05 s, longest 0.6 s.
    const tool = bashTool(0.05, jobs, undefined, undefined, 0.6);
    const capped = await within(bash(tool, { command: "sleep 30", wait: 999 }), OWN, "a wait of 999 under a 0.6 s longest wait");
    assert.match(capped.text, RUNNING("J3"));
    assert.match(tool.description, /after 0\.05 seconds/);
    assert.match(tool.description, /`wait` \(up to 0\.6 seconds\)/);
  } finally {
    await stopAllJobs(jobs);
    rmSync(root, { recursive: true, force: true });
  }
});

test("bash: a job read with a long `wait` that comes back at the first output says the time did not pass", async () => {
  const root = tempDir();
  const jobs = createJobTable({ root });
  try {
    const tool = bashTool(0.05, jobs, undefined, undefined, LONG);
    // Beats further apart than the quiet a read waits for, like a server's heartbeat.
    assert.match((await bash(tool, { command: "while true; do echo beat; sleep 0.5; done" })).text, RUNNING("J1"));
    waitRefusedBefore(jobs, "J1");
    // Qwen sent `{job, wait: 30}` to a talking server, got its lines at once, and reported them as what came "after 30 seconds".
    const early = await within(bash(tool, { job: "J1", wait: LONG }), SOON, "a read of a talking job");
    assert.match(early.text, /still running as J1 \(not an error: it keeps running\)\. This returned as soon as there was new output, not after 20 s: to wait longer, give `until` a text to wait for, or "exit"\. Send more/);
    // A plain read, or one within the default wait, asked for no long wait: nothing to correct.
    assert.doesNotMatch((await bash(tool, { job: "J1" })).text, /as soon as/);
    assert.doesNotMatch((await bash(tool, { job: "J1", wait: 0.05 })).text, /as soon as/);
  } finally {
    await stopAllJobs(jobs);
    rmSync(root, { recursive: true, force: true });
  }
});

test("bash: `until` on a job waits past quiet output for its text, says when it did not come, and never kills", async () => {
  const root = tempDir();
  const jobs = createJobTable({ root });
  try {
    // The start waits for its first line, not a fixed time: on a busy machine a shell can take over 0.2 s to print.
    // The file lets the rest out, so none of it can come with the first line.
    const go = join(root, "go");
    const tool = bashTool(0.2, jobs, undefined, undefined, LONG);
    assert.match((await bash(tool, { command: `echo one; until test -f ${go}; do sleep 0.05; done; echo two; sleep 0.4; echo server ready; sleep 30`, until: "one" })).text, /^one\n/);
    waitRefusedBefore(jobs, "J1", "J2");
    writeFileSync(go, "");
    // Without `until` this read returns at `two`: the first output that goes quiet.
    const ready = await within(bash(tool, { job: "J1", until: "ready" }), SOON, "until ready");
    assert.match(ready.text, /^two\nserver ready\nstill running as J1 \(not an error: it keeps running\)\. The output contains "ready"\. Send more/);
    // A text that never comes: the wait passes, and the status line says so. It must not read as success.
    const never = await bash(tool, { job: "J1", until: "never-printed", wait: 0.2 });
    assert.match(never.text, /^still running as J1 \(not an error: it keeps running\)\. "never-printed" did not appear within the 0\.2 s wait\. Send more/);
    const noExit = await bash(tool, { job: "J1", until: "exit", wait: 0.2 });
    assert.match(noExit.text, /It did not exit within the 0\.2 s wait\./);
    assert.equal(summarizeJobs(jobs)[0].status, "running", "a wait that passes kills nothing");
    // `until: "exit"` on a job returns when it ends, with its last output.
    const end = join(root, "end");
    assert.match((await bash(tool, { command: `echo a; until test -f ${end}; do sleep 0.05; done; echo b`, until: "a" })).text, /^a\nstill running as J2 /);
    writeFileSync(end, "");
    const ended = await within(bash(tool, { job: "J2", until: "exit" }), SOON, "until exit");
    assert.equal(ended.text, "b\nexited (0)");
  } finally {
    await stopAllJobs(jobs);
    rmSync(root, { recursive: true, force: true });
  }
});

test("bash: a new command with `until` returns at its text and stays a job; with `exit` it waits for the end", async () => {
  const root = tempDir();
  const jobs = createJobTable({ root });
  try {
    // Default 0.05 s: `until` with no `wait` waits the longest wait, so the text is reached.
    const tool = bashTool(0.05, jobs, undefined, undefined, LONG);
    const up = await within(bash(tool, { command: "sleep 0.2; echo listening on 8080; sleep 30", until: "listening on" }), SOON, "a server start");
    assert.match(up.text, /^listening on 8080\nstill running as J1 \(not an error: it keeps running\)\. The output contains "listening on"\./);
    assert.equal(summarizeJobs(jobs)[0].status, "running", "the server is a job, not killed");
    assert.deepEqual(await bash(tool, { command: "sleep 0.3; echo built", until: "exit" }), { text: "built\nexited (0)", isError: false, diagnostics: [] });
    // The process ended and the text never came: the exit line says so.
    const died = await bash(tool, { command: "echo x; exit 2", until: "ready" });
    assert.deepEqual([died.text, died.isError], ['x\nexited (2); "ready" did not appear in the output', true]);
    // The text in a line that has not ended yet (a prompt) is seen too.
    const prompt = await within(bash(tool, { command: 'printf "password: "; sleep 30', until: "password:" }), SOON, "a prompt without a newline");
    assert.match(prompt.text, /^password: \nstill running as J\d+ .*The output contains "password:"\./);
  } finally {
    await stopAllJobs(jobs);
    rmSync(root, { recursive: true, force: true });
  }
});

const watchersOf = (table, handle) => { const record = table.entries.get(handle); return [record.taps.size, record.waiters.size]; };

test("watchJob: a job's exit is told once, with its exit code, and output before it ends nothing", async () => {
  const root = tempDir();
  const table = createJobTable({ root });
  try {
    await startJob(table, { command: "echo a; sleep 0.2; echo b; exit 3", label: "build", waitMs: 0 });
    const ends = [];
    // `exit` is the bash tool's word for "no text": the line `exit` is not looked for.
    const cancel = watchJob(table, "J1", "exit", (end) => ends.push(end));
    assert.deepEqual(ends, [], "a running job ends no watch");
    await eventually(() => ends.length > 0, "the exit");
    assert.deepEqual(ends, [{ kind: "exited", exit: "3" }]);
    assert.deepEqual(watchersOf(table, "J1"), [0, 0], "the watch is off the job after its end");
    cancel();
    assert.equal(ends.length, 1, "a cancel after the end tells nothing");
    // The text never came and the job ended: the exit is told, not a `seen`.
    await startJob(table, { command: "echo x; exit 2", label: "died", waitMs: 0 });
    const died = [];
    watchJob(table, "J2", "ready", (end) => died.push(end));
    await eventually(() => died.length > 0, "the exit without the text");
    assert.deepEqual(died, [{ kind: "exited", exit: "2" }]);
    // Already exited: told before the call returns.
    const late = [];
    watchJob(table, "J2", undefined, (end) => late.push(end));
    assert.deepEqual(late, [{ kind: "exited", exit: "2" }]);
  } finally {
    await stopAllJobs(table);
    rmSync(root, { recursive: true, force: true });
  }
});

test("watchJob: a line with the text is told with that line while the job runs, wins over the exit, and nothing is read", async () => {
  const root = tempDir();
  const table = createJobTable({ root });
  try {
    await startJob(table, { command: "echo starting; sleep 0.2; echo listening on 8080; sleep 30", label: "server", waitMs: 0 });
    const ends = [];
    watchJob(table, "J1", "listening on", (end) => ends.push(end));
    await eventually(() => ends.length > 0, "the line");
    assert.deepEqual(ends, [{ kind: "seen", line: "listening on 8080" }]);
    const job = summarizeJobs(table)[0];
    assert.equal(job.status, "running");
    assert.equal(job.unreadLines, 2, "the watch read nothing: both lines are still unread for the agent");
    assert.deepEqual(watchersOf(table, "J1"), [0, 0]);
    // The text on the job's last line, then its exit: the line is what is told.
    await startJob(table, { command: "sleep 0.2; echo tests ready", label: "last line", waitMs: 0 });
    const last = [];
    watchJob(table, "J2", "ready", (end) => last.push(end));
    await eventually(() => summarizeJobs(table)[1].status === "exited", "J2's exit");
    assert.deepEqual(last, [{ kind: "seen", line: "tests ready" }]);
    // A prompt: the text in a line that has not ended.
    await startJob(table, { command: 'sleep 0.2; printf "password: "; sleep 30', label: "prompt", waitMs: 0 });
    const prompt = [];
    watchJob(table, "J3", "password:", (end) => prompt.push(end));
    await eventually(() => prompt.length > 0, "the prompt");
    assert.deepEqual(prompt, [{ kind: "seen", line: "password: " }]);
  } finally {
    await stopAllJobs(table);
    rmSync(root, { recursive: true, force: true });
  }
});

test("watchJob: unread output that already holds the text ends the watch at once; a line the agent has read, or one typed into the job, does not", async () => {
  const root = tempDir();
  const table = createJobTable({ root });
  try {
    await startJob(table, { command: REPL_CMD, label: "repl", waitMs: 0 });
    await eventually(() => summarizeJobs(table)[0].unreadLines > 0, "the unread `ready` line");
    const atOnce = [];
    watchJob(table, "J1", "ready", (end) => atOnce.push(end));
    assert.deepEqual(atOnce, [{ kind: "seen", line: "ready" }], "told before the call returns");
    // The agent reads the job: the same line is now behind it and must not end a new watch.
    assert.match((await typeIntoJob(table, { handle: "J1", command: "", waitMs: 0 })).output, /ready/);
    const afterRead = [];
    const cancel = watchJob(table, "J1", "ready", (end) => afterRead.push(end));
    assert.deepEqual(afterRead, []);
    // A line typed into the job is not its output: `> rea` is only in the typed line's echo.
    cancel();
    const typed = [];
    const cancelTyped = watchJob(table, "J1", "> rea", (end) => typed.push(end));
    await sendJob(table, { handle: "J1", input: "ready", source: "user", waitMs: SOON });
    await eventually(() => snapshotJobs(table)[0].lines.some((line) => line.text === "echo:ready"), "the echo of the person's line");
    assert.deepEqual(typed, []);
    cancelTyped();
    // The typed line is unread now; a watch that starts after it does not take it for output either.
    const typedBefore = [];
    watchJob(table, "J1", "> rea", (end) => typedBefore.push(end))();
    assert.deepEqual(typedBefore, []);
    // An exited job whose unread output holds the text: the line is told, and the exit is not told after it.
    const done = await unreadExitedJob(table, "one shot");
    const both = [];
    watchJob(table, done, "done", (end) => both.push(end));
    assert.deepEqual(both, [{ kind: "seen", line: "done" }]);
  } finally {
    await stopAllJobs(table);
    rmSync(root, { recursive: true, force: true });
  }
});

test("watchJob: a cancelled watch tells nothing and leaves nothing on the job; a handle with no job is told as gone", async () => {
  const root = tempDir();
  const table = createJobTable({ root });
  try {
    await startJob(table, { command: "sleep 0.2; echo ready; sleep 0.1", label: "short", waitMs: 0 });
    const ends = [];
    const cancel = watchJob(table, "J1", "ready", (end) => ends.push(end));
    assert.deepEqual(watchersOf(table, "J1"), [1, 1]);
    cancel();
    assert.deepEqual(watchersOf(table, "J1"), [0, 0], "a cancel takes the tap and the waiter off the job");
    await eventually(() => summarizeJobs(table)[0].status === "exited", "J1's exit");
    assert.deepEqual(ends, [], "neither the line nor the exit is told after a cancel");
    const gone = [];
    watchJob(table, "J9", "ready", (end) => gone.push(end))();
    assert.deepEqual(gone, [{ kind: "gone" }]);
  } finally {
    await stopAllJobs(table);
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * The `sleep` tool on a job table, with an api that records the rests it creates (one receipt per run, as the store keeps it).
 * `store` is what outlives a restart: pass the first one's to get the same store with another job table.
 */
const sleepOn = (jobs, store = { rest: { active: null, legacyAllowed: true }, receipts: new Map(), created: [], run: 0 }) => {
  const tool = createTools({
    root: ".", brain: {}, jobs,
    session: { person: "OracleToes", pending: [], collapseRequested: null, generation: "test", readOnly: false },
  }).find((item) => item.name === "sleep");
  const { rest, receipts, created } = store;
  const api = (taskId) => ({
    taskId,
    conversationId: 2,
    commit: async (fn) => fn({
      doc: async (token, id) => {
        if (token === RestDoc) return rest;
        if (token === InboxDoc) return { items: [] };
        assert.equal(token, RestCallDoc);
        if (!receipts.has(id)) receipts.set(id, { handled: false });
        return receipts.get(id);
      },
      createTask: async (_definition, input) => { created.push(input); return 40 + created.length; },
    }),
  });
  /** One call in a run of its own; `taskId` repeats a run (a replay). The text, whether the turn ended, or the refusal. */
  const call = async (args, taskId = ++store.run) => {
    try {
      const result = await tool.execute(args, api(taskId), BACKGROUND_CONTEXT);
      return { text: result.output[0].text, ended: result.control?.terminate === true };
    } catch (error) {
      return { refused: error.message };
    }
  };
  return { call, created, rest, store, lastRun: () => store.run };
};

test("sleep on a job: a text without a job, a job without a longest rest, and a job that is not there are refused, and no rest is made", async () => {
  const root = tempDir();
  const table = createJobTable({ root });
  try {
    await startJob(table, { command: "sleep 30", label: "server", waitMs: 0 });
    const { call, created, rest } = sleepOn(table);
    // A text names nothing to look in.
    assert.match((await call({ seconds: 60, until: "ready" })).refused, /^`until` needs `job`/);
    assert.match((await call({ until: "ready" })).refused, /^`until` needs `job`/);
    // No cap: a job that never exits, or a text that never comes, would rest for ever.
    assert.equal((await call({ job: "j1" })).refused, "Give `seconds` too: the longest to rest if J1 never exits. You wake earlier when it does.");
    assert.equal((await call({ job: "J1", until: " ready " })).refused, 'Give `seconds` too: the longest to rest if J1 never prints "ready". You wake earlier when it does.');
    // A handle the table does not hold: the words every job tool uses, with the jobs there are.
    assert.equal((await call({ seconds: 60, job: "J7" })).refused, 'No job has the handle J7. Jobs: J1 (running).');
    assert.deepEqual([created, rest.active], [[], null], "a refused call made no rest");
    assert.deepEqual(watchersOf(table, "J1"), [0, 0], "and left nothing on the job");
  } finally {
    await stopAllJobs(table);
    rmSync(root, { recursive: true, force: true });
  }
});

test("sleep on a job: a running job makes one rest that carries the job and the text; what already happened makes none and the turn goes on", async () => {
  const root = tempDir();
  const table = createJobTable({ root });
  try {
    await startJob(table, { command: "echo booting; sleep 30", label: "server", waitMs: 0 });
    await eventually(() => summarizeJobs(table)[0].unreadLines === 1, "the first line");
    const { call, created, rest, store, lastRun } = sleepOn(table);
    waitRefusedBefore(table, "J1");
    // The exit: `exit` and a blank text are the same as no text, and the handle is put in its one form.
    assert.deepEqual(await call({ seconds: 600, job: " j1 ", until: "exit" }), { text: "Resting until J1 exits, or 600 seconds at most, then starting again with a state update as your next turn.", ended: true });
    assert.deepEqual(created, [{ seconds: 600, tracked: true, job: "J1" }]);
    assert.equal(rest.active, 41);
    // A replay of that call after a restart: the job table is new, the rest was made, and it is not made or refused again.
    const restarted = sleepOn(createJobTable({ root }), store);
    assert.deepEqual(await restarted.call({ seconds: 600, job: "J1" }, lastRun()), { text: "Resting until J1 exits, or 600 seconds at most, then starting again with a state update as your next turn.", ended: true });
    assert.equal(created.length, 1, "a replay made no second rest");
    // A text: kept as given (trimmed), not as a pattern.
    assert.deepEqual(await call({ seconds: 1, job: "J1", until: " listening on " }), { text: 'Resting until J1 prints "listening on" or exits, or 1 second at most, then starting again with a state update as your next turn.', ended: true });
    assert.deepEqual(created[1], { seconds: 1, tracked: true, job: "J1", until: "listening on" });
    // A plain timed rest carries no job: its stored input is what it always was.
    await call({ seconds: 5 });
    assert.deepEqual(created[2], { seconds: 5, tracked: true });
    // The text is already in the output the agent has not read: resting would wait for a second one.
    assert.deepEqual(await call({ seconds: 600, job: "J1", until: "booting" }), { text: 'Not resting: the output of J1 that you have not read already contains "booting". Read it with `bash` and job J1.', ended: false });
    // The job is over: there is nothing to wake on.
    await startJob(table, { command: "exit 3", label: "build", waitMs: 0 });
    await eventually(() => summarizeJobs(table)[1].status !== "running", "the exit");
    assert.deepEqual(await call({ seconds: 600, job: "J2" }), { text: "Not resting: J2 already exited (3). Read its output with `bash` and job J2.", ended: false });
    assert.equal(created.length, 3, "neither made a rest");
    // Not resting leaves no receipt, so the same run can rest afterwards.
    assert.equal((await call({ seconds: 600, job: "J1" }, lastRun())).ended, true);
    assert.equal(created.length, 4);
    assert.deepEqual(watchersOf(table, "J1"), [0, 0], "the tool's look leaves no watch on the job");
    assert.equal(summarizeJobs(table)[0].unreadLines, 1, "and reads nothing");
  } finally {
    await stopAllJobs(table);
    rmSync(root, { recursive: true, force: true });
  }
});

test("bash: a long wait that only reads a running job is refused once for that job, and the same call again waits", async () => {
  const root = tempDir();
  const jobs = createJobTable({ root });
  try {
    const tool = bashTool(0.2, jobs, undefined, undefined, LONG);
    // The file, not a time, lets `two` out, so it cannot be there before the refusal is seen.
    const go = join(root, "go");
    const started = await bash(tool, { command: `echo one; until test -f ${go}; do sleep 0.05; done; echo two; sleep 30`, until: "one" });
    assert.match(started.text, /^one\n/);
    // A new command that became a job: the status line sends the agent on, and says how it learns of the exit.
    assert.ok(started.text.endsWith(`^C interrupts.${GO_ON("J1")}`), started.text);
    // The agent waits for the job instead (Qwen4, 2026-12-21: `{job, wait: 400}` right after "couldn't we be doing something while we wait?").
    const refusal = "Not waiting: J1 keeps running without you, and the state names it when it exits. First do work that does not need its result. Do not read J1 again and again, and do not start a command to pass the time. If nothing else can go on until J1 ends, send this call again.";
    const refused = await within(bash(tool, { job: " j1 ", until: "two" }), OWN, "a refusal does not wait");
    writeFileSync(go, "");
    assert.deepEqual(refused, { text: refusal, isError: false, diagnostics: [] }, "a plain result, not an error");
    assert.equal(summarizeJobs(jobs)[0].status, "running", "the job is not touched");
    assert.deepEqual(watchersOf(jobs, "J1"), [0, 0], "and the look for the text leaves no watch on it");
    // The same call again waits, as it always did: an agent with nothing else to do loses one call, not its wait.
    const waited = await within(bash(tool, { job: "J1", until: "two" }), SOON, "the second call");
    assert.match(waited.text, /^two\nstill running as J1 .*The output contains "two"\. Send more with job J1; an empty command reads new output; \^C interrupts\.$/, "and a job read is not told to go on again");
    // Once for each job, whatever the wait is made of.
    assert.doesNotMatch((await bash(tool, { job: "J1", wait: 0.4 })).text, /^Not waiting/);
    // Another job has its own refusal; a long `wait` with no `until` is a wait too.
    assert.match((await bash(tool, { command: "sleep 30" })).text, RUNNING("J2", true));
    assert.equal((await bash(tool, { job: "J2", wait: 2 })).text, refusal.replaceAll("J1", "J2"));
  } finally {
    await stopAllJobs(jobs);
    rmSync(root, { recursive: true, force: true });
  }
});

test("bash and sleep: a wait on a job is not refused when the agent did other work since the job started", async () => {
  const root = tempDir();
  const jobs = createJobTable({ root });
  try {
    const tool = bashTool(0.05, jobs, undefined, undefined, 0.3);
    const wait = async (handle) => (await bash(tool, { job: handle, wait: 0.1 })).text;
    // Neither a wait, nor a read, nor a word to the person, nor a command that only sleeps is work.
    await bash(tool, { command: "sleep 30" });
    for (const [name, args] of [["sleep", {}], ["chat", { message: "waiting" }], ["bash", { job: "J1" }], ["bash", { job: "J1", command: "yes" }], ["bash", { command: "sleep 60; cat out.txt" }], ["bash", { command: "sleep $N\ntail -3 out.txt" }], ["bash", {}]]) noteOtherWork(jobs, name, args);
    assert.match(await wait("J1"), /^Not waiting: J1 /);
    for (const [name, args] of [["read", { path: "a" }], ["ledger", {}], ["edit", { path: "a" }], ["bash", { command: "rg sleep src" }]]) {
      const handle = /still running as (J\d+)/.exec((await bash(tool, { command: "sleep 30" })).text)[1];
      noteOtherWork(jobs, name, args);
      assert.match(await wait(handle), /^still running as J/, `after ${name} the wait is made`);
      assert.ok(!jobs.waitsRefused.has(handle), "and the refusal is not spent");
    }
    // A command still inside its own call is no job yet: a call made beside it is not work done since it became one.
    const beside = bash(tool, { command: "sleep 30" });
    noteOtherWork(jobs, "read", { path: "a" });
    const besideHandle = /still running as (J\d+)/.exec((await beside).text)[1];
    assert.match(await wait(besideHandle), /^Not waiting: /);
    // Work done before a job started says nothing about it.
    await bash(tool, { command: "sleep 30" });
    const { call } = sleepOn(jobs);
    assert.equal((await call({ seconds: 60, job: "J7" })).ended, false);
    noteOtherWork(jobs, "read", { path: "a" });
    await bash(tool, { command: "sleep 30" });
    noteOtherWork(jobs, "read", { path: "a" });
    assert.equal((await call({ seconds: 60, job: "J8" })).ended, true);
  } finally {
    await stopAllJobs(jobs);
    rmSync(root, { recursive: true, force: true });
  }
});

test("bash: a result that `head` can have cut says so", async () => {
  // VoidRoids, 2026-12-22: ten passed test files filled `| head`, the failed one came after them, and Carto reported that it passes.
  for (const [command, lines, limit] of [
    ["cargo test 2>&1 | grep -E \"^test result|FAILED\" | head; echo SUITE-DONE; deckall 2>&1 | tail -3", 11, 10],
    ["a | head", 9, undefined],
    ["a | head -20", 20, 20],
    ["a | head -n5 && b | head --lines=30", 12, 5],
    ["a | head -n 40 2>&1", 40, 40],
    ["bash -c 'make | head -3'", 3, 3],
    ["for f in a b; do run $f | head -2; done", 4, 2],
    ["cd x && DECK=1 scripts/fly.sh 2>&1 | grep ok | head -4", 4, 4],
    ["cargo test | head -30; rg -n fn src | head -5", 12, undefined],
    ["cd x && rg -n fn src | head", 50, undefined],
    ["make && /usr/bin/ls | head -3", 50, undefined],
    ["(a | head -4)", 4, 4],
    ["head -5 log", 50, undefined],
    ["a | head -5 | sort", 50, undefined],
    ["a | head -c 100", 50, undefined],
    ["a | head --bytes=100", 50, undefined],
    ["N=30; a | head -$N; b | head -n \"$N\"", 50, undefined],
    ["cargo test 2>&1 | \\\n  grep -E 'result|FAILED' |\n  head -4", 4, 4],
    ["rg foo \\\n  src | head -3; rg foo src \\\n | head -3", 50, undefined],
    ["echo q | timeout 5 cargo run 2>&1 | /usr/bin/head -20", 20, 20],
    ["\"$X/fly.sh\" --fly | head -5", 5, 5],
    ["timeout 20 \"$BIN\" --list | head -q -n 20 # first part", 20, 20],
    ["cat ${LOG} | head; ls {src,tests}/* | head; find . -exec wc -l {} + | sort | head; rg x | tee f | head", 50, undefined],
    ["{ cargo test; } | head; { cargo test 2>&1 | head -7; }", 8, 7],
    ["ls tests/*.js | xargs node --test | head -20", 20, 20],
    ["du -sh * | sort -h | head; sudo ls | cut -c1-9 | head; FOO=\"a b\" rg foo | head", 50, undefined],
    ["a | head -n -5", 50, undefined],
    ["a | head -5 > out; cat b", 50, undefined],
    ["N=$(ls | head -1); cat b", 50, undefined],
    ["echo \"a | head\"; cat b", 50, undefined],
    ["a || head -3 b", 50, undefined],
    ["a | headless", 50, undefined],
  ]) assert.equal(mayBeCutByHead(command, lines), limit, command);

  const root = tempDir();
  const jobs = createJobTable({ root });
  try {
    const tool = bashTool(5, jobs);
    assert.equal((await bash(tool, { command: "seq 1 30 | head -3" })).text, "(`head` may have cut this at 3 lines: something you do not see here can still be there)\n1\n2\n3\nexited (0)");
    assert.match((await bash(tool, { command: "seq 1 30 | sed 's/$/\\n/' | head -5" })).text, /may have cut this at 5 lines/, "blank lines count");
    assert.equal((await bash(tool, { command: "seq 1 2 | head -3; echo x >&2; echo y >&2" })).text.includes("may have cut"), false, "fewer lines than the limit, and errors are not counted");
  } finally {
    await stopAllJobs(jobs);
    rmSync(root, { recursive: true, force: true });
  }
});

test("bash: a job whose output goes through `tail` says that nothing shows before the end, and whose exit code it has", async () => {
  // VoidRoids, 2026-12-22: `… 2>&1 | tail -15`, then `until: "done"` for 8 minutes, then ten calls to see whether the program was dead.
  for (const [command, held] of [
    ["cargo test 2>&1 | tail -20", { by: "tail", ends: true, exit: "command" }],
    ["cargo test |& tail -20 2>&1", { by: "tail", ends: true, exit: "command" }],
    ["a | tail -26 && b | sort", { by: "sort", ends: true, exit: "command" }],
    ["a | tail -3 && rm -f b", { by: "tail", ends: false }],
    ["a | tail -5; echo EXIT $?", { by: "tail", ends: false, exit: "$?" }],
    ["a | tail -5\necho \"exit: $?\"", { by: "tail", ends: false, exit: "$?" }],
    ["a | tail -5; echo ${PIPESTATUS[0]}", { by: "tail", ends: false }],
    ["a | tail -5 > out.txt", { by: "tail", ends: true, exit: "command" }],
    ["set -o pipefail; a | sort -f", { by: "sort", ends: true }],
    ["python3 - <<'EOF' 2>&1 | tail -15\nprint('x')\nEOF", { by: "tail", ends: true, exit: "command" }],
    ["timeout 60 bash -c 'make 2>&1 | tail -20'", { by: "tail", ends: true, exit: "command" }],
    ["make | tail -5 2>/dev/null; echo \"EXIT $?\"", { by: "tail", ends: false, exit: "$?" }],
  ]) assert.deepEqual(holdsOutputBack(command), held, command);
  for (const command of ["cargo test", "tail -20 log", "npm test > log 2>&1 || tail -50 log", "make | tail -f", "make | tail -n 5 --follow", "make | tail -n +2", "make | tailspin", "a | grep b",
    "N=$(ls | wc -l); for i in 1 2; do echo $i; done", "node -e 'x(\"use a | tail\")'", "echo \"a | tail\"", "awk '{ print | sort }' f", "ls | wc -l > n; npm run dev", "cat > f <<'EOF'\na | tail\nEOF\nnode f"]) assert.equal(holdsOutputBack(command), undefined, command);

  const root = tempDir();
  const jobs = createJobTable({ root });
  try {
    const tool = bashTool(0.3, jobs, undefined, undefined, 5);
    const go = join(root, "go");
    const started = (await bash(tool, { command: `(echo done; until test -f ${go}; do sleep 0.05; done; exit 3) | tail -5` })).text;
    assert.match(started, /^still running as J1 \(not an error: it keeps running\)\. Its output goes through `tail`, which prints nothing until its input ends: what goes through it shows only at the end, and `until` cannot see a text in it\. An exit code of 0 will be `tail`'s, and says nothing about the command before it\. Leave `tail` out of a long command: /);
    assert.doesNotMatch(started, /waiting for input/, "the silence is explained");
    jobs.waitsRefused.add("J1");
    const missed = (await bash(tool, { job: "J1", until: "done", wait: 0.4 })).text;
    assert.match(missed, /"done" did not appear within the 0\.4 s wait\. Its output goes through `tail`/);
    assert.match((await bash(tool, { job: "J1" })).text, /Its output goes through `tail`/, "a read that finds nothing says why");
    writeFileSync(go, "");
    const ended = (await bash(tool, { job: "J1", until: "exit" })).text;
    assert.match(ended, /^done\nexited \(0\) \(the exit code of `tail`, not of the command before it\)$/);
    // A job that holds nothing back says none of this, nor one that has shown something: a missed `until` may still come.
    assert.doesNotMatch((await bash(tool, { command: "sleep 30" })).text, /goes through/);
    const showing = (await bash(tool, { command: "echo built | tail -3 && sleep 30" })).text;
    assert.match(showing, /^built\nstill running as J3 /);
    assert.doesNotMatch(showing, /goes through/);
    jobs.waitsRefused.add("J3");
    assert.doesNotMatch((await bash(tool, { job: "J3", until: "ready", wait: 0.4 })).text, /goes through/);
    // A pipe in the middle may be over, also when it printed nothing: only a part is spoken of.
    assert.match((await bash(tool, { command: "true | tail -3; sleep 30" })).text, /\. A part of it goes through `tail`: that part shows nothing until it ends/);
    // At the command's end it holds back what is still to come, whatever was printed before it.
    const header = (await bash(tool, { command: "echo === build ===; sleep 30 | tail -15" })).text;
    assert.match(header, /^=== build ===\nstill running as J5 .*The end of it goes through `tail`/);
    jobs.waitsRefused.add("J5");
    assert.match((await bash(tool, { job: "J5", until: "done", wait: 0.4 })).text, /"done" did not appear within the 0\.4 s wait\. The end of it goes through `tail`/);
    // Errors that print live do not hide it either.
    const warn = join(root, "warn");
    const live = (await bash(tool, { command: `(until test -f ${warn}; do sleep 0.05; done; echo careful >&2; sleep 30) | tail -3` })).text.match(/J\d+/)[0];
    writeFileSync(warn, "");
    await eventually(() => summarizeJobs(jobs).find((job) => job.handle === live).unreadLines === 1, "the error line");
    jobs.waitsRefused.add(live);
    assert.match((await bash(tool, { job: live, until: "done", wait: 0.4 })).text, /careful\n.*"done" did not appear .* The end of it goes through `tail`/);
    // The advice is for `tail`: `sort` is there for its result.
    assert.doesNotMatch((await bash(tool, { command: "sleep 30 | sort" })).text, /Leave/);
    // A failure is not `tail`'s: the pipe was never reached, or something around it ended.
    const failed = (await bash(tool, { command: "(sleep 0.6; exit 101) && echo tests | tail -3" })).text.match(/J\d+/)[0];
    jobs.waitsRefused.add(failed);
    assert.match((await bash(tool, { job: failed, until: "exit" })).text, /exited \(101\)$/);
    // A signal is no exit code of `tail`.
    const cut = (await bash(tool, { command: "sleep 30 | tail -3" })).text.match(/J\d+/)[0];
    assert.match((await bash(tool, { job: cut, command: "^C", until: "exit" })).text, /exited \(signal SIGINT\)$/);
  } finally {
    await stopAllJobs(jobs);
    rmSync(root, { recursive: true, force: true });
  }
});

test("bash: what is not a wait for a job is not refused: a plain read, a read with output to give, a typed line, an exited job", async () => {
  const root = tempDir();
  const jobs = createJobTable({ root });
  try {
    const tool = bashTool(0.2, jobs, undefined, undefined, LONG);
    await startJob(jobs, { command: REPL_CMD, label: "repl", waitMs: 0 });
    await eventually(() => summarizeJobs(jobs)[0].unreadLines === 1, "the REPL's first line");
    // Unread output and no `until`: the read returns at once, so it holds nothing.
    assert.match((await within(bash(tool, { job: "J1", wait: LONG }), OWN, "a read with output to give")).text, /^ready\nstill running as J1 /);
    // A read at the default wait is how a job is read.
    assert.match((await bash(tool, { job: "J1" })).text, /^still running as J1 /);
    // A typed line with `until` is a question and its answer, not a wait for the job to end.
    assert.match((await within(bash(tool, { job: "J1", command: "hello", until: "echo:hello" }), SOON, "a typed line")).text, /echo:hello\nstill running as J1 /);
    // A text the unread output already holds: the read returns with it at once, so it is no wait either.
    await sendJob(jobs, { handle: "J1", input: "ping", source: "user", waitMs: 0 });
    await printed(jobs, "echo:ping");
    assert.match((await within(bash(tool, { job: "J1", until: "echo:ping" }), OWN, "a text already there")).text, /echo:ping\nstill running as J1 .*The output contains "echo:ping"\./);
    assert.deepEqual([...jobs.waitsRefused], [], "none of these spent the job's refusal");
    // An exited job has nothing to wait for: the read gives its output and its exit.
    await bash(tool, { job: "J1", command: "quit" });
    await eventually(() => summarizeJobs(jobs)[0].status === "exited", "the REPL's exit");
    assert.doesNotMatch((await bash(tool, { job: "J1", until: "exit" })).text, /^Not waiting/);
    // A job that does not exist is the error it always was.
    await assert.rejects(bash(tool, { job: "J9", until: "exit" }), /No job has the handle J9/);
  } finally {
    await stopAllJobs(jobs);
    rmSync(root, { recursive: true, force: true });
  }
});

test("bash: a new command whose long wait held the turn says what it cost; a short one, and a default wait, say nothing", async () => {
  const root = tempDir();
  const jobs = createJobTable({ root });
  try {
    // Default 0.05 s; the note comes at 0.3 s held (30 s outside the tests).
    const tool = bashTool(0.05, jobs, undefined, undefined, LONG, 0.3);
    // The seconds it names are the ones this call took, however slow the machine: not the wait asked for, not milliseconds.
    const timed = async (args) => {
      const from = Date.now();
      const { text } = await bash(tool, args);
      const said = Number(/held your turn for (\d+) s\./.exec(text)?.[1]);
      const took = (Date.now() - from) / 1000;
      assert.ok(said <= Math.ceil(took) && said >= Math.floor(took) - 1, `said ${said} s, took ${took} s`);
      return { text };
    };
    const held = await timed({ command: "sleep 0.4; echo done", wait: LONG });
    assert.match(held.text, /^done\nexited \(0\)\n\(this call held your turn for \d+ s\. Send a long command with no `wait` and no `until`: after 0\.05 s it becomes a job, you go on with work that does not need its result, and the state names the job when it exits\)$/);
    // It asked for a long wait and came back soon: the wait cost nothing. Soon is under 10 s here, so a slow shell is still soon.
    assert.equal((await bash(bashTool(0.05, jobs, undefined, undefined, LONG, 10), { command: "echo quick", wait: LONG })).text, "quick\nexited (0)");
    // Still running at a long wait: the note follows the status line.
    const still = await timed({ command: "sleep 30", wait: 0.35 });
    assert.match(still.text, /^still running as J\d+ .*\n\(this call held your turn for \d+ s\. /);
    // A wait on a job is the refusal's business, not the note's.
    const handle = still.text.match(/still running as (J\d+)/)[1];
    waitRefusedBefore(jobs, handle);
    assert.doesNotMatch((await bash(tool, { job: handle, wait: 0.35 })).text, /held your turn|Not waiting/);
    // The person ended the wait: they are talking already, and the note would only be in the way.
    setTimeout(() => endLongWaits(jobs), 320);
    assert.doesNotMatch((await within(bash(tool, { command: "sleep 30", wait: LONG }), OWN, "a wait the person cut short")).text, /held your turn/);
    // Outside the tests the note needs 30 s.
    assert.doesNotMatch((await bash(bashTool(0.05, jobs, undefined, undefined, LONG), { command: "sleep 0.4; echo done", wait: LONG })).text, /held your turn/);
    assert.equal(BASH_HELD_NOTE_SECONDS, 30);
  } finally {
    await stopAllJobs(jobs);
    rmSync(root, { recursive: true, force: true });
  }
});

test("bash and sleep say in their descriptions that a job is not waited for while other work can go on", () => {
  const jobs = createJobTable({ root: "." });
  const description = bashTool(10, jobs).description;
  assert.match(description, /A call that waits holds your whole turn\. So let a long command \(a build, a test run, a simulation\) become a job, and go on with work that does not need its result: the state names the job when it exits/);
  assert.match(description, /When nothing else can go on until it ends, give `wait` \(up to 600 seconds\), or `until`/);
  assert.match(description, /refused once if you did nothing else since it started; the same call again waits/);
  assert.match(description, /Do not pipe a long command through `tail`: it shows nothing until the end/);
  assert.doesNotMatch(description, /Wait this way/, "the words that made waiting the way to work are gone");
  const sleep = createTools({ root: ".", brain: {}, jobs, session: { person: "OracleToes", pending: [], collapseRequested: null, generation: "test", readOnly: false } }).find((item) => item.name === "sleep");
  assert.match(sleep.description, /A rest does no work: while a job runs, first do the work that does not need its result\. When nothing else can go on until the job ends, pass `job` with `seconds` as the longest rest \(refused once if you did nothing else since it started; the same call again rests\)/);
});

test("sleep on a job: the first rest on a running job is refused and the turn goes on; the same call again rests; bash and sleep share the one refusal", async () => {
  const root = tempDir();
  const table = createJobTable({ root });
  try {
    await startJob(table, { command: "sleep 30", label: "check", waitMs: 0 });
    await startJob(table, { command: "sleep 30", label: "suite", waitMs: 0 });
    const { call, created, rest, lastRun } = sleepOn(table);
    // Qwen4, 2026-12-21: told to stop the long `bash` waits, it rested on the job instead.
    const refusal = "Not resting: J1 keeps running without you, and the state names it when it exits. First do work that does not need its result. Do not read J1 again and again, and do not start a command to pass the time. If nothing else can go on until J1 ends, call sleep again.";
    assert.deepEqual(await call({ seconds: 900, job: "j1", until: "METAB" }), { text: refusal, ended: false });
    assert.deepEqual([created, rest.active], [[], null], "no rest is stored");
    assert.deepEqual(watchersOf(table, "J1"), [0, 0], "and nothing is left on the job");
    // No receipt either: the same run can rest, and it does at the second call.
    assert.deepEqual(await call({ seconds: 900, job: "J1", until: "METAB" }, lastRun()), { text: 'Resting until J1 prints "METAB" or exits, or 900 seconds at most, then starting again with a state update as your next turn.', ended: true });
    assert.deepEqual(created, [{ seconds: 900, tracked: true, job: "J1", until: "METAB" }]);
    // A wait `bash` refused for a job is the job's one refusal: `sleep` then rests on it.
    const tool = bashTool(0.05, table, undefined, undefined, 3);
    assert.match((await bash(tool, { job: "J2", until: "exit" })).text, /^Not waiting: J2 /);
    assert.equal((await call({ seconds: 60, job: "J2" })).ended, true);
    // A rest with no job is no wait for a job.
    assert.equal((await call({ seconds: 5 })).ended, true);
  } finally {
    await stopAllJobs(table);
    rmSync(root, { recursive: true, force: true });
  }
});

test("bash: the person's steering message ends a long wait, and leaves a default wait alone", async () => {
  const root = tempDir();
  const jobs = createJobTable({ root });
  try {
    const tool = bashTool(15, jobs, undefined, undefined, LONG);
    const steerSoon = () => setTimeout(() => endLongWaits(jobs), 40);
    // A 20 s wait would hold the person's message back; it ends when they speak, and says why.
    steerSoon();
    const long = await within(bash(tool, { command: "sleep 30", until: "exit" }), OWN, "a long wait the person cut short");
    assert.match(long.text, /^still running as J1 .*\. The wait ended early: a new message arrived\. Send more/);
    assert.equal(summarizeJobs(jobs)[0].status, "running", "the process is not touched");
    // A call at the default wait finishes as it always did.
    steerSoon();
    assert.equal((await bash(tool, { command: "sleep 0.15; echo kept" })).text, "kept\nexited (0)");
  } finally {
    await stopAllJobs(jobs);
    rmSync(root, { recursive: true, force: true });
  }
});

test("bash: an exited job's unread output is read with an empty command, as a normal result", async () => {
  const root = tempDir();
  const jobs = createJobTable({ root });
  try {
    const tool = bashTool(0.05, jobs);
    assert.match((await bash(tool, { command: "sleep 0.6; echo late-line" })).text, RUNNING("J1"));
    const exited = async () => { while (summarizeJobs(jobs)[0].status === "running") await new Promise((resolve) => setTimeout(resolve, 10)); };
    await within(exited(), 10000, "the job's exit");
    assert.equal(summarizeJobs(jobs)[0].unreadLines, 1);
    const read = await bash(tool, { command: "", job: "J1" });
    assert.deepEqual([read.text, read.isError], ["late-line\nexited (0)", false]);
    assert.equal(summarizeJobs(jobs)[0].unreadLines, 0, "returned to the agent is read");
  } finally {
    await stopAllJobs(jobs);
    rmSync(root, { recursive: true, force: true });
  }
});

test("bash: a silent command still running is said to maybe wait for input; ^D ends it", async () => {
  const root = tempDir();
  const jobs = createJobTable({ root });
  try {
    // `tool` for calls a silent process outlives: they take its whole limit, so it is short. `quick` for calls that end the job or that it answers: they return
    // at the exit or once its output settles, so their long limit costs nothing.
    const tool = bashTool(0.05, jobs);
    const quick = bashTool(LONG, jobs);
    // A stdin reader, as `rg pattern` with no path is.
    const reader = await bash(tool, { command: "cat" });
    assert.match(reader.text, RUNNING("J1", true));
    assert.equal(reader.isError, false);
    // A typed line that gets no answer gets the hint again.
    const fed = await bash(quick, { command: "sleep 0.01", job: "J1" });
    assert.match(fed.text, /^sleep 0\.01\n/, "cat echoes the line, so this one answered");
    assert.match(fed.text, RUNNING("J1", false));
    assert.match((await bash(quick, { command: "^D", job: "J1" })).text, /^exited \(0\)$/);

    assert.match((await bash(tool, { command: "read -r line; sleep 30" })).text, RUNNING("J2", true));
    assert.match((await bash(tool, { command: "x", job: "J2" })).text, RUNNING("J2", true));

    // Quiet, then exited within the wait: no hint.
    assert.equal((await bash(quick, { command: "sleep 0.05" })).text, "exited (0)");
    // Printed something and still running: no hint.
    const talker = await bash(quick, { command: "echo hi; read -r line; sleep 30", until: "hi" });
    assert.match(talker.text, /^hi\nstill running as J4 \(not an error: it keeps running\)\./, "the exited command used J3: numbers skip");
    // It printed before, so a line it does not answer gets "no output since your input".
    assert.match((await bash(tool, { command: "x", job: "J4" })).text, RUNNING("J4", "since"));
  } finally {
    await stopAllJobs(jobs);
    rmSync(root, { recursive: true, force: true });
  }
});

test("bash: a command that reads stdin becomes a job and can be answered", async () => {
  const root = tempDir();
  const jobs = createJobTable({ root });
  try {
    const asked = await bash(bashTool(0.3, jobs), { command: 'printf "name? "; read -r name; echo "hi $name"' });
    assert.match(asked.text, RUNNING("J1"));
    const answered = await bash(bashTool(LONG, jobs), { command: "Bob", job: "J1", until: "exit" });
    assert.match(answered.text, /hi Bob/);
    assert.match(answered.text, /exited \(0\)$/);
  } finally {
    await stopAllJobs(jobs);
    rmSync(root, { recursive: true, force: true });
  }
});

test("bash: ^C interrupts; ^C after ^C escalates to SIGTERM and then SIGKILL, output or not; a typed line starts over", async () => {
  const root = tempDir();
  const jobs = createJobTable({ root });
  try {
    // `stay` for calls the process outlives: they take the whole limit, so it is short, and the process
    // still running at its end is what they prove. `end` for calls that end it, `answer` for calls that it
    // answers: they return at the exit, or once its output settles, so their long limit costs nothing.
    const stay = (command, job) => bash(bashTool(0.05, jobs), { command, ...(job === undefined ? {} : { job }) });
    const end = (command, job) => within(bash(bashTool(LONG, jobs), { command, job, until: "exit" }), SOON, `the end of ${job}`);
    const answer = (command, job) => bash(bashTool(LONG, jobs), { command, job });
    // A process prints "ready" once its trap or handler is in place; a ^C before that would end it.
    const started = async (command, job) => {
      let seen = (await stay(command)).text;
      const ready = async () => { while (!seen.includes("ready")) seen += (await stay("", job)).text; };
      await within(ready(), 10000, `${job}'s ready line`);
      assert.match(seen, RUNNING(job));
    };
    assert.match((await stay("sleep 30")).text, RUNNING("J1"));
    assert.match((await end("^C", "J1")).text, /^exited \(signal SIGINT\)$/);

    // A chatty process that ignores SIGINT still ends on the next ^C.
    await started("trap '' INT; echo ready; while :; do echo tick; sleep 0.01; done", "J2");
    assert.match((await stay("^C", "J2")).text, RUNNING("J2"));
    assert.match((await end("^C", "J2")).text, /exited \(signal SIGTERM\)$/);

    // One that ignores SIGINT and SIGTERM ends on the third: SIGKILL.
    await started("trap '' INT TERM; echo ready; while :; do sleep 0.01; done", "J3");
    assert.match((await stay("^C", "J3")).text, RUNNING("J3"));
    assert.match((await stay("^C", "J3")).text, RUNNING("J3"));
    assert.match((await end("^C", "J3")).text, /^exited \(signal SIGKILL\)$/);

    // A REPL that answers SIGINT: a line typed between two ^C sends SIGINT again, not SIGTERM.
    const survivor = `${JSON.stringify(process.execPath)} -e ${JSON.stringify("process.on('SIGINT', () => console.log('caught')); require('readline').createInterface({ input: process.stdin }).on('line', (l) => console.log('got:' + l)); console.log('ready');")}`;
    await started(survivor, "J4");
    assert.match((await answer("^C", "J4")).text, /caught/);
    assert.match((await answer("x", "J4")).text, /got:x/);
    const again = await answer("^C", "J4");
    assert.match(again.text, /caught/);
    assert.match(again.text, RUNNING("J4"));
  } finally {
    await stopAllJobs(jobs);
    rmSync(root, { recursive: true, force: true });
  }
});

// A child that starts its own session (as headless Chrome does) and ignores SIGINT and SIGTERM:
// it leaves the job's process group. It writes its pid once its trap is set.
// With `detach`, it lets go of the job's output and input, so the job can exit while it runs on.
const ESCAPED = (pidFile, detach = false) => `setsid sh -c "trap '' INT TERM; echo \\$\\$ > ${pidFile}; while :; do sleep 0.05; done" ${detach ? "> /dev/null 2>&1 < /dev/null " : ""}&`;
const isAlive = (pid) => { try { process.kill(pid, 0); return true; } catch { return false; } };
const pidIn = async (file) => {
  let pid;
  const read = async () => { while (!(pid > 0)) { try { pid = Number(readFileSync(file, "utf8").trim()); } catch {} await new Promise((r) => setTimeout(r, 10)); } };
  await within(read(), SOON, `the pid in ${file}`);
  return pid;
};
const ended = (pid, what) => within((async () => { while (isAlive(pid)) await new Promise((r) => setTimeout(r, 20)); })(), SOON, what);
const LINUX = { skip: process.platform === "linux" ? false : "needs setsid and Linux process groups" };

test("bash: ^C to SIGKILL also ends a child that left the job's process group", LINUX, async () => {
  const root = tempDir();
  const jobs = createJobTable({ root });
  let escaped;
  try {
    const stay = (command, job) => bash(bashTool(0.05, jobs), { command, ...(job === undefined ? {} : { job }) });
    assert.match((await stay(`${ESCAPED(join(root, "escaped.pid"))} wait`)).text, RUNNING("J1"));
    escaped = await pidIn(join(root, "escaped.pid"));
    // The shell dies at SIGINT; the child, orphaned by then, still gets SIGKILL on the third ^C.
    for (let i = 0; i < 3; i++) await stay("^C", "J1");
    await ended(escaped, "the escaped child's end");
  } finally {
    if (escaped !== undefined && isAlive(escaped)) process.kill(-escaped, "SIGKILL");
    await stopAllJobs(jobs);
    rmSync(root, { recursive: true, force: true });
  }
});

/** Wait until a job has exited. */
const jobExited = (jobs, handle) => within((async () => { while (summarizeJobs(jobs).find((job) => job.handle === handle)?.status !== "exited") await new Promise((r) => setTimeout(r, 10)); })(), SOON, `${handle}'s exit`);
/** A process started from the test itself, in its own session, with `env` as its whole environment. */
const decoy = (env) => {
  const child = spawn("sleep", ["30"], { detached: true, stdio: "ignore", env: { PATH: process.env.PATH, ...env } });
  child.unref();
  return child.pid;
};

test("an exited job that left programs running stays through the sweep and shows them; stopping it stops them and nothing else", LINUX, async () => {
  const root = tempDir();
  const jobs = createJobTable({ root });
  const leftovers = [];
  const decoys = [];
  try {
    // Each job prints its tag, starts a detached child that ignores SIGTERM, then exits by itself.
    const leave = async (name) => {
      const started = await startJob(jobs, { command: `echo "tag=$CARTO_JOB"; ${ESCAPED(join(root, name), true)} true`, waitMs: SOON });
      leftovers.push(await pidIn(join(root, name)));
      await jobExited(jobs, started.handle);
      return { handle: started.handle, tag: /tag=(\S+)/.exec(started.output)?.[1] };
    };
    const stopped = await leave("stopped.pid");
    const interrupted = await leave("interrupted.pid");
    assert.ok(stopped.tag?.includes("-"), stopped.tag);
    // Not the job's: no tag, another Carto run's tag, and the job's tag with a digit more (-12 is not -1).
    decoys.push(decoy({}), decoy({ CARTO_JOB: "1-deadbeef-1" }), decoy({ CARTO_JOB: `${stopped.tag}2` }));

    assert.deepEqual(sweepExitedJobs(jobs), []);
    const line = summarizeJobs(jobs).find((job) => job.handle === stopped.handle);
    assert.equal(line?.leftovers, 1);
    assert.equal(formatJobSummary(line, true), `  ${stopped.handle} "${line.label}" · exited(0) · 1 program left`);

    await stopJob(jobs, stopped.handle);
    await ended(leftovers[0], "the stopped job's leftover's end");
    const said = (await bash(bashTool(5, jobs), { command: "^C", job: interrupted.handle })).text;
    assert.match(said, /sent SIGTERM to 1 program left \(\^C\); SIGKILL follows/);
    await ended(leftovers[1], "the interrupted job's leftover's end");
    await new Promise((r) => setTimeout(r, 300));
    for (const pid of decoys) assert.ok(isAlive(pid), `decoy ${pid} survives`);
  } finally {
    for (const pid of [...leftovers, ...decoys]) if (isAlive(pid)) process.kill(-pid, "SIGKILL");
    await stopAllJobs(jobs);
    rmSync(root, { recursive: true, force: true });
  }
});

test("stopping an exited job leaves a program it left that a running job's process descends from", LINUX, async () => {
  const root = tempDir();
  const jobs = createJobTable({ root });
  let daemon;
  try {
    const tagFile = join(root, "running.tag"), childFile = join(root, "child.started");
    // The leftover waits for the running job's tag, then starts a child carrying it: that child is the running job's.
    const daemonCmd = `setsid sh -c "echo \\$\\$ > ${join(root, "daemon.pid")}; while [ ! -s ${tagFile} ]; do sleep 0.02; done; CARTO_JOB=\\$(cat ${tagFile}) sh -c 'touch ${childFile}; exec sleep 30' & wait" > /dev/null 2>&1 < /dev/null & true`;
    const left = await startJob(jobs, { command: daemonCmd, waitMs: SOON });
    daemon = await pidIn(join(root, "daemon.pid"));
    await jobExited(jobs, left.handle);
    await startJob(jobs, { command: `echo "$CARTO_JOB" > ${tagFile}; sleep 30`, waitMs: 0 });
    await eventually(() => existsSync(childFile), "the child with the running job's tag");
    await stopJob(jobs, left.handle);
    await new Promise((r) => setTimeout(r, 400));
    assert.ok(isAlive(daemon), "the leftover a running job descends from survives");
  } finally {
    if (daemon !== undefined && isAlive(daemon)) process.kill(-daemon, "SIGKILL");
    await stopAllJobs(jobs);
    rmSync(root, { recursive: true, force: true });
  }
});

// `script` gives its command a terminal: a tagged program holding one is never stopped.
const HAS_SCRIPT = process.platform === "linux" && spawnSync("sh", ["-c", "command -v script"], { stdio: "ignore" }).status === 0;

for (const ending of ["a signal", "process.exit"]) {
  test(`Carto ending by ${ending} ends a job that ignores SIGTERM with SIGKILL, its child in its own session, and what a finished command left, but not a program with a terminal`, LINUX, async (t) => {
    const root = tempDir();
    let escaped;
    let orphan;
    let terminal;
    try {
      const pidFile = join(root, "job.pid");
      const escapedFile = join(root, "escaped.pid");
      const orphanFile = join(root, "orphan.pid");
      const terminalFile = join(root, "terminal.pid");
      if (!HAS_SCRIPT) t.diagnostic("no `script`: the terminal case is not checked");
      const end = ending === "a signal" ? 'process.kill(process.pid, "SIGTERM"); setInterval(() => {}, 1000);' : "process.exit(0);";
      const script = [
        'import { readFileSync } from "node:fs";',
        `import { createJobTable, runCommand, startJob } from ${JSON.stringify(new URL("../dist/runtime/jobs.js", import.meta.url).href)};`,
        `const jobs = createJobTable({ root: ${JSON.stringify(root)} });`,
        // A command that exits at once and leaves no job, but a detached child.
        `await runCommand(jobs, { command: ${JSON.stringify(ESCAPED(orphanFile, true))}, waitMs: ${SOON} });`,
        ...(HAS_SCRIPT ? [`await runCommand(jobs, { command: ${JSON.stringify(`setsid script -qc 'echo $$ > ${terminalFile}; exec sleep 30' /dev/null > /dev/null 2>&1 < /dev/null &`)}, waitMs: ${SOON} });`] : []),
        `await startJob(jobs, { command: ${JSON.stringify(`${ESCAPED(escapedFile)} trap '' TERM; echo $$ > ${pidFile}; while :; do sleep 0.05; done`)}, waitMs: 200 });`,
        // The job writes its pid after its trap is set: then it ignores SIGTERM.
        `for (const file of ${JSON.stringify([pidFile, escapedFile, orphanFile, ...(HAS_SCRIPT ? [terminalFile] : [])])}) while (true) { try { if (readFileSync(file, "utf8").trim()) break; } catch {} await new Promise((r) => setTimeout(r, 10)); }`,
        end,
      ].join("\n");
      const child = spawn(process.execPath, ["--input-type=module", "-e", script], { stdio: "ignore" });
      await within(new Promise((resolve) => child.on("exit", resolve)), 10000, "Carto's end");
      const pid = Number(readFileSync(pidFile, "utf8").trim());
      escaped = Number(readFileSync(escapedFile, "utf8").trim());
      orphan = Number(readFileSync(orphanFile, "utf8").trim());
      if (HAS_SCRIPT) terminal = Number(readFileSync(terminalFile, "utf8").trim());
      try {
        await ended(pid, "the job's end");
        await ended(escaped, "the escaped child's end");
        await ended(orphan, "the finished command's orphan's end");
        if (terminal !== undefined) assert.ok(isAlive(terminal), "the program with a terminal survives Carto's end");
      } finally {
        if (isAlive(pid)) process.kill(-pid, "SIGKILL");
      }
    } finally {
      for (const left of [escaped, orphan, terminal]) if (left > 0 && isAlive(left)) process.kill(-left, "SIGKILL");
      rmSync(root, { recursive: true, force: true });
    }
  });
}

test("bash: a call cut off by an abort leaves its output unread, and the command a job", async () => {
  const root = tempDir();
  const jobs = createJobTable({ root });
  /** The abort comes while the call waits: once `text` has come out, or at once, before the output can settle. */
  const aborted = async (args, text) => {
    const controller = new AbortController();
    let live = "";
    const call = bashTool(10, jobs).execute(args, { diagnostic: () => {}, output: (chunk) => { live += chunk; } }, { abortSignal: controller.signal });
    if (text !== undefined) await eventually(() => live.includes(text), "the command's output");
    controller.abort();
    return call;
  };
  try {
    await aborted({ command: "echo before-abort; sleep 30" }, "before-abort");
    assert.deepEqual(summarizeJobs(jobs).map((job) => [job.handle, job.status, job.unreadLines]), [["J1", "running", 1]], "the job is there, its output unread");
    // The same inside a call into the job.
    await bash(bashTool(10, jobs), { command: "", job: "J1" });
    await sendJob(jobs, { handle: "J1", input: "typed", source: "user", waitMs: 0 });
    await aborted({ command: "", job: "J1" });
    assert.equal(summarizeJobs(jobs)[0].unreadLines, 1, "the person's line is still unread");
    // A result cut off after the call returned (the hook undoes the read): a
    // command that exited within its wait is put back as an exited job, so the agent learns it ran.
    const undoReads = new Map();
    await bashTool(10, jobs, undefined, undoReads).execute({ command: "echo gone" }, { callId: "c-gone", diagnostic: () => {} }, BACKGROUND_CONTEXT);
    assert.equal(summarizeJobs(jobs).some((job) => job.handle === "J2"), false, "delivered, it leaves no job");
    undoReads.get("c-gone")();
    const back = summarizeJobs(jobs).find((job) => job.handle === "J2");
    assert.deepEqual([back?.status, back?.unreadLines], ["exited", 1]);
  } finally {
    await stopAllJobs(jobs);
    rmSync(root, { recursive: true, force: true });
  }
});

test("bash: large output keeps its end and spills whole to the scratch folder", async () => {
  const root = tempDir();
  const scratchDir = join(root, ".scratch", "carto");
  mkdirSync(scratchDir, { recursive: true });
  const jobs = createJobTable({ root });
  try {
    const env = new SpillExecutionEnv({ cwd: root, scratchDir, generation: "gen-x" });
    const result = await bash(bashTool(10, jobs, { on: true, scratchDir }), { command: "seq 1 6000" }, env);
    assert.match(result.text, /\n5999\n6000\nexited \(0\)$/);
    assert.doesNotMatch(result.text, /^1\n/m);
    assert.match(result.text, /earlier lines? dropped|output cut to its end/);
    const full = result.diagnostics.find((d) => d.code === "full_output");
    assert.ok(full, "the spill path is reported");
    const path = full.message.replace(/^Full output: /, "");
    assert.equal(dirname(path), join(scratchDir, "spills", "gen-x"));
    const spilled = readFileSync(path, "utf8");
    assert.ok(spilled.startsWith("1\n2\n") && spilled.endsWith("\n6000\n"), "the file holds the whole output");
    // Short output does not spill.
    assert.deepEqual((await bash(bashTool(10, jobs, { on: true, scratchDir }), { command: "seq 1 3" }, env)).diagnostics, []);
  } finally {
    await stopAllJobs(jobs);
    rmSync(root, { recursive: true, force: true });
  }
});

test("bash is the only command tool: proc is gone", () => {
  const root = tempDir();
  try {
    const tools = createTools({
      root,
      brain: { read: async () => emptyBrain() },
      session: { person: "OracleToes", pending: [], collapseRequested: null, generation: "gen-test", readOnly: false },
    });
    assert.equal(tools.some((tool) => tool.name === "proc"), false);
    const tool = bashTool(10, createJobTable({ root }));
    assert.deepEqual(Object.keys(tool.parameters.properties).sort(), ["command", "job", "until", "wait"]);
    assert.deepEqual(tool.parameters.required ?? [], [], "`command` is not required: `job` alone reads a job");
    assert.doesNotMatch(`${tool.description} ${JSON.stringify(tool.parameters)}`, /\bproc\b/);
    assert.match(tool.description, /`\^C`/);
    assert.match(tool.description, /`\^D`/);
    assert.match(tool.description, /after 10 seconds/);
    assert.match(tool.parameters.properties.wait.description, /from 0\.5 to 600; .*Default 10; with `until`, 600\./);
    assert.equal(tool.parameters.properties.wait.minimum, undefined, "a wait below the floor is moved up, not refused");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the footer reminds once at each mark of a running job's time, by the configured interval", async () => {
  const root = tempDir();
  let now = 1_000_000;
  const jobs = createJobTable({ root, now: () => now });
  const base = {
    person: "OracleToes", contextWindow: 100_000, systemTokens: 1000, transcriptTokens: 500, toolWorkTokens: 200, toolWorkSince: 0,
    sizes: { atlas: 0, ledger: 0, chat: 0, ephemera: 0 }, mode: "edit", pending: [], stale: [], resolveHandle: () => undefined, pinned: [], marks: [],
  };
  const minutes = (n) => n * 60_000;
  try {
    await runCommand(jobs, { command: "sleep 30", waitMs: 0 });
    const footer = (at, prev, extra = {}) => {
      now = 1_000_000 + at;
      return renderFooter({ ...base, jobs: summarizeJobs(jobs), ...extra }, prev);
    };
    const reminders = (text) => text.split("\n").filter((line) => / running \d+ min$/.test(line));
    let last = buildSnapshot({ ...base, jobs: summarizeJobs(jobs) });
    let out = footer(minutes(4.9), last);
    assert.deepEqual(reminders(out.text), []);
    out = footer(minutes(5), (last = out.snapshot));
    assert.deepEqual(reminders(out.text), ['J1 "sleep 30" running 5 min']);
    out = footer(minutes(9), (last = out.snapshot));
    assert.deepEqual(reminders(out.text), [], "a mark is said once");
    // A footer that skipped a mark says only the latest.
    out = footer(minutes(21), (last = out.snapshot));
    assert.deepEqual(reminders(out.text), ['J1 "sleep 30" running 21 min'], "the time it has run, not the mark it passed");
    assert.deepEqual(diffSnapshots(out.snapshot, out.snapshot), [], "kept state is never said again");

    // The interval comes from the config.
    assert.equal(parseConfig({ version: 1, model: "a/b", jobReminderMinutes: 2 }).jobReminderMinutes, 2);
    for (const bad of [0, -1, "5", Number.NaN]) assert.throws(() => parseConfig({ version: 1, model: "a/b", jobReminderMinutes: bad }), /jobReminderMinutes must be/);
    now = 1_000_000;
    const start = buildSnapshot({ ...base, jobs: summarizeJobs(jobs), jobReminderMinutes: 2 });
    assert.deepEqual(reminders(footer(minutes(4.5), start, { jobReminderMinutes: 2 }).text), ['J1 "sleep 30" running 4 min']);

    // An exited job gets no reminder.
    await typeIntoJob(jobs, { handle: "J1", command: "^C", waitMs: SOON });
    assert.deepEqual(reminders(footer(minutes(30), last).text), []);
  } finally {
    await stopAllJobs(jobs);
    rmSync(root, { recursive: true, force: true });
  }
});

});

// Break: a job started before a fix keeps running the old code, and nothing says so.
test("an edit marks the jobs started before it, and no job started after it", async () => {
  const root = tempDir();
  const jobs = createJobTable({ root });
  try {
    noteFileEdit(jobs, "src/early.ts");
    await runCommand(jobs, { command: "sleep 30", waitMs: 0 });
    assert.equal(summarizeJobs(jobs)[0].editedSince, undefined, "an edit before the job started is not its mark");
    let changes = 0;
    const off = onJobsChange(jobs, (kind) => { if (kind === "change") changes += 1; });
    noteFileEdit(jobs, "src/a.ts");
    noteFileEdit(jobs, "src/b.ts");
    off();
    assert.equal(changes, 2, "the jobs view is told");
    await runCommand(jobs, { command: "sleep 30", waitMs: 0 });
    const [before, after] = summarizeJobs(jobs);
    assert.equal(before.editedSince, "src/b.ts", "the mark names the last edit");
    assert.equal("editedSince" in after, false, "a job started after the edit runs the new file");
  } finally {
    await stopAllJobs(jobs);
    rmSync(root, { recursive: true, force: true });
  }
});

// Break: the mark is kept but the state line never shows it, or shows it on a
// job whose output was read before the edit (noise that hides the real ones).
test("a job's state line names the edit it predates while it runs or holds unread output", () => {
  const job = { handle: "J3", label: "cargo run", status: "running", exitCode: null, exitSignal: null, unreadLines: 0, quietMs: 4_000, active: false, editedSince: "src/app.rs" };
  const clause = " · started before your last edit to src/app.rs";
  assert.equal(formatJobSummary(job, true), `  J3 "cargo run" · running · idle${clause}`);
  assert.equal(
    formatJobSummary({ ...job, unreadLines: 2 }, true),
    `  J3 "cargo run" · running · 2 unread lines (quiet 4s)${clause} · \`bash\` job J3 with an empty command reads it`,
  );
  const exited = { ...job, status: "exited", exitCode: 0 };
  assert.equal(formatJobSummary({ ...exited, unreadLines: 1 }, false), `  J3 "cargo run" · exited(0) · 1 unread line${clause}`);
  assert.equal(formatJobSummary(exited, true), '  J3 "cargo run" · exited(0)', "read before the edit: nothing left to mistake");
  const { editedSince: _none, ...fresh } = job;
  assert.equal(formatJobSummary(fresh, true), '  J3 "cargo run" · running · idle', "no edit since it started");
});

// Break: the `edit` and `create` tools write the file and the job table never
// hears of it (the line is never shown), or a refused edit marks a job that
// still runs the file as it is.
test("edit and create mark the running job with the file they wrote; a refused edit marks nothing", async () => {
  const root = tempDir();
  mkdirSync(join(root, ".brain"), { recursive: true });
  const brain = await openBrain(join(root, ".brain/brain.db"));
  const jobs = createJobTable({ root });
  const session = { person: "OracleToes", pending: [], collapseRequested: null, generation: "gen-test", readOnly: false };
  const tools = createTools({ root, brain, session, jobs });
  const tool = (name) => tools.find((candidate) => candidate.name === name);
  const api = (callId) => ({ callId, now: Date.now, conversationId: "c", taskId: "t", env: new NodeExecutionEnv({ cwd: root }) });
  const mark = () => summarizeJobs(jobs)[0].editedSince;
  try {
    writeFileSync(join(root, "app.py"), "print('one')\n");
    await runCommand(jobs, { command: "sleep 30", waitMs: 0 });

    const refused = await tool("edit").execute({ path: "app.py", edits: [{ oldText: "print('absent')", newText: "x" }] }, api("a"), BACKGROUND_CONTEXT).then((result) => result.isError === true, () => true);
    assert.equal(refused, true, "an edit whose old text is not in the file fails");
    assert.equal(mark(), undefined, "a refused edit wrote nothing, so the job still runs the file as it is");

    await tool("edit").execute({ path: "app.py", edits: [{ oldText: "one", newText: "two" }] }, api("b"), BACKGROUND_CONTEXT);
    assert.equal(readFileSync(join(root, "app.py"), "utf8"), "print('two')\n");
    assert.equal(mark(), "app.py", "the job is marked with the path as the agent named it");

    const taken = await tool("create").execute({ path: "app.py", content: "x" }, api("c"), BACKGROUND_CONTEXT).then(() => false, () => true);
    assert.equal(taken, true, "create never overwrites");
    assert.equal(mark(), "app.py", "a refused create leaves the mark as it was");

    await tool("create").execute({ path: "lib/util.py", content: "X = 1\n" }, api("d"), BACKGROUND_CONTEXT);
    assert.equal(mark(), "lib/util.py", "a created file is an edit too");
    assert.match(formatJobSummary(summarizeJobs(jobs)[0], true), / · started before your last edit to lib\/util\.py/);
  } finally {
    await stopAllJobs(jobs);
    brain.close?.();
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
    await startJob(session.jobs, { command: REPL_CMD, label: "survivor", waitMs: SOON });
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
    // An empty bash command on the exited job returns its output: the agent has read it.
    const read = await bashTool(10, session.jobs).execute({ command: "", job: unread }, { env: undefined, diagnostic: () => {} }, BACKGROUND_CONTEXT);
    assert.notEqual(read.isError, true);
    assert.equal(read.output[0].text, "done\nexited (0)");
    assert.equal(summarizeJobs(session.jobs).find((job) => job.handle === unread).unreadLines, 0, "returned by bash is read");
    outcome = await collapseLiveSession(session, options, "test collapse again");
    session = outcome.session;
    assert.deepEqual(labelsOf(session.jobs), ["survivor"]);

    // Process is still alive after collapse!
    const ping = await sendJob(session.jobs, { handle: "J1", input: "post-collapse", waitMs: SOON });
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
    const verdict = await session.reviewCollapseRequest();
    assert.equal(verdict.kind, "collapse");
    const outcome = await collapseLiveSession(session, options, verdict.reason, {}, { automatic: true, trigger: verdict.trigger });
    session = outcome.session;
    await waitForRunEnd(session);
  };
  try {
    await startJob(jobs, { command: REPL_CMD, label: "runner", waitMs: SOON });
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
    await startJob(jobs, { command: REPL_CMD, label: "runner", waitMs: SOON });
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
      /keep J9: No job has the handle J9\. There are no jobs\./,
    );
    await startJob(jobs, { command: REPL_CMD, label: "runner", waitMs: SOON });

    await assert.rejects(
      collapse.execute({ message: "Collapsing.", next: "Go on.", keep: ["J1", "J9"], archive: [] }, api, {}),
      (error) => /Nothing was written/.test(error.message) && /keep J9: No job has the handle J9\. Jobs: J1 \(running\)\./.test(error.message) && !/keep J1/.test(error.message),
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
    await startJob(table, { command: REPL_CMD, label: "dev harness", waitMs: SOON });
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
