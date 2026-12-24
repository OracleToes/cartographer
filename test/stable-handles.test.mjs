import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { LiveDoc } from "@earendil-works/pi-durable";
import { fauxAssistantMessage, fauxProvider, fauxText, fauxThinking, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

import { openBrain } from "../dist/runtime/brain-store.js";
import { HandleNumbering, advanceBase, resultStamp } from "../dist/domain/item-handles.js";
import { flattenEntry } from "../dist/domain/dump.js";
import { STATE_FOOTER_CLOSE, STATE_FOOTER_OPEN, stripFooterParts, withoutResultFooter } from "../dist/domain/state-footer.js";
import { liveCardsOf } from "../dist/ui/app.js";
import { ContextView } from "../dist/ui/context-view.js";
import { estimateTokens } from "../dist/domain/estimate.js";
import { emptyBrain } from "../dist/domain/records.js";
import { contextResultRows } from "../dist/ui/prompt-handles.js";
import { personStamp } from "../dist/domain/chat-identity.js";
import { applyOmitNow, interruptRun, closeLiveSession, collapseLiveSession, editLiveWork, openLiveSession, readLiveWorkEdit, sessionTranscript, submitInput, waitForRunEnd } from "../dist/runtime/live-session.js";
import { ephemeralItemId, generationPaths } from "../dist/runtime/collapse.js";
import { withFooterText } from "../dist/runtime/carto-extension.js";
import { stopAllJobs } from "../dist/runtime/jobs.js";
import { contextPrompt, contextResultText, promptHandles, promptItemsOf, transcriptResultText } from "../dist/ui/prompt-handles.js";

const fixture = async () => {
  const root = mkdtempSync(join(tmpdir(), "carto-stable-"));
  mkdirSync(join(root, ".brain"), { recursive: true });
  const brain = await openBrain(":memory:");
  return { root, brain, cleanup: async () => { await brain.close().catch(() => undefined); rmSync(root, { recursive: true, force: true }); } };
};
const setup = (script) => {
  const faux = fauxProvider({ provider: "faux-stable", models: [{ id: "m", contextWindow: 100_000 }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const captured = [];
  faux.setResponses(script.map((build) => (context) => { captured.push(structuredClone(context.messages)); return build(context); }));
  return { models, captured, ref: { provider: "faux-stable", modelId: "m" } };
};
const textOf = (message) => typeof message.content === "string" ? message.content : message.content.filter((p) => p.type === "text").map((p) => p.text).join("");
const results = (messages) => messages.filter((m) => m.role === "toolResult");
const footerOf = (message) => { const t = textOf(message); const i = t.indexOf(STATE_FOOTER_OPEN); return i < 0 ? undefined : t.slice(i); };
const call = (name, args, id) => fauxToolCall(name, args, { id });
const round = (...parts) => () => fauxAssistantMessage(parts, { stopReason: "toolUse" });
const run = async (session, text) => { const s = await submitInput(session, text); await s.wait(BACKGROUND_CONTEXT); await waitForRunEnd(session); };
const STAMP = /^([RS]\d+) \[([^\]\n]*)\] — answers call (X\d+)\n$/;
const handlesOf = async (session) => {
  const items = promptItemsOf(await sessionTranscript(session), session.generation, session.state.handleBase);
  return new Map(items.filter((item) => item.item !== undefined && item.handle !== undefined && !(item.kind === "person" && item.numbered !== true)).map((item) => [item.item.id, item.handle]));
};

test("parallel calls finishing out of order get handles in call order, every request extends the one before, and a reopened session agrees", async () => {
  const { root, brain, cleanup } = await fixture();
  const { models, captured, ref } = setup([
    // The first call ends only when the last one has: together they also show that the calls run at once.
    round(call("bash", { command: "until [ -e c-ended ]; do sleep 0.01; done; echo A" }, "a"), call("read", { path: "f.txt" }, "r"), call("bash", { command: "echo C; (sleep 0.05; touch c-ended) > /dev/null 2>&1 &" }, "c")),
    round(call("bash", { command: "echo D" }, "d")),
    round(call("sleep", {}, "end")),
  ]);
  writeFileSync(join(root, "f.txt"), "file text");
  let session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
  try {
    await run(session, "go");
    const stamps = results(captured[1]).map((m) => [m.toolCallId, textOf(m).split("\n")[0]]);
    assert.deepEqual(stamps, [["a", "S1 [bash] — answers call X1"], ["r", "R1 [read] — answers call X2"], ["c", "S2 [bash] — answers call X3"]], "call order, although a finished last");
    assert.equal(captured.length, 3);
    for (let i = 1; i < captured.length; i += 1) {
      const [before, after] = [captured[i - 1], captured[i]].map((messages) => messages.map((m) => JSON.stringify(m)));
      assert.ok(after.length > before.length);
      assert.deepEqual(after.slice(0, before.length), before, `request ${i + 1} extends request ${i} byte for byte`);
    }
    const live = await handlesOf(session);
    await closeLiveSession(session);
    session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
    assert.deepEqual([...await handlesOf(session)], [...live], "every item has the same handle after a reopen");
    const stored = results((await session.conversation.context(BACKGROUND_CONTEXT)).messages).slice(0, 3).map((m) => textOf(m).split("\n")[0]);
    assert.deepEqual(stored, stamps.map(([, stamp]) => stamp));
  } finally { await closeLiveSession(session).catch(() => undefined); await cleanup(); }
});

test("what the person omits is gone with its handle: no other handle shifts, no number is given again, and the state names it once as gone", async () => {
  const { root, brain, cleanup } = await fixture();
  const { models, ref } = setup([
    round(fauxText("note one"), call("bash", { command: "echo one" }, "b1")),
    round(fauxText("note two"), call("bash", { command: "echo two" }, "b2")),
    round(call("bash", { command: "echo three" }, "b3")),
    round(call("sleep", {}, "end")),
  ]);
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
  try {
    await run(session, "go");
    const before = await handlesOf(session);
    const entries = await sessionTranscript(session);
    const first = entries.find((entry) => entry.model?.[0]?.role === "assistant");
    const gone = ephemeralItemId(session.generation, first.id, "x0");
    assert.ok(before.has(gone), "the first round's text is X1");
    assert.equal(before.get(gone), "X1");
    assert.equal(await applyOmitNow(session, gone), true);
    const after = await handlesOf(session);
    assert.ok(!after.has(gone), "it is out of the prompt");
    for (const [id, handle] of before) if (id !== gone) assert.equal(after.get(id), handle, `${id} kept ${handle}`);
    const next = promptItemsOf(await sessionTranscript(session), session.generation, session.state.handleBase);
    assert.ok(!next.some((item) => item.handle === "X1"));
    assert.ok(next.some((item) => item.handle === "S3"), "the last bash result is still S3");
    // A result leaves a stand-in in the prompt, which is no item.
    const result = entries.find((entry) => entry.model?.[0]?.role === "toolResult");
    assert.equal(await applyOmitNow(session, ephemeralItemId(session.generation, result.id, "r")), true);
    const items = promptItemsOf(await sessionTranscript(session), session.generation, session.state.handleBase);
    assert.ok(!items.some((item) => item.handle === "S1" || (item.kind === "result" && item.item?.entity?.callId === "b1")));
    const delta = (await session.state.renderTurnStart()).text;
    assert.match(delta, /gone items: .*\bX1\b.*\bS1\b/);
    assert.ok(!/→ S1/.test(delta), "the call names no result");
    session.state.footerBaseline = undefined;
    const block = (await session.state.renderTurnStart()).text;
    assert.match(block, /S2\b/);
    assert.doesNotMatch(block, /\bS1\b/, "and the block's live items do not list it");
  } finally { await closeLiveSession(session).catch(() => undefined); await cleanup(); }
});

// Breaks caught: the Context view numbers the entries that are left, so an omit or a failed reply gives every later item
// the handle of another one, and `keep` then pins the wrong item; a stand-in shows a made-up `R`.
test("the Context view names every item as the agent's own prompt does, after a whole message was omitted, a reply failed, a result was omitted, and in the next generation", async () => {
  const { root, brain, cleanup } = await fixture();
  const { models, ref } = setup([
    round(call("bash", { command: "echo one" }, "b1")),
    round(fauxText("idea A"), call("bash", { command: "echo two" }, "b2")),
    round(call("sleep", {}, "end")),
    () => fauxAssistantMessage([fauxText("half a rep")], { stopReason: "error", errorMessage: "invalid request" }),
    round(fauxText("idea B"), call("bash", { command: "echo three" }, "b3")),
    round(call("sleep", {}, "end2")),
    round(fauxText("idea C"), call("bash", { command: "echo four" }, "b4")),
    round(call("sleep", {}, "end3")),
  ]);
  const options = { root, brain, models, model: ref, person: "OracleToes" };
  let session = await openLiveSession(options);
  const shown = async () => {
    const { entries, handles } = contextPrompt(await sessionTranscript(session), session.generation, session.state.handleBase);
    const toolWorkItems = entries.flatMap((entry, i) => {
      const message = entry.model[0];
      if (message?.role === "toolResult") return [contextResultRows(message, { generation: session.generation, id: entry.id, entry: i, callNames: new Map() }).item];
      if (message?.role !== "assistant") return [];
      return message.content.map((part, order) => ({ id: ephemeralItemId(session.generation, entry.id, entry.partKeys[order]), entry: i, order, ...(part.type === "text" ? { kind: "output", text: part.text } : { kind: "toolCall", name: part.name, args: "" }) }));
    });
    const view = new ContextView();
    view.setData({ brain: emptyBrain(), systemPrompt: "You are Carto.", tools: [], transcriptMessages: [], stateMessages: [], toolWorkItems, handles });
    return new Map(view.promptSections()[1].nodes.map((node) => [node.id, node.handle]));
  };
  try {
    await run(session, "go");
    await run(session, "again").catch(() => undefined);
    await run(session, "once more");
    const raw = await sessionTranscript(session);
    const failed = raw.find((entry) => JSON.stringify(entry.rawModel ?? entry.model).includes("half a rep"));
    assert.ok(failed !== undefined && !contextPrompt(raw, session.generation).entries.includes(failed), "the failed reply is in the log and not in the request");
    const before = await handlesOf(session);
    assert.deepEqual([...await shown()].sort(), [...before].sort(), "after a failed reply");

    const [solo] = raw.filter((entry) => entry.model?.[0]?.role === "assistant");
    const result = raw.find((entry) => entry.model?.[0]?.role === "toolResult" && entry.model[0].toolCallId === "b2");
    assert.equal(await applyOmitNow(session, ephemeralItemId(session.generation, solo.id, solo.partKeys[0])), true);
    assert.equal(await applyOmitNow(session, ephemeralItemId(session.generation, result.id, "r")), true);
    const after = await shown();
    const agent = await handlesOf(session);
    for (const [id, handle] of agent) assert.equal(after.get(id), handle, `${id} is ${handle} for the agent`);
    const others = [...after].filter(([id]) => !agent.has(id));
    assert.deepEqual(others.map(([, handle]) => handle), [""], "the stand-in for the omitted result has no handle");

    session = (await collapseLiveSession(session, options, "test collapse")).session;
    await run(session, "and on");
    const later = await handlesOf(session);
    assert.ok(later.size > 0 && ![...later.values()].includes("X1"), "the numbers go on after a collapse");
    assert.deepEqual([...await shown()].sort(), [...later].sort(), "in the next generation");
  } finally { await closeLiveSession(session).catch(() => undefined); await cleanup(); }
});

test("a pinned result keeps its S handle in the head after a collapse, with its text unstamped, and new numbers do not reuse old ones", async () => {
  const { root, brain, cleanup } = await fixture();
  const { models, captured, ref } = setup([
    round(call("bash", { command: "echo KEEP_ME" }, "b1")),
    round(call("bash", { command: "echo throwaway" }, "b2")),
    round(call("collapse", { message: "m", next: "n", keep: ["S1"], archive: [] }, "p1")),
    round(call("bash", { command: "echo fresh" }, "n1")),
    round(call("sleep", {}, "end2")),
  ]);
  const options = { root, brain, models, model: ref, person: "OracleToes" };
  let session = await openLiveSession(options);
  try {
    await run(session, "go");
    const pinned = (await brain.read()).ephemera.filter((item) => item.pinned);
    assert.equal(pinned.length, 1);
    assert.equal(pinned[0].handle, "S1", "the pin carries the handle it landed with");
    assert.doesNotMatch(pinned[0].text, /answers call/, "the pin's body is the output, not the stamp");
    assert.match(pinned[0].text, /KEEP_ME/);
    const used = session.state.handleBase;
    session.state.collapseRequested = "test";
    session = (await collapseLiveSession(session, options, "test collapse")).session;
    const head = readFileSync(generationPaths(root, session.generation).markdown, "utf8");
    assert.match(head, /^S1 \[toolResult\] .*KEEP_ME/m, "the head names it S1, not X");
    assert.doesNotMatch(head, /answers call/);
    assert.deepEqual(session.state.handleBase, { X: 3, R: 1, S: 2 }, `the base moved above everything the first generation used (from ${JSON.stringify(used)})`);
    assert.deepEqual([...session.state.headEphemera.keys()], ["S1"]);
    await run(session, "again");
    const fresh = results(captured.at(-1)).find((m) => m.toolCallId === "n1");
    assert.match(textOf(fresh), /^S3 \[bash\] — answers call X4\n/, "numbers continue after the collapse: S1, S2 and X1..X3 are never given twice");
  } finally { await closeLiveSession(session).catch(() => undefined); await cleanup(); }
});

test("a final plain-text turn is named by the next delta", async () => {
  const { root, brain, cleanup } = await fixture();
  const { models, captured, ref } = setup([
    () => fauxAssistantMessage([fauxText("thinking out loud, no tool")], { stopReason: "stop" }),
    round(call("sleep", {}, "end")),
  ]);
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
  try {
    await run(session, "go");
    assert.equal(captured.length, 2, "the plain-text turn was continued");
    const delta = captured[1].filter((m) => m.role === "user").map(textOf).find((t) => t.startsWith("<carto-state-delta>"));
    assert.ok(delta, "the continuation is a delta");
    assert.match(delta, /your output: X1 text\n/, "its X is named by the next delta");
  } finally { await closeLiveSession(session).catch(() => undefined); await cleanup(); }
});

test("`archive` or `delete` of an X, R or S says ephemeral items leave at a collapse and the lists are for Brain records", async () => {
  const { root, brain, cleanup } = await fixture();
  const { models, captured, ref } = setup([
    round(call("bash", { command: "echo x" }, "b1")),
    round(call("collapse", { message: "m", next: "n", keep: [], archive: ["S1", "r2"], delete: ["X1"] }, "m1")),
    round(call("sleep", {}, "end")),
  ]);
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
  try {
    await run(session, "go");
    const reply = results(captured[2]).find((m) => m.toolCallId === "m1");
    assert.equal(reply.isError, true);
    for (const named of ["archive S1: S1", "archive r2: R2", "delete X1: X1"]) assert.ok(textOf(reply).includes(`${named} is an ephemeral item: it leaves the context at this collapse`), named);
    assert.match(textOf(reply), /are for Brain records/);
    assert.equal((await brain.read()).ephemera.length, 0, "nothing was marked or pinned");
  } finally { await closeLiveSession(session).catch(() => undefined); await cleanup(); }
});

test("an old session with unstamped results opens, shows derived handles, and new items never collide with them", async () => {
  const { root, brain, cleanup } = await fixture();
  const old = () => ({ role: "assistant", content: [{ type: "toolCall", id: "old-call", name: "read", arguments: { path: "x" } }], api: "faux", provider: "faux-stable", model: "m", usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } }, stopReason: "toolUse", timestamp: 1 });
  const { models, captured, ref } = setup([round(call("read", { path: "f.txt" }, "new-call")), round(call("sleep", {}, "end"))]);
  writeFileSync(join(root, "f.txt"), "new text");
  let session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
  try {
    await session.conversation.submit({ type: "write", entry: { kind: "test.old", model: [old()] } }, BACKGROUND_CONTEXT);
    await session.conversation.submit({ type: "write", entry: { kind: "test.old-result", model: [{ role: "toolResult", toolCallId: "old-call", toolName: "read", content: [{ type: "text", text: "old text" }], isError: false, timestamp: 2 }] } }, BACKGROUND_CONTEXT);
    await closeLiveSession(session);
    session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
    const items = promptItemsOf(await sessionTranscript(session), session.generation, session.state.handleBase);
    assert.deepEqual(items.map((item) => item.handle), ["X1", "R1"], "the old call and its unstamped result take derived handles");
    await run(session, "go");
    const fresh = results(captured[1]).find((m) => m.toolCallId === "new-call");
    assert.match(textOf(fresh), /^R2 \[read\] — answers call X2\n/, "the new result continues after the old ones");
  } finally { await closeLiveSession(session).catch(() => undefined); await cleanup(); }
});

test("readers strip the stamp: pins, the transcript, the context view, the dump, the editor and a restore payload", async () => {
  const { root, brain, cleanup } = await fixture();
  const { models, ref } = setup([round(call("bash", { command: "echo BODY" }, "b1")), round(call("sleep", {}, "end"))]);
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
  try {
    await run(session, "go");
    const entries = await sessionTranscript(session);
    const entry = entries.find((item) => item.model?.[0]?.role === "toolResult");
    const message = entry.model[0];
    assert.match(message.content[0].text, STAMP);
    assert.match(textOf(message), /^S1 \[bash\] — answers call X1\nBODY\n/, "the tool's own text follows on its own line");
    assert.equal(transcriptResultText(message.content, message.details), "BODY\nexited (0)", "the transcript");
    assert.equal(contextResultText(message.content, message.details), "BODY\nexited (0)", "the context view's row text");
    assert.doesNotMatch(flattenEntry(entry).body, /answers call/, "the dump");
    assert.equal(stripFooterParts(message.content, { details: message.details }).map((p) => p.text).join(""), "BODY\nexited (0)");
    const copy = withoutResultFooter(message);
    assert.doesNotMatch(JSON.stringify(copy), /answers call|cartoStamp|carto-state-delta/, "what a restore or archive keeps");
    // gated on the details: the same text with no details is output, not a stamp
    assert.match(transcriptResultText(message.content, {}), /answers call/);
    // the editor never shows it, and writing back keeps it first
    const id = ephemeralItemId(session.generation, entry.id, "r");
    const snapshot = await readLiveWorkEdit(session, id);
    assert.equal(snapshot.text, "BODY\nexited (0)");
    await editLiveWork(session, snapshot, "EDITED");
    const stored = (await session.conversation.context(BACKGROUND_CONTEXT)).messages.find((m) => m.role === "toolResult");
    assert.match(stored.content[0].text, STAMP, "the stamp is still the first part");
    assert.equal(stored.content[1].text.startsWith("EDITED"), true);
    assert.equal(footerOf(stored)?.endsWith(STATE_FOOTER_CLOSE), true, "and the footer is still last");
    assert.equal((await readLiveWorkEdit(session, id)).text, "EDITED");
  } finally { await closeLiveSession(session).catch(() => undefined); await cleanup(); }
});

test("the stamp survives a head cut and a tail cut, and the cut result still fits pi-durable's bound", () => {
  const footer = `${STATE_FOOTER_OPEN}\ncontext fill: 1%\n${STATE_FOOTER_CLOSE}`;
  const stamp = resultStamp("R3", "read", "X9");
  const joined = (r) => r.content.filter((p) => p.type === "text").map((p) => p.text).join("");
  const head = withFooterText([{ type: "text", text: (`${"0123456789".repeat(10)}\n`).repeat(1500) }], footer, "head", stamp);
  assert.equal(head.content[0].text, stamp, "head cut: the stamp is its own first part");
  assert.ok(joined(head).endsWith(footer));
  assert.ok(Buffer.byteLength(joined(head)) <= 50 * 1024 && joined(head).split("\n").length <= 2000, "head cut: pi-durable would cut nothing more");
  assert.ok(head.diagnostic, "and the cut is reported");
  const lines = `${Array.from({ length: 60_000 }, (_, i) => String(i + 1)).join("\n")}\n`;
  const tail = withFooterText([{ type: "text", text: lines }], footer, "tail", stamp);
  assert.equal(tail.content[0].text, stamp, "tail cut: the stamp is not what is cut");
  assert.ok(joined(tail).includes("\n60000\n") && joined(tail).endsWith(footer));
  assert.ok(Buffer.byteLength(joined(tail)) <= 50 * 1024 && joined(tail).split("\n").length <= 2000);
  // one huge line is cut to the byte, so a stamp left out of the room kept for it would push the total over the bound
  for (const retain of ["head", "tail"]) {
    const huge = withFooterText([{ type: "text", text: "y".repeat(200_000) }], footer, retain, stamp);
    assert.equal(huge.content[0].text, stamp);
    assert.ok(Buffer.byteLength(joined(huge)) <= 50 * 1024, `${retain}: stamp and footer fit with the cut body in the limit`);
    assert.ok(Buffer.byteLength(joined(huge)) > 50 * 1024 - 300, `${retain}: and the room is not wasted`);
  }
  const plain = withFooterText([{ type: "text", text: "small" }], undefined, "head", stamp);
  assert.deepEqual(plain.content, [{ type: "text", text: stamp }, { type: "text", text: "small" }], "a stamp with no footer");
  assert.deepEqual(withFooterText([{ type: "image", data: "x", mimeType: "image/png" }], undefined, "head", stamp).content[0], { type: "text", text: stamp });
});

test("numbering is a function of the raw log: calls are reserved in call order, an omitted entry keeps its numbers, a base lifts them", () => {
  const assistant = (id, ...parts) => ({ id, kind: "pi.assistant", model: [{ role: "assistant", content: parts }] });
  const call = (id, name) => ({ type: "toolCall", id, name, arguments: {} });
  const entries = [
    assistant(1, { type: "thinking", thinking: "t" }, call("a", "bash"), call("b", "read")),
    // an omitted entry: the contribution is empty, the raw model is what numbers it
    { ...assistant(2, { type: "text", text: "gone" }, call("c", "read")), model: [], rawModel: assistant(2, { type: "text", text: "gone" }, call("c", "read")).model },
    assistant(3, call("d", "bash")),
  ];
  const numbering = new HandleNumbering({ X: 10, R: 5, S: 0 });
  for (const entry of entries) numbering.feed(entry);
  numbering.feed(entries[0]);
  assert.equal(numbering.partHandle(1, "t0"), "X11");
  assert.deepEqual(numbering.callHandles(1, "a"), { x: "X12", result: "S1", tool: "bash" });
  assert.deepEqual(numbering.callHandles(1, "b"), { x: "X13", result: "R6", tool: "read" });
  assert.equal(numbering.partHandle(2, "x0"), "X14", "the omitted entry's numbers stay taken");
  assert.equal(numbering.callHandles(2, "c").result, "R7");
  assert.equal(numbering.callHandles(3, "d").result, "S2");
  assert.deepEqual(numbering.totals(), { X: 16, R: 7, S: 2 });
  assert.deepEqual(advanceBase({ X: 1, R: 9, S: 0 }, ["X4", "R2", "S3"]), { X: 4, R: 9, S: 3 }, "a base only rises");
  // handles over the same items agree between the transcript's reader and the numbering
  const items = promptItemsOf(entries, "g", { X: 10, R: 5, S: 0 });
  assert.deepEqual(promptHandles(items).ephemeral(items.find((item) => item.kind === "call").key), "X12");
});

test("an interrupted call's result is stamped too, and a footer already delivered is not repeated in the next delta", async () => {
  const { root, brain, cleanup } = await fixture();
  writeFileSync(join(root, "a.txt"), "hello\n");
  const { models, captured, ref } = setup([
    round(call("bash", { command: "sleep 5; echo slow" }, "a"), call("read", { path: "a.txt" }, "b")),
    round(call("sleep", {}, "end")),
  ]);
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
  try {
    const submitted = await submitInput(session, "go");
    // Until the quick call's result is stored, footer and all. The slow one is still running then: it has a stand-in, without a stamp.
    const landed = async (id) => STAMP.test(results((await session.conversation.context(BACKGROUND_CONTEXT)).messages).find((m) => m.toolCallId === id)?.content[0].text ?? "");
    for (let tries = 0; tries < 800 && !(await landed("b")); tries += 1) await new Promise((next) => setTimeout(next, 5));
    assert.deepEqual([await landed("a"), await landed("b")], [false, true]);
    void interruptRun(session);
    await submitted.wait(BACKGROUND_CONTEXT).catch(() => undefined);
    await waitForRunEnd(session);
    const stored = results((await session.conversation.context(BACKGROUND_CONTEXT)).messages);
    const aborted = stored.find((m) => m.toolCallId === "a");
    assert.ok(aborted, "the interrupted call has a result");
    assert.match(textOf(aborted), /^S1 \[bash\] — answers call X1\n/, "it carries the handle the footer names for it");
    const footer = footerOf(stored.find((m) => m.toolCallId === "b"));
    assert.match(footer, /your output: X1 call bash → S1 · X2 call read → R1/);
    // afterTools never ran, but the baseline is the footer that was committed
    await run(session, "again");
    const delta = captured[1].filter((m) => m.role === "user").map(textOf).filter((t) => t.includes("<carto-state-delta>")).at(-1) ?? "";
    assert.doesNotMatch(delta, /your output: X1|X2 call read/, "X1 and X2 were named once already");
  } finally {
    // The interrupted command is a job, never killed: a live one would keep this file's process alive.
    await stopAllJobs(session.jobs);
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

test("the context view counts and shows the stamps the model receives: a result's and a person's", () => {
  const stamp = resultStamp("R3", "read", "X9");
  const build = (item, messages = []) => {
    const view = new ContextView();
    view.setData({ brain: emptyBrain(), systemPrompt: "s", tools: [], transcriptMessages: messages, toolWorkItems: item === undefined ? [] : [item] });
    return view.promptSections()[1].nodes;
  };
  const row = (withStamp) => contextResultRows({ role: "toolResult", toolCallId: "c1", content: [...(withStamp ? [{ type: "text", text: stamp }] : []), { type: "text", text: "file body" }], ...(withStamp ? { details: { cartoStamp: stamp } } : {}) }, { generation: "g", id: 3, entry: 3, callNames: new Map([["c1", { name: "read" }]]) }).item;
  const [stamped] = build(row(true));
  const [bare] = build(row(false));
  assert.equal(stamped.body, "file body", "the human view stays the output");
  assert.equal(stamped.real, `${stamp}file body`, "the real view is what the model receives");
  assert.equal(stamped.tokens - bare.tokens, estimateTokens(`${stamp}file body`) - estimateTokens("file body"));
  assert.ok(stamped.tokens > bare.tokens);
  const c = personStamp("C3", "OracleToes", 1_700_000_000_000);
  const [person] = build(undefined, [{ id: 1, entry: 1, order: -1, role: "user", text: "hello there", handle: "C3", stamp: c }]);
  assert.equal(person.real, `${c}hello there`);
  assert.equal(person.tokens, estimateTokens(`${c}hello there`));
});

test("a skill page is named as Carto's, not as the agent's output", async () => {
  const { renderFooter } = await import("../dist/domain/state-footer.js");
  const text = renderFooter({
    person: "O", contextWindow: 0, lastReportedInput: 0, systemTokens: 0, transcriptTokens: 0, toolWorkTokens: 0, toolWorkSince: 0,
    sizes: { atlas: 0, ledger: 0, chat: 0, ephemera: 0 }, pending: [], pinned: [], marks: [], stale: [], resolveHandle: () => undefined, mode: "edit", pathScope: "strict",
    working: [{ handle: "X1", kind: "reasoning" }, { handle: "X2", kind: "personMessage" }],
  }, undefined).text;
  assert.match(text, /^your output: X1 reasoning$/m);
  assert.match(text, /^added by Carto: X2 skill page or restored message$/m);
});

// Breaks caught: the card of a running tool showed the number of the next item, a card that streams showed none, and after a
// reply that failed the next number was one that was taken.
test("a card in flight shows the handle that its item lands with, also after a reply that failed and after a collapse", async () => {
  const { root, brain, cleanup } = await fixture();
  const go = join(root, "go");
  const wait = (n) => call("bash", { command: `until [ -e '${go}${n}' ]; do sleep 0.01; done; echo ${n}` }, `w${n}`);
  const { models, ref } = setup([
    () => fauxAssistantMessage([fauxText("half a rep")], { stopReason: "error", errorMessage: "invalid request" }),
    round(fauxThinking("a thought"), fauxText("an idea"), wait(1), call("bash", { command: "echo side" }, "side")),
    round(call("sleep", {}, "end")),
    round(fauxText("more"), wait(2)),
    round(call("sleep", {}, "end2")),
  ]);
  const options = { root, brain, models, model: ref, person: "OracleToes" };
  let session = await openLiveSession(options);
  const numbered = (log) => { const numbering = new HandleNumbering(session.state.handleBase); for (const entry of log) numbering.feed(entry); return numbering; };
  /** The handles on the cards while the round's command waits, and those the items have after the run. */
  const oneRound = async (n) => {
    const sent = await submitInput(session, "go on");
    let live;
    do {
      await new Promise((done) => setTimeout(done, 5));
      live = await session.harness.snapshot(LiveDoc, session.conversation.id, BACKGROUND_CONTEXT);
    } while (!(live?.tools ?? []).some((slot) => slot.callId === `w${n}` && slot.status === "running"));
    const during = await sessionTranscript(session);
    const running = liveCardsOf(live, numbered(during)).find((card) => card.id === `livetool-w${n}`)?.handle;
    writeFileSync(`${go}${n}`, "");
    await sent.wait(BACKGROUND_CONTEXT);
    await waitForRunEnd(session);

    const log = await sessionTranscript(session);
    const all = numbered(log);
    const at = log.findIndex((entry) => JSON.stringify(entry.model).includes(`"w${n}"`));
    const { id, model: [message], partKeys } = log[at];
    assert.equal(running, all.callHandles(id, `w${n}`).x, "the card of the running command has the number of its call");
    // What the watch holds while this reply streams, over the log as it was then.
    const cards = liveCardsOf({ generation: { attempt: 0, message } }, numbered(log.slice(0, at)));
    assert.deepEqual(cards.map((card) => card.handle), partKeys.map((key) => all.partHandle(id, key)), "each streaming card has its item's number");
    const unread = liveCardsOf({ generation: { attempt: 0, message }, tools: live.tools }, undefined);
    assert.ok(unread.length >= cards.length && unread.every((card) => card.handle === undefined), "no number when the log could not be read");
    return cards.map((card) => card.handle);
  };
  try {
    await run(session, "go").catch(() => undefined);
    assert.deepEqual(await oneRound(1), ["X2", "X3", "X4", "X5"], "the failed reply keeps X1");
    session = (await collapseLiveSession(session, options, "test collapse")).session;
    const [first] = await oneRound(2);
    assert.ok(Number(first.slice(1)) > 5, "the numbers go on");
  } finally { await closeLiveSession(session).catch(() => undefined); await cleanup(); }
});
