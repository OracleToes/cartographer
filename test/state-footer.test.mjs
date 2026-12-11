import "./agent-reminder.mjs";
import assert from "node:assert/strict";
import test from "node:test";

import {
  FOOTER_BASELINE_RESET,
  STATE_FOOTER_CLOSE,
  STATE_FOOTER_OPEN,
  buildSnapshot,
  parseSnapshot,
  parseTree,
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
  tree: { root: "/project", depth: 2, lines: ["  src/  4K  D1", "    cli.ts  3K  F1  A1"] },
  projectRoot: "/project",
  ...overrides,
});

const snap = (o) => buildSnapshot(input(o));
const delta = (prevO, nextO) => diffSnapshots(snap(prevO), snap(nextO));

test("snapshot is plain JSON and round-trips", () => {
  const s = snap();
  assert.deepEqual(JSON.parse(JSON.stringify(s)), s);
  assert.equal(JSON.stringify(s), JSON.stringify(snap()));
  assert.equal(s.tree.root, ".");
});

test("no baseline gives one reset line, not a dump", () => {
  const lines = diffSnapshots(undefined, snap());
  assert.equal(lines.length, 1);
  assert.match(lines[0], /baseline reset/);
});

test("no change: footer holds fill lines only", () => {
  const { text } = renderFooter(input(), snap());
  assert.equal(text.split("\n").length, 4);
  assert.match(text, /^<carto-state-delta>\ncontext fill: ~37%\nafter collapse: ~12% · what the context would hold if you collapsed now\n<\/carto-state-delta>$/);
  assert.deepEqual(delta({}, {}), []);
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

const tree = (lines, root = "/project", depth = 2) => ({ tree: { root, depth, lines } });

test("tree: anchor, depth and path diff", () => {
  assert.deepEqual(delta({}, tree(["  src/  4K  D1", "    cli.ts  3K  F1  A1"], "/project/src", 3)), ["tree: src (depth 3)"]);
  assert.deepEqual(delta({}, tree(["  src/  4K  D1", "    main.ts  3K  F1"])), ["tree + src/main.ts  F1", "tree - src/cli.ts"]);
  const many = Array.from({ length: 30 }, (_, i) => `  f${i}  1K  F${i}`);
  assert.equal(delta({}, tree(many)).at(-3), "tree + … 10 more");
});

test("tree: size-only and mark-only changes are silent", () => {
  assert.deepEqual(delta({}, tree(["  src/  9K  D1", "    cli.ts  8K  F1"])), []);
  assert.deepEqual(delta({}, tree(["  src/  4K  D1", "    cli.ts  3K  F1  A1 A2"])), []);
});

test("tree: a file moved between directories, same names in different dirs", () => {
  const a = tree(["  a/  1K  D1", "    x.ts  1K  F1", "  b/  0B  D2"]);
  const b = tree(["  a/  0B  D1", "  b/  1K  D2", "    x.ts  1K  F1"]);
  assert.deepEqual(delta(a, b), ["tree + b/x.ts  F1", "tree - a/x.ts"]);
  const idx = tree(["  a/  1K  D1", "    index.ts  1K  F1", "  b/  1K  D2", "    index.ts  1K  F2"]);
  const idx2 = tree(["  a/  1K  D1", "    index.ts  1K  F1", "  b/  0B  D2"]);
  assert.deepEqual(delta(idx, idx2), ["tree - b/index.ts"]);
  // an added file is named with its parent
  assert.deepEqual(delta(idx2, idx), ["tree + b/index.ts  F2"]);
  // note lines are not entries
  assert.deepEqual(delta(idx, { ...idx, tree: { ...idx.tree, lines: [...idx.tree.lines, "  (page 1-4 of 9 scanned entries)"] } }), []);
});

test("tree: names with parentheses or double spaces, parsed from the right", () => {
  const lines = ["  (draft)/  1K  D1", "    n.txt  1K  F1", "  (copy).txt  1K  F2", "  two  spaces/  1K  D2", "    a  b.txt  1K  F3  A1", "  (entries omitted or unreadable)"];
  assert.deepEqual(parseTree(lines).entries.map((e) => e.path), ["(draft)/", "(draft)/n.txt", "(copy).txt", "two  spaces/", "two  spaces/a  b.txt"]);
  assert.deepEqual(delta(tree(lines), tree([...lines, "    c  d.txt  1K  F4"])), ["tree + two  spaces/c  d.txt  F4"]);
  assert.deepEqual(parseTree(["  x/  >=5B  (context)  D1", "    y  3M  F1  A1 A2"]).entries, [{ path: "x/", handle: "D1" }, { path: "x/y", handle: "F1" }]);
});

test("tree: a page change is one line, an anchor change is one line", () => {
  const p1 = ["  a  1K  F1", "  b  1K  F2", "  (page 1-2 of 9 scanned entries; 0 before, 7 after; next: tree offset 2)"];
  const p2 = ["  c  1K  F3", "  d  1K  F4", "  (page 3-4 of 9 scanned entries; 2 before, 5 after; next: tree offset 4)"];
  assert.deepEqual(delta(tree(p1), tree(p2)), ["tree page: 3-4"]);
  assert.deepEqual(delta(tree(p2), tree(["  c  1K  F3"])), ["tree page: whole tree"]);
  // the total alone changing is not a page change
  assert.deepEqual(delta(tree(p1), tree(p1.map((l) => l.replace("of 9", "of 10")))), []);
  assert.deepEqual(delta(tree(p1), tree(p2, "/project/src")), ["tree: src (depth 2)", "tree page: 3-4"]);
  assert.deepEqual(delta(tree(["  a  1K  F1"]), tree(["  z  1K  F1"], "/project/src")), ["tree: src (depth 2)"]);
});

test("the parser agrees with the real renderer", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { emptyBrain } = await import("../dist/domain/records.js");
  const { projectTreeBlock } = await import("../dist/runtime/project-tree.js");
  const root = mkdtempSync(join(tmpdir(), "footer-tree-"));
  try {
    for (const f of ["a/index.ts", "b/index.ts", "(draft)/n.txt", "(copy).txt", "two  spaces/a  b.txt"]) {
      mkdirSync(join(root, f, ".."), { recursive: true });
      writeFileSync(join(root, f), "x");
    }
    const whole = parseTree(projectTreeBlock(root, root, 3, emptyBrain(), {}).lines);
    assert.deepEqual(whole.entries.map((e) => e.path).sort(), ["(copy).txt", "(draft)/", "(draft)/n.txt", "a/", "a/index.ts", "b/", "b/index.ts", "two  spaces/", "two  spaces/a  b.txt"]);
    assert.equal(whole.page, null);
    const paged = parseTree(projectTreeBlock(root, root, 3, emptyBrain(), { limit: 3, offset: 2 }).lines);
    assert.match(paged.page, /^\d+-\d+$/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stored snapshots of any shape never throw: baseline reset", () => {
  const next = snap();
  for (const bad of [{ mode: "edit" }, {}, null, "x", 3, [], { ...snap(), version: 0 }, { ...snap(), tree: { root: ".", depth: 1, lines: [] } }, { ...snap(), marks: [{ handle: 1 }] }, { ...snap(), tree: { ...snap().tree, depth: NaN } }, { ...snap(), jobs: [{ handle: "J1", label: "x", status: "running", exitCode: null, exitSignal: null, unreadLines: Infinity }] }]) {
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
  // unknown window: the context line stands in
  assert.match(renderFooter(input({ contextWindow: 0 }), snap()).text, /\ncontext: ~12,410 tokens/);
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
    "context fill: ~37%",
    "after collapse: ~12% · what the context would hold if you collapsed now",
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
