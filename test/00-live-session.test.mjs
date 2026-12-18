import "./agent-reminder.mjs";
import assert from "node:assert/strict";
import { chmodSync, existsSync, utimesSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "node:http";
import { pathToFileURL } from "node:url";
import test from "node:test";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

import { openBrain } from "../dist/runtime/brain-store.js";
import { handleOf } from "../dist/domain/handles.js";
import {
  applyOmitNow,
  applyRecordActionNow,
  closeLiveSession,
  collapseLiveSession,
  switchSessionModel,
  interruptRun,
  openLiveSession,
  restoreEphemeral,
  sessionTranscript,
  setProjectModes,
  submitInput,
  togglePause,
  waitForRunEnd,
} from "../dist/runtime/live-session.js";
import { configuredModels } from "../dist/runtime/llama-swap-model.js";
import { ephemeralItemId, generationPaths, pinnedFileTexts, readGenerationEphemera } from "../dist/runtime/collapse.js";
import { createTools } from "../dist/runtime/tools.js";
import { STATE_BLOCK_MARKER } from "../dist/domain/state-block.js";

const fixture = async ({ inMemoryBrain = false } = {}) => {
  const root = mkdtempSync(join(tmpdir(), "carto-live-"));
  mkdirSync(join(root, ".brain"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "verify-me.ts"), "export const answer = 42;\n");
  const brain = await openBrain(inMemoryBrain ? ":memory:" : join(root, ".brain", "brain.sqlite"));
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



const textOf = (message) => typeof message.content === "string" ? message.content : message.content.filter((part) => part.type === "text").map((part) => part.text).join("");
// A result's first text part is Carto's stamp (`R1 [tree] — answers call X1`); the tool's own text is what follows.
const unstamped = (text) => text.replace(/^[RS]\d+ \[[^\]\n]*\] — answers call X\d+\n/, "");
const resultOf = (messages, id) => messages.find((m) => m.role === "toolResult" && m.toolCallId === id);
const blockOf = (messages) => {
  for (const message of messages) {
    if (message.role !== "user") continue;
    const text = typeof message.content === "string" ? message.content : message.content.filter((part) => part.type === "text").map((part) => part.text).find((part) => part.includes("<carto-state>\n"));
    if (typeof text === "string" && text.includes("<carto-state>\n")) return { ...message, content: text.slice(text.indexOf("<carto-state>")) };
  }
  return undefined;
};
const flatten = (messages) => JSON.stringify(messages);
/** Every kept state text (a full block or a compact delta) in a payload, standing alone or leading a message. */
const stateTextsOf = (messages) => messages.filter((message) => message.role === "user").flatMap((message) =>
  (typeof message.content === "string" ? [message.content] : message.content.map((part) => part.text ?? ""))
    .flatMap((text) => { const at = text.search(/<carto-state(-delta)?>/); return at >= 0 && text.slice(0, at).replace(/^<carto-frozen-context>[\s\S]*<\/carto-frozen-context>\s*/, "").trim() === "" ? [text.slice(at)] : []; }));

// Every case owns its own temp project, Brain, harness and faux provider.
// Running the independent cases concurrently avoids a long serial tail.
test.describe("live session", { concurrency: 4 }, () => {
test("a new generation reads existing file pins rather than reporting them unreadable", async () => {
  const { root, brain, cleanup } = await fixture({ inMemoryBrain: true });
  const { models, ref } = fauxSetup();
  const outside = mkdtempSync(join(tmpdir(), "carto-pin-outside-"));
  writeFileSync(join(root, "notes.md"), "a readable markdown pin\n");
  writeFileSync(join(outside, "external.md"), "a readable external pin\n");
  symlinkSync(join(outside, "external.md"), join(root, "external.md"));
  await brain.apply({ kind: "file.pin", path: join(root, "notes.md"), pinned: "user" }, Date.now());
  await brain.apply({ kind: "file.pin", path: join(root, "external.md"), pinned: "user" }, Date.now());
  let session;
  try {
    session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
    assert.match(readFileSync(join(root, ".brain", ".gitignore"), "utf8"), /\n\*\n$/);
    const snapshot = readFileSync(session.markdownPath, "utf8");
    assert.match(snapshot, /a readable markdown pin/);
    assert.match(snapshot, /a readable external pin/);
    assert.doesNotMatch(snapshot, /could not be read/);
  } finally {
    if (session) await closeLiveSession(session);
    await cleanup();
    rmSync(outside, { recursive: true, force: true });
  }
});

test("manual Pi compaction is declined without rewriting the transcript or calling the model", async () => {
  const { root, brain, cleanup } = await fixture({ inMemoryBrain: true });
  const { faux, models, ref } = fauxSetup();
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
  try {
    await session.conversation.configure({ compaction: { enabled: false, keepRecentTokens: 1 } }, BACKGROUND_CONTEXT);
    for (const text of ["first message", "second message"]) {
      await session.conversation.submit({ type: "write", entry: { kind: "test.compaction", model: [{ role: "user", content: text, timestamp: 1 }] } }, BACKGROUND_CONTEXT);
    }
    const before = await session.conversation.context(BACKGROUND_CONTEXT);
    const task = await session.conversation.compact(undefined, BACKGROUND_CONTEXT);
    const outcome = await session.harness.waitForTask(task, BACKGROUND_CONTEXT);
    assert.equal(outcome.state.outcome.status, "completed");
    assert.equal(faux.state.callCount, 0, "declining must not ask the model for a summary");
    assert.deepEqual((await session.conversation.context(BACKGROUND_CONTEXT)).messages, before.messages);
    assert.equal(session.state.collapseTrigger, "automatic");
    assert.match(session.state.collapseRequested, /compaction declined/);
  } finally {
    await closeLiveSession(session);
    await cleanup();
  }
});

test("the continuation loop: a text-only answer is continued with a real block, kept in place in later requests", async () => {
  const { root, brain, cleanup } = await fixture({ inMemoryBrain: true });
  const { faux, models, captured, factory, ref } = fauxSetup();
  faux.setResponses([
    factory(() => fauxAssistantMessage([fauxText("first pass, no tools")], {}, )),
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "call-sleep" })], { stopReason: "toolUse" })),
  ]);
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes", now: () => 1_700_000_000_000 });
  try {
    const submission = await submitInput(session, "think out loud");
    const settled = await submission.wait(BACKGROUND_CONTEXT);
    assert.equal(settled.status, "done");
    assert.equal(captured.length, 2, "the text-only answer triggered exactly one continuation");
    // The continuation request carries a real block, no marker anywhere; it is
    // the last message, because the continuation is the newest entry.
    const states = stateTextsOf(captured[1]);
    assert.equal(states.length, 2, "the start's block and the continuation's delta, both in place");
    assert.match(states[0], /^<carto-state>\n/, "a person's message starts with the full block");
    assert.match(states[1], /^<carto-state-delta>\n/, "a continuation carries the compact delta");
    assert.doesNotMatch(states[1], /channel:/, "a delta has no channel line");
    const continuationBlock = { content: states[1] };
    // The continuation is the last message; the one-shot plain-text nudge rides in it, after the delta.
    assert.equal(textOf(captured[1].at(-1)), states[1]);
    assert.match(states[1], /<\/carto-state-delta>\n\nyour last answer was plain text/);
    assert.ok(!flatten(captured[1]).includes(STATE_BLOCK_MARKER));
    // The store holds the block as real text, never the marker.
    const transcript = await session.conversation.context(BACKGROUND_CONTEXT);
    const raw = JSON.stringify(transcript.entries);
    assert.ok(!raw.includes(STATE_BLOCK_MARKER), "no marker is stored any more");
    assert.deepEqual(stateTextsOf(transcript.messages), states, "the kept texts are the texts the request sent");
  } finally {
    await closeLiveSession(session);
    await cleanup();
  }
});

const NUDGE = "call chat now, else sleep";
/** The user messages of a request that carry the plain-text nudge. */
const nudgesOf = (messages) => messages.filter((message) => message.role === "user" && textOf(message).includes(NUDGE));
const nudgeOf = (messages) => nudgesOf(messages)[0];

test("a final plain-text answer gets one nudge, kept in its continuation", async () => {
  const { root, brain, cleanup } = await fixture({ inMemoryBrain: true });
  const { faux, models, captured, factory, ref } = fauxSetup();
  faux.setResponses([
    factory(() => fauxAssistantMessage([fauxText("leaked answer, no tools")], {})),
    factory(() => fauxAssistantMessage([fauxToolCall("chat", { text: "here it is properly" }, { id: "call-chat" })], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "call-sleep" })], { stopReason: "toolUse" })),
  ]);
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes", now: () => 1_700_000_000_000 });
  try {
    const settled = await (await submitInput(session, "say the thing")).wait(BACKGROUND_CONTEXT);
    assert.equal(settled.status, "done");
    assert.equal(captured.length, 3);
    const nudge = nudgeOf(captured[1]);
    assert.ok(nudge, "the continuation after the plain-text answer carries the one-shot nudge");
    assert.equal(nudge, captured[1].at(-1), "the nudge is in the continuation, the newest message");
    assert.match(textOf(nudge), /^<carto-state-delta>\n[\s\S]*<\/carto-state-delta>\n\nyour last answer was plain text; OracleToes cannot see it/);
    assert.ok(blockOf(captured[1]), "the state block is still there alongside the nudge");
    // Kept: the next request extends the nudged one byte for byte, nudge included, and gives no second one.
    assert.deepEqual(captured[2].slice(0, captured[1].length), captured[1], "the request after the nudge extends it byte for byte");
    assert.equal(nudgesOf(captured[2]).length, 1, "the nudge stays where it was sent and is not given again");
    // Stored with the continuation, so the store holds what was sent.
    const messages = (await session.conversation.context(BACKGROUND_CONTEXT)).messages;
    assert.deepEqual(nudgesOf(messages).map(textOf), [textOf(nudge)], "the nudge is persisted, unchanged");
    // The compliance actually landed as a Chat record.
    const chat = (await brain.read()).chat.find((record) => record.text === "here it is properly");
    assert.ok(chat, "the chat call the nudge steered toward is a Brain record");
  } finally {
    await closeLiveSession(session);
    await cleanup();
  }
});

test("text beside a tool call is never nudged, even when a later answer yields without text", async () => {
  const { root, brain, cleanup } = await fixture({ inMemoryBrain: true });
  const { faux, models, captured, factory, ref } = fauxSetup();
  faux.setResponses([
    factory(() => fauxAssistantMessage([fauxText("let me look at the file"), fauxToolCall("read", { path: "src/verify-me.ts" }, { id: "call-read" })], { stopReason: "toolUse" })),
    // A yield with no text: its continuation must not inherit the narration above.
    factory(() => fauxAssistantMessage([fauxThinking("nothing to say yet")], {})),
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "call-sleep" })], { stopReason: "toolUse" })),
  ]);
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes", now: () => 1_700_000_000_000 });
  try {
    const settled = await (await submitInput(session, "look then rest")).wait(BACKGROUND_CONTEXT);
    assert.equal(settled.status, "done");
    assert.equal(captured.length, 3);
    for (const messages of captured) assert.equal(nudgeOf(messages), undefined, "narration before a call is mid-run work, not a final answer");
  } finally {
    await closeLiveSession(session);
    await cleanup();
  }
});

test("the kept nudge survives a restart: a reopened session still sends it in place", async () => {
  const { root, brain, cleanup } = await fixture();
  const { faux, models, captured, factory, ref } = fauxSetup();
  faux.setResponses([
    factory(() => fauxAssistantMessage([fauxText("leaked before the restart")], {})),
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "call-sleep-1" })], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "call-sleep-2" })], { stopReason: "toolUse" })),
  ]);
  const options = { root, brain, models, model: ref, person: "OracleToes", now: () => 1_700_000_000_000 };
  let session = await openLiveSession(options);
  try {
    assert.equal((await (await submitInput(session, "before the restart")).wait(BACKGROUND_CONTEXT)).status, "done");
    const nudged = captured[1];
    const nudge = textOf(nudgeOf(nudged));
    await closeLiveSession(session);
    session = undefined;
    session = await openLiveSession(options);
    assert.deepEqual(nudgesOf((await session.conversation.context(BACKGROUND_CONTEXT)).messages).map(textOf), [nudge], "the reopened context holds the nudge, unchanged");
    assert.equal((await (await submitInput(session, "after the restart")).wait(BACKGROUND_CONTEXT)).status, "done");
    const after = captured.at(-1);
    assert.deepEqual(after.slice(0, nudged.length), nudged, "the first request after the restart still extends the nudged one byte for byte");
    assert.equal(nudgesOf(after).length, 1, "no second nudge: the new run's answers called tools");
  } finally {
    if (session) await closeLiveSession(session);
    await cleanup();
  }
});

test("the nudge is one-shot: a second leaked answer in the same run is not nudged again", async () => {
  const { root, brain, cleanup } = await fixture({ inMemoryBrain: true });
  const { faux, models, captured, factory, ref } = fauxSetup();
  faux.setResponses([
    factory(() => fauxAssistantMessage([fauxText("first leak")], {})),
    factory(() => fauxAssistantMessage([fauxText("second leak")], {})),
    factory(() => fauxAssistantMessage([fauxText("third leak")], {})),
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "call-sleep" })], { stopReason: "toolUse" })),
  ]);
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes", now: () => 1_700_000_000_000 });
  try {
    const settled = await (await submitInput(session, "keep leaking")).wait(BACKGROUND_CONTEXT);
    assert.equal(settled.status, "done");
    assert.equal(captured.length, 4);
    assert.equal(nudgesOf(captured[1]).length, 1, "the first continuation is nudged");
    assert.equal(nudgesOf(captured[2]).length, 1, "one-shot: the first nudge is kept, no second one");
    assert.equal(nudgesOf(captured[3]).length, 1, "one-shot: no third nudge");
  } finally {
    await closeLiveSession(session);
    await cleanup();
  }
});

test("a run that called chat is never nudged, even when its last answer was text", async () => {
  const { root, brain, cleanup } = await fixture({ inMemoryBrain: true });
  const { faux, models, captured, factory, ref } = fauxSetup();
  faux.setResponses([
    factory(() => fauxAssistantMessage([fauxText("thinking aloud"), fauxToolCall("chat", { text: "said it" }, { id: "call-chat" })], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxText("and some more text after")], {})),
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "call-sleep" })], { stopReason: "toolUse" })),
  ]);
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes", now: () => 1_700_000_000_000 });
  try {
    const settled = await (await submitInput(session, "work and speak")).wait(BACKGROUND_CONTEXT);
    assert.equal(settled.status, "done");
    for (const messages of captured) assert.equal(nudgeOf(messages), undefined, "chat already happened; the nudge stays out");
  } finally {
    await closeLiveSession(session);
    await cleanup();
  }
});

test("the nudge accounting resets when a settled run ends and a person speaks again", async () => {
  const { root, brain, cleanup } = await fixture({ inMemoryBrain: true });
  const { faux, models, captured, factory, ref } = fauxSetup();
  faux.setResponses([
    factory(() => fauxAssistantMessage([fauxText("first run leak")], {})),
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "call-sleep-1" })], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxText("second run leak")], {})),
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "call-sleep-2" })], { stopReason: "toolUse" })),
  ]);
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes", now: () => 1_700_000_000_000 });
  try {
    assert.equal((await (await submitInput(session, "first direction")).wait(BACKGROUND_CONTEXT)).status, "done");
    assert.equal(nudgesOf(captured[1]).length, 1, "the first run's leak is nudged");
    assert.equal((await (await submitInput(session, "second direction")).wait(BACKGROUND_CONTEXT)).status, "done");
    assert.equal(nudgesOf(captured[3]).length, 2, "the fresh run gets its own one-shot nudge; the first stays kept");
  } finally {
    await closeLiveSession(session);
    await cleanup();
  }
});

test("a turn records chat, reads, and writes Atlas with one kept block", async () => {
  const { root, brain, cleanup } = await fixture({ inMemoryBrain: true });
  const { faux, models, captured, factory, ref } = fauxSetup();
  faux.setResponses([
    factory(() => fauxAssistantMessage([
      fauxToolCall("read", { path: "src/verify-me.ts", offset: 1, limit: 1 }, { id: "call-read" }),
      fauxToolCall("chat", { text: "hello person" }, { id: "call-1" }),
      fauxToolCall("atlas", {
        title: "The answer",
        text: "The answer is 42.",
        attachments: [{ kind: "file", path: "src/verify-me.ts" }],
      }, { id: "call-atlas" }),
    ], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "call-sleep" })], { stopReason: "toolUse" })),
  ]);
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes", now: () => 1_700_000_000_000 });
  try {
    const submission = await submitInput(session, "remember this fact");
    const settled = await submission.wait(BACKGROUND_CONTEXT);
    assert.equal(settled.status, "done");
    const current = await brain.read();
    assert.equal(current.atlas.length, 1);
    assert.deepEqual(current.atlas[0].attachments, [{ kind: "file", path: "src/verify-me.ts" }]);
    // The person's words are Chat, recorded as they were sent (§2.3), then the agent's.
    assert.deepEqual(current.chat.map((record) => [record.author, record.text]), [
      ["user", "remember this fact"],
      ["agent", "hello person"],
    ]);
    assert.ok(session.state.pending.some((item) => item.kind === "chat" && item.action === "record" && item.id === "chat:call-1"));
    assert.equal(captured.length, 2);
    // The one block was rendered where the run started, before the person's
    // message; it stays in place, byte for byte, and nothing trails the payload.
    const firstBlock = blockOf(captured[0]);
    assert.ok(firstBlock);
    assert.notEqual(captured[0].at(-1), firstBlock, "the block is not a trailing message");
    assert.match(firstBlock.content, /session-observed writes \(not exhaustive\): none/);
    assert.ok(!flatten(captured[0]).includes(STATE_BLOCK_MARKER));
    assert.match(flatten(captured[1]), /export const answer = 42/);
    assert.deepEqual(stateTextsOf(captured[1]), stateTextsOf(captured[0]), "the later request sends the same single block");
    assert.deepEqual(blockOf(captured[1]), firstBlock, "the later request sends the same block");
    assert.ok(!flatten(captured[1]).includes(STATE_BLOCK_MARKER));
  } finally {
    await closeLiveSession(session);
    await cleanup();
  }
});

test("committed tool errors remain visible with the real result handle until a later completed round", async () => {
  const { root, brain, cleanup } = await fixture({ inMemoryBrain: true });
  const { faux, models, captured, factory, ref } = fauxSetup();
  faux.setResponses([
    factory(() => fauxAssistantMessage([fauxToolCall("read", { path: "missing.txt" }, { id: "failed-read" })], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxText("considering the result")], {})),
    factory(() => fauxAssistantMessage([fauxToolCall("read", { path: "src/verify-me.ts" }, { id: "good-read" })], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "sleep-after-read" })], { stopReason: "toolUse" })),
  ]);
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
  try {
    const submission = await submitInput(session, "inspect the files");
    assert.equal((await submission.wait(BACKGROUND_CONTEXT)).status, "done");
    assert.equal(captured.length, 4);
    // The failure is the footer's business now (an attention line on the round's
    // last result, kept); the one block is not re-rendered.
    const blocks = (messages) => stateTextsOf(messages).length;
    assert.equal(blocks(captured[1]), 1);
    assert.equal(blocks(captured[2]), 2, "the text-only answer's continuation kept a delta of its own");
    assert.match(flatten(captured[2]), /Last completed tool round: `read` failed \(R1\)/);
    assert.doesNotMatch(blockOf(captured[3]).content, /Last completed tool round/);
  } finally {
    await closeLiveSession(session);
    await cleanup();
  }
});

test("vision reads survive the request and archive, while image pins are refused and switching updates vision", async () => {
  const { root, brain, cleanup } = await fixture({ inMemoryBrain: true });
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aN8AAAAASUVORK5CYII=", "base64");
  writeFileSync(join(root, "pixel.dat"), png);
  const faux = fauxProvider({ provider: "faux-vision", models: [
    { id: "vision", contextWindow: 100_000, input: ["text", "image"] },
    { id: "text", contextWindow: 100_000, input: ["text"] },
  ] });
  const models = createModels(); models.setProvider(faux.provider);
  const captured = [];
  const factory = (build) => (context) => { captured.push(structuredClone(context.messages)); return build(context); };
  faux.setResponses([
    factory(() => fauxAssistantMessage([fauxToolCall("tree", { depth: 1 }, { id: "image-tree" })], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxToolCall("read", { path: "pixel.dat" }, { id: "image-read" })], { stopReason: "toolUse" })),
    factory((ctx) => {
      const tree = textOf(ctx.messages.find((m) => m.role === "toolResult" && m.toolCallId === "image-tree"));
      const file = tree.split("\n").find((line) => line.includes("pixel.dat"));
      const handle = file?.match(/\bF\d+\b/)?.[0];
      assert.ok(handle);
      return fauxAssistantMessage([
        fauxToolCall("pin", { action: "pin", handle: "R2" }, { id: "pin-image-result" }),
        fauxToolCall("pin", { action: "pin", handle }, { id: "pin-image-file" }),
      ], { stopReason: "toolUse" });
    }),
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "vision-sleep" })], { stopReason: "toolUse" })),
  ]);
  const options = { root, brain, models, model: { provider: "faux-vision", modelId: "vision" }, person: "OracleToes" };
  let session = await openLiveSession(options);
  try {
    assert.equal((await (await submitInput(session, "inspect pixel")).wait(BACKGROUND_CONTEXT)).status, "done");
    assert.match(blockOf(captured[0]).content, /vision: enabled/);
    const image = captured[2].find((m) => m.role === "toolResult" && m.toolCallId === "image-read");
    const picture = image.content.find((part) => part.type === "image");
    assert.ok(picture, "the image part is still sent, after the stamp");
    assert.equal(picture.data, png.toString("base64"));
    assert.match(flatten(captured[3]), /image results cannot be pinned yet/);
    assert.match(flatten(captured[3]), /image pins are not supported yet/);
    assert.equal((await brain.read()).files.length, 0);
    assert.equal((await brain.read()).ephemera.length, 0);
    const outcome = await collapseLiveSession(session, options, "verify image archive");
    session = outcome.session;
    const archived = (await brain.readArchive()).items.find((item) => item.ephemeral?.model?.some((message) => message.role === "toolResult" && message.content.some((part) => part.type === "image")));
    assert.ok(archived);
    assert.match(archived.ephemeral.text, /\[image\]/);
    assert.equal(archived.ephemeral.model[1].content.find((part) => part.type === "image").data, png.toString("base64"));
    await brain.editArchivedEphemeral(archived, "a caption");
    const editedImage = (await brain.readArchive()).items.find((item) => item.id === archived.id);
    assert.equal(editedImage.ephemeral.text, "a caption\n[image]");
    assert.equal(editedImage.ephemeral.model[1].content.find((part) => part.type === "image").data, png.toString("base64"));
    assert.equal(await restoreEphemeral(session, editedImage), true);
    assert.ok((await sessionTranscript(session)).some((entry) => entry.model?.[0]?.content?.some?.((part) => part.type === "image")));
    await switchSessionModel(session, models, { provider: "faux-vision", modelId: "text" });
    faux.setResponses([
      factory(() => fauxAssistantMessage([fauxToolCall("read", { path: "pixel.dat" }, { id: "text-image-read" })], { stopReason: "toolUse" })),
      factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "text-sleep" })], { stopReason: "toolUse" })),
    ]);
    assert.equal((await (await submitInput(session, "try without vision")).wait(BACKGROUND_CONTEXT)).status, "done");
    assert.match(blockOf(captured[4]).content, /vision: not enabled/);
    const denied = captured[5].find((m) => m.role === "toolResult" && m.toolCallId === "text-image-read");
    assert.equal(denied.isError, true);
    assert.match(JSON.stringify(denied.content), /vision is not enabled/);
  } finally { await closeLiveSession(session); await cleanup(); }
});

test("image file pins are refused by content, including symlinks, and old text pins never decode image bytes", async () => {
  const { root, brain, cleanup } = await fixture({ inMemoryBrain: true });
  const outside = mkdtempSync(join(tmpdir(), "carto-image-outside-"));
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aN8AAAAASUVORK5CYII=", "base64");
  const { assertPinnableFile } = await import("../dist/runtime/workspace.js");
  try {
    const file = join(root, "file.txt");
    writeFileSync(file, "ordinary text");
    assert.doesNotThrow(() => assertPinnableFile(root, file));
    await brain.apply({ kind: "file.pin", path: file, pinned: "user" }, Date.now());
    writeFileSync(file, png);
    assert.throws(() => assertPinnableFile(root, file), /image pins are not supported/);
    assert.equal(pinnedFileTexts(root, await brain.read()).get(file), undefined);
    writeFileSync(join(outside, "picture"), png);
    symlinkSync(join(outside, "picture"), join(root, "external"));
    assert.throws(() => assertPinnableFile(root, join(root, "external")), /image pins are not supported/);
  } finally { rmSync(outside, { recursive: true, force: true }); await cleanup(); }
});

test("llama-swap wire payload carries read images as data URLs", async () => {
  const { root, brain, cleanup } = await fixture({ inMemoryBrain: true });
  const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aN8AAAAASUVORK5CYII=", "base64");
  writeFileSync(join(root, "pixel.png"), png);
  const requests = [];
  const server = createServer((req, res) => {
    if (req.method !== "POST" || req.url !== "/v1/chat/completions") { res.writeHead(404); res.end(); return; }
    let raw = "";
    req.on("data", (chunk) => { raw += chunk; });
    req.on("end", () => {
      requests.push(JSON.parse(raw));
      const name = requests.length === 1 ? "read" : "sleep";
      const args = name === "read" ? '{"path":"pixel.png"}' : '{}';
      const delta = { role: "assistant", tool_calls: [{ index: 0, id: `call-${name}`, type: "function", function: { name, arguments: args } }] };
      const frame = (value) => `data: ${JSON.stringify({ choices: [{ index: 0, delta: value, finish_reason: value === delta ? null : "tool_calls" }] })}\n\n`;
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`${frame(delta)}${frame({})}data: [DONE]\n\n`);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const endpoint = `http://127.0.0.1:${server.address().port}/v1`;
  const ref = { provider: "llama-swap", modelId: "vision" };
  const models = configuredModels({ version: 1, model: "llama-swap/vision", llamaSwapEndpoint: endpoint, contextWindow: 100_000, visionModels: ["vision"] }, ref);
  let session;
  try {
    session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
    assert.equal((await (await submitInput(session, "read the image")).wait(BACKGROUND_CONTEXT)).status, "done");
    assert.equal(requests.length, 2);
    const parts = requests[1].messages.flatMap((message) => Array.isArray(message.content) ? message.content : []);
    assert.ok(parts.some((part) => part.type === "image_url" && part.image_url.url === `data:image/png;base64,${png.toString("base64")}`));
    assert.ok(requests[1].messages.some((message) => (typeof message.content === "string" ? message.content : message.content.map((part) => part.text ?? "").join("")).includes("vision: enabled")));
  } finally {
    if (session) await closeLiveSession(session);
    await new Promise((resolve) => server.close(resolve));
    await cleanup();
  }
});

test("the agent pins live ephemera by visible handles and carries them across collapse", async () => {
  const { root, brain, cleanup } = await fixture({ inMemoryBrain: true });
  const { faux, models, captured, factory, ref } = fauxSetup();
  faux.setResponses([
    factory(() => fauxAssistantMessage([
      fauxThinking("a useful thought"), fauxText("a useful note"),
      fauxToolCall("read", { path: "src/verify-me.ts" }, { id: "read-for-pin" }),
      fauxToolCall("bash", { command: "printf shell-result" }, { id: "bash-for-pin" }),
    ], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage(["X1", "X2", "X3", "R1", "S1"].map((handle) => fauxToolCall("pin", { handle, action: "pin" }, { id: `pin-${handle}` })), { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "sleep-after-pin" })], { stopReason: "toolUse" })),
  ]);
  const options = { root, brain, models, model: ref, person: "OracleToes" };
  let session = await openLiveSession(options);
  try {
    const submission = await submitInput(session, "keep this line");
    assert.equal((await submission.wait(BACKGROUND_CONTEXT)).status, "done");
    // Handles are minted by the live items at each request; the block kept at
    // the start cannot list items made after it, but `pin` resolves them all.
    const pins = (await brain.read()).ephemera;
    assert.deepEqual(pins.map((item) => item.kind).sort(), ["plainText", "readResult", "reasoning", "toolCall", "toolResult"]);
    assert.ok(pins.every((item) => item.pinned === "agent"));
    const reading = pins.find((item) => item.kind === "readResult");
    assert.equal(reading.entity.path, "src/verify-me.ts");
    const kept = pins.find((item) => item.kind === "reasoning");
    await brain.apply({ kind: "ephemeral.pin", item: { ...kept, pinned: "user" } }, Date.now());
    const pinTool = createTools({ root, brain, session: session.state }).find((tool) => tool.name === "pin");
    for (const action of ["pin", "unpin"]) {
      await assert.rejects(pinTool.execute({ action, handle: "X1" }, { now: Date.now }, {}), /only OracleToes/i);
    }
    await pinTool.execute({ action: "unpin", handle: "X2" }, { now: Date.now }, {});
    assert.ok(!(await brain.read()).ephemera.some((item) => item.kind === "plainText"));
    await pinTool.execute({ action: "pin", handle: "X2" }, { now: Date.now }, {});
    writeFileSync(join(root, "src", "verify-me.ts"), "updated file\n");
    const { collapseLiveSession } = await import("../dist/runtime/live-session.js");
    const outcome = await collapseLiveSession(session, options, "person collapse");
    session = outcome.session;
    const after = (await brain.read()).ephemera;
    assert.equal(after.length, 5);
    assert.equal(after.find((item) => item.id === reading.id).text, "updated file\n");
    assert.equal(after.find((item) => item.id === kept.id).pinned, "user");
    const archivedIds = new Set((await brain.readArchive()).items.map((item) => item.id));
    assert.ok(after.every((item) => !archivedIds.has(item.id)));
    assert.equal(session.state.headEphemera.size, 5);
    faux.setResponses([
      factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "sleep-in-new-generation" })], { stopReason: "toolUse" })),
    ]);
    const next = await submitInput(session, "new body");
    assert.equal((await next.wait(BACKGROUND_CONTEXT)).status, "done");
    assert.ok([...session.state.headEphemera.keys()].every((handle) => !session.state.liveEphemera.has(handle)));
    const [headHandle, headItem] = [...session.state.headEphemera].find(([, item]) => item.pinned === "agent");
    const headPin = createTools({ root, brain, session: session.state }).find((tool) => tool.name === "pin");
    await headPin.execute({ action: "unpin", handle: headHandle }, { now: Date.now }, {});
    await closeLiveSession(session);
    session = await openLiveSession(options);
    const reopenedPin = createTools({ root, brain, session: session.state }).find((tool) => tool.name === "pin");
    await reopenedPin.execute({ action: "pin", handle: headHandle }, { now: Date.now }, {});
    assert.ok((await brain.read()).ephemera.some((item) => item.id === headItem.id));
  } finally {
    await closeLiveSession(session);
    await cleanup();
  }
});

// feature/atlas-index. Breaks: (1) the agent reads `A1` from an index head and
// is told no such file exists; (2) it pins that read, and the collapse re-reads
// a file named "A1", finds none and calls the pin stale; (3) a project file
// that really is named A1 can no longer be read.
test("read of an Atlas handle reaches the model, a pin of that read pins the node whole into the next head, and a real file named A1 is still the file", async () => {
  const { root, brain, cleanup } = await fixture({ inMemoryBrain: true });
  await brain.apply({ kind: "atlas.upsert", node: { id: "plan", title: "The plan", text: "Step one.\nStep two, the last line.", links: [], attachments: [], createdAt: 5, updatedAt: 5 } }, 5);
  const handle = handleOf((await brain.read()).handles, "atlas", "plan");
  assert.equal(handle, "A1");
  const { faux, models, captured, factory, ref } = fauxSetup();
  faux.setResponses([
    factory(() => fauxAssistantMessage([fauxToolCall("read", { path: "A1" }, { id: "read-node" })], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxToolCall("pin", { handle: "R1", action: "pin" }, { id: "pin-node-read" })], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "sleep-1" })], { stopReason: "toolUse" })),
  ]);
  const options = { root, brain, models, model: ref, person: "OracleToes", atlasMode: "index" };
  let session = await openLiveSession(options);
  try {
    assert.equal((await (await submitInput(session, "read the plan")).wait(BACKGROUND_CONTEXT)).status, "done");
    await waitForRunEnd(session);
    const node = resultOf(captured[1], "read-node");
    assert.notEqual(node.isError, true);
    assert.match(unstamped(textOf(node)), /^A1 The plan — .*\n {2}Step one\.\nStep two, the last line\.(\n<carto-state-delta>|$)/, "the whole node, with no file handle after it");
    const pinned = resultOf(captured[2], "pin-node-read");
    assert.notEqual(pinned.isError, true, "the pin is answered, not refused: a refusal inside `collapse` keep would stop the collapse");
    assert.match(textOf(pinned), /R1 is a read of the Atlas node A1, so the pin goes on the node\. A1 is pinned: after the next collapse the head holds its whole text/);
    assert.deepEqual((await brain.read()).ephemera, [], "no pin that a collapse would re-read as a file");
    assert.equal((await brain.read()).atlas[0].pinned, "agent");
    assert.equal(JSON.stringify(captured[0]).includes("Step two, the last line."), false, "the first head held the node as an index entry");
    // A collapse after it has no read to make true again, and the new head holds the node whole.
    session = (await collapseLiveSession(session, options, "person collapse")).session;
    assert.deepEqual((await brain.read()).ephemera, []);
    assert.equal((await brain.read()).atlas[0].pinned, "agent", "a collapse the person asked for has no `keep`, so the pin stays");
    // A real file of that name is the file, as with F handles.
    writeFileSync(join(root, "A1"), "a real file\n");
    faux.setResponses([
      factory(() => fauxAssistantMessage([fauxToolCall("read", { path: "A1" }, { id: "read-file" })], { stopReason: "toolUse" })),
      factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "sleep-2" })], { stopReason: "toolUse" })),
    ]);
    const before = captured.length;
    assert.equal((await (await submitInput(session, "read the file")).wait(BACKGROUND_CONTEXT)).status, "done");
    await waitForRunEnd(session);
    assert.ok(JSON.stringify(captured[before]).includes("Step two, the last line."), "the head after the collapse holds the pinned node whole");
    assert.match(unstamped(textOf(resultOf(captured[before + 1], "read-file"))), /^a real file\n/);
  } finally {
    await closeLiveSession(session);
    await cleanup();
  }
});

test("a tree call returns its page in the result, does not end the run, and a second call keeps them", async () => {
  const { root, brain, cleanup } = await fixture({ inMemoryBrain: true });
  const { faux, models, captured, factory, ref } = fauxSetup();
  faux.setResponses([
    factory(() => fauxAssistantMessage([fauxToolCall("tree", { anchor: "src", depth: 1 }, { id: "call-tree-1" })], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxToolCall("read", { path: "F1" }, { id: "call-read-f1" })], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxToolCall("tree", { anchor: root, depth: 2 }, { id: "call-tree-2" })], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "call-sleep" })], { stopReason: "toolUse" })),
  ]);
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes", now: () => 1_700_000_000_000 });
  try {
    const settled = await (await submitInput(session, "look at src")).wait(BACKGROUND_CONTEXT);
    assert.equal(settled.status, "done");
    await waitForRunEnd(session);
    assert.equal(captured.length, 4, "the tree calls did not end the run: every round continued in the same run");
    const first = unstamped(textOf(resultOf(captured[1], "call-tree-1")));
    assert.match(first, /^tree: src \(depth 1\)\n/, "the first result is the tree at src");
    assert.match(first, /verify-me\.ts.*\bF1\b/, "its files carry handles");
    // F1 of the first result is what `read` resolved.
    assert.match(textOf(resultOf(captured[2], "call-read-f1")), /answer = 42/);
    const second = unstamped(textOf(resultOf(captured[3], "call-tree-2")));
    assert.match(second, /^tree: \. \(depth 2\)\n/);
    assert.equal(session.state.tree.anchor, realpathSync(root));
    // No state block carries a tree.
    for (const messages of captured) assert.doesNotMatch(blockOf(messages).content, /T1 tree|\btree: /);
    // The second call is rooted higher: src is an entry, and the file keeps the handle the first call gave it.
    assert.match(second, /verify-me\.ts.*\bF1\b/, "verify-me.ts is still F1");
    assert.ok(await (await brain.treeHandles(root)).handleOfPath(join(root, "src")), "src is an entry of the second result, so the table has it");
  } finally {
    await closeLiveSession(session);
    await cleanup();
  }
});

test("configured tree pages reach the agent and the next page's handles read the right file", async () => {
  const { root, brain, cleanup } = await fixture({ inMemoryBrain: true });
  writeFileSync(join(root, "src", "a.ts"), "page payload\n");
  const { faux, models, captured, factory, ref } = fauxSetup();
  faux.setResponses([
    factory(() => fauxAssistantMessage([fauxToolCall("tree", {}, { id: "page-first" })], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxToolCall("tree", { offset: 1 }, { id: "page-next" })], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxToolCall("read", { path: "F1" }, { id: "page-read" })], { stopReason: "toolUse" })),
    factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "page-sleep" })], { stopReason: "toolUse" })),
  ]);
  const session = await openLiveSession({ root, brain, models, model: ref, treePageSize: 1, person: "OracleToes" });
  try {
    await (await submitInput(session, "page through the tree")).wait(BACKGROUND_CONTEXT);
    await waitForRunEnd(session);
    assert.equal(captured.length, 4);
    const first = textOf(resultOf(captured[1], "page-first"));
    assert.match(first, /next: tree offset 1/);
    assert.doesNotMatch(first, /a\.ts/);
    const next = textOf(resultOf(captured[2], "page-next"));
    assert.match(next, /src\/.*\(context\)/);
    assert.match(next, /a\.ts.*F1/);
    assert.match(flatten(captured[3]), /page payload/);
    assert.equal(session.state.tree.limit, 1);
    assert.equal(session.state.tree.offset, 1);
  } finally { await closeLiveSession(session); await cleanup(); }
});

test("the boundary holds: .brain is unreadable, escapes are rejected", async () => {
  const { root, brain, cleanup } = await fixture({ inMemoryBrain: true });
  const tools = createTools({ root, brain, session: { pending: [], tree: { anchor: root, depth: 2 }, collapseRequested: null, generation: "gen-test", person: "OracleToes", readOnly: false } });
  const api = { callId: "call-x", now: () => 1_700_000_000_000, conversationId: "c", taskId: "t", env: new NodeExecutionEnv({ cwd: root }) };
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  await assert.rejects(byName.read.execute({ path: ".brain/brain.sqlite", offset: 1, limit: 1 }, api, {}), /\.brain/);
  const edit = byName.edit.execute({ path: "../escape.txt", edits: [{ oldText: "", newText: "x" }] }, api, {});
  await assert.rejects(edit, /outside the project root/);
  const editBrain = byName.edit.execute({ path: ".brain/brain.sqlite", edits: [{ oldText: "", newText: "x" }] }, api, {});
  await assert.rejects(editBrain, /\.brain/);
  const createBrain = byName.create.execute({ path: ".brain/new.txt", content: "x" }, api, {});
  await assert.rejects(createBrain, /\.brain/);
  const tree = byName.tree.execute({ anchor: "..", depth: 1 }, api, {});
  await assert.rejects(tree, /an anchor stays inside the project root/);
  const treeGit = byName.tree.execute({ anchor: ".git", depth: 1 }, api, {});
  await assert.rejects(treeGit, /the tree does not show/);
  const validTree = await byName.tree.execute({ anchor: "src", depth: 1 }, api, {});
  // §6.3: the tree is the result, rendered at the anchor, and the call does not end the turn.
  assert.match(validTree.output[0].text, /^tree: src \(depth 1\)\n  /);
  assert.match(validTree.output[0].text, /verify-me\.ts/);
  assert.equal(validTree.control?.terminate, undefined, "the tree call does not end the turn");
  await cleanup();
});

test("project modes persist independently through reopening and collapse", async () => {
  const a = await fixture({ inMemoryBrain: true });
  const b = await fixture({ inMemoryBrain: true });
  const { models, ref } = fauxSetup();
  const options = { root: a.root, brain: a.brain, models, model: ref, person: "OracleToes" };
  let session = await openLiveSession(options);
  let other;
  try {
    assert.equal(session.state.readOnly, false);
    assert.equal(session.state.pathScope, "strict");
    setProjectModes(session, { readOnly: true });
    setProjectModes(session, { pathScope: "relaxed" });
    other = await openLiveSession({ ...options, root: b.root, brain: b.brain });
    assert.equal(other.state.readOnly, false);
    assert.equal(other.state.pathScope, "strict");
    const { collapseLiveSession } = await import("../dist/runtime/live-session.js");
    session = (await collapseLiveSession(session, options, "person collapse")).session;
    assert.equal(session.state.readOnly, true);
    assert.equal(session.state.pathScope, "relaxed");
    await closeLiveSession(session);
    session = await openLiveSession(options);
    assert.equal(session.state.readOnly, true);
    assert.equal(session.state.pathScope, "relaxed");
    setProjectModes(session, { readOnly: false });
    assert.equal(session.state.pathScope, "relaxed");
    assert.deepEqual(JSON.parse(readFileSync(join(a.root, ".brain", "settings.json"), "utf8")), { version: 1, readOnly: false, pathScope: "relaxed" });
    writeFileSync(join(a.root, ".brain", "settings.json"), "invalid");
    assert.throws(() => setProjectModes(session, { readOnly: true }), /Invalid project settings/);
    assert.equal(session.state.readOnly, false);
  } finally {
    await closeLiveSession(session);
    if (other) await closeLiveSession(other);
    await a.cleanup(); await b.cleanup();
  }
});

test("a pinned external read refreshes on collapse in relaxed scope", async () => {
  const { root, brain, cleanup } = await fixture({ inMemoryBrain: true });
  const outside = mkdtempSync(join(tmpdir(), "carto-read-pin-"));
  const file = join(outside, "outside file.txt");
  writeFileSync(file, "fresh external content\n");
  const { models, ref } = fauxSetup();
  const options = { root, brain, models, model: ref, person: "OracleToes" };
  let session = await openLiveSession(options);
  try {
    setProjectModes(session, { pathScope: "relaxed" });
    await brain.apply({ kind: "ephemeral.pin", item: { id: "external-reading", text: "old", kind: "readResult", entity: { callId: "read-outside", tool: "read", path: `@${file}` }, createdAt: Date.now(), pinned: "user" } }, Date.now());
    const { collapseLiveSession } = await import("../dist/runtime/live-session.js");
    session = (await collapseLiveSession(session, options, "person collapse")).session;
    assert.equal((await brain.read()).ephemera.find((item) => item.id === "external-reading").text, "fresh external content\n");
    assert.equal(session.state.pathScope, "relaxed");
  } finally { await closeLiveSession(session); await cleanup(); rmSync(outside, { recursive: true, force: true }); }
});

test("file scope guards normalized and symlinked paths while relaxed read/edit work outside", async () => {
  const { root, brain, cleanup } = await fixture({ inMemoryBrain: true });
  const outside = mkdtempSync(join(tmpdir(), "carto-outside-"));
  const file = join(outside, "other file.txt");
  writeFileSync(file, "before\n");
  mkdirSync(join(outside, ".brain"));
  writeFileSync(join(outside, ".brain", "secret"), "secret");
  symlinkSync(file, join(root, "external-link"));
  symlinkSync(join(root, ".brain"), join(root, "brain-link"));
  symlinkSync(join(outside, "missing"), join(root, "dangling"));
  const state = { pending: [], tree: { anchor: root, depth: 2 }, collapseRequested: null, generation: "gen-test", person: "OracleToes", readOnly: false, pathScope: "strict" };
  const byName = Object.fromEntries(createTools({ root, brain, session: state }).map((tool) => [tool.name, tool]));
  const api = { callId: "scope-test", now: Date.now, conversationId: "c", taskId: "t", env: new NodeExecutionEnv({ cwd: root }) };
  const edit = (path) => byName.edit.execute({ path, edits: [{ oldText: "before", newText: "after" }] }, api, {});
  const read = (path) => byName.read.execute({ path }, api, {});
  try {
    for (const path of [file, `@${file}`, pathToFileURL(file).href, "external-link"]) await assert.rejects(read(path), /outside the project root/);
    await assert.rejects(edit("external-link"), /outside the project root/);
    await assert.rejects(byName.create.execute({ path: "dangling", content: "no" }, api, {}), /unresolved symlink/);
    state.pathScope = "relaxed";
    assert.match(JSON.stringify(await read(`@${file.replace(" ", "\u00a0")}`)), /before/);
    await edit(pathToFileURL(file).href);
    assert.equal(readFileSync(file, "utf8"), "after\n");
    for (const path of ["brain-link/brain.sqlite", join(outside, ".brain", "secret"), `@${join(root, ".brain", "brain.sqlite")}`]) await assert.rejects(read(path), /\.brain/);
    await assert.rejects(byName.create.execute({ path: join(outside, "new"), content: "no" }, api, {}), /outside the project root/);
    state.readOnly = true;
    await assert.rejects(byName.edit.execute({ path: file, edits: [{ oldText: "after", newText: "no" }] }, api, {}), /read only mode/);
    assert.match(JSON.stringify(await read(file)), /after/);
  } finally { await cleanup(); rmSync(outside, { recursive: true, force: true }); }
});

test("the file tools are the package's: read takes offset and limit", async () => {
  const { root, brain, cleanup } = await fixture({ inMemoryBrain: true });
  const tools = createTools({ root, brain, session: { pending: [], tree: { anchor: root, depth: 2 }, collapseRequested: null, generation: "gen-test", person: "OracleToes", readOnly: false } });
  const api = { callId: "call-whole", now: () => 1_700_000_000_000, conversationId: "c", taskId: "t", env: new NodeExecutionEnv({ cwd: root }) };
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  // Verify both ends of the slice, not merely that the first line is absent.
  writeFileSync(join(root, "src", "slice.txt"), "first line\nselected line\nlast line\n");
  const limited = await byName.read.execute({ path: "src/slice.txt", offset: 2, limit: 1 }, api, {});
  const limitedOut = limited.output.map((part) => part.text).join("");
  assert.match(limitedOut, /selected line/);
  assert.doesNotMatch(limitedOut, /first line|last line/);
  await cleanup();
});

test("create refuses a path that exists; edit never creates", async () => {
  const { root, brain, cleanup } = await fixture({ inMemoryBrain: true });
  const tools = createTools({ root, brain, session: { pending: [], tree: { anchor: root, depth: 2 }, collapseRequested: null, generation: "gen-test", person: "OracleToes", readOnly: false } });
  const api = { callId: "call-create", now: () => 1_700_000_000_000, conversationId: "c", taskId: "t", env: new NodeExecutionEnv({ cwd: root }) };
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  const created = await byName.create.execute({ path: "src/new-file.ts", content: "export const x = 1;\n" }, api, {});
  assert.match(created.output[0].text, /Successfully wrote/);
  await assert.rejects(byName.create.execute({ path: "src/new-file.ts", content: "replaced" }, api, {}), /already exists/);
  await assert.rejects(byName.edit.execute({ path: "src/missing.ts", edits: [{ oldText: "", newText: "x" }] }, api, {}), /not_found|not a file/i);
  await cleanup();
});

test("read only mode refuses create and edit, and the block says so", async () => {
  const { root, brain, cleanup } = await fixture({ inMemoryBrain: true });
  const session = { pending: [], tree: { anchor: root, depth: 2 }, collapseRequested: null, generation: "gen-test", person: "OracleToes", readOnly: true };
  const tools = createTools({ root, brain, session });
  const api = { callId: "call-ro", now: () => 1_700_000_000_000, conversationId: "c", taskId: "t", env: new NodeExecutionEnv({ cwd: root }) };
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  await assert.rejects(byName.create.execute({ path: "src/ro.ts", content: "x" }, api, {}), /read only mode/);
  await assert.rejects(
    byName.edit.execute({ path: "src/verify-me.ts", edits: [{ oldText: "42", newText: "43" }] }, api, {}),
    /read only mode/,
  );
  // The tools stay offered; only the call refuses.
  assert.ok(byName.create !== undefined && byName.edit !== undefined && byName.read !== undefined);
  await cleanup();
});

test("the scratch folder is writable in read only mode and nothing outside it is", async () => {
  const { root, brain, cleanup } = await fixture({ inMemoryBrain: true });
  const scratch = join(root, ".scratch", "carto");
  mkdirSync(join(scratch, "spills"), { recursive: true });
  writeFileSync(join(scratch, ".gitignore"), "*\n");
  writeFileSync(join(scratch, "probe.txt"), "old\n");
  const mkTools = (readOnly) => Object.fromEntries(
    createTools({ root, brain, session: { pending: [], tree: { anchor: root, depth: 2 }, collapseRequested: null, generation: "gen-test", person: "OracleToes", readOnly } })
      .map((tool) => [tool.name, tool]),
  );
  const rw = mkTools(false);
  const ro = mkTools(true);
  const api = { callId: "call-scratch", now: () => 1_700_000_000_000, conversationId: "c", taskId: "t", env: new NodeExecutionEnv({ cwd: root }) };
  const edit = (byName, path, edits) => byName.edit.execute({ path, edits }, api, {});
  try {
    // Strict scope (edit mode): read, edit and create reach scratch and spills by path.
    assert.match(JSON.stringify(await rw.read.execute({ path: ".scratch/carto/probe.txt" }, api, {})), /old/);
    await edit(rw, ".scratch/carto/probe.txt", [{ oldText: "old", newText: "new" }]);
    assert.equal(readFileSync(join(scratch, "probe.txt"), "utf8"), "new\n");
    await rw.create.execute({ path: ".scratch/carto/spills/probe.log", content: "x\n" }, api, {});
    assert.ok(existsSync(join(scratch, "spills", "probe.log")));

    // Read only: writes inside the scratch folder go through.
    await ro.create.execute({ path: ".scratch/carto/ro-made.ts", content: "export const y = 1;\n" }, api, {});
    await edit(ro, ".scratch/carto/ro-made.ts", [{ oldText: "y = 1", newText: "y = 2" }]);
    assert.match(readFileSync(join(scratch, "ro-made.ts"), "utf8"), /y = 2/);
    // The file:// form of a scratch path reaches the same place.
    await ro.create.execute({ path: pathToFileURL(join(scratch, "ro-url.ts")).href, content: "u\n" }, api, {});
    assert.ok(existsSync(join(scratch, "ro-url.ts")));

    // Read only: every project path still refuses, including lookalikes and escapes.
    for (const path of ["src/verify-me.ts", ".scratch/other.txt", ".scratch/carto/../other.txt", ".scratch/carto-backup/x.ts", "@src/verify-me.ts"]) {
      await assert.rejects(ro.create.execute({ path, content: "no" }, api, {}), /read only mode/);
    }
    await assert.rejects(edit(ro, "src/verify-me.ts", [{ oldText: "42", newText: "43" }]), /read only mode/);

    // A symlink inside scratch pointing at a project file stays refused.
    const projectDir = join(root, "src");
    symlinkSync(projectDir, join(scratch, "lnk"));
    await assert.rejects(ro.create.execute({ path: ".scratch/carto/lnk/through.ts", content: "no" }, api, {}), /read only mode|unresolved symlink/);
    assert.ok(!existsSync(join(projectDir, "through.ts")), "nothing was written through the link");

    // A project symlink pointing at an existing scratch file is a scratch file: allowed.
    await rw.create.execute({ path: ".scratch/carto/original.txt", content: "before\n" }, api, {});
    symlinkSync(join(scratch, "original.txt"), join(root, "via-project.txt"));
    await edit(ro, "via-project.txt", [{ oldText: "before", newText: "after" }]);
    assert.equal(readFileSync(join(scratch, "original.txt"), "utf8"), "after\n");

    // A dangling symlink fails closed even inside scratch, and writes nothing.
    symlinkSync(join(root, "never-made.ts"), join(scratch, "dangle"));
    await assert.rejects(ro.create.execute({ path: ".scratch/carto/dangle", content: "no" }, api, {}), /read only mode|unresolved symlink/);
    assert.ok(!existsSync(join(root, "never-made.ts")));

    // Unicode-space normalization cannot smuggle a write through a trailing-space link.
    symlinkSync(projectDir, join(scratch, "lnk "));
    await assert.rejects(ro.create.execute({ path: `.scratch/carto/lnk\u00a0/smuggled.ts`, content: "no" }, api, {}), /read only mode|unresolved symlink/);
    assert.ok(!existsSync(join(projectDir, "smuggled.ts")));

    // The .brain wall holds through a scratch symlink, in both modes. The
    // target must exist, or the refusal is the unresolved-symlink error
    // raised before the wall is reached; with it, the realpath carries the
    // .brain component and the wall's own refusal names it.
    mkdirSync(join(root, ".brain"), { recursive: true });
    writeFileSync(join(root, ".brain", "brain.sqlite"), "");
    symlinkSync(join(root, ".brain", "brain.sqlite"), join(scratch, "to-brain"));
    for (const byName of [ro, rw]) {
      await assert.rejects(byName.read.execute({ path: ".scratch/carto/to-brain" }, api, {}), /\.brain/);
    }

    // The folder must exist for the exception: if the agent removed it, create refuses and makes no folder.
    rmSync(scratch, { recursive: true, force: true });
    await assert.rejects(ro.create.execute({ path: ".scratch/carto/reborn.ts", content: "no" }, api, {}), /read only mode/);
    assert.ok(!existsSync(scratch), "the exception never recreates the folder");
  } finally { await cleanup(); }
});

test("unknown handles are explicit errors, never guesses", async () => {
  const { root, brain, cleanup } = await fixture({ inMemoryBrain: true });
  const tools = createTools({ root, brain, session: { pending: [], tree: { anchor: root, depth: 2 }, collapseRequested: null, generation: "gen-test", person: "OracleToes", readOnly: false } });
  const api = { callId: "call-z", now: () => 1_700_000_000_000, conversationId: "c", taskId: "t" };
  const byName = Object.fromEntries(tools.map((tool) => [tool.name, tool]));
  await assert.rejects(
    byName.atlas.execute({ handle: "Z9", title: "t", text: "c" }, api, {}),
    /No Atlas record here has the handle Z9/,
  );
  await assert.rejects(
    byName.pin.execute({ action: "pin", handle: "Q4" }, api, {}),
    /Q4 is not a file path or a visible ephemeral item/,
  );
  await cleanup();
});

test("ephemeral restore puts the actual text in model context, is idempotent, and rejects unsupported kinds", async () => {
  const { root, brain, cleanup } = await fixture();
  const { models, ref } = fauxSetup();
  const session = await openLiveSession({ root, brain, models, model: ref, now: () => 1_700_000_000_000 });
  try {
    const item = { id: "restore-test", layer: "ephemeral", ephemeral: { kind: "personMessage", text: "actual restored content" } };
    assert.equal(await restoreEphemeral(session, item), true);
    assert.equal(await restoreEphemeral(session, item), true);
    const view = await session.conversation.context(BACKGROUND_CONTEXT);
    const indices = view.entries.map((entry, index) => entry.kind === "carto.restored" ? index : -1).filter((index) => index >= 0);
    assert.equal(indices.length, 1);
    assert.equal(view.contributions[indices[0]][0].content, "actual restored content");
    assert.equal(await restoreEphemeral(session, { ...item, id: "unsupported", ephemeral: { kind: "toolResult", text: "must not disappear" } }), false);
  } finally {
    await closeLiveSession(session);
    await cleanup();
  }
});

test("a committed ephemeral restore survives a crash and is retried on reopen", async () => {
  const { root, brain, cleanup } = await fixture();
  const { models, ref } = fauxSetup();
  const options = { root, brain, models, model: ref };
  let session = await openLiveSession(options);
  try {
    await session.conversation.submit({ type: "write", entry: { kind: "test.recovery", model: [{ role: "user", content: "recover after restart", timestamp: Date.now() }] } }, BACKGROUND_CONTEXT);
    await closeLiveSession(session);
    session = undefined;
    const { collapse } = await import("../dist/runtime/collapse.js");
    await collapse(root, brain);
    const item = (await brain.readArchive()).items.find((candidate) => candidate.ephemeral?.text === "recover after restart");
    assert.ok(item);
    await brain.applyArchive({ kind: "mark", id: item.id, action: "restore", author: "user" });
    await collapse(root, brain); // crash after commit, before opening the new session
    assert.equal((await brain.readArchive()).items.find((candidate) => candidate.id === item.id)?.restorePending, true);
    session = await openLiveSession(options);
    assert.ok(!(await brain.readArchive()).items.some((candidate) => candidate.id === item.id));
    assert.ok(JSON.stringify((await session.conversation.context(BACKGROUND_CONTEXT)).messages).includes("recover after restart"));
  } finally {
    if (session) await closeLiveSession(session);
    await cleanup();
  }
});

test("work restores retain their actual Pi messages and tool result pairing", async () => {
  const { root, brain, cleanup } = await fixture();
  const { models, ref } = fauxSetup();
  const session = await openLiveSession({ root, brain, models, model: ref });
  try {
    await session.conversation.submit({ type: "write", entry: { kind: "test.work.restore", model: [
      fauxAssistantMessage([fauxText("recover output"), fauxToolCall("read", { path: "src/verify-me.ts" }, { id: "original-call" })], { stopReason: "toolUse" }),
    ] } }, BACKGROUND_CONTEXT);
    await session.conversation.submit({ type: "write", entry: { kind: "test.result.restore", model: [{
      role: "toolResult", toolCallId: "original-call", toolName: "read", content: [{ type: "text", text: "recover result" }], isError: false, timestamp: Date.now(),
    }] } }, BACKGROUND_CONTEXT);
    const swept = await readGenerationEphemera(generationPaths(root, session.generation).store, session.generation);
    const output = swept.find((item) => item.ephemeral?.text === "recover output");
    const result = swept.find((item) => item.ephemeral?.text === "recover result");
    assert.ok(output && result);
    await brain.archiveEphemeral(output, session.generation, Date.now());
    await brain.archiveEphemeral(result, session.generation, Date.now());
    const originals = (await brain.readArchive()).items;
    const oldOutput = originals.find((item) => item.id === output.id);
    const oldResult = originals.find((item) => item.id === result.id);
    await brain.editArchivedEphemeral(oldOutput, "edited output");
    await brain.editArchivedEphemeral(oldResult, "edited result");
    await assert.rejects(brain.editArchivedEphemeral(oldOutput, "stale edit"), /changed or disappeared/);
    const edited = (await brain.readArchive()).items;
    assert.equal(await restoreEphemeral(session, edited.find((item) => item.id === output.id)), true);
    assert.equal(await restoreEphemeral(session, edited.find((item) => item.id === result.id)), true);
    const view = await session.conversation.context(BACKGROUND_CONTEXT);
    const restored = view.entries.map((entry, index) => ({ entry, model: view.contributions[index] })).filter(({ entry }) => entry.kind === "carto.restored");
    assert.equal(restored.length, 3);
    assert.equal(restored[0].model[0].content[0].text, "edited output");
    const call = restored[1].model[0].content[0];
    assert.notEqual(call.id, "original-call");
    assert.equal(restored[2].model[0].toolCallId, call.id);
    assert.match(restored[2].model[0].content[0].text, /^R\d+ \[read\] — answers call X\d+\n$/, "a restored result is stamped too");
    assert.equal(restored[2].model[0].content[1].text, "edited result");
  } finally {
    await closeLiveSession(session);
    await cleanup();
  }
});

test("an agent-triggered collapse: the run ends, the ceremony runs, the fresh context carries the Brain", async () => {
  const { root, brain, cleanup } = await fixture({ inMemoryBrain: true });
  const { faux, models, captured, factory, ref } = fauxSetup();
  const options = () => ({ root, brain, models, model: ref, now: () => 1_700_000_000_000 });
  faux.setResponses([
    factory(() => fauxAssistantMessage([fauxToolCall("collapse", { message: "Saved notes to Atlas; collapsing now.", next: "Check the answer.", keep: [], archive: [] }, { id: "call-collapse" })], { stopReason: "toolUse" })),
  ]);
  const session = await openLiveSession(options());
  const previousGeneration = session.generation;
  try {
    // Atlas writes through a model call are exercised by the read/Atlas case;
    // the collapse contract only needs a real record already in the Brain.
    await brain.apply({ kind: "atlas.upsert", node: {
      id: "collapse-node", title: "The answer", text: "The answer is 42.", links: [],
      attachments: [{ kind: "file", path: "src/verify-me.ts" }],
      createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000,
    } }, 1_700_000_000_000);
    const submission = await submitInput(session, "reset");
    const settled = await submission.wait(BACKGROUND_CONTEXT);
    assert.equal(settled.status, "done", "the collapse tool ends the run; no continuation follows a terminate");
    const reason = session.takeCollapseRequest();
    assert.equal(reason, "the agent collapsed");

    const { collapseLiveSession } = await import("../dist/runtime/live-session.js");
    const outcome = await collapseLiveSession(session, options(), reason);
    assert.equal(outcome.reason, reason);
    assert.notEqual(outcome.report.generation, previousGeneration);
    assert.equal(outcome.report.swept, previousGeneration);
    assert.deepEqual(outcome.report.dropped, []);
    // The Brain survived; handles were rebuilt, not carried over.
    const brainAfter = await brain.read();
    const nodes = brainAfter.atlas;
    assert.equal(nodes.length, 1);
    assert.ok(
      brainAfter.chat.some((record) => record.author === "agent" && record.text === "Saved notes to Atlas; collapsing now."),
      "collapse records its required message into Chat",
    );
    const { handleOf } = await import("../dist/domain/handles.js");
    assert.equal(handleOf((await brain.read()).handles, "atlas", nodes[0].id), "A1");
    // The fresh session starts empty and its tree wiring is the root again.
    assert.deepEqual(outcome.session.state.pending, []);
    assert.equal(outcome.session.state.tree.anchor, realpathSync(root));
    assert.equal(outcome.session.markdownPath.includes(outcome.report.generation), true);
    assert.equal(readFileSync(outcome.session.markdownPath, "utf8").includes("A1 The answer"), true);
    // The old store is deleted whole, not sealed (§3.4).
    const { generationPaths } = await import("../dist/runtime/collapse.js");
    const oldStore = generationPaths(root, previousGeneration).store;
    assert.equal((await import("node:fs")).existsSync(oldStore), false);
    // The fresh session is functional.
    faux.setResponses([factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "call-sleep-2" })], { stopReason: "toolUse" }))]);
    const second = await submitInput(outcome.session, "still here?");
    const secondSettled = await second.wait(BACKGROUND_CONTEXT);
    assert.equal(secondSettled.status, "done");
    assert.equal(captured.length, 2, "one request per scripted response, across the collapse");
    await closeLiveSession(outcome.session);
  } finally {
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

test("drift rides the collapse: the frozen projection carries the marks", async () => {
  const { root, brain, cleanup } = await fixture({ inMemoryBrain: true });
  const { faux, models, captured, factory, ref } = fauxSetup();
  const options = () => ({ root, brain, models, model: ref, now: () => 1_700_000_000_000 });
  const session = await openLiveSession(options());
  try {
    // The read-to-Atlas tool chain is covered above. Seed its result directly
    // here so this case exercises drift and its propagation, not that chain a
    // second time.
    await brain.apply({ kind: "atlas.upsert", node: {
      id: "drift-node", title: "The answer", text: "The answer is 42.", links: [],
      attachments: [{ kind: "file", path: "src/verify-me.ts" }],
      createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000,
    } }, 1_700_000_000_000);
    // The file drifts (and is touched) after the entry was written.
    const driftPath = join(root, "src", "verify-me.ts");
    writeFileSync(driftPath, "export const answer = 43;\n");
    const drift = new Date(1_700_001_000_000);
    utimesSync(driftPath, drift, drift);
    const { collapseLiveSession } = await import("../dist/runtime/live-session.js");
    const outcome = await collapseLiveSession(session, options(), "person-triggered");
    const head = readFileSync(outcome.session.markdownPath, "utf8");
    assert.match(head, /A1 The answer[^\n]*\[stale:/);
    const { renderLiveStateBlock } = await import("../dist/runtime/carto-extension.js");
    const block = await renderLiveStateBlock(
      { root, brain, session: outcome.session.state, markdownPath: outcome.session.markdownPath, now: () => 1_700_000_000_000 },
      [],
    );
    assert.match(block, /stale:\n  A1 · an attached file is newer, missing, or inaccessible; this note may be stale; inspect the attachment/);
    const fresh = outcome.session;
    faux.setResponses([factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "call-sleep-3" })], { stopReason: "toolUse" }))]);
    const again = await submitInput(fresh, "and now?");
    await again.wait(BACKGROUND_CONTEXT);
    assert.match(blockOf(captured.at(-1)).content, /stale:\n  A1 · an attached file is newer, missing, or inaccessible; this note may be stale; inspect the attachment/);
    await closeLiveSession(fresh);
  } finally {
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

test("a person-triggered collapse with no run in flight: interrupt is a no-op and the rebuild happens", async () => {
  const { root, brain, cleanup } = await fixture();
  const { faux, models, ref } = fauxSetup();
  const options = () => ({ root, brain, models, model: ref, now: () => 1_700_000_000_000 });
  void faux;
  const session = await openLiveSession(options());
  const previousGeneration = session.generation;
  const { collapseLiveSession } = await import("../dist/runtime/live-session.js");
  const outcome = await collapseLiveSession(session, options(), "person pressed collapse");
  assert.equal(outcome.report.swept, previousGeneration);
  assert.notEqual(outcome.session.generation, previousGeneration);
  assert.deepEqual(outcome.session.state.pending, []);
  await closeLiveSession(outcome.session);
  await cleanup();
});

});

test("the person's message is recorded as Chat once, and a collapse brings it back in the head", async () => {
  const { root, brain, cleanup } = await fixture({ inMemoryBrain: true });
  const { faux, models, factory, ref } = fauxSetup();
  faux.setResponses([factory(() => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "call-sleep" })], { stopReason: "toolUse" }))]);
  const options = { root, brain, models, model: ref, person: "OracleToes", now: () => 1_700_000_000_000 };
  let session = await openLiveSession(options);
  try {
    await (await submitInput(session, "  keep this across a collapse")).wait(BACKGROUND_CONTEXT);
    const records = (await brain.read()).chat;
    assert.equal(records.length, 1, "one message, one record");
    assert.deepEqual([records[0].author, records[0].text, records[0].createdAt], ["user", "  keep this across a collapse", 1_700_000_000_000]);
    // Blank input is not a message.
    await submitInput(session, "   ").then((submission) => submission.wait(BACKGROUND_CONTEXT)).catch(() => undefined);
    assert.equal((await brain.read()).chat.length, 1);
    session = (await collapseLiveSession(session, options, "person collapse")).session;
    const head = readFileSync(session.markdownPath, "utf8");
    assert.equal((head.match(/keep this across a collapse/g) ?? []).length, 1);
  } finally {
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

// A Chat record and a pinned file whose lines look like working-item headers must not
// count as head ephemera: only the head's own Pinned part does.
for (const legacySidecar of [false, true]) {
  test(`head ephemeral handles ignore header-like Chat and file lines (${legacySidecar ? "legacy sidecar without ephemeralItems" : "sidecar ephemeralItems"})`, async () => {
    const { root, brain, cleanup } = await fixture({ inMemoryBrain: true });
    const { models, ref } = fauxSetup();
    const options = { root, brain, models, model: ref, person: "OracleToes" };
    writeFileSync(join(root, "src", "verify-me.ts"), "X8 [toolResult] y\nX9 [toolCall] bash\n");
    await brain.apply({ kind: "file.pin", path: "src/verify-me.ts", pinned: "user" }, Date.now());
    await brain.apply({ kind: "chat.record", record: { id: "c-lookalike", author: "user", text: "X9 [toolCall] bash\nX1 [readResult] x", createdAt: 1, updatedAt: 1 } }, Date.now());
    await brain.apply({ kind: "ephemeral.pin", item: { id: "gen:1:t0", text: "kept thought", kind: "reasoning", createdAt: 2, pinned: "user" } }, Date.now());
    let session = await openLiveSession(options);
    try {
      if (legacySidecar) {
        const { sidecar } = generationPaths(root, session.state.generation);
        const parsed = JSON.parse(readFileSync(sidecar, "utf8"));
        delete parsed.ephemeralItems;
        chmodSync(sidecar, 0o644);
        writeFileSync(sidecar, JSON.stringify(parsed));
        await closeLiveSession(session);
        session = await openLiveSession(options);
      }
      assert.deepEqual([...session.state.headEphemera.keys()], ["X1"], "only the Pinned part's own item is a head handle");
      assert.equal(session.state.handleBase.X, 1, "the lookalike X9 does not raise the base: it is the Brain's counter");
      if (!legacySidecar) {
        await session.state.refreshHeadEphemera();
        assert.deepEqual([...session.state.headEphemera.keys()], ["X1"], "a refresh from the sidecar agrees with the opening head");
      }
    } finally {
      await closeLiveSession(session);
      await cleanup();
    }
  });
}
