import "./agent-reminder.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

import { boundOutput } from "@earendil-works/chord/output";
import { openBrain } from "../dist/runtime/brain-store.js";
import { handleOf } from "../dist/domain/handles.js";
import { closeLiveSession, collapseLiveSession, openLiveSession, resumeSession, submitInput, waitForRunEnd } from "../dist/runtime/live-session.js";
import { FOOTER_BASELINE_RESET, SNAPSHOT_VERSION, STATE_FOOTER_CLOSE, STATE_FOOTER_OPEN, parseSnapshot } from "../dist/domain/state-footer.js";
import { prepareScratch } from "../dist/runtime/paths.js";
import { withFooterText } from "../dist/runtime/carto-extension.js";
import { pinnedFileTextsCached, pinnedFileTexts, generationPaths, readGenerationEphemera } from "../dist/runtime/collapse.js";
import { userText } from "../dist/domain/chat-identity.js";
import { promptItemsOf } from "../dist/ui/prompt-handles.js";

const fixture = async () => {
  const root = mkdtempSync(join(tmpdir(), "carto-footer-"));
  mkdirSync(join(root, ".brain"), { recursive: true });
  const brain = await openBrain(join(root, ".brain", "brain.sqlite"));
  await brain.apply({ kind: "atlas.upsert", node: { id: "n1", title: "Node", text: "text", links: [], attachments: [], createdAt: 1, updatedAt: 1 } }, 1);
  return { root, brain, cleanup: async () => { await brain.close().catch(() => undefined); rmSync(root, { recursive: true, force: true }); } };
};
const setup = (script) => {
  const faux = fauxProvider({ provider: "faux-footer", models: [{ id: "m", contextWindow: 100_000 }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const captured = [];
  faux.setResponses(script.map((build) => (context) => { captured.push(structuredClone(context.messages)); return build(context); }));
  return { models, captured, ref: { provider: "faux-footer", modelId: "m" } };
};
const textOf = (message) => typeof message.content === "string" ? message.content : message.content.filter((p) => p.type === "text").map((p) => p.text).join("");
const results = (messages) => messages.filter((m) => m.role === "toolResult");
const footerOf = (message) => { const t = textOf(message); const i = t.indexOf(STATE_FOOTER_OPEN); return i < 0 ? undefined : t.slice(i); };
const call = (name, args, id) => fauxToolCall(name, args, { id });
const round = (...calls) => () => fauxAssistantMessage(calls, { stopReason: "toolUse" });
const run = async (session, text) => { const s = await submitInput(session, text); await s.wait(BACKGROUND_CONTEXT); await waitForRunEnd(session); };

test("footer: one per round on the last call, byte-stable across requests and reopen, diffs against the previous footer", async () => {
  const { root, brain, cleanup } = await fixture();
  const handle = handleOf((await brain.read()).handles, "atlas", "n1");
  const { models, captured, ref } = setup([
    round(call("bash", { command: "sleep 0.5; echo slow" }, "a1"), call("chat", { text: "two" }, "a2")),
    round(call("mark", { handle, action: "archive" }, "b1")),
    round(call("sleep", {}, "c1")),
  ]);
  let session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
  try {
    await run(session, "go");
    assert.equal(captured.length, 3);
    const r2 = results(captured[1]);
    assert.equal(r2.length, 2);
    assert.equal(footerOf(r2[0]), undefined, "the first call (still running when the last finished) carries no footer");
    const first = footerOf(r2[1]);
    assert.ok(first && first.endsWith(STATE_FOOTER_CLOSE), "the last call carries the footer");
    assert.ok(!first.includes(FOOTER_BASELINE_RESET), "the first footer diffs against the block the run started with");
    for (const m of results(captured[2])) assert.equal((textOf(m).match(new RegExp(STATE_FOOTER_OPEN, "g")) ?? []).length, m.toolCallId === "a2" || m.toolCallId === "b1" ? 1 : 0);
    const r3 = results(captured[2]);
    assert.equal(textOf(r3[1]), textOf(r2[1]), "round 1 result bytes identical in request 3");
    const second = footerOf(r3[2]);
    assert.ok(second, "round 2's last result carries a footer");
    assert.ok(!second.includes(FOOTER_BASELINE_RESET), "a later footer diffs against the stored baseline");
    assert.match(second, new RegExp(`${handle}.*archive`), "the second footer reports the mark made in round 2");

    // Reopen: same bytes in the store, and the baseline survives.
    await closeLiveSession(session);
    session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
    const stored = results((await session.conversation.context(BACKGROUND_CONTEXT)).messages);
    assert.equal(textOf(stored[1]), textOf(r3[1]));
    assert.equal(footerOf(stored[2]), second);
    assert.ok(session.state.footerBaseline !== undefined, "the baseline was rehydrated on open");
  } finally {
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

test("footer: after a reopen the next footer diffs against the rehydrated baseline, a new generation starts from none until its first block", async () => {
  const { root, brain, cleanup } = await fixture();
  const { models, captured, ref } = setup([
    round(call("chat", { text: "one" }, "a1")),
    round(call("sleep", {}, "a2")),
    round(call("chat", { text: "two" }, "b1")),
    round(call("sleep", {}, "b2")),
    round(call("chat", { text: "three" }, "c1")),
    round(call("sleep", {}, "c2")),
  ]);
  const options = { root, brain, models, model: ref, person: "OracleToes" };
  let session = await openLiveSession(options);
  try {
    await run(session, "go");
    await closeLiveSession(session);
    session = await openLiveSession(options);
    await run(session, "again");
    const reopened = results(captured[3]).find((m) => m.toolCallId === "b1");
    const footer = footerOf(reopened);
    assert.ok(footer, "the reopened run's round has a footer");
    assert.ok(!footer.includes(FOOTER_BASELINE_RESET), "the baseline came from the stored footer");

    session.state.collapseRequested = "test";
    const outcome = await collapseLiveSession(session, options, "test collapse");
    session = outcome.session;
    assert.equal(session.state.footerBaseline, undefined);
    await run(session, "fresh");
    const fresh = results(captured[5]).find((m) => m.toolCallId === "c1");
    assert.ok(footerOf(fresh) !== undefined && !footerOf(fresh).includes(FOOTER_BASELINE_RESET), "a new generation's first footer diffs against the block its first message brought");
  } finally {
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

test("footer: the first footer after a block reports what changed since that block, with no baseline-reset line", async () => {
  const { root, brain, cleanup } = await fixture();
  const handle = handleOf((await brain.read()).handles, "atlas", "n1");
  const { models, captured, ref } = setup([
    round(call("mark", { handle, action: "archive" }, "m1")),
    round(call("sleep", {}, "s1")),
  ]);
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
  try {
    await run(session, "go");
    const footer = footerOf(results(captured[1])[0]);
    assert.ok(footer, "the round's result carries a footer");
    assert.ok(!footer.includes(FOOTER_BASELINE_RESET), "the block was the baseline");
    assert.match(footer, new RegExp(`${handle}.*archive`), "the mark made after the block is reported");
    assert.ok(!footer.includes("stale"), "what the block already said is not repeated");
  } finally {
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

test("footer: a reopen takes its baseline from a kept block's entry when that is the newest, and from nothing for a continuation's", async () => {
  const { root, brain, cleanup } = await fixture();
  const { models, ref } = setup([round(call("sleep", {}, "s1"))]);
  const options = { root, brain, models, model: ref, person: "OracleToes" };
  let session = await openLiveSession(options);
  try {
    const started = await resumeSession(session);
    await started.submission.wait(BACKGROUND_CONTEXT);
    await waitForRunEnd(session);
    const entries = (await session.conversation.context(BACKGROUND_CONTEXT)).entries;
    const block = entries.find((entry) => entry.kind === "carto.state");
    assert.ok(block, "the block is a kept entry of its own kind");
    const rendered = block.data.cartoFooter;
    assert.equal(rendered.version, SNAPSHOT_VERSION, "its data holds the snapshot the baseline was set from");
    // The run's own sleep result carries a newer footer, which wins on reopen.
    await closeLiveSession(session);
    session = await openLiveSession(options);
    assert.notDeepEqual(session.state.footerBaseline, undefined);
    // Make a block the newest entry: the reopen then recovers it from its data.
    await session.conversation.submit({ type: "write", entry: { kind: "carto.state", data: block.data, model: [{ role: "user", content: textOf(block.model[0]), timestamp: 1 }] } }, BACKGROUND_CONTEXT);
    await closeLiveSession(session);
    session = await openLiveSession(options);
    assert.deepEqual(session.state.footerBaseline, rendered, "a reopen recovers it from the block's entry");
    // A person's message that carries its block as a leading part recovers it the same way.
    const distinct = { ...rendered, mode: "read only" };
    await session.conversation.submit({ type: "write", entry: { kind: "carto.user", data: { cartoFooter: distinct }, model: [{ role: "user", content: [{ type: "text", text: textOf(block.model[0]) }, { type: "text", text: "hello" }], timestamp: 1 }] } }, BACKGROUND_CONTEXT);
    await closeLiveSession(session);
    session = await openLiveSession(options);
    assert.deepEqual(session.state.footerBaseline, distinct, "a block carried by a message is recovered from the message's entry");
    // An `onYield` continuation cannot attach entry data, so a block without
    // any (written the same way here) that is the newest leaves no baseline.
    await session.conversation.submit({ type: "write", entry: { kind: "test.continuation", model: [{ role: "user", content: textOf(block.model[0]), timestamp: 1 }] } }, BACKGROUND_CONTEXT);
    await closeLiveSession(session);
    session = await openLiveSession(options);
    assert.equal(session.state.footerBaseline, undefined, "an unrecoverable newest block means one honest reset, not a stale baseline");
  } finally {
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

test("footer: a round's footer names its own output handles and the call-to-result mapping, and no new-items list", async () => {
  const { root, brain, cleanup } = await fixture();
  const { models, captured, ref } = setup([
    round(call("bash", { command: "echo one" }, "b1")),
    round(call("bash", { command: "echo two" }, "b2")),
    round(call("sleep", {}, "s1")),
  ]);
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
  try {
    await run(session, "go");
    const first = footerOf(results(captured[1])[0]);
    assert.ok(!first.includes("new items"), "the positional list is gone");
    assert.match(first, /your output: X1 call bash → S1\b/, "round 1 names its own call and the handle its result carries");
    assert.match(textOf(results(captured[1])[0]), /^S1 \[bash\] — answers call X1\n/, "and the result carries that handle, first");
    const second = footerOf(results(captured[2]).find((m) => m.toolCallId === "b2"));
    assert.match(second, /your output: X2 call bash → S2\b/, "round 2 names its own");
    assert.ok(!/\bX1\b/.test(second), "X1 was named once, in the footer before");
  } finally {
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

test("footer: a turn start is a compact delta when a baseline exists and a full block when it does not", async () => {
  const { root, brain, cleanup } = await fixture();
  const { models, ref } = setup([round(call("sleep", {}, "s1"))]);
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
  try {
    session.state.footerBaseline = undefined;
    const full = await session.state.renderTurnStart();
    assert.match(full.text, /^<carto-state>\n/, "nothing to diff against: the whole picture");
    assert.deepEqual(session.state.footerBaseline, full.snapshot, "and it becomes the baseline");
    const delta = await session.state.renderTurnStart();
    assert.match(delta.text, /^<carto-state-delta>\n/);
    assert.ok(!delta.text.includes(FOOTER_BASELINE_RESET), "it diffs against the block just kept");
    assert.doesNotMatch(delta.text, /channel:/, "a delta has no channel line");
  } finally {
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

test("footer: withFooterText appends, adds a part after an image, and cuts a near- or over-limit body so the footer survives", () => {
  const f = `${STATE_FOOTER_OPEN}\ncontext: 1%\n${STATE_FOOTER_CLOSE}`;
  const text = (r) => r.content.filter((p) => p.type === "text").map((p) => p.text).join("");
  assert.deepEqual(withFooterText([{ type: "text", text: "body" }], f).content, [{ type: "text", text: `body\n${f}` }]);
  assert.deepEqual(withFooterText([{ type: "image", data: "x", mimeType: "image/png" }], f).content.at(-1), { type: "text", text: f });
  assert.deepEqual(withFooterText([], f).content, [{ type: "text", text: f }]);
  const fits = (r) => { const b = boundOutput(text(r), { maxBytes: 50 * 1024, maxLines: 2000, retain: "head" }); return b.droppedBytes === 0 && b.droppedLines === 0; };
  const cases = {
    "near the byte limit": "x".repeat(50 * 1024 - 10),
    "over the byte limit": ("0123456789".repeat(10) + "\n").repeat(1500),
    "at the line limit": "l\n".repeat(1999),
    "over the line limit": "l\n".repeat(5000),
    "one huge line": "y".repeat(200_000),
  };
  for (const [name, body] of Object.entries(cases)) {
    const r = withFooterText([{ type: "text", text: body }], f);
    assert.ok(text(r).endsWith(f), `${name}: footer is last`);
    assert.ok(fits(r), `${name}: pi-durable's own bound would drop nothing, so the footer survives`);
    assert.ok(text(r).startsWith(body.slice(0, 100)) || body.length < 100, `${name}: head kept`);
  }
  assert.ok(withFooterText([{ type: "text", text: "x".repeat(50 * 1024 - 10) }], f).diagnostic, "a cut reports the truncated warning");
  assert.equal(withFooterText([{ type: "text", text: "small" }], f).diagnostic, undefined);
  // bash keeps the tail: the front is cut, the end and the footer stay.
  const lines = Array.from({ length: 60_000 }, (_, i) => String(i + 1)).join("\n") + "\n";
  const tail = withFooterText([{ type: "text", text: lines }], f, "tail");
  assert.ok(text(tail).endsWith(f) && text(tail).includes("\n60000\n"), "tail: end kept, footer last");
  assert.ok(boundOutput(text(tail), { maxBytes: 50 * 1024, maxLines: 2000, retain: "tail" }).droppedBytes === 0, "tail: nothing left for pi-durable to cut");
  assert.match(tail.diagnostic.message, /to its end/);
  const longLine = withFooterText([{ type: "text", text: "a".repeat(51190) + "END\n" }], f, "tail");
  assert.ok(text(longLine).includes("aaaaEND\n"), "tail: a long last line keeps its end, not nothing");
});

test("footer: the writer marks every footed result: footer text implies a parseable cartoFooter detail, and the reverse holds too", async () => {
  const { root, brain, cleanup } = await fixture();
  const { models, captured, ref } = setup([
    round(call("bash", { command: "echo one" }, "a1"), call("chat", { text: "two" }, "a2")),
    round(call("chat", { text: "three" }, "b1")),
    round(call("sleep", {}, "c1")),
  ]);
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
  try {
    await run(session, "go");
    // captured holds each round's results from the next request on; the last round's
    // result lands only in the stored context, so both sources are checked.
    const seen = new Map();
    const stored = await session.conversation.context(BACKGROUND_CONTEXT);
    for (const context of [...captured.slice(1).map((messages) => ({ messages })), stored]) for (const m of results(context.messages)) seen.set(m.toolCallId, m);
    let footed = 0;
    for (const [id, m] of seen) {
      const hasText = footerOf(m) !== undefined;
      const marker = m.details !== null && typeof m.details === "object" && "cartoFooter" in m.details;
      assert.equal(hasText, marker, `result ${id}: footer text ${hasText} but marker ${marker}`);
      if (marker) assert.notEqual(parseSnapshot(m.details.cartoFooter), undefined, `result ${id}: the marker holds a valid snapshot`);
      if (hasText) footed += 1;
    }
    assert.equal(footed, 3, "each round's last result carries the footer and the marker");
  } finally {
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

test("footer: the cached pin reader matches the plain one", async () => {
  const { root, brain, cleanup } = await fixture();
  try {
    writeFileSync(join(root, "big.txt"), "x".repeat(1000));
    await brain.apply({ kind: "file.pin", path: join(root, "big.txt"), pinned: "user" }, 1);
    const cache = new Map();
    const b = await brain.read();
    assert.deepEqual(pinnedFileTextsCached(root, b, cache), pinnedFileTexts(root, b));
    writeFileSync(join(root, "big.txt"), "y".repeat(2000));
    assert.deepEqual(pinnedFileTextsCached(root, b, cache), pinnedFileTexts(root, b), "a changed file is read again");
  } finally {
    await cleanup();
  }
});

test("footer: a large file read keeps its head and still ends in the footer, through the real tool pipeline", async () => {
  const { root, brain, cleanup } = await fixture();
  writeFileSync(join(root, "big.txt"), ("0123456789".repeat(10) + "\n").repeat(600));
  const { models, captured, ref } = setup([round(call("read", { path: "big.txt" }, "r1")), round(call("sleep", {}, "r2"))]);
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
  try {
    await run(session, "go");
    const read = results(captured[1])[0];
    // pi-durable renders diagnostics (here the cut's own warning) as a final <harness> part after the output.
    const [stamp, output, harness] = read.content;
    assert.match(stamp.text, /^R1 \[read\] — answers call X1\n$/, "the stamp is its own first part and survives the cut");
    assert.ok(output.text.startsWith("0123456789"), "head kept");
    assert.ok(output.text.endsWith(STATE_FOOTER_CLOSE), "footer survived pi-durable's bound");
    assert.ok(Buffer.byteLength(output.text) <= 50 * 1024);
    assert.match(harness.text, /Output truncated to its beginning/);
  } finally {
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

const bashRound = (...cmds) => round(...cmds.map((c, i) => call("bash", { command: c }, `bash${i}`)));
const bashRun = async (commands) => {
  const { root, brain, cleanup } = await fixture();
  const { models, captured, ref } = setup([...commands.map((c, i) => round(call("bash", { command: c }, `x${i}`))), round(call("sleep", {}, "end"))]);
  // With scratch on, as the product runs: off, the shell environment cannot spill and its retained window is not the tail.
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes", scratch: prepareScratch(root) });
  try { await run(session, "go"); return captured.at(-1).filter((m) => m.role === "toolResult"); }
  finally { await closeLiveSession(session).catch(() => undefined); await cleanup(); }
};

test("footer: bash output over the limit keeps its tail and the footer, and says it was truncated", async () => {
  const [seq, near] = await bashRun(["seq 1 6000", "head -c 51190 /dev/zero | tr '\\0' a; echo END"]);
  const t = (m) => m.content.map((p) => p.text).join("|");
  assert.match(t(seq), /\n6000\nexited \(0\)[\s\S]*<carto-state-delta>/, "the end of the output survives");
  assert.match(t(seq), /<\/carto-state-delta>/);
  assert.match(t(seq), /\(output cut to its end: \d+ earlier lines not shown; the full output is in the file named below\)/, "bash says once that it cut its output");
  assert.doesNotMatch(t(seq), /buffer/, "a command that is no job names no job buffer");
  assert.match(t(seq), /Full output: \S+\/spills\//, "and where the whole output is");
  assert.match(t(near), /aaaaEND\n/, "a near-limit long last line keeps its end");
  assert.match(t(near), /<\/carto-state-delta>/);
});

test("footer: attention names the previous completed round's failure once, and never a placeholder for the running round", async () => {
  const { root, brain, cleanup } = await fixture();
  const { models, captured, ref } = setup([
    round(call("bash", { command: "echo fine" }, "ok1")),
    round(call("bash", { command: "exit 3" }, "bad2")),
    round(call("chat", { text: "x" }, "c3")),
    round(call("chat", { text: "y" }, "c4")),
    round(call("sleep", {}, "end")),
  ]);
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
  let assigned = 0;
  let held = session.state.liveEphemera;
  Object.defineProperty(session.state, "liveEphemera", { get: () => held, set: (value) => { assigned += 1; held = value; } });
  try {
    await run(session, "go");
    assert.equal(assigned, captured.length, "only beforeRequest assigns the session's live map, once per request; the footer hook does not");
    const all = results(captured.at(-1));
    const footer = (id) => footerOf(all.find((m) => m.toolCallId === id));
    assert.ok(!/failed/.test(footer("ok1")), "a successful round reports no failure");
    assert.ok(!/failed/.test(footer("bad2")), "the running round's own call is not reported as failed");
    assert.match(footer("c3"), /`bash` failed/, "the next round's footer reports the real failure");
    assert.ok(!/failed/.test(footer("c4")), "and not again after that");
  } finally {
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

const ownLine = (footer) => (footer.match(/your output: (.*)/)?.[1] ?? "").split(" · ").map((s) => s.trim()).filter(Boolean);
const stampOf = (message) => textOf(message).split("\n")[0];
const roundOf = async (calls, extra = []) => {
  const { root, brain, cleanup } = await fixture();
  const { models, captured, ref } = setup([round(...calls), round(call("chat", { text: "z" }, "z1")), round(call("sleep", {}, "end")), ...extra]);
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
  return { session, captured, root, brain, cleanup };
};
const slowFirst = [call("bash", { command: "sleep 0.6; echo A" }, "a"), call("bash", { command: "echo B" }, "b"), call("bash", { command: "echo C" }, "c")];

test("footer: three parallel bash calls, the first finishing last, name S1 S2 S3 in call order, and the next footer does not repeat them", async () => {
  const { session, captured, cleanup } = await roundOf(slowFirst);
  try {
    await run(session, "go");
    const r = results(captured[1]);
    assert.deepEqual(r.map((m) => m.toolCallId), ["a", "b", "c"]);
    assert.deepEqual(r.map(stampOf), ["S1 [bash] — answers call X1", "S2 [bash] — answers call X2", "S3 [bash] — answers call X3"], "handles are in call order, though a finished last");
    assert.deepEqual(ownLine(footerOf(r[2])), ["X1 call bash → S1", "X2 call bash → S2", "X3 call bash → S3"]);
    const next = footerOf(results(captured[2]).find((m) => m.toolCallId === "z1"));
    assert.ok(next, "the next round has a footer");
    assert.doesNotMatch(ownLine(next).join(" | "), /\bS[123]\b|\bX[123]\b/, "the next footer does not re-announce them");
  } finally { await closeLiveSession(session).catch(() => undefined); await cleanup(); }
});

test("footer: mixed read and bash calls are numbered per letter in call order, and the next full block names the same handles", async () => {
  const { session, captured, root, cleanup } = await roundOf([
    call("bash", { command: "sleep 0.6; echo A" }, "a"), call("read", { path: "package.json" }, "r"), call("bash", { command: "echo C" }, "c"),
  ], [round(call("sleep", {}, "end2"))]);
  try {
    writeFileSync(join(root, "package.json"), "{}");
    await run(session, "go");
    const footer = footerOf(results(captured[1]).find((m) => m.toolCallId === "c"));
    assert.deepEqual(ownLine(footer), ["X1 call bash → S1", "X2 call read → R1", "X3 call bash → S2"]);
    assert.deepEqual(results(captured[1]).map(stampOf), ["S1 [bash] — answers call X1", "R1 [read] — answers call X2", "S2 [bash] — answers call X3"]);
    session.state.footerBaseline = undefined;
    await run(session, "again");
    const block = captured.at(-1).map(textOf).find((t) => t.includes("live items:"));
    assert.ok(block, "a full block was kept at the second run's start");
    const live = block.slice(block.indexOf("live items:"));
    for (const want of ["S1 · toolResult", "R1 · readResult", "S2 · toolResult"]) assert.ok(live.includes(want), `${want} in ${live}`);
    const itemsBlock = live.slice(0, live.indexOf("pins:"));
    assert.ok(itemsBlock.indexOf("S1 ·") < itemsBlock.indexOf("S2 ·"));
  } finally { await closeLiveSession(session).catch(() => undefined); await cleanup(); }
});

test("footer: a single-call round names its own result as before", async () => {
  const { session, captured, cleanup } = await roundOf([call("bash", { command: "echo one" }, "a")]);
  try {
    await run(session, "go");
    assert.deepEqual(ownLine(footerOf(results(captured[1])[0])), ["X1 call bash → S1"]);
    assert.equal(stampOf(results(captured[1])[0]), "S1 [bash] — answers call X1");
  } finally { await closeLiveSession(session).catch(() => undefined); await cleanup(); }
});

test("footer: after a reordered parallel round, pinning S1 pins call a's output, the call that finished last", async () => {
  const { root, brain, cleanup } = await fixture();
  const { models, captured, ref } = setup([
    round(call("bash", { command: "sleep 0.6; echo OUT_A" }, "a"), call("bash", { command: "echo OUT_B" }, "b"), call("bash", { command: "echo OUT_C" }, "c")),
    round(call("pin", { action: "pin", handle: "S1" }, "p1")),
    round(call("sleep", {}, "end")),
  ]);
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
  try {
    await run(session, "go");
    assert.equal(captured.length, 3);
    const pinned = (await brain.read()).ephemera.filter((item) => item.pinned);
    assert.equal(pinned.length, 1);
    assert.match(pinned[0].text, /OUT_A/, "S1 is a's result");
    assert.doesNotMatch(pinned[0].text, /OUT_[BC]/);
  } finally { await closeLiveSession(session).catch(() => undefined); await cleanup(); }
});

test("footer: a tree call that moves a pinned file off the page gives no pin line, in its footer or the next", async () => {
  const { root, brain, cleanup } = await fixture();
  mkdirSync(join(root, "a")); mkdirSync(join(root, "b"));
  writeFileSync(join(root, "a", "x.ts"), "x\n"); writeFileSync(join(root, "b", "y.ts"), "y\n");
  const { models, captured, ref } = setup([
    round(call("tree", { anchor: "a", depth: 1 }, "t1")),
    round(call("pin", { action: "pin", handle: "F1" }, "p1")),
    // The tree call is earlier in call order than a faster last call, and renumbers F1 to another file.
    round(call("tree", { anchor: "b", depth: 1 }, "t2"), call("chat", { text: "hi" }, "c1")),
    round(call("chat", { text: "again" }, "c2")),
    round(call("sleep", {}, "end")),
  ]);
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
  try {
    await run(session, "go");
    const at = (n, id) => footerOf(results(captured[n]).find((m) => m.toolCallId === id));
    const own = at(3, "c1"), next = at(4, "c2");
    assert.ok(own && next, "both footers exist");
    assert.doesNotMatch(own, /pin/i, "the round's footer: a relabel is not a pin change");
    assert.doesNotMatch(next, /pin/i, "and neither is the next");
  } finally { await closeLiveSession(session).catch(() => undefined); await cleanup(); }
});

test("footer: a file pin is named by its project-relative path, and that path unpins it", async () => {
  const { root, brain, cleanup } = await fixture();
  mkdirSync(join(root, "a"));
  writeFileSync(join(root, "a", "x.ts"), "x\n");
  const { models, captured, ref } = setup([
    round(call("pin", { action: "pin", handle: "a/x.ts" }, "p1")),
    round(call("pin", { action: "unpin", handle: "a/x.ts" }, "p2")),
    round(call("pin", { action: "pin", handle: "a/nope.ts" }, "p3")),
    round(call("sleep", {}, "end")),
  ]);
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
  try {
    await run(session, "go");
    const at = (n, id) => results(captured[n]).find((m) => m.toolCallId === id);
    assert.match(textOf(at(1, "p1")), /is pinned/, "a path pins with no tree call");
    assert.match(footerOf(at(1, "p1")), /pin: a\/x\.ts · placed by you/, "relative, not absolute");
    assert.doesNotMatch(footerOf(at(1, "p1")), new RegExp(root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
    assert.match(textOf(at(2, "p2")), /is unpinned/);
    assert.match(footerOf(at(2, "p2")), /pin removed: a\/x\.ts/);
    assert.equal(at(3, "p3").isError, true, "a path with no file is still an unknown handle");
  } finally { await closeLiveSession(session).catch(() => undefined); await cleanup(); }
});

const personEntries = async (session) => (await session.conversation.context(BACKGROUND_CONTEXT)).entries.filter((entry) => entry.kind === "carto.user");

test("person message: the first carries a full block (no baseline), the second a compact delta of what changed since the last footer", async () => {
  const { root, brain, cleanup } = await fixture();
  const { models, ref } = setup([round(call("sleep", {}, "s1")), round(call("sleep", {}, "s2"))]);
  const options = { root, brain, models, model: ref, person: "OracleToes" };
  let session = await openLiveSession(options);
  try {
    await run(session, "first words");
    // Something changes after the last footer of the run.
    await brain.apply({ kind: "file.pin", path: "pinned-after.ts", pinned: "user" }, 5);
    await run(session, "second words");
    const [one, two] = (await personEntries(session)).map((entry) => entry.model[0].content);
    assert.match(one[0].text, /^<carto-state>\n/, "no baseline: a full block");
    assert.match(one[1].text, /^C1 \[OracleToes\] — /, "then the Chat stamp");
    assert.equal(one[2].text, "first words");
    assert.match(two[0].text, /^<carto-state-delta>\n[\s\S]*<\/carto-state-delta>\n\n$/, "a delta part, with a separator");
    assert.doesNotMatch(two[0].text, /live items:/, "a delta has no live item list");
    assert.doesNotMatch(two[0].text, /channel:/, "and no channel line");
    assert.match(two[0].text, /pinned-after\.ts/, "it reports the change since the last footer");
    assert.match(two[1].text, /^C2 \[OracleToes\] — /);
    assert.equal(two[2].text, "second words");
    assert.equal(userText(two), "second words");
    const entries = await personEntries(session);
    assert.ok(entries[1].data.cartoFooter && entries[1].data.chatRecordId, "the entry holds the snapshot and the Chat identity");
    // The Chat record and the person items are the words alone.
    assert.deepEqual((await brain.read()).chat.map((record) => record.text), ["first words", "second words"]);
    const items = promptItemsOf((await session.conversation.context(BACKGROUND_CONTEXT)).entries, session.generation);
    assert.deepEqual(items.filter((item) => item.kind === "person").map((item) => item.item.text), ["first words", "second words"]);
    // A message with no Chat record behind it, led by a delta part, is swept as the person's words alone.
    const delta = "<carto-state-delta>\ncontext: 1%\n</carto-state-delta>\n\n";
    await (await session.conversation.submit({ type: "input", content: [{ type: "text", text: delta }, { type: "text", text: "unrecorded words" }], whenBusy: "followUp" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
    await waitForRunEnd(session);
    const generation = session.generation;
    await closeLiveSession(session);
    const swept = (await readGenerationEphemera(generationPaths(root, generation).store, generation)).filter((item) => item.ephemeral?.kind === "personMessage");
    assert.ok(swept.some((item) => item.ephemeral.text === "unrecorded words"), "the person's words were archived");
    for (const item of swept) assert.ok(!JSON.stringify(item.ephemeral).includes("carto-state"), "no state text in the archive");
  } finally {
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

test("person message: a reopen recovers the baseline from a delta-led person entry", async () => {
  const { root, brain, cleanup } = await fixture();
  const { models, ref } = setup([round(call("sleep", {}, "s1"))]);
  const options = { root, brain, models, model: ref, person: "OracleToes" };
  let session = await openLiveSession(options);
  try {
    await run(session, "hello");
    const snapshot = (await personEntries(session))[0].data.cartoFooter;
    const distinct = { ...snapshot, mode: "read only" };
    await session.conversation.submit({ type: "write", entry: { kind: "carto.user", data: { cartoFooter: distinct }, model: [{ role: "user", content: [{ type: "text", text: "<carto-state-delta>\nmode: read only\n</carto-state-delta>\n\n" }, { type: "text", text: "again" }], timestamp: 1 }] } }, BACKGROUND_CONTEXT);
    await closeLiveSession(session);
    session = await openLiveSession(options);
    assert.deepEqual(session.state.footerBaseline, distinct);
  } finally {
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

test("person message: admissions are serialised, so a second message does not render until the first has been admitted", async () => {
  const { root, brain, cleanup } = await fixture();
  const { models, captured, ref } = setup([1, 2, 3, 4].map((n) => round(call("sleep", {}, `s${n}`))));
  const session = await openLiveSession({ root, brain, models, model: ref, person: "OracleToes" });
  try {
    await run(session, "warm up");
    const original = session.state.renderTurnStart;
    let calls = 0;
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    session.state.renderTurnStart = async () => { calls += 1; if (calls === 1) await gate; return original(); };
    const a = submitInput(session, "alpha");
    const b = submitInput(session, "beta");
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(calls, 1, "the second admission waits behind the gated first");
    release();
    await (await a).wait(BACKGROUND_CONTEXT);
    await (await b).wait(BACKGROUND_CONTEXT);
    await waitForRunEnd(session);
    session.state.renderTurnStart = original;
    const mine = (await personEntries(session)).slice(1);
    assert.equal(mine.length, 2);
    const led = mine.filter((entry) => Array.isArray(entry.model[0].content) && entry.model[0].content[0].text.startsWith("<carto-state-delta>"));
    assert.equal(led.length, 1, "exactly one of the two carries a state part");
    assert.equal(userText(mine[0].model[0].content), "alpha", "and the order is call order");
    assert.ok(captured.length >= 2);
  } finally {
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});
