import "./agent-reminder.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

import { openBrain } from "../dist/runtime/brain-store.js";
import { handleOf } from "../dist/domain/handles.js";
import { personChatBindings, userText, withoutBlockPart } from "../dist/domain/chat-identity.js";
import { closeLiveSession, collapseLiveSession, openLiveSession, sessionTranscript, submitInput, waitForRunEnd } from "../dist/runtime/live-session.js";
import { createTools } from "../dist/runtime/tools.js";
import { promptHandles, promptItemsOf } from "../dist/ui/prompt-handles.js";

const NOW = 1_700_000_000_000;
const ISO = new Date(NOW).toISOString();

const fixture = async () => {
  const root = mkdtempSync(join(tmpdir(), "carto-handle-"));
  mkdirSync(join(root, ".brain"), { recursive: true });
  const brain = await openBrain(":memory:");
  return { root, brain, cleanup: async () => { await brain.close(); rmSync(root, { recursive: true, force: true }); } };
};
const fauxSetup = () => {
  const faux = fauxProvider({ provider: "faux-test", models: [{ id: "faux-model", contextWindow: 100_000 }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const captured = [];
  const factory = (build) => (context) => { captured.push(structuredClone(context.messages)); return build(context); };
  return { faux, models, captured, factory, ref: { provider: "faux-test", modelId: "faux-model" } };
};
const sleepCall = (id) => fauxAssistantMessage([fauxToolCall("sleep", {}, { id })], { stopReason: "toolUse" });
const partsOf = (message) => typeof message.content === "string" ? [message.content] : message.content.map((part) => part.text ?? "");
/** The user message carrying these words as its last text part. */
const messageSaying = (messages, words) => messages.find((message) => message.role === "user" && partsOf(message).at(-1) === words);
const tool = (root, brain, session, name) => createTools({ root, brain, session: session.state }).find((candidate) => candidate.name === name);
const run = (candidate, args) => candidate.execute(args, { now: () => NOW, callId: "call-x" }, {});
const prefixStable = (requests) => {
  for (let index = 0; index < requests.length - 1; index += 1) {
    assert.deepEqual(requests[index + 1].slice(0, requests[index].length), requests[index], `request ${index + 2} extends request ${index + 1}`);
  }
};

test.describe("the person's message is its Chat record", { concurrency: 3 }, () => {
  test("at idle: a delta part, then the C stamp, then the words; Chat and the transcript hold only the words; prefix stays byte-stable", async () => {
    const { root, brain, cleanup } = await fixture();
    const { faux, models, captured, factory, ref } = fauxSetup();
    faux.setResponses([
      factory(() => fauxAssistantMessage([fauxToolCall("bash", { command: "echo hi" }, { id: "b1" })], { stopReason: "toolUse" })),
      factory(() => sleepCall("s1")),
    ]);
    const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes", now: () => NOW });
    try {
      await (await submitInput(session, "hello there")).wait(BACKGROUND_CONTEXT);
      await waitForRunEnd(session);
      assert.equal(captured.length, 2);
      const message = messageSaying(captured[0], "hello there");
      assert.ok(message, "the words reached the model");
      const parts = partsOf(message);
      assert.match(parts.find((part) => part.includes("<carto-state")) ?? "", /<carto-state/);
      assert.equal(parts.at(-2), `C1 [OracleToes] — ${ISO}\n`, "the stamp sits right before the words");
      prefixStable(captured);
      const chat = (await brain.read()).chat;
      assert.deepEqual(chat.map((record) => record.text), ["hello there"]);
      for (const entry of await sessionTranscript(session)) {
        const first = entry.model?.[0];
        if (first?.role === "user" && userText(first.content).includes("hello")) {
          assert.equal(userText(first.content), "hello there");
          assert.equal(withoutBlockPart(first.content).length, 1);
        }
      }
      // The person's line is its Chat record in every view's numbering: there is no U.
      const items = promptItemsOf(await sessionTranscript(session), session.generation);
      const person = items.find((item) => item.kind === "person");
      assert.equal(person.handle, "C1", "the views read the stamp");
      assert.equal(promptHandles(items).person, undefined);
      assert.equal(promptHandles(items).ephemeral(person.key), undefined, "no X or U number is spent on it");
    } finally {
      await closeLiveSession(session).catch(() => undefined);
      await cleanup();
    }
  });

  test("mid-run steer is stamped too, and `mark C<n>` works in the same generation; U and pin of a C are refused", async () => {
    const { root, brain, cleanup } = await fixture();
    const { faux, models, captured, factory, ref } = fauxSetup();
    faux.setResponses([
      factory(() => fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 0.6; echo done" }, { id: "slow" })], { stopReason: "toolUse" })),
      factory(() => sleepCall("s1")),
    ]);
    const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes", now: () => NOW });
    try {
      const first = await submitInput(session, "first", "steer");
      await new Promise((resolve) => setTimeout(resolve, 250));
      await submitInput(session, "second", "steer");
      await first.wait(BACKGROUND_CONTEXT);
      await waitForRunEnd(session);
      await new Promise((resolve) => setTimeout(resolve, 100));
      await waitForRunEnd(session);
      prefixStable(captured);
      const steer = messageSaying(captured.at(-1), "second");
      assert.ok(steer, "the steer reached the model");
      assert.deepEqual(partsOf(steer), [`C2 [OracleToes] — ${ISO}\n`, "second"], "a bare steer is the stamp and the words");
      assert.deepEqual((await brain.read()).chat.map((record) => record.text), ["first", "second"]);

      await run(tool(root, brain, session, "mark"), { handle: "C2", action: "archive" });
      const marked = (await brain.read()).chat.find((record) => record.text === "second");
      assert.equal(marked.mark.action, "archive");

      await assert.rejects(run(tool(root, brain, session, "mark"), { handle: "U1", action: "archive" }), /U1 is not a handle any more.*C handle/s);
      await assert.rejects(run(tool(root, brain, session, "pin"), { handle: "U1", action: "pin" }), /not a handle any more.*C handle/s);
      await assert.rejects(run(tool(root, brain, session, "pin"), { handle: "C1", action: "pin" }), /C1 is a Chat record\. Only OracleToes can pin or unpin a Chat record/);
      await assert.rejects(run(tool(root, brain, session, "pin"), { handle: "c1", action: "unpin" }), /Chat record/);
      assert.deepEqual((await brain.read()).ephemera, [], "nothing was pinned");
    } finally {
      await closeLiveSession(session).catch(() => undefined);
      await cleanup();
    }
  });

  test("an atlas attachment accepts a person's C handle", async () => {
    const { root, brain, cleanup } = await fixture();
    const { faux, models, factory, ref } = fauxSetup();
    faux.setResponses([factory(() => sleepCall("s1"))]);
    const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes", now: () => NOW });
    try {
      await (await submitInput(session, "remember this")).wait(BACKGROUND_CONTEXT);
      await run(tool(root, brain, session, "atlas"), { title: "t", text: "a note", attachments: [{ kind: "record", handle: "C1" }] });
      const node = (await brain.read()).atlas.at(-1);
      assert.equal(node.attachments.length, 1);
      assert.equal(node.attachments[0].kind, "record");
      await assert.rejects(run(tool(root, brain, session, "atlas"), { title: "t", text: "x", attachments: [{ kind: "record", handle: "U1" }] }), /U1 is not a handle any more.*C handle.*mark/s);
    } finally {
      await closeLiveSession(session).catch(() => undefined);
      await cleanup();
    }
  });

  test("a message carried across a collapse is stamped with its C in the new generation, and `mark` takes it", async () => {
    const { root, brain, cleanup } = await fixture();
    const { faux, models, captured, factory, ref } = fauxSetup();
    faux.setResponses([
      factory(() => fauxAssistantMessage([fauxToolCall("bash", { command: "sleep 0.8" }, { id: "slow" })], { stopReason: "toolUse" })),
      factory(() => sleepCall("s1")),
      factory(() => sleepCall("s2")),
    ]);
    const options = { root, brain, models, model: ref, person: "OracleToes", now: () => NOW };
    const session = await openLiveSession(options);
    let next;
    try {
      await submitInput(session, "working");
      await new Promise((resolve) => setTimeout(resolve, 250));
      await submitInput(session, "a real follow-up", "followUp");
      const outcome = await collapseLiveSession(session, options, "test", {}, { automatic: true, trigger: "automatic" });
      next = outcome.session;
      assert.equal(outcome.carried, 1);
      await waitForRunEnd(next);
      const record = (await brain.read()).chat.find((candidate) => candidate.text === "a real follow-up");
      const handle = handleOf((await brain.read()).handles, "chat", record.id);
      const carried = messageSaying(captured.at(-1), "a real follow-up");
      assert.ok(carried, "the carried message reached the model");
      assert.equal(partsOf(carried).at(-2), `${handle} [OracleToes] — ${ISO}\n`, "it carries the handle the new generation gave its record");
      await run(tool(root, brain, next, "mark"), { handle, action: "delete" });
      assert.equal((await brain.read()).chat.find((candidate) => candidate.id === record.id).mark.action, "delete");
    } finally {
      await closeLiveSession(next ?? session).catch(() => undefined);
      await cleanup();
    }
  });

  test("after a person's collapse the head holds each message under the C it was stamped with", async () => {
    const { root, brain, cleanup } = await fixture();
    const { faux, models, captured, factory, ref } = fauxSetup();
    faux.setResponses([factory(() => sleepCall("s1")), factory(() => sleepCall("s2"))]);
    const options = { root, brain, models, model: ref, person: "OracleToes", now: () => NOW };
    const session = await openLiveSession(options);
    let next;
    try {
      await (await submitInput(session, "one")).wait(BACKGROUND_CONTEXT);
      await waitForRunEnd(session);
      await (await submitInput(session, "two")).wait(BACKGROUND_CONTEXT);
      await waitForRunEnd(session);
      const stamp = (words) => partsOf(messageSaying(captured.at(-1), words)).at(-2);
      assert.equal(stamp("one"), `C1 [OracleToes] — ${ISO}\n`);
      assert.equal(stamp("two"), `C2 [OracleToes] — ${ISO}\n`);
      next = (await collapseLiveSession(session, options, "test")).session;
      const head = readFileSync(next.markdownPath, "utf8");
      for (const [handle, words] of [["C1", "one"], ["C2", "two"]]) {
        assert.match(head, new RegExp(`^${handle} \\[OracleToes\\] — ${ISO.replace(/[.]/g, "\\.")}\\n(?:[^\\n]*\\n)*?${words}$`, "m"), `the head shows ${words} as ${handle}, the header its stamp repeated`);
      }
    } finally {
      await closeLiveSession(next ?? session).catch(() => undefined);
      await cleanup();
    }
  });

  test("an old stored session whose person entries carry no stamp opens, binds the record's C, and shows no handle otherwise", async () => {
    const { root, brain, cleanup } = await fixture();
    const { faux, models, factory, ref } = fauxSetup();
    faux.setResponses([factory(() => sleepCall("s1"))]);
    const options = { root, brain, models, model: ref, person: "OracleToes", now: () => NOW };
    let session = await openLiveSession(options);
    try {
      // Exactly what an older build stored: the words bare, no stamp, no chat identity on the entry.
      await brain.apply({ kind: "chat.record", record: { id: "chat:person:old", author: "user", text: "legacy words", createdAt: NOW, updatedAt: NOW } }, NOW);
      await brain.apply({ kind: "chat.record", record: { id: "chat:person:old2", author: "user", text: "legacy words too", createdAt: NOW + 1, updatedAt: NOW + 1 } }, NOW);
      const submission = await session.conversation.submit({ type: "input", content: "legacy words", whenBusy: "followUp" }, BACKGROUND_CONTEXT);
      await submission.wait(BACKGROUND_CONTEXT);
      await waitForRunEnd(session);
      await closeLiveSession(session);
      session = await openLiveSession(options);
      const entries = await sessionTranscript(session);
      const items = promptItemsOf(entries, session.generation);
      const person = items.find((item) => item.kind === "person");
      assert.ok(person, "the old message is still a person item");
      assert.equal(person.handle, undefined, "no stamp, so no handle of its own");
      assert.equal(item_text(person), "legacy words");
      assert.equal(promptHandles(items).ephemeral(person.key), undefined);
      const bound = personChatBindings(entries, (await brain.read()).chat, new Set());
      assert.deepEqual([...bound.values()], ["chat:person:old"], "the single matching record is its Chat identity");
    } finally {
      await closeLiveSession(session).catch(() => undefined);
      await cleanup();
    }
  });
});
const item_text = (item) => item.item.text;
