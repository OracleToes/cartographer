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
import { closeLiveSession, collapseLiveSession, openLiveSession, submitInput, waitForRunEnd } from "../dist/runtime/live-session.js";
import { FOOTER_BASELINE_RESET, STATE_FOOTER_CLOSE, STATE_FOOTER_OPEN } from "../dist/domain/state-footer.js";
import { prepareScratch } from "../dist/runtime/paths.js";
import { withFooterText } from "../dist/runtime/carto-extension.js";
import { pinnedFileTextsCached, pinnedFileTexts } from "../dist/runtime/collapse.js";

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
    assert.ok(first.includes(FOOTER_BASELINE_RESET), "the first footer of a generation has no baseline");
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

test("footer: after a reopen the next footer diffs against the rehydrated baseline, a new generation starts from none", async () => {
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
    assert.ok(footerOf(fresh)?.includes(FOOTER_BASELINE_RESET), "a new generation starts with the baseline-reset line");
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
    const [output, harness] = read.content;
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
  const [seq, near] = await bashRun(["seq 1 60000", "head -c 51190 /dev/zero | tr '\\0' a; echo END"]);
  const t = (m) => m.content.map((p) => p.text).join("|");
  assert.match(t(seq), /\n60000\n[\s\S]*<carto-state-delta>/, "the end of the output survives");
  assert.match(t(seq), /<\/carto-state-delta>/);
  assert.match(t(seq), /Output truncated to its end: earlier output was dropped/, "the retained-output notice pi-durable would have added is restated");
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
