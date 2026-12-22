import "./agent-reminder.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { estimateTokens } from "../dist/domain/estimate.js";
import { emptyBrain } from "../dist/domain/records.js";
import {
  STATE_BLOCK_MARKER,
  isStateBlockMessage,
  renderStateBlock,
  splitContextMessages,
  stripLegacyMarkers,
} from "../dist/domain/state-block.js";
import { latestToolFailures } from "../dist/domain/state-engine.js";
import { gatherStateInput, newGenerationWork, renderLiveStateBlock } from "../dist/runtime/carto-extension.js";

const input = (overrides = {}) => ({
  // The name the agent reads for the person at the keyboard: a name, never a role.
  person: "OracleToes",
  contextWindow: 32_768,
  lastReportedInput: 9_841,
  systemTokens: 5_900,
  transcriptTokens: 3_800,
  toolWorkTokens: 2_700,
  toolWorkSince: 2_569,
  sizes: { atlas: 1_200, ledger: 640, chat: 980, ephemera: 0 },
  pending: [
    { kind: "atlas", action: "upsert", id: "a3" },
    { kind: "chat", action: "record", id: "c7" },
  ],
  pinned: [
    { handle: "L2", author: "user" },
    { handle: "A6", author: "agent" },
  ],
  marks: [
    { handle: "A8", action: "archive", author: "user" },
    { handle: "C3", action: "delete", author: "agent" },
  ],
  stale: [{ handle: "A5", why: "the file changed after this note" }],
  resolveHandle: (kind, id) => ({ "atlas:a3": "A3", "chat:c7": "C7" })[`${kind}:${id}`],
  mode: "edit",
  ...overrides,
});

test("the block carries the confirmed contents and the delimiters", () => {
  const block = renderStateBlock(input());
  assert.match(block, /^<carto-state>\n/);
  assert.match(block, /\n<\/carto-state>$/);
  // Below the collapse warning the model sees no fullness numbers (§5.3).
  assert.doesNotMatch(block, /context: |context fill|after collapse|\[COLLAPSE NEEDED\]/);
  assert.match(block, /space: system and tools ~5,900 · transcript ~3,800 · tool work ~2,700 · atlas ~1,200 · ledger ~640 · chat ~980/);
  // A pending line adds the write; the handle's letter already says the book.
  assert.match(block, /session-observed writes \(not exhaustive\):\n  A3 · written\n  C7 · said to OracleToes/);
  // A mark carries its action, when it lands, and its author (§4.1).
  assert.match(block, /marks:\n  A8 · archive at the next collapse · marked by OracleToes\n  C3 · delete at the next collapse · marked by you/);
  // §5.4: a pin is named by its own letter and the handle of what it marks.
  assert.match(block, /pins:\n  P L2 · placed by OracleToes\n  P A6 · placed by you/);
  assert.match(block, /stale:\n  A5 · the file changed after this note/);
  // Each stale entry carries its own reason: a pinned file that is gone is not
  // the same fact as an Atlas note whose file moved on (§5.5).
  const mixed = renderStateBlock(
    input({
      stale: [
        { handle: "A5", why: "the file changed after this note" },
        { handle: "F3", why: "pinned, and the file is gone" },
      ],
    }),
  );
  assert.match(mixed, /  F3 · pinned, and the file is gone/);
  assert.doesNotMatch(block, /T1|\btree: |src\/  24K/, "the project tree is a tool result, never part of the block");
  // The mode is stated in the block's own words (§6.1).
  assert.match(block, /^<carto-state>\n\[EDIT MODE\]\n/);
  assert.match(renderStateBlock(input({ mode: "read only" })), /^<carto-state>\n\[READ ONLY MODE\]\n/);
  // The one static steering line in the tail (§5.3), in the person's words, at
  // the end of the block: it lands at the attention peak of every request.
  assert.match(block, /\nchannel: all text response you want OracleToes to see must go through chat; plain text is for problem solving, metacognition, and self-steering\n<\/carto-state>$/);
});

test("the state block reports enabled, disabled, and unknown model vision", () => {
  assert.match(renderStateBlock(input({ vision: true })), /vision: enabled for this model; use `read` to see images/);
  assert.match(renderStateBlock(input({ vision: false })), /vision: not enabled for this model/);
  assert.match(renderStateBlock(input()), /vision: unknown \(model unavailable\)/);
});

test("live items in the state block contain only their handles and types", () => {
  const working = [
    { handle: "X15", kind: "plainText", text: "a private preview" },
    { handle: "X16", kind: "toolCall", text: '{"path":"physics.js"}' },
    { handle: "R6", kind: "readResult", text: "the file contents" },
  ];
  const block = renderStateBlock(input({ working }));
  assert.match(block, /live items:\n  X15 · plainText\n  X16 · toolCall\n  R6 · readResult\npins:/);
  assert.doesNotMatch(block, /a private preview|physics\.js|the file contents/);
  assert.doesNotMatch(renderStateBlock(input({ working: [] })), /live items:/);
});

test("empty pending, marks, and stale say none; missing provider report is explicit", () => {
  const block = renderStateBlock(input({ pending: [], stale: [], pinned: [], marks: [], lastReportedInput: undefined }));
  assert.match(block, /session-observed writes \(not exhaustive\): none/);
  assert.match(block, /marks: none/);
  assert.match(block, /pins: none/);
  assert.match(block, /stale: nothing/);
  // Above the warning, a missing provider report is said on the context line.
  const hot = renderStateBlock(input({ lastReportedInput: undefined, systemTokens: 25_000 }));
  assert.match(hot, /context: ~[\d,]+ \/ 32,768 tokens · no provider count yet/);
});

test("an unknown window shows no fill lines and no number; a known window above the warning renders normally", () => {
  // No warning can be computed without a window, so the model sees none of the fill lines.
  const unknown = renderStateBlock(input({ contextWindow: 0, afterCollapseTokens: 4_000 }));
  assert.doesNotMatch(unknown, /context: |context fill|after collapse|\[COLLAPSE NEEDED\]|\[CONTEXT WARNING\]/);
  assert.doesNotMatch(unknown, /32,768|0 tokens \//);
  const unknownUnreported = renderStateBlock(input({ contextWindow: 0, lastReportedInput: undefined }));
  assert.doesNotMatch(unknownUnreported, /context: |context fill/);
  const known = renderStateBlock(input({ contextWindow: 16_000 }));
  assert.match(known, /context: ~12,410 \/ 16,000 tokens/);
});

test("fullness warns at the configured threshold (default 75 percent), including the last response's output", () => {
  const base = { contextWindow: 1000, lastReportedInput: 700, toolWorkSince: 25 };
  const below = renderStateBlock(input({ ...base, lastReportedOutput: 24, afterCollapseTokens: 100 }));
  // Just under the warning: none of the three fill lines.
  assert.doesNotMatch(below, /context: |context fill|after collapse|\[COLLAPSE NEEDED\]/);
  const warning = renderStateBlock(input({ ...base, lastReportedOutput: 25 }));
  assert.match(warning, /context: ~750 \/ 1,000 tokens · the provider counted 700 input, 25 output/);
  assert.match(warning, /context fill: ~75% · \[COLLAPSE NEEDED\]/);
  assert.match(warning, /Write down what you need to continue/);
  const estimated = renderStateBlock(input({ contextWindow: 1000, lastReportedInput: undefined, systemTokens: 250, transcriptTokens: 250, toolWorkTokens: 250 }));
  assert.match(estimated, /context fill: ~75% · \[COLLAPSE NEEDED\]/);

  // A custom threshold overrides the default in both directions.
  const lowered = renderStateBlock(input({ ...base, lastReportedOutput: 0, collapseWarningPercent: 70 }));
  assert.match(lowered, /context fill: ~72% · \[COLLAPSE NEEDED\]/);
  const raised = renderStateBlock(input({ ...base, lastReportedOutput: 25, collapseWarningPercent: 80 }));
  assert.doesNotMatch(raised, /context: |context fill|after collapse|\[COLLAPSE NEEDED\]/);
});

test("below the warning the block has no fill lines; at it all three appear; a lower configured warning moves the boundary", () => {
  const fill = /context: |context fill|after collapse/;
  // 37% of the window, default warning 75%: nothing.
  const quiet = renderStateBlock(input({ afterCollapseTokens: 4_000 }));
  assert.doesNotMatch(quiet, fill);
  assert.match(quiet, /\nspace: system and tools/, "the space line stays");
  // 78%: all three, in order, with the warning.
  const hot = renderStateBlock(input({ toolWorkSince: 16_000, afterCollapseTokens: 4_000 }));
  assert.match(hot, /\ncontext: ~25,841 \/ 32,768 tokens · [^\n]*\ncontext fill: ~78% · \[COLLAPSE NEEDED\] [^\n]*\nafter collapse: ~12% · [^\n]*\nspace: /);
  // The same 37% under a configured 30% warning: all three appear.
  const lowered = renderStateBlock(input({ afterCollapseTokens: 4_000, collapseWarningPercent: 30 }));
  assert.match(lowered, /\ncontext: ~12,410 \/ 32,768 tokens[^\n]*\ncontext fill: ~37% · \[COLLAPSE NEEDED\][^\n]*\nafter collapse: ~12% /);
  // Without collapse the warning is the context warning, and no prediction.
  const nocollapse = renderStateBlock(input({ toolWorkSince: 16_000, afterCollapseTokens: 4_000, capabilities: ["read"] }));
  assert.match(nocollapse, /context fill: ~78% · \[CONTEXT WARNING\]/);
  assert.doesNotMatch(nocollapse, /after collapse/);
});

test("the after-collapse line predicts the fill a collapse now would leave", () => {
  // 4,000 of 32,768 tokens: ~12%, beside the fill it predicts (§5.3), at a 30% warning so the lines show.
  const shown = { collapseWarningPercent: 30 };
  const block = renderStateBlock(input({ ...shown, afterCollapseTokens: 4_000 }));
  assert.match(block, /context fill: ~37% · \[COLLAPSE NEEDED\][^\n]*\nafter collapse: ~12% · what the context would hold if you collapsed now\n/);
  // No estimate, an unknown window, or no collapse capability: no invented percentage.
  assert.doesNotMatch(renderStateBlock(input(shown)), /after collapse:/);
  assert.doesNotMatch(renderStateBlock(input({ ...shown, contextWindow: 0, afterCollapseTokens: 4_000 })), /after collapse:/);
  assert.doesNotMatch(renderStateBlock(input({ ...shown, afterCollapseTokens: 4_000, capabilities: ["read"] })), /after collapse:/);
  // A head that alone exceeds the window says so rather than hiding behind a number.
  assert.match(
    renderStateBlock(input({ ...shown, afterCollapseTokens: 32_768 })),
    /after collapse: ~100% · what the context would hold if you collapsed now · the head alone would exceed the window/,
  );
});

test("legacy marker messages are dropped from payloads; kept blocks and everything else survive", () => {
  const messages = [
    { role: "user", content: "a real person message" },
    { role: "user", content: STATE_BLOCK_MARKER },
    { role: "user", content: [{ type: "text", text: STATE_BLOCK_MARKER }] },
    { role: "assistant", content: [{ type: "text", text: "reasoning" }] },
    { role: "user", content: "<carto-state>\n[EDIT MODE]\n</carto-state>" },
  ];
  const stripped = stripLegacyMarkers(messages);
  assert.deepEqual(stripped, [messages[0], messages[3], messages[4]], "only the old marker goes; a kept block stays on the wire");
});

test("isStateBlockMessage: the legacy marker or a message that starts with the block; never the person's words", () => {
  const block = renderStateBlock(input());
  assert.ok(isStateBlockMessage({ role: "user", content: STATE_BLOCK_MARKER }));
  assert.ok(isStateBlockMessage({ role: "user", content: [{ type: "text", text: STATE_BLOCK_MARKER }] }));
  assert.ok(isStateBlockMessage({ role: "user", content: block }));
  assert.ok(isStateBlockMessage({ role: "user", content: [{ type: "text", text: `  ${block}` }] }));
  assert.ok(!isStateBlockMessage({ role: "user", content: "please explain the <carto-state> block" }));
  assert.ok(!isStateBlockMessage({ role: "user", content: "hello" }));
  assert.ok(!isStateBlockMessage({ role: "assistant", content: block }));
});

test("splitContextMessages attributes system, tool work and transcript additively", () => {
  const messages = [
    { role: "system", content: "You are Carto.", sections: { Rules: "Be brief." }, toolsAdded: [{ name: "chat" }], timestamp: 1 },
    { role: "user", content: "hello", timestamp: 2 },
    { role: "assistant", content: [{ type: "toolCall", id: "t1", name: "chat", arguments: { text: "hi" } }], timestamp: 3 },
    { role: "toolResult", toolCallId: "t1", toolName: "chat", content: [{ type: "text", text: "Chat message saved." }], isError: false, timestamp: 4 },
    { role: "assistant", content: [{ type: "text", text: "done" }], timestamp: 5 },
  ];
  const { systemTokens, transcriptTokens, toolWorkTokens } = splitContextMessages(messages);
  assert.ok(systemTokens > 0);
  assert.ok(toolWorkTokens > 0);
  assert.ok(transcriptTokens > 0);
  // Attribution is exclusive: a bucket with nothing in it reports zero, not a share of the rest.
  const userOnly = splitContextMessages([{ role: "user", content: "hello" }]);
  assert.deepEqual([userOnly.systemTokens, userOnly.toolWorkTokens], [0, 0]);
  assert.ok(userOnly.transcriptTokens > 0);
  const toolOnly = splitContextMessages([{ role: "toolResult", toolCallId: "t", toolName: "x", content: [{ type: "text", text: "result" }], isError: false }]);
  assert.deepEqual([toolOnly.systemTokens, toolOnly.transcriptTokens], [0, 0]);
  assert.ok(toolOnly.toolWorkTokens > 0);
});

test("splitContextMessages splits the frozen head out of systemTokens, and the space line names it", () => {
  const head = "Atlas — what you understand about the project\n  A1 a note\n\nLedger — what you are working on\n  L1 doing work\n";
  const messages = [
    { role: "system", content: "You are Carto.", sections: { "carto-context": head }, toolsAdded: [{ name: "chat" }], timestamp: 1 },
    { role: "user", content: "hello", timestamp: 2 },
  ];
  const { systemTokens, frozenHeadTokens, transcriptTokens } = splitContextMessages(messages);
  assert.equal(frozenHeadTokens, estimateTokens(head));
  assert.ok(systemTokens > frozenHeadTokens, "the stable prompt and tools still cost something on top of the head");
  assert.equal(transcriptTokens, estimateTokens("hello"));
  const bare = splitContextMessages([{ role: "system", content: "You are Carto.", timestamp: 1 }]);
  assert.equal(bare.frozenHeadTokens, 0, "no carto-context section, no frozen head");
  assert.ok(bare.systemTokens > 0);
  // The block names the head instead of hiding it inside "system and tools",
  // and subtracts it from that figure rather than counting it twice.
  const block = renderStateBlock(input({ systemTokens: 28_452, frozenHeadTokens: 23_300 }));
  assert.match(block, /space: system and tools ~5,152 · frozen head ~23,300 · transcript ~3,800 ·/);
  // Without a split figure the line is unchanged.
  assert.match(renderStateBlock(input()), /space: system and tools ~5,900 · transcript/);
});

test("state guidance is conditional and capability-aware", () => {
  const clean = renderStateBlock(input());
  assert.doesNotMatch(clean, /\nflow:|\nattention:/);
  assert.match(clean, /file scope: strict/);
  assert.match(renderStateBlock(input({ pathScope: "relaxed", mode: "read only" })), /file scope: relaxed/);
  const stale = [
    { handle: "A1", why: "attachment unavailable", kind: "atlas" },
    { handle: "F1", why: "file newer", kind: "file-modified" },
    { handle: "R1", why: "read newer", kind: "read-modified" },
    { handle: "F2", why: "file unavailable", kind: "file-unavailable" },
  ];
  const block = renderStateBlock(input({ stale, hasFilePins: true }));
  assert.match(block, /A1 · attachment unavailable; inspect the attachment/);
  assert.match(block, /F1 · file newer; read current content if in scope, or collapse/);
  assert.match(block, /R1 · read newer; read current content if in scope, or collapse/);
  assert.match(block, /F2 · file unavailable; check the path and scope/);
  assert.match(block, /file pins: the frozen head may differ from live pins; collapse refreshes it/);
  const limited = renderStateBlock(input({ stale, capabilities: [], contextWindow: 1000, lastReportedInput: 900, toolWorkSince: 0, hasFilePins: true }));
  assert.match(limited, /\[CONTEXT WARNING\]/);
  assert.doesNotMatch(limited, /COLLAPSE NEEDED|collapse refreshes|inspect the attachment|read current content/);
});

test("only failures in the latest completed visible tool round are reported", () => {
  const call = (id, name) => ({ type: "toolCall", id, name });
  const assistant = (...content) => ({ role: "assistant", content });
  const result = (toolCallId, isError) => ({ role: "toolResult", toolCallId, isError });
  const round = [assistant(call("a", "read"), call("b", "bash")), result("a", true), result("b", false)];
  const handles = new Map([["a", "R1"]]);
  assert.deepEqual(latestToolFailures(round, handles), ["Last completed tool round: `read` failed (R1). Inspect the result before relying on that operation."]);
  assert.deepEqual(latestToolFailures([...round, assistant(call("c", "edit"))], handles), latestToolFailures(round, handles), "an incomplete later round does not replace a completed one");
  assert.deepEqual(latestToolFailures([...round, assistant(call("c", "edit")), result("c", false)], handles), []);
  assert.deepEqual(latestToolFailures([assistant(call("a", "read"), call("b", "edit")), result("a", true)]), []);
  assert.deepEqual(latestToolFailures([assistant(call("a", "read")), result("a", undefined)]), []);
  assert.deepEqual(latestToolFailures([result("a", true)]), []);
  assert.deepEqual(latestToolFailures([assistant(call("a", "read"), call("b", "edit")), result("a", true), result("b", true)]).length, 2);
  assert.deepEqual(latestToolFailures([assistant(call("a", "read"), { type: "toolCall", name: "edit" }), result("a", true)]), []);
  assert.deepEqual(latestToolFailures([...round, assistant(call("a", "edit")), result("a", true)]), []);
  assert.deepEqual(latestToolFailures([assistant(call("a", "read")), result("a", true), result("a", false)]), []);
});

test("live drift guidance stays visible and does not guess from shell commands or Brain counts", async () => {
  const root = mkdtempSync(join(tmpdir(), "carto-flow-"));
  const outside = mkdtempSync(join(tmpdir(), "carto-flow-outside-"));
  try {
    const filePath = join(root, "dice.js");
    const snapPath = join(root, "snapshot.md");
    writeFileSync(filePath, "const x = 1;\n");
    writeFileSync(join(outside, "external.md"), "external\n");
    symlinkSync(join(outside, "external.md"), join(root, "linked.md"));
    writeFileSync(snapPath, "# frozen\n");
    // Ensure snapshot is older than the modified pinned file on disk.
    const past = new Date(Date.now() - 5_000);
    utimesSync(snapPath, past, past);
    const now = new Date();
    utimesSync(filePath, now, now);

    const brain = {
      ...emptyBrain(),
      atlas: [{ id: "a1", title: "Dice", text: "Soft die", links: [], attachments: [], createdAt: 1, updatedAt: 1 }],
      chat: Array.from({ length: 8 }, (_, idx) => ({
        id: `c${idx}`,
        author: idx % 2 === 0 ? "user" : "agent",
        text: `msg ${idx}`,
        createdAt: idx + 1,
        updatedAt: idx + 1,
      })),
      files: [{ path: "dice.js", pinned: "agent", createdAt: 1 }, { path: "linked.md", pinned: "user", createdAt: 1 }],
      ephemera: [{ id: "read-pin", kind: "readResult", text: "old", entity: { callId: "read-old", tool: "read", path: "dice.js" }, pinned: "user", createdAt: Date.now() - 10_000 }],
    };
    const session = {
      person: "OracleToes",
      contextWindow: 40_960,
      collapseWarningPercent: 75,
      paused: false,
      pending: [],
      tree: { anchor: root, depth: 2 },
      collapseRequested: null,
      readOnly: false,
      generation: "gen-flow",
      lastReportedInput: undefined,
      desiredMaxOutput: 4000,
      work: newGenerationWork(),
      rebuiltAutomatically: false,
      toolWorkAtLastReport: 0,
      toolWorkAtLastRequest: 77,
      liveEphemera: new Map([
        ["X1", { id: "reasoning", kind: "reasoning", text: "unrepeated reasoning" }],
        ["R1", { id: "read-pin", kind: "readResult", text: "unrepeated result" }],
      ]),
    };

    const messages = [
      { role: "assistant", content: [{ type: "toolCall", id: "1", name: "bash", arguments: { command: "node test_sim.js" } }] },
      { role: "assistant", content: [{ type: "toolCall", id: "2", name: "bash", arguments: { command: "sed -n '1,60p' dice.js" } }] },
      { role: "assistant", content: [{ type: "toolCall", id: "3", name: "bash", arguments: { command: "python3 -c \"open('dice.js','w').write('x')\"" } }] },
    ];

    const block = await renderLiveStateBlock(
      { root, brain: { read: async () => brain, treeHandles: async () => ({ handleOfPath: async () => undefined }) }, session, markdownPath: snapPath },
      messages,
    );
    assert.equal(session.toolWorkAtLastRequest, 77, "a UI preview must not alter the in-flight request accounting baseline");
    assert.match(block, /live items:\n  X1 · reasoning\n  R1 · readResult\npins:/);
    assert.doesNotMatch(block, /unrepeated reasoning|unrepeated result/);
    assert.match(block, /linked\.md · pinned copy in head may be older than disk; read current content if in scope, or collapse/);
    assert.doesNotMatch(block, /linked\.md · pinned file is missing/);
    assert.match(block, /R1 · pinned reading may be older than its file; read current content if in scope, or collapse/);
    assert.doesNotMatch(block, /\nattention:|Last `bash`|Brain has 0 writes|Atlas has only|Ledger is empty/);
    const repeated = await renderLiveStateBlock(
      { root, brain: { read: async () => brain, treeHandles: async () => ({ handleOfPath: async () => undefined }) }, session, markdownPath: snapPath }, messages,
    );
    assert.equal(repeated, block, "preview does not consume a condition");
    utimesSync(filePath, past, past);
    utimesSync(join(outside, "external.md"), past, past);
    const cleared = await renderLiveStateBlock(
      { root, brain: { read: async () => brain, treeHandles: async () => ({ handleOfPath: async () => undefined }) }, session, markdownPath: snapPath }, messages,
    );
    assert.doesNotMatch(cleared, /pinned copy in head may be older/);
    rmSync(filePath);
    const missing = await renderLiveStateBlock(
      { root, brain: { read: async () => brain, treeHandles: async () => ({ handleOfPath: async () => undefined }) }, session, markdownPath: snapPath }, messages,
    );
    assert.match(missing, /pinned file is missing or inaccessible; check the path and scope/);
    assert.match(missing, /R1 · pinned reading’s file is missing or inaccessible; check the path and scope/);
  } finally {
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("the scratch line shows off with its reason, the path when the folder holds, and nothing otherwise", () => {
  const off = renderStateBlock(input({ scratch: { on: false, reason: ".scratch is a symlink." } }));
  assert.match(off, /^scratch: off — \.scratch is a symlink\.$/m);
  const holds = renderStateBlock(input({ scratch: { on: true, dir: "/project/.scratch/carto", holds: true } }));
  assert.match(holds, /^scratch: \/project\/\.scratch\/carto$/m);
  // The line carries only the path: never a count or a size, because a count
  // would need a scan with its own bound, and that is a limit nobody asked for (§5.3).
  assert.doesNotMatch(holds, /scratch:.*\d/);
  const empty = renderStateBlock(input({ scratch: { on: true, dir: "/project/.scratch/carto", holds: false } }));
  assert.doesNotMatch(empty, /scratch:/);
  assert.doesNotMatch(renderStateBlock(input()), /scratch:/, "no scratch decision carried, no line");
});

test("the live state block reports the session's scratch decision from disk", async () => {
  const root = mkdtempSync(join(tmpdir(), "carto-scratch-block-"));
  const snapPath = join(root, "snapshot.md");
  writeFileSync(snapPath, "# frozen\n");
  const scratchDir = join(root, ".scratch", "carto");
  try {
    const brain = emptyBrain();
    const session = () => ({
      person: "OracleToes",
      contextWindow: 40_960,
      collapseWarningPercent: 75,
      paused: false,
      pending: [],
      tree: { anchor: root, depth: 2 },
      collapseRequested: null,
      readOnly: false,
      generation: "gen-scratch",
      lastReportedInput: undefined,
      desiredMaxOutput: 4000,
      work: newGenerationWork(),
      rebuiltAutomatically: false,
      toolWorkAtLastReport: 0,
      toolWorkAtLastRequest: 0,
      liveEphemera: new Map(),
    });
    const render = async (scratch) => renderLiveStateBlock(
      { root, brain: { read: async () => brain }, session: { ...session(), scratch }, markdownPath: snapPath },
      [],
    );
    assert.doesNotMatch(await render(undefined), /scratch:/);
    const off = await render({ on: false, reason: ".scratch must be a real directory." });
    assert.match(off, /^scratch: off — \.scratch must be a real directory\.$/m);
    // An on decision without a folder is the off shape with the default reason.
    assert.match(await render({ on: true }), /^scratch: off — scratch could not be prepared\.$/m);
    mkdirSync(scratchDir, { recursive: true });
    writeFileSync(join(scratchDir, ".gitignore"), "*\n");
    // On and empty: the folder's own ignore file is Carto's, so no line at all.
    assert.doesNotMatch(await render({ on: true, scratchDir }), /scratch:/);
    // One directory read is enough: the first entry that is not Carto's shows the path.
    writeFileSync(join(scratchDir, "probe.js"), "const x = 1;\n");
    // The line is exactly the path and nothing else: the anchored match below
    // proves no count and no size follow it (the unit test above pins the rule
    // against a digit-free path).
    const holds = await render({ on: true, scratchDir });
    assert.match(holds, new RegExp(`^scratch: ${scratchDir.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}$`, "m"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("renderLiveStateBlock fires observe once; gatherStateInput fires nothing, writes no session state and scans no tree", async () => {
  const root = mkdtempSync(join(tmpdir(), "carto-gather-"));
  try {
    writeFileSync(join(root, "a.txt"), "a\n");
    // A tree anchor that does not exist would make a scan throw or report "tree unavailable".
    const session = {
      person: "OracleToes", contextWindow: 40_960, collapseWarningPercent: 75, paused: false, pending: [],
      tree: { anchor: join(root, "missing"), depth: 2 }, collapseRequested: null, readOnly: false, generation: "gen-cb",
      lastReportedInput: undefined, desiredMaxOutput: 4000, work: newGenerationWork(), rebuiltAutomatically: false,
      toolWorkAtLastReport: 0, toolWorkAtLastRequest: 5, lastStateBlock: undefined,
    };
    const options = { root, brain: { read: async () => emptyBrain() }, session, markdownPath: join(root, "snap.md") };
    const before = { last: session.lastStateBlock, work: structuredClone(session.work), base: session.toolWorkAtLastRequest };

    const gathered = await gatherStateInput(options, []);
    assert.equal(session.lastStateBlock, before.last);
    assert.deepEqual(session.work, before.work);
    assert.equal(session.toolWorkAtLastRequest, before.base);
    assert.equal("tree" in gathered, false, "the input carries no tree");

    const calls = [];
    const block = await renderLiveStateBlock(
      options, [],
      (seen) => { calls.push("observe"); assert.ok(seen.afterCollapseTokens !== undefined, "estimate is set before observe"); },
    );
    assert.deepEqual(calls, ["observe"]);
    assert.doesNotMatch(block, /tree/);
    // The estimate is set (observe above); below the warning the model sees no line for it.
    assert.doesNotMatch(block, /after collapse|context fill/);
    assert.equal(session.toolWorkAtLastRequest, 5);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Chat pins reach the agent through the state: the full block lists each one, a footer lists one placed or removed since", async () => {
  const root = mkdtempSync(join(tmpdir(), "carto-chat-pin-state-"));
  try {
    const { applyWrite } = await import("../dist/domain/brain.js");
    const { buildSnapshot, renderFooter } = await import("../dist/domain/state-footer.js");
    let brain = emptyBrain();
    for (const id of ["c1", "c2", "c3"]) brain = applyWrite(brain, { kind: "chat.record", record: { id, author: "user", text: `said ${id}`, createdAt: 1, updatedAt: 1 } }, 1);
    brain = applyWrite(brain, { kind: "chat.pin", id: "c2", pinned: true }, 2);
    const session = {
      person: "OracleToes", contextWindow: 40_960, collapseWarningPercent: 75, paused: false, pending: [],
      tree: { anchor: root, depth: 2 }, collapseRequested: null, readOnly: false, generation: "gen-chat-pin",
      lastReportedInput: undefined, desiredMaxOutput: 4000, work: newGenerationWork(), rebuiltAutomatically: false,
      toolWorkAtLastReport: 0, toolWorkAtLastRequest: 0, liveEphemera: new Map(),
    };
    const options = () => ({ root, brain: { read: async () => brain }, session, markdownPath: join(root, "snap.md") });

    // The full block at a generation's start lists every current Chat pin.
    const block = await renderLiveStateBlock(options(), []);
    assert.match(block, /pins:\n  P C2 · placed by OracleToes · you cannot archive or delete it$/m, "a Chat pin says what it means");
    assert.doesNotMatch(block, /P C[13] /);

    // Mid-generation: the person pins C3 and unpins C2; the footer says both.
    const baseline = buildSnapshot(await gatherStateInput(options(), []));
    brain = applyWrite(brain, { kind: "chat.pin", id: "c3", pinned: true }, 3);
    brain = applyWrite(brain, { kind: "chat.pin", id: "c2", pinned: false }, 3);
    const footer = renderFooter(await gatherStateInput(options(), []), baseline).text;
    assert.match(footer, /^pin: C3 · placed by OracleToes · you cannot archive or delete it$/m);
    assert.match(footer, /pin removed: C2/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// feature/atlas-index. Break: the agent pinned a node, or the person did, and
// nothing in the state says so: the agent does not list its pin in `keep`, or
// tries to archive the node the person holds.
test("Atlas pins reach the agent through the state: the agent's pin as a pin of its own, and an Atlas node the person pinned as one it cannot retire", async () => {
  const root = mkdtempSync(join(tmpdir(), "carto-atlas-pin-state-"));
  try {
    const { applyWrite } = await import("../dist/domain/brain.js");
    const { buildSnapshot, renderFooter } = await import("../dist/domain/state-footer.js");
    let brain = emptyBrain();
    for (const id of ["a1", "a2", "a3"]) brain = applyWrite(brain, { kind: "atlas.upsert", node: { id, title: id, text: `text ${id}`, links: [], attachments: [], createdAt: 1, updatedAt: 1 } }, 1);
    brain = applyWrite(brain, { kind: "atlas.pin", id: "a1", pinned: "agent", author: "agent" }, 2);
    const session = {
      person: "OracleToes", contextWindow: 40_960, collapseWarningPercent: 75, paused: false, pending: [],
      tree: { anchor: root, depth: 2 }, collapseRequested: null, readOnly: false, generation: "gen-atlas-pin",
      lastReportedInput: undefined, desiredMaxOutput: 4000, work: newGenerationWork(), rebuiltAutomatically: false,
      toolWorkAtLastReport: 0, toolWorkAtLastRequest: 0, liveEphemera: new Map(), atlasMode: "index",
    };
    const options = () => ({ root, brain: { read: async () => brain }, session, markdownPath: join(root, "snap.md") });
    const block = await renderLiveStateBlock(options(), []);
    assert.match(block, /pins:\n {2}P A1 · placed by you$/m);
    assert.doesNotMatch(block, /P A[23] /);

    const baseline = buildSnapshot(await gatherStateInput(options(), []));
    brain = applyWrite(brain, { kind: "atlas.pin", id: "a2", pinned: "user", author: "user" }, 3);
    brain = applyWrite(brain, { kind: "atlas.pin", id: "a1", pinned: null, author: "agent" }, 3);
    const footer = renderFooter(await gatherStateInput(options(), []), baseline).text;
    assert.match(footer, /^pin: A2 · placed by OracleToes · you cannot archive or delete it$/m);
    assert.match(footer, /pin removed: A1/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("at the warning, a collapse that would not get under the head limit names the big pins instead of ordering a collapse; the footer repeats the names only when they change", async () => {
  const root = mkdtempSync(join(tmpdir(), "carto-blocked-"));
  try {
    const { applyWrite } = await import("../dist/domain/brain.js");
    const { buildSnapshot, renderFooter } = await import("../dist/domain/state-footer.js");
    const big = join(root, "big.rs");
    const small = join(root, "small.rs");
    // A 100,000-token window and a 70% warning: the limit is 60%. A file of N percent is N,000 tokens.
    const fileOf = (percent) => "fn a() {}\n".repeat(Math.round((percent * 1_000 * 3.5) / 10));
    writeFileSync(small, "fn small() {}\n");
    const brainWith = (pinnedBy) => {
      let brain = emptyBrain();
      brain = applyWrite(brain, { kind: "file.pin", path: big, pinned: pinnedBy }, 1);
      return applyWrite(brain, { kind: "file.pin", path: small, pinned: "agent" }, 1);
    };
    const gather = (brain, reported) => gatherStateInput({
      root,
      brain: { read: async () => brain, treeHandles: async () => ({ handleOfPath: async (path) => (path === big ? "F7" : undefined) }) },
      session: {
        person: "OracleToes", contextWindow: 100_000, collapseWarningPercent: 70, paused: false, pending: [],
        tree: { anchor: root, depth: 2 }, collapseRequested: null, readOnly: false, generation: "gen-blocked",
        lastReportedInput: reported, desiredMaxOutput: 4000, work: newGenerationWork(), rebuiltAutomatically: false,
        toolWorkAtLastReport: 0, toolWorkAtLastRequest: 0, liveEphemera: new Map(),
      },
      markdownPath: join(root, "snap.md"),
    }, []);
    const ORDER = /context fill: ~72% · \[COLLAPSE NEEDED\] Write down what you need to continue, then collapse with obsolete records in `archive`\.\n/;
    const BLOCKED = /^context fill: ~72% · \[COLLAPSE WOULD NOT HELP\] The new head would start at ~6[56]%, above the 60% limit \(10 points under the 70% warning\)\. `collapse` will refuse it\.$/m;
    const ADVICE = /^largest pins: F7 \S*big\.rs ~65,\d{3} tokens · \S*small\.rs ~\d+ tokens\. Leave them out of `keep` and read the lines you need when you need them\. List finished or stale records \(A, L, C\) in `archive`\. Then collapse\.$/m;

    // Fill 72%, the head a collapse would build ~65%: the order is replaced.
    writeFileSync(big, fileOf(65));
    const stuck = await gather(brainWith("agent"), 72_000);
    const block = renderStateBlock(stuck);
    assert.match(block, BLOCKED);
    assert.match(block, ADVICE);
    assert.doesNotMatch(block, /COLLAPSE NEEDED/);
    assert.match(block, /\[COLLAPSE WOULD NOT HELP\].*\nlargest pins: .*\nafter collapse: ~6\d%/);

    // The footer: the advice once, then not again while it is the same.
    const first = renderFooter(stuck, undefined).text;
    assert.match(first, BLOCKED);
    assert.match(first, ADVICE);
    const again = renderFooter(stuck, buildSnapshot(stuck)).text;
    assert.match(again, BLOCKED);
    assert.doesNotMatch(again, /largest pins:/);
    // The big file grows: the advice changes, so it comes again.
    writeFileSync(big, fileOf(68));
    const grown = await gather(brainWith("agent"), 72_000);
    assert.match(renderFooter(grown, buildSnapshot(stuck)).text, /^largest pins: F7 \S*big\.rs ~68,\d{3} tokens/m);
    // The forecast the tag states is never under the warning's gap: here ~69%, still under the 70% warning, and the line says so truly.
    assert.match(renderStateBlock(grown), /^context fill: ~72% · \[COLLAPSE WOULD NOT HELP\] The new head would start at ~6[89]%, above the 60% limit \(10 points under the 70% warning\)\./m);
    assert.match(renderStateBlock(grown), /^after collapse: ~6[78]% /m);

    // A head that a collapse gets under the limit (~55%): the normal order.
    writeFileSync(big, fileOf(55));
    const fine = await gather(brainWith("agent"), 72_000);
    assert.match(renderStateBlock(fine), ORDER);
    assert.doesNotMatch(renderFooter(fine, undefined).text, /COLLAPSE WOULD NOT HELP|largest pins/);

    // The person pinned the big file: the agent's collapse goes through, so the order stays.
    writeFileSync(big, fileOf(65));
    assert.match(renderStateBlock(await gather(brainWith("user"), 72_000)), ORDER);
    // Below the warning: no fill lines at all.
    assert.doesNotMatch(renderStateBlock(await gather(brainWith("agent"), 50_000)), /context fill|largest pins/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
