/**
 * The rest until the person writes, when their last message has no chat reply
 * and the agent wrote plain text (§10; docs/rest-unsent-answer-breaks.md).
 * The person never sees plain text, so an answer written beside a `sleep` call
 * was lost: 5 of 62 rests in the Atlas-index benchmark. Offline: the faux
 * provider scripts every response, and each case owns its project.
 */
import "./agent-reminder.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { describe } from "node:test";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

import { openBrain } from "../dist/runtime/brain-store.js";
import { closeLiveSession, collapseLiveSession, openLiveSession, submitInput, waitForRunEnd } from "../dist/runtime/live-session.js";
import { RestDoc } from "../dist/runtime/sleep-task.js";
import { REST_UNSENT_TEXT_MIN, personAwaitsReply, restUnsentRefusal } from "../dist/runtime/tools.js";

const PERSON = "OracleToes";
const NOW = () => 1_700_000_000_000;
const REFUSAL = restUnsentRefusal(PERSON);
/** An answer the person asked for, as the benchmark's lost ones were: plain text. */
const ANSWER = "The Reddit key has the form https://reddit.com/comments/<id>, and LAST30DAYS_ENGINE picks the engine.";
/** What the agent often writes beside its last `sleep`, after it has answered. */
const CLOSING = "Task complete: both functions are added, the tests pass and the person is informed. I will rest until they write.";

const open = async (extra = {}) => {
  const root = mkdtempSync(join(tmpdir(), "carto-ru-"));
  mkdirSync(join(root, ".brain"), { recursive: true });
  const brain = await openBrain(":memory:");
  const faux = fauxProvider({ provider: "faux-test", models: [{ id: "faux-model", contextWindow: 100_000 }] });
  const models = createModels();
  models.setProvider(faux.provider);
  // Every request's messages, as the model receives them.
  const requests = [];
  const options = { root, brain, models, model: { provider: "faux-test", modelId: "faux-model" }, person: PERSON, now: NOW, ...extra };
  const session = await openLiveSession(options);
  /** One assistant message: plain text (or none) and its tool calls, `[name, args, id]` each. */
  const says = (text, ...calls) => (context) => {
    requests.push(structuredClone(context.messages));
    const parts = [...(text === "" ? [] : [fauxText(text)]), ...calls.map(([name, args, id]) => fauxToolCall(name, args, { id }))];
    return fauxAssistantMessage(parts, calls.length === 0 ? {} : { stopReason: "toolUse" });
  };
  const close = async (live = session) => {
    await closeLiveSession(live).catch(() => undefined);
    await brain.close();
    rmSync(root, { recursive: true, force: true });
  };
  return { root, brain, faux, requests, options, session, says, close };
};
const run = async (session, text) => (await submitInput(session, text)).wait(BACKGROUND_CONTEXT);
const textOf = (message) => typeof message.content === "string" ? message.content : message.content.filter((part) => part.type === "text").map((part) => part.text).join("");
/** The stored result of one tool call, wherever it sits in the requests. */
const resultOf = (requests, id) => requests.flat().find((message) => message.role === "toolResult" && message.toolCallId === id);
const agentChat = async (brain) => (await brain.read()).chat.filter((record) => record.author === "agent").map((record) => record.text);

describe("a rest until the person writes is refused once when their message has only plain text for an answer", { concurrency: 4 }, () => {
  test("an answer written beside `sleep` is not lost: the rest is refused, the run goes on, and the chat that follows reaches the person", async () => {
    const env = await open();
    env.faux.setResponses([
      env.says(ANSWER, ["sleep", {}, "r1-sleep"]),
      env.says("", ["chat", { text: ANSWER }, "r1-chat"]),
      env.says("", ["sleep", {}, "r1-rest"]),
    ]);
    try {
      assert.equal((await run(env.session, "what is the Reddit key, and which variable picks the engine?")).status, "done");
      assert.equal(env.requests.length, 3, "the first sleep did not end the run; the one after the chat did");
      const refused = resultOf(env.requests, "r1-sleep");
      assert.ok(textOf(refused).includes(REFUSAL), "the sleep result says why it did not rest and what to do");
      assert.notEqual(refused.isError, true, "it is an answer, not a failed call");
      assert.match(REFUSAL, new RegExp(`^Not resting: ${PERSON}'s last message has no reply in chat`));
      assert.deepEqual(await agentChat(env.brain), [ANSWER], "the answer is in Chat, once");
    } finally { await env.close(); }
  });

  test("an answer written beside a ledger call, with the bare `sleep` one message later, is refused all the same", async () => {
    const env = await open();
    env.faux.setResponses([
      env.says(ANSWER, ["ledger", { kind: "note", text: "Answered the question." }, "r2-ledger"]),
      env.says("", ["sleep", {}, "r2-sleep"]),
      env.says("", ["sleep", {}, "r2-rest"]),
    ]);
    try {
      assert.equal((await run(env.session, "what is the Reddit key?")).status, "done");
      assert.equal(env.requests.length, 3, "the text of an earlier message still counts at the sleep");
      assert.ok(textOf(resultOf(env.requests, "r2-sleep")).includes(REFUSAL));
    } finally { await env.close(); }
  });

  test("it cannot loop: after one refusal, more plain text beside a second `sleep` rests", async () => {
    const env = await open();
    env.faux.setResponses([
      env.says(ANSWER, ["sleep", {}, "r3-sleep"]),
      env.says(CLOSING, ["sleep", {}, "r3-again"]),
      env.says("", ["sleep", {}, "r3-never"]),
    ]);
    try {
      assert.equal((await run(env.session, "what is the Reddit key?")).status, "done");
      assert.equal(env.requests.length, 2, "the second sleep ended the run, although no chat was sent and more text was written");
      assert.ok(textOf(resultOf(env.requests, "r3-sleep")).includes(REFUSAL));
      assert.deepEqual(await agentChat(env.brain), []);
    } finally { await env.close(); }
  });

  test("a `chat` call that failed is not a reply: the text beside it still stops the rest", async () => {
    const env = await open();
    env.faux.setResponses([
      env.says(ANSWER, ["chat", {}, "r4-chat"]),
      env.says("", ["sleep", {}, "r4-sleep"]),
      env.says("", ["sleep", {}, "r4-rest"]),
    ]);
    try {
      assert.equal((await run(env.session, "what is the Reddit key?")).status, "done");
      assert.equal(resultOf(env.requests, "r4-chat")?.isError, true, "the chat call failed, so nothing reached the person");
      assert.equal(env.requests.length, 3);
      assert.ok(textOf(resultOf(env.requests, "r4-sleep")).includes(REFUSAL));
    } finally { await env.close(); }
  });

  test("an answer written beside a timed `sleep` is still unsent in the run the wake starts: the rest until the person writes is refused there", async () => {
    // Seen with Qwen (benchmark vr-q2-full-12): the answer beside `sleep({seconds: 1})`, then a bare `sleep` after the wake.
    let clock = NOW();
    let armed;
    const restArmed = new Promise((resolve) => { armed = resolve; });
    let woken;
    const wokenRun = new Promise((resolve) => { woken = resolve; });
    // A wait that fails after 3 s: a break here must fail this test, not hang the suite.
    const within = (promise, what) => {
      let timer;
      const late = new Promise((_, reject) => { timer = setTimeout(() => reject(new Error(`${what} did not happen within 3 s`)), 3000); });
      return Promise.race([promise, late]).finally(() => clearTimeout(timer));
    };
    const env = await open({
      now: () => clock,
      setTimer: (callback, delayMs) => { if (delayMs === 1000) armed(callback); return () => undefined; },
    });
    const afterWake = env.says("", ["sleep", {}, "r7-sleep"]);
    env.faux.setResponses([
      env.says(ANSWER, ["sleep", { seconds: 1 }, "r7-timed"]),
      (context) => { woken(); return afterWake(context); },
      env.says("", ["chat", { text: ANSWER }, "r7-chat"]),
      env.says("", ["sleep", {}, "r7-rest"]),
    ]);
    try {
      assert.equal((await run(env.session, "what is the Reddit key?")).status, "done");
      assert.equal(env.requests.length, 1, "the timed rest ended the run");
      const wake = await within(restArmed, "the timed rest");
      clock += 1000;
      wake();
      await within(wokenRun, "the run after the wake");
      await within(waitForRunEnd(env.session), "the end of the run after the wake");
      assert.equal(env.requests.length, 4, "the bare sleep of the woken run did not rest; the one after the chat did");
      assert.ok(textOf(resultOf(env.requests, "r7-sleep")).includes(REFUSAL), "the text of the run before the timed rest still counts");
      assert.deepEqual(await agentChat(env.brain), [ANSWER]);
    } finally { await env.close(); }
  });

  test("an answer the turn-end reminder was given for and that still was not sent stops the rest too", async () => {
    const env = await open();
    env.faux.setResponses([
      env.says(ANSWER),
      env.says("", ["sleep", {}, "r5-sleep"]),
      env.says("", ["sleep", {}, "r5-rest"]),
    ]);
    try {
      assert.equal((await run(env.session, "what is the Reddit key?")).status, "done");
      assert.match(textOf(env.requests[1].at(-1)), /your last answer was plain text/, "the reminder was given");
      assert.equal(env.requests.length, 3, "the continuation is the same run: its text is still unsent at the sleep");
      assert.ok(textOf(resultOf(env.requests, "r5-sleep")).includes(REFUSAL));
    } finally { await env.close(); }
  });

  test("the refusal is a stored tool result: every later request extends the one before, and no message is added for it", async () => {
    const env = await open();
    env.faux.setResponses([
      env.says(ANSWER, ["sleep", {}, "r6-sleep"]),
      env.says("", ["bash", { command: "true" }, "r6-tree"]),
      env.says("", ["sleep", {}, "r6-rest"]),
    ]);
    try {
      assert.equal((await run(env.session, "what is the Reddit key?")).status, "done");
      assert.equal(env.requests.length, 3);
      for (const index of [1, 2]) {
        const before = env.requests[index - 1];
        const now = env.requests[index];
        assert.equal(JSON.stringify(now.slice(0, before.length)), JSON.stringify(before), `request ${index + 1} changed what request ${index} sent`);
        assert.deepEqual(now.slice(before.length).map((message) => message.role), ["assistant", "toolResult"], `request ${index + 1} adds only the answer and its result`);
      }
    } finally { await env.close(); }
  });
});

describe("a rest that is not refused", { concurrency: 4 }, () => {
  /** The run ends at the first `sleep`; a second response is there only to show a refusal. */
  const rests = async (env, message, responses, expected, why) => {
    env.faux.setResponses([...responses, env.says("", ["sleep", {}, "extra"])]);
    assert.equal((await run(env.session, message)).status, "done");
    assert.equal(env.requests.length, expected, why);
    assert.doesNotMatch(JSON.stringify(env.requests), /Not resting/);
  };

  test("a closing word shorter than the least length beside `sleep` rests, and the least length itself does not", async () => {
    const env = await open();
    const word = "Done. Resting until they write.";
    try {
      assert.ok(word.length < REST_UNSENT_TEXT_MIN);
      await rests(env, "thanks", [env.says(`  ${word.padEnd(REST_UNSENT_TEXT_MIN - 1, ".")}  \n`, ["sleep", {}, "n1"])], 1, "one character under the least length, spaces around it not counted");
      env.faux.setResponses([env.says(word.padEnd(REST_UNSENT_TEXT_MIN, "."), ["sleep", {}, "n1-at"]), env.says("", ["sleep", {}, "n1-rest"])]);
      await run(env.session, "thanks again");
      assert.ok(textOf(resultOf(env.requests, "n1-at")).includes(REFUSAL), "the least length is refused");
    } finally { await env.close(); }
  });

  test("lines of narration before tool calls do not add up to an answer", async () => {
    const env = await open();
    const line = "Checking the tree before I answer.";
    try {
      assert.ok(line.length < REST_UNSENT_TEXT_MIN && line.length * 3 > REST_UNSENT_TEXT_MIN);
      await rests(env, "have a look around", [
        env.says(line, ["bash", { command: "true" }, "n7-a"]),
        env.says(line, ["bash", { command: "true" }, "n7-b"]),
        env.says(line, ["sleep", {}, "n7"]),
      ], 3, "the longest single text counts, not the sum");
    } finally { await env.close(); }
  });

  test("the person has their chat reply: a long closing remark beside `sleep` is not taken for an answer", async () => {
    const env = await open();
    try {
      await rests(env, "add subtract and divide", [
        env.says("", ["chat", { text: "Both are added and the tests pass." }, "n2-chat"]),
        env.says(CLOSING, ["sleep", {}, "n2"]),
      ], 2, "the benchmark's commonest rest: answered by chat, then a remark of 35 to 596 characters");
      assert.deepEqual(await agentChat(env.brain), ["Both are added and the tests pass."], "and the agent was not made to say it twice");
    } finally { await env.close(); }
  });

  test("text beside the `chat` call that answers, then `sleep`, rests", async () => {
    const env = await open();
    try {
      await rests(env, "what is the Reddit key?", [
        env.says(ANSWER, ["chat", { text: ANSWER }, "n3-chat"]),
        env.says("", ["sleep", {}, "n3"]),
      ], 2, "the answer was sent");
    } finally { await env.close(); }
  });

  test("a timed rest is not the rest until the person writes: text beside `sleep` with seconds rests", async () => {
    const env = await open();
    try {
      await rests(env, "watch the build", [env.says(ANSWER, ["sleep", { seconds: 600 }, "n4"])], 1, "the agent wakes by itself and can still answer");
      const rest = await env.session.harness.snapshot(RestDoc, env.session.conversation.id, BACKGROUND_CONTEXT);
      assert.notEqual(rest?.active ?? null, null, "the timed rest was made");
    } finally { await env.close(); }
  });

  test("after the agent's own collapse its message is the newest in Chat: a closing remark beside `sleep` in the new context rests", async () => {
    const env = await open();
    let live = env.session;
    try {
      env.faux.setResponses([
        env.says("", ["collapse", { message: "The work is done and recorded; collapsing.", next: "Nothing is left; rest.", keep: [], archive: [] }, "n5-collapse"]),
        env.says(CLOSING, ["sleep", {}, "n5"]),
        env.says("", ["sleep", {}, "n5-extra"]),
      ]);
      assert.equal((await run(live, "finish and tell me")).status, "done");
      const outcome = await collapseLiveSession(live, env.options, live.takeCollapseRequest(), {}, { automatic: true });
      live = outcome.session;
      assert.equal(outcome.resumed, true, "the new context goes on by itself");
      await waitForRunEnd(live);
      assert.equal(env.requests.length, 2, "the new context's sleep rested");
      assert.doesNotMatch(JSON.stringify(env.requests), /Not resting/);
    } finally { await env.close(live); }
  });

  test("a new message starts clean: text of the run before is not an answer to it, and the one refusal is there again", async () => {
    const env = await open();
    try {
      await rests(env, "add subtract and divide", [
        env.says("", ["chat", { text: "Both are added." }, "n6-chat"]),
        env.says(CLOSING, ["sleep", {}, "n6"]),
      ], 2, "run 1 rests with a closing remark on the count");
      await rests(env, "thanks", [env.says("", ["sleep", {}, "n6-bare"])], 3, "run 2: no text was written for this message, so the rest is not refused");
      // Run 3 uses its refusal; run 4 must have one of its own.
      env.faux.setResponses([env.says(ANSWER, ["sleep", {}, "n6-a"]), env.says("", ["sleep", {}, "n6-b"])]);
      await run(env.session, "what is the Reddit key?");
      env.faux.setResponses([env.says(ANSWER, ["sleep", {}, "n6-c"]), env.says("", ["sleep", {}, "n6-d"])]);
      await run(env.session, "and the engine variable?");
      for (const id of ["n6-a", "n6-c"]) assert.ok(textOf(resultOf(env.requests, id)).includes(REFUSAL), `${id} was refused`);
    } finally { await env.close(); }
  });
});

test("whose turn it is in Chat: the newest record of the person or the agent decides, and a system notice is neither", () => {
  const chat = (...authors) => authors.map((author, index) => ({ id: `c${index}`, author, text: "x", createdAt: index, updatedAt: index }));
  assert.equal(personAwaitsReply(chat()), false, "an empty Chat: nobody waits");
  assert.equal(personAwaitsReply(chat("user")), true);
  assert.equal(personAwaitsReply(chat("user", "agent")), false);
  assert.equal(personAwaitsReply(chat("agent", "user")), true);
  assert.equal(personAwaitsReply(chat("user", "system")), true, "a notice after the person's message is not a reply");
  assert.equal(personAwaitsReply(chat("user", "agent", "system")), false, "a notice after the reply is not a new message");
  assert.equal(personAwaitsReply(chat("system")), false);
});
