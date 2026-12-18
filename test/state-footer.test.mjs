import "./agent-reminder.mjs";
import assert from "node:assert/strict";
import test from "node:test";

import {
  FOOTER_BASELINE_RESET,
  STATE_FOOTER_CLOSE,
  STATE_FOOTER_OPEN,
  buildSnapshot,
  parseSnapshot,
  diffSnapshots,
  renderFooter,
  splitFooter,
  stripFooter,
} from "../dist/domain/state-footer.js";
import { renderStateBlock } from "../dist/domain/state-block.js";

const input = (overrides = {}) => ({
  person: "OracleToes",
  contextWindow: 32_768,
  lastReportedInput: 9_841,
  systemTokens: 5_900,
  transcriptTokens: 3_800,
  toolWorkTokens: 2_700,
  toolWorkSince: 2_569,
  afterCollapseTokens: 4_000,
  sizes: { atlas: 1_200, ledger: 640, chat: 980, ephemera: 0 },
  pending: [{ kind: "atlas", action: "upsert", id: "a3" }],
  pinned: [{ handle: "L2", author: "user" }],
  marks: [{ handle: "C3", action: "delete", author: "agent" }],
  stale: [{ handle: "A5", why: "the file changed after this note", kind: "atlas" }],
  jobs: [{ handle: "J2", label: "build", status: "running", exitCode: null, exitSignal: null, unreadLines: 0, quietMs: 0, active: false }],
  skills: [{ name: "last30days", description: "Research" }],
  resolveHandle: (kind, id) => ({ "atlas:a3": "A3", "chat:c7": "C7" })[`${kind}:${id}`],
  mode: "edit",
  vision: true,
  pathScope: "strict",
  scratch: { on: true, dir: "/p/.scratch", holds: true },
  ...overrides,
});

const snap = (o) => buildSnapshot(input(o));
const delta = (prevO, nextO) => diffSnapshots(snap(prevO), snap(nextO));

test("snapshot is plain JSON and round-trips", () => {
  const s = snap();
  assert.deepEqual(JSON.parse(JSON.stringify(s)), s);
  assert.equal(JSON.stringify(s), JSON.stringify(snap()));
  assert.equal("tree" in s, false, "the snapshot holds no tree");
  assert.equal(s.version, 6);
});

test("no baseline gives one reset line, not a dump", () => {
  const lines = diffSnapshots(undefined, snap());
  assert.equal(lines.length, 1);
  assert.match(lines[0], /baseline reset/);
});

test("no change below the warning: the footer is empty between its delimiters, and still splits off", () => {
  const { text } = renderFooter(input(), snap());
  assert.equal(text, `${STATE_FOOTER_OPEN}\n${STATE_FOOTER_CLOSE}`);
  assert.deepEqual(delta({}, {}), []);
  assert.deepEqual(splitFooter(`body\n${text}`), { body: "body", footer: text });
  assert.equal(stripFooter(`body\n${text}`), "body");
});

test("no change at the warning: footer holds the fill lines only", () => {
  const { text } = renderFooter(input({ toolWorkSince: 16_000 }), snap());
  assert.match(text, /^<carto-state-delta>\ncontext fill: ~78% · \[COLLAPSE NEEDED\][^\n]*\nafter collapse: ~12% · what the context would hold if you collapsed now\n<\/carto-state-delta>$/);
});

test("below the warning the footer has no fill lines; a lower configured warning moves the boundary", () => {
  const fill = /context: |context fill|after collapse/;
  // 37%, default 75%: nothing, even with other content to carry.
  const quiet = renderFooter(input({ marks: [], working: [{ handle: "X3", kind: "plainText" }] }), snap()).text;
  assert.doesNotMatch(quiet, fill);
  assert.match(quiet, /mark withdrawn: C3\nyour output: X3/);
  // The same 37% under a configured 30% warning: the fill lines appear with the warning.
  const lowered = renderFooter(input({ collapseWarningPercent: 30 }), snap()).text;
  assert.match(lowered, /\ncontext fill: ~37% · \[COLLAPSE NEEDED\][^\n]*\nafter collapse: ~12% /);
  // An unknown window computes no warning: nothing.
  assert.doesNotMatch(renderFooter(input({ contextWindow: 0 }), snap()).text, fill);
});

test("stale appears, changes, clears", () => {
  const added = delta({ stale: [] }, {});
  assert.match(added[0], /^stale: A5 · the file changed after this note/);
  const changed = delta({}, { stale: [{ handle: "A5", why: "pinned, and the file is gone", kind: "file-unavailable" }] });
  assert.match(changed[0], /^stale changed: A5 · pinned, and the file is gone/);
  assert.deepEqual(delta({}, { stale: [] }), ["stale cleared: A5"]);
});

test("jobs appear, change, gone", () => {
  const exited = { handle: "J2", label: "build", status: "exited", exitCode: 1, exitSignal: null, unreadLines: 14, quietMs: 0, active: false };
  assert.deepEqual(delta({ jobs: [] }, {}), ['job: J2 "build" · running · idle']);
  assert.deepEqual(delta({}, { jobs: [exited] }), ['job: J2 "build" · exited(1) · 14 unread lines']);
  assert.deepEqual(delta({}, { jobs: [{ ...exited, status: "running", unreadLines: 1 }] }), ['job: J2 "build" · running · 1 unread line']);
  assert.deepEqual(delta({}, { jobs: [] }), ["job gone: J2"]);
  // quiet time alone never counts as a change
  assert.deepEqual(delta({}, { jobs: [{ handle: "J2", label: "build", status: "running", exitCode: null, exitSignal: null, unreadLines: 0, quietMs: 9_000, active: true }] }), []);
});

// Catches: an edit after a job started going unsaid (the agent reads the old
// program's output as proof of the fix), and the same fact said again at every
// later edit.
test("a job that predates an edit says so once: a second edit to another file adds no line", () => {
  const running = { handle: "J2", label: "build", status: "running", exitCode: null, exitSignal: null, unreadLines: 0, quietMs: 0, active: false };
  const first = { jobs: [{ ...running, editedSince: "src/a.ts" }] };
  const second = { jobs: [{ ...running, editedSince: "src/b.ts" }] };
  assert.deepEqual(delta({}, first), ['job: J2 "build" · running · idle · started before your last edit']);
  assert.deepEqual(delta(first, second), []);
  // The snapshot holds the flag, never the path, and reads back from storage.
  assert.deepEqual(snap(first).jobs[0].predatesEdit, true);
  assert.equal(JSON.stringify(snap(first)).includes("src/a.ts"), false);
  assert.deepEqual(parseSnapshot(JSON.parse(JSON.stringify(snap(first)))), snap(first));
  assert.equal(parseSnapshot({ ...snap(first), jobs: [{ ...snap(first).jobs[0], predatesEdit: "src/a.ts" }] }), undefined);
  // Exited with unread output: that output predates the edit. Once read, nothing is left to mistake.
  const exited = { ...running, status: "exited", exitCode: 0, editedSince: "src/a.ts" };
  assert.deepEqual(delta(first, { jobs: [{ ...exited, unreadLines: 3 }] }), ['job: J2 "build" · exited(0) · 3 unread lines · started before your last edit']);
  assert.deepEqual(delta({ jobs: [{ ...exited, unreadLines: 3 }] }, { jobs: [exited] }), ['job: J2 "build" · exited(0)']);
  assert.equal(snap({ jobs: [exited] }).jobs[0].predatesEdit, undefined);
});

test("marks appear, change, withdrawn", () => {
  assert.deepEqual(delta({ marks: [] }, {}), ["mark: C3 · delete at the next collapse · marked by you"]);
  assert.deepEqual(delta({}, { marks: [{ handle: "C3", action: "archive", author: "user" }] }), ["mark changed: C3 · archive at the next collapse · marked by OracleToes"]);
  assert.deepEqual(delta({}, { marks: [] }), ["mark withdrawn: C3"]);
});

test("pins appear, change, removed", () => {
  assert.deepEqual(delta({ pinned: [] }, {}), ["pin: L2 · placed by OracleToes"]);
  assert.deepEqual(delta({}, { pinned: [{ handle: "L2", author: "agent" }] }), ["pin changed: L2 · placed by you"]);
  assert.deepEqual(delta({}, { pinned: [] }), ["pin removed: L2"]);
});

test("a file pin or stale entry is named by its path: a renumbered tree handle is no change", () => {
  const path = "/p/src/a.ts";
  const a = input({ pinned: [{ handle: "F1", author: "user", key: path }], stale: [{ handle: "F1", key: path, why: "pinned file is missing or inaccessible", kind: "file-unavailable" }] });
  const b = input({ pinned: [{ handle: "F7", author: "user", key: path }], stale: [{ handle: "F7", key: path, why: "pinned file is missing or inaccessible", kind: "file-unavailable" }] });
  const { text } = renderFooter(b, buildSnapshot(a));
  assert.doesNotMatch(text, /pin|stale/);
  assert.match(renderFooter(input({ pinned: [] }), buildSnapshot(a)).text, /pin removed: \/p\/src\/a\.ts/);
});

test("writes appear and clear", () => {
  const more = [{ kind: "atlas", action: "upsert", id: "a3" }, { kind: "chat", action: "record", id: "c7" }];
  assert.deepEqual(delta({}, { pending: more }), ["write: C7 · said to OracleToes"]);
  assert.deepEqual(delta({}, { pending: [] }), ["session-observed writes cleared"]);
  assert.deepEqual(delta({ pending: more }, { pending: [more[0]] }), ["write gone: C7 · said to OracleToes"]);
});

test("mode, scope, vision change", () => {
  assert.deepEqual(delta({}, { mode: "read only" }), ["mode: [READ ONLY MODE]"]);
  assert.match(delta({}, { pathScope: "relaxed" })[0], /^file scope: relaxed/);
  assert.match(delta({}, { vision: false })[0], /^vision: not enabled/);
  assert.match(delta({}, { vision: undefined })[0], /^vision: unknown/);
});

test("skills appear, change, off", () => {
  assert.deepEqual(delta({ skills: [] }, {}), ["skill on: last30days · Research"]);
  assert.deepEqual(delta({}, { skills: [{ name: "last30days", description: "New" }] }), ["skill changed: last30days · New"]);
  assert.deepEqual(delta({}, { skills: [] }), ["skill off: last30days"]);
});

test("the footer never carries tree lines, whatever the input holds", () => {
  const withTree = input({ tree: { root: "/project", depth: 2, lines: ["  src/  4K  D1", "    cli.ts  3K  F1  A1"] }, projectRoot: "/project" });
  assert.doesNotMatch(renderFooter(withTree, buildSnapshot(withTree)).text, /tree|src\/|cli\.ts/);
  assert.deepEqual(diffSnapshots({ ...snap(), version: 2, tree: { root: ".", depth: 2, page: null, entries: [] } }, snap()), [FOOTER_BASELINE_RESET], "a version 2 baseline is no baseline");
});

test("stored snapshots of any shape never throw: baseline reset", () => {
  const next = snap();
  for (const bad of [{ mode: "edit" }, {}, null, "x", 3, [], { ...snap(), version: 0 }, { ...snap(), marks: [{ handle: 1 }] }, { ...snap(), jobs: [{ handle: "J1", label: "x", status: "running", exitCode: null, exitSignal: null, unreadLines: Infinity }] }]) {
    assert.equal(parseSnapshot(bad), undefined);
    assert.deepEqual(diffSnapshots(bad, next), [FOOTER_BASELINE_RESET]);
    assert.match(renderFooter(input(), bad).text, /baseline reset/);
  }
  assert.deepEqual(parseSnapshot(JSON.parse(JSON.stringify(next))), next);
});

test("scratch appears, changes, clears", () => {
  assert.deepEqual(delta({ scratch: undefined }, {}), ["scratch: /p/.scratch"]);
  assert.deepEqual(delta({}, { scratch: { on: false, reason: "read only" } }), ["scratch: off — read only"]);
  assert.deepEqual(delta({}, { scratch: undefined }), ["scratch: cleared"]);
});

test("warning at the threshold, attention present, no channel line", () => {
  const hot = renderFooter(input({ toolWorkSince: 16_000, attention: ["a cue"] }), snap()).text;
  assert.match(hot, /context fill: ~78% · \[COLLAPSE NEEDED\]/);
  // exactly at 75% of the window the warning holds; just under, it does not
  assert.match(renderFooter(input({ lastReportedInput: 24_576, toolWorkSince: 0 }), snap()).text, /~75% · \[COLLAPSE NEEDED\]/);
  assert.doesNotMatch(renderFooter(input({ lastReportedInput: 24_575, toolWorkSince: 0 }), snap()).text, /COLLAPSE NEEDED/);
  assert.match(hot, /attention:\n  - a cue/);
  const nocollapse = renderFooter(input({ toolWorkSince: 16_000, capabilities: ["read"] }), snap()).text;
  assert.match(nocollapse, /\[CONTEXT WARNING\]/);
  assert.doesNotMatch(nocollapse, /after collapse/);
  assert.doesNotMatch(hot, /channel:/);
  assert.doesNotMatch(renderFooter(input(), undefined).text, /channel:/);
  // fill lines are the very ones the block renders
  const block = renderStateBlock(input({ toolWorkSince: 16_000 }));
  for (const line of hot.split("\n").filter((l) => l.startsWith("context fill") || l.startsWith("after collapse"))) assert.ok(block.includes(line));
  // unknown window: no warning can be computed, so no fill line at all
  assert.doesNotMatch(renderFooter(input({ contextWindow: 0 }), snap()).text, /context: |context fill|after collapse/);
});

test("a footer with changes, and determinism", () => {
  const prev = snap();
  const next = input({ marks: [], stale: [], jobs: [{ handle: "J2", label: "build", status: "exited", exitCode: 1, exitSignal: null, unreadLines: 14, quietMs: 0, active: false }] });
  const a = renderFooter(next, prev);
  const b = renderFooter(next, JSON.parse(JSON.stringify(prev)));
  assert.equal(a.text, b.text);
  assert.equal(JSON.stringify(a.snapshot), JSON.stringify(b.snapshot));
  assert.equal(a.text, [
    STATE_FOOTER_OPEN,
    "stale cleared: A5",
    'job: J2 "build" · exited(1) · 14 unread lines',
    "mark withdrawn: C3",
    STATE_FOOTER_CLOSE,
  ].join("\n"));
});

test("renderStateBlock still carries the channel line", () => {
  assert.match(renderStateBlock(input()), /\nchannel: all text response/);
});

test("split and strip round trip", () => {
  const { text } = renderFooter(input(), snap());
  const joined = `file contents\nsecond line\n${text}`;
  const s = splitFooter(joined);
  assert.equal(s.body, "file contents\nsecond line");
  assert.equal(s.footer, text);
  assert.equal(`${s.body}\n${s.footer}`, joined);
  assert.equal(stripFooter(joined), "file contents\nsecond line");
  assert.deepEqual(splitFooter(text), { body: "", footer: text });
  assert.equal(stripFooter("plain output\n"), "plain output\n");
  assert.deepEqual(splitFooter("plain"), { body: "plain", footer: undefined });
  // only a footer at the very end counts
  const mid = `${text}\nmore`;
  assert.equal(stripFooter(mid), mid);
  assert.equal(stripFooter(`says ${STATE_FOOTER_OPEN} inline ${STATE_FOOTER_CLOSE}`), `says ${STATE_FOOTER_OPEN} inline ${STATE_FOOTER_CLOSE}`);
});

const item = (handle, kind) => ({ handle, kind });

test("the footer has no positional `new items:` list: a new result or item adds no such line", () => {
  const lines = delta({ working: [item("C1", "person")] }, { working: [item("C1", "person"), item("R7", "toolResult"), item("S8", "toolResult"), item("X9", "reasoning")] });
  assert.ok(!lines.some((line) => line.startsWith("new items")), lines.join("|"));
  assert.deepEqual(lines, []);
});

test("items that went away are listed by handle", () => {
  const lines = delta({ working: [item("X4", "reasoning"), item("R1", "toolResult")] }, { working: [item("R1", "toolResult")] });
  assert.deepEqual(lines, ["gone items: X4"]);
});

test("a removal reads as gone for that handle only: nothing else is renumbered, so nothing else is reported", () => {
  const before = { working: [item("R1", "toolResult"), item("R2", "toolResult"), item("R3", "toolResult")] };
  assert.deepEqual(delta(before, { working: [item("R1", "toolResult"), item("R3", "toolResult")] }), ["gone items: R2"]);
  // the same handle with another kind is a different item, not a rename
  assert.deepEqual(delta({ working: [item("X1", "reasoning")] }, { working: [item("X1", "plainText")] }), ["gone items: X1"]);
});

test("gone items are not capped: every removed handle is named", () => {
  const many = Array.from({ length: 35 }, (_, i) => item(`R${i + 1}`, "toolResult"));
  const [line, ...rest] = delta({ working: many }, { working: [] });
  assert.equal(rest.length, 0);
  assert.equal(line.split(" · ").length, 35);
});

test("the footer names the round's own output by X handle, with each call's result, once", () => {
  const working = [
    item("X1", "reasoning"),
    { ...item("X2", "toolCall"), tool: "bash", result: "S1" },
    { ...item("X3", "toolCall"), tool: "read", result: "R1" },
    item("X4", "plainText"),
    item("S1", "toolResult"), item("R1", "readResult"),
  ];
  const { text, snapshot } = renderFooter(input({ working }), undefined);
  assert.match(text, /^your output: X1 reasoning · X2 call bash → S1 · X3 call read → R1 · X4 text$/m);
  assert.ok(!text.includes("new items"));
  assert.equal(snapshot.named, 4, "what was named is recorded in the snapshot");
  // the next footer, against that snapshot, names only what came after
  const next = renderFooter(input({ working: [...working, item("X5", "plainText")] }), snapshot).text;
  assert.match(next, /^your output: X5 text$/m);
  assert.ok(!/X4/.test(next), "X4 was named once, in the footer before");
  // nothing new: no line
  assert.ok(!renderFooter(input({ working }), snapshot).text.includes("your output"));
});

test("unchanged items add no line", () => {
  const working = [item("R1", "result"), item("X2", "reasoning")];
  assert.deepEqual(delta({ working }, { working }), []);
  assert.deepEqual(delta({}, {}), []);
});

test("a version 3 snapshot resets the baseline; items must be well formed", () => {
  const old = { ...snap(), version: 3 };
  delete old.items;
  assert.deepEqual(diffSnapshots(old, snap()), [FOOTER_BASELINE_RESET]);
  assert.equal(parseSnapshot({ ...snap(), items: [{ handle: "R1" }] }), undefined);
  assert.equal(parseSnapshot({ ...snap(), items: undefined }), undefined);
});
