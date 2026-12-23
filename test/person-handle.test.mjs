import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

import { openBrain } from "../dist/runtime/brain-store.js";
import { personChatBindings } from "../dist/domain/chat-identity.js";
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
test.describe("the person's message is its Chat record", { concurrency: 3 }, () => {
  test("`archive` and an atlas attachment take a person's C handle in the same generation; U and `keep` of a C are refused", async () => {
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
      assert.equal(node.attachments[0].id, (await brain.read()).chat[0].id);
      await assert.rejects(run(tool(root, brain, session, "atlas"), { title: "t", text: "x", attachments: [{ kind: "record", handle: "U1" }] }), /U1 is not a handle any more.*C handle.*archive/s);
      const collapse = (lists) => run(tool(root, brain, session, "collapse"), { message: "m", next: "n", keep: [], archive: [], ...lists });
      await assert.rejects(collapse({ archive: ["U1"] }), /U1 is not a handle any more.*C handle/s);
      await assert.rejects(collapse({ keep: ["U1"] }), /not a handle any more.*C handle/s);
      await assert.rejects(collapse({ keep: ["C1"] }), /C1 is a Chat record.*Only OracleToes can pin a Chat record/);
      assert.deepEqual((await brain.read()).ephemera, [], "nothing was pinned");
      await collapse({ archive: ["C1"] });
      assert.equal((await brain.read()).chat.find((record) => record.text === "remember this").mark.action, "archive");
    } finally {
      await closeLiveSession(session).catch(() => undefined);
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
      await (await submitInput(session, "  one")).wait(BACKGROUND_CONTEXT);
      await waitForRunEnd(session);
      await (await submitInput(session, "two")).wait(BACKGROUND_CONTEXT);
      await waitForRunEnd(session);
      // Blank input is not a message.
      await submitInput(session, "   ").then((submission) => submission.wait(BACKGROUND_CONTEXT)).catch(() => undefined);
      assert.deepEqual((await brain.read()).chat.map((record) => [record.author, record.text, record.createdAt]), [["user", "  one", NOW], ["user", "two", NOW]], "one record for each message, as it was written");
      const stamp = (words) => partsOf(messageSaying(captured.at(-1), words)).at(-2);
      assert.equal(stamp("  one"), `C1 [OracleToes] — ${ISO}\n`);
      assert.equal(stamp("two"), `C2 [OracleToes] — ${ISO}\n`);
      next = (await collapseLiveSession(session, options, "test")).session;
      const head = readFileSync(next.markdownPath, "utf8");
      for (const [handle, words] of [["C1", "  one"], ["C2", "two"]]) {
        assert.match(head, new RegExp(`^${handle} \\[OracleToes\\] — ${ISO.replace(/[.]/g, "\\.")}\\n(?:[^\\n]*\\n)*?${words}$`, "m"), `the head shows ${words} as ${handle}, the header its stamp repeated`);
        assert.equal(head.split("\n").filter((line) => line === words).length, 1, "once");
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
