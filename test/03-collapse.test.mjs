// Run the independent small suites in this worker to avoid a fifth Node startup.
import "./agent-reminder.mjs";
import { browser, keepWith } from "./tree-help.mjs";
import "./fast-suite.mjs";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { applyWrite } from "../dist/domain/brain.js";
import { emptyBrain } from "../dist/domain/records.js";
import { openBrain } from "../dist/runtime/brain-store.js";
import { createTools } from "../dist/runtime/tools.js";
import { compile } from "@earendil-works/pi-schema";
import { assertPinnableFile } from "../dist/runtime/workspace.js";
import { collapse, discoverGenerations, reconcileGenerations, recoverCollapse, generationPaths, rewriteHeadSnapshot } from "../dist/runtime/collapse.js";
import { orderProjection, partHash, writeSnapshot } from "../dist/runtime/projection-files.js";
import { openNodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { forecastCollapse, readGenerationEphemera } from "../dist/runtime/collapse.js";
import { promptItemsOf } from "../dist/ui/prompt-handles.js";
import { NEXT_LEDGER_ID, projectContext } from "../dist/domain/projection.js";
import { handleOf } from "../dist/domain/handles.js";
import { archivedRecordOf } from "../dist/domain/archive.js";
import { ContextView, parseProjection } from "../dist/ui/context-view.js";
import { frozenTranscript } from "../dist/ui/transcript.js";

const at = (n) => 1_700_000_000_000 + n * 1_000;

function tempRoot() {
  return mkdtempSync(join(tmpdir(), "carto-collapse-"));
}

/** A fake live generation: a store file plus its frozen snapshot. */
function fakeGeneration(root, generation, mtimeSeconds) {
  const paths = generationPaths(root, generation);
  const database = new DatabaseSync(paths.store);
  database.exec("CREATE TABLE live_entries (id INTEGER, head INTEGER, record TEXT)");
  database.close();
  const brain = emptyBrain();
  writeSnapshot(root, generation, projectContext(brain), at(1));
  const when = new Date(mtimeSeconds * 1000);
  for (const path of [paths.store, paths.markdown, paths.sidecar]) utimesSync(path, when, when);
  return paths;
}

// Each case uses a separate temporary project and database.
test.describe("collapse and recovery", { concurrency: 3 }, () => {
// The stable-first head (§5.1): unchanged units first, in the previous head's
// order; changed and new units after them. A collapse in miniature: render the
// Brain, order it against the units the last sidecar recorded, write it.
const PERSON = "OracleToes";
const BIG = "stable file line\n".repeat(400);
const headNote = (text, t) => ({ id: "a1", title: "map", text, links: [], attachments: [], createdAt: 1, updatedAt: t });
const nextStep = (text, t) => ({ id: NEXT_LEDGER_ID, kind: "note", text, status: "open", answer: null, createdAt: 3, updatedAt: t });
const said = (id, t) => ({ id, author: t % 2 === 0 ? "agent" : "user", text: `words of ${id}`, createdAt: at(t), updatedAt: at(t) });
function headBrain() {
  let brain = emptyBrain();
  brain = applyWrite(brain, { kind: "atlas.upsert", node: headNote(`${"x".repeat(400)} v0`, 1) }, 1);
  brain = applyWrite(brain, { kind: "ledger.upsert", entry: { id: "l1", kind: "goal", text: "the goal", status: "open", answer: null, createdAt: 2, updatedAt: 2 } }, 2);
  brain = applyWrite(brain, { kind: "ledger.upsert", entry: nextStep("next v0", 3) }, 3);
  brain = applyWrite(brain, { kind: "chat.record", record: said("c1", 1) }, 4);
  brain = applyWrite(brain, { kind: "chat.record", record: said("c2", 2) }, 5);
  return applyWrite(brain, { kind: "file.pin", path: "keep.txt", pinned: "user" }, 6);
}
function freezeHead(root, generation, brain, previous, files = new Map([["keep.txt", BIG]])) {
  const paths = writeSnapshot(root, generation, orderProjection(projectContext(brain, files, PERSON), previous), at(1));
  const sidecar = JSON.parse(readFileSync(paths.sidecar, "utf8"));
  return { text: readFileSync(paths.markdown, "utf8"), units: sidecar.units, chat: sidecar.chat, ids: sidecar.parts.map((part) => part.id) };
}
const sharedLength = (a, b) => { let i = 0; while (i < a.length && i < b.length && a[i] === b[i]) i += 1; return i; };

test("stable-first head: a first collapse has the default order", () => {
  const root = tempRoot();
  try {
    const brain = headBrain();
    const head = freezeHead(root, "g0", brain, []);
    assert.deepEqual(head.ids, ["atlas", "ledger", "chat", "files"]);
    assert.equal(head.text, projectContext(brain, new Map([["keep.txt", BIG]]), PERSON).text);
    assert.doesNotMatch(head.text, /— continued/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stable-first head: a changed Atlas goes after an unchanged pinned file (rewriteHeadSnapshot reads the sidecar)", () => {
  const root = tempRoot();
  try {
    writeFileSync(join(root, "keep.txt"), BIG);
    let brain = headBrain();
    writeSnapshot(root, "g0", projectContext(brain, new Map([["keep.txt", BIG]]), PERSON), at(1));
    // Edited near its end: most of the Atlas's characters still match the old head.
    brain = applyWrite(brain, { kind: "atlas.upsert", node: headNote(`${"x".repeat(400)} v1`, 7) }, 7);
    rewriteHeadSnapshot(root, "g0", brain, PERSON, at(7));
    const paths = generationPaths(root, "g0");
    const text = readFileSync(paths.markdown, "utf8");
    const ids = JSON.parse(readFileSync(paths.sidecar, "utf8")).parts.map((part) => part.id);
    assert.deepEqual(ids, ["ledger", "chat", "files", "atlas"]);
    assert.ok(text.indexOf(BIG) < text.indexOf("Atlas — what you understand about the project"), "the unchanged file goes ahead of the changed Atlas");
    assert.match(text, /v1/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stable-first head: one new Chat record leaves the older records in the stable region, byte for byte", () => {
  const root = tempRoot();
  try {
    let brain = headBrain();
    brain = applyWrite(brain, { kind: "atlas.upsert", node: headNote(`${"x".repeat(400)} v1`, 7) }, 7);
    const first = freezeHead(root, "g1", brain, freezeHead(root, "g0", headBrain(), []).units);
    brain = applyWrite(brain, { kind: "chat.record", record: said("c3", 3) }, 8);
    brain = applyWrite(brain, { kind: "atlas.upsert", node: headNote(`${"x".repeat(400)} v2`, 9) }, 9);
    const second = freezeHead(root, "g2", brain, first.units);
    const atlasAt = first.text.indexOf("Atlas — what you understand about the project");
    assert.ok(atlasAt > first.text.indexOf(BIG));
    assert.equal(second.text.slice(0, atlasAt), first.text.slice(0, atlasAt), "everything ahead of the changed Atlas is the same bytes");
    assert.ok(second.text.indexOf("words of c2") < second.text.indexOf(BIG), "the older Chat records stay ahead of the file");
    assert.ok(second.text.indexOf("Atlas — what") < second.text.indexOf("\nChat — continued\nC3 "), "the new record goes after the changed Atlas, under its own title");
    assert.deepEqual(second.ids, ["ledger", "chat", "files", "atlas", "chat"]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stable-first head: the person's Chat pin is not in the head's bytes, so pin C2 then apply-now delete C5 first differs at C5", async () => {
  const root = tempRoot();
  try {
    writeFileSync(join(root, "keep.txt"), BIG);
    const { handleOf } = await import("../dist/domain/handles.js");
    let brain = headBrain();
    for (const n of [3, 4, 5, 6]) brain = applyWrite(brain, { kind: "chat.record", record: said(`c${n}`, n) }, 6 + n);
    const files = new Map([["keep.txt", BIG]]);
    const g0 = freezeHead(root, "g0", brain, []);
    const c2 = handleOf(brain.handles, "chat", "c2");
    const c5 = handleOf(brain.handles, "chat", "c5");

    // A Chat unit's bytes do not depend on its pin.
    const pinned = applyWrite(brain, { kind: "chat.pin", id: "c2", pinned: true }, 20);
    assert.equal(projectContext(pinned, files, PERSON).text, projectContext(brain, files, PERSON).text, "pinning C2 leaves the projection byte-identical");
    rewriteHeadSnapshot(root, "g0", pinned, PERSON, at(20));
    assert.equal(readFileSync(generationPaths(root, "g0").markdown, "utf8"), g0.text, "a pin alone does not move the frozen head");

    // Apply-now delete of C5, as the live session does it: the head is rebuilt in place.
    let after = applyWrite(pinned, { kind: "mark.clear", target: "chat", id: "c5" }, 21);
    after = applyWrite(after, { kind: "delete", target: "chat", id: "c5" }, 21);
    rewriteHeadSnapshot(root, "g0", after, PERSON, at(21));
    const rebuilt = readFileSync(generationPaths(root, "g0").markdown, "utf8");
    const c5At = g0.text.indexOf(`\n${c5} [`) + 1;
    assert.ok(c5At > g0.text.indexOf(`\n${c2} [`), "C5 follows C2 in the head");
    const shared = sharedLength(g0.text, rebuilt);
    assert.ok(shared >= c5At && shared < c5At + c5.length, `the first differing byte is at C5 (at ${shared}, C5 starts at ${c5At})`);
    assert.doesNotMatch(rebuilt, /words of c5/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stable-first head: a changed next record does not move the rest of the Ledger", () => {
  const root = tempRoot();
  try {
    const g0 = freezeHead(root, "g0", headBrain(), []);
    const brain = applyWrite(headBrain(), { kind: "ledger.upsert", entry: nextStep("next v1", 7) }, 7);
    const head = freezeHead(root, "g1", brain, g0.units);
    assert.deepEqual(head.ids, ["atlas", "ledger", "chat", "files", "ledger"]);
    // The old head's parts, and its Ledger without the next record: the whole
    // stable region, the full L1 line included, is the old bytes.
    const [atlas, ledger, chat, files] = g0.text.split("\n\n");
    const [title, goal, oldNext] = ledger.split("\n");
    assert.match(goal, /^L1 \[goal · open\] the goal — \S+$/);
    assert.match(oldNext, /^L2 \[next \(set by collapse\)\] next v0 /);
    const newNext = projectContext(brain, new Map([["keep.txt", BIG]]), PERSON).text.split("\n").find((line) => line.startsWith("L2 "));
    assert.match(newNext, /^L2 \[next \(set by collapse\)\] next v1 — /);
    assert.equal(head.text, [atlas, `${title}\n${goal}`, chat, files, `Ledger — continued\n${newNext}`].join("\n\n"));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stable-first head: across three collapses the shared beginning grows and holds the file", () => {
  const root = tempRoot();
  try {
    let brain = headBrain();
    let head = freezeHead(root, "g0", brain, []);
    const shared = [];
    for (const round of [1, 2, 3]) {
      brain = applyWrite(brain, { kind: "atlas.upsert", node: headNote(`${"x".repeat(400)} v${round}`, 10 + round) }, 10 + round);
      brain = applyWrite(brain, { kind: "ledger.upsert", entry: nextStep(`next v${round}`, 10 + round) }, 10 + round);
      brain = applyWrite(brain, { kind: "chat.record", record: said(`c${round + 2}`, round + 2) }, 10 + round);
      const next = freezeHead(root, `g${round}`, brain, head.units);
      shared.push(sharedLength(head.text, next.text));
      if (round > 1) assert.ok(shared.at(-1) > next.text.indexOf(BIG) + BIG.length, `collapse ${round}: the file is in the shared beginning`);
      head = next;
    }
    assert.ok(shared[1] >= shared[0] && shared[2] >= shared[1], `the shared beginning never shrinks: ${shared.join(", ")}`);
    // The head reads back: every Chat record once, in the head's order, each paired with its own record.
    const keys = parseProjection(head.text).filter((entry) => entry.kind === "chat").map((entry) => entry.key);
    assert.deepEqual(keys, ["C1", "C2", "C3", "C4", "C5"]);
    const rows = frozenTranscript(head.text, brain, head.chat, new Map(), PERSON).filter((row) => row.handle?.startsWith("C"));
    assert.deepEqual(rows.map((row) => [row.handle, row.recordId, row.text]), [1, 2, 3, 4, 5].map((n) => [`C${n}`, `c${n}`, `words of c${n}`]));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stable-first head: an edited Chat record and every later one go to the changed region, in conversation order", () => {
  const root = tempRoot();
  try {
    let brain = headBrain();
    brain = applyWrite(brain, { kind: "chat.record", record: said("c3", 3) }, 7);
    brain = applyWrite(brain, { kind: "chat.record", record: said("c4", 4) }, 8);
    const g0 = freezeHead(root, "g0", brain, []);
    brain = applyWrite(brain, { kind: "chat.update", id: "c2", text: "words of c2, edited", updatedAt: at(9) }, 9);
    const head = freezeHead(root, "g1", brain, g0.units);
    assert.deepEqual(head.ids, ["atlas", "ledger", "chat", "files", "chat"]);
    // The stable region is the old head up to the end of C1, then the file.
    const c1End = g0.text.indexOf("\nC2 ");
    assert.equal(head.text.slice(0, c1End), g0.text.slice(0, c1End), "everything up to the end of C1 is the old bytes");
    const fileStart = g0.text.indexOf("\n\nPinned files — ");
    assert.equal(head.text.slice(c1End, c1End + g0.text.length - fileStart), g0.text.slice(fileStart), "the unchanged file follows C1");
    assert.match(head.text, /\n\nChat — continued\nC2 \[you\] [^\n]*\n⟂ 1 line\nwords of c2, edited\nC3 [^\n]*\n⟂ 1 line\nwords of c3\nC4 [^\n]*\n⟂ 1 line\nwords of c4$/);
    assert.deepEqual(head.chat, ["c1", "c2", "c3", "c4"]);
    const rows = frozenTranscript(head.text, brain, head.chat, new Map(), PERSON).filter((row) => row.handle?.startsWith("C"));
    assert.deepEqual(rows.map((row) => [row.handle, row.recordId, row.text]),
      [["C1", "c1", "words of c1"], ["C2", "c2", "words of c2, edited"], ["C3", "c3", "words of c3"], ["C4", "c4", "words of c4"]]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stable-first head: Chat split around other groups still pairs each head record with its transcript id", () => {
  const root = tempRoot();
  try {
    let brain = applyWrite(headBrain(), { kind: "chat.record", record: said("c3", 3) }, 7);
    const g0 = freezeHead(root, "g0", brain, []);
    brain = applyWrite(brain, { kind: "atlas.upsert", node: headNote(`${"x".repeat(400)} v1`, 8) }, 8);
    const g1 = freezeHead(root, "g1", brain, g0.units);
    assert.deepEqual(g1.ids, ["ledger", "chat", "files", "atlas"], "the Atlas left Brain order");
    // C2 edited, and a record said since the freeze that the head leaves out (handed on).
    brain = applyWrite(brain, { kind: "chat.update", id: "c2", text: "words of c2, edited", updatedAt: at(9) }, 9);
    brain = applyWrite(brain, { kind: "chat.record", record: said("c4", 4) }, 10);
    const held = new Set(["c1", "c2", "c3"]);
    const paths = writeSnapshot(root, "g2", orderProjection(projectContext(brain, new Map([["keep.txt", BIG]]), PERSON, { chat: held }), g1.units), at(1));
    const text = readFileSync(paths.markdown, "utf8");
    const sidecar = JSON.parse(readFileSync(paths.sidecar, "utf8"));
    assert.deepEqual(sidecar.parts.map((part) => part.id), ["ledger", "chat", "files", "atlas", "chat"]);
    assert.deepEqual(parseProjection(text).filter((entry) => entry.kind === "chat").map((entry) => [entry.key, entry.continued === true]),
      [["C1", false], ["C2", true], ["C3", true]]);
    assert.deepEqual(sidecar.chat, ["c1", "c2", "c3"]);
    const rows = frozenTranscript(text, brain, sidecar.chat, new Map(), PERSON).filter((row) => row.handle?.startsWith("C"));
    assert.deepEqual(rows.map((row) => [row.handle, row.recordId, row.text]),
      [["C1", "c1", "words of c1"], ["C2", "c2", "words of c2, edited"], ["C3", "c3", "words of c3"]]);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stable-first head: a deletion that joins two stable runs keeps the bytes up to the first change", () => {
  const root = tempRoot();
  try {
    const note = (id, text, t) => ({ id, title: `map ${id}`, text, links: [], attachments: [], createdAt: 1, updatedAt: t });
    let brain = emptyBrain();
    brain = applyWrite(brain, { kind: "atlas.upsert", node: note("a1", "first v0", 1) }, 1);
    brain = applyWrite(brain, { kind: "atlas.upsert", node: note("a2", "second v0", 1) }, 1);
    brain = applyWrite(brain, { kind: "ledger.upsert", entry: { id: "l1", kind: "goal", text: "the goal", status: "open", answer: null, createdAt: 2, updatedAt: 2 } }, 2);
    brain = applyWrite(brain, { kind: "ledger.upsert", entry: nextStep("next v0", 3) }, 3);
    let head = freezeHead(root, "g0", brain, [], new Map());
    // Change A1, then L2, then A2: the head becomes L1, A1, L2, A2, each group split.
    for (const [round, write] of [
      { kind: "atlas.upsert", node: note("a1", "first v1", 4) },
      { kind: "ledger.upsert", entry: nextStep("next v1", 5) },
      { kind: "atlas.upsert", node: note("a2", "second v1", 6) },
    ].entries()) {
      brain = applyWrite(brain, write, 4 + round);
      head = freezeHead(root, `g${round + 1}`, brain, head.units, new Map());
    }
    assert.deepEqual(head.ids, ["ledger", "atlas", "ledger", "atlas"]);
    const [l1, , l2, a2] = head.text.split("\n\n");
    // A1 leaves: the stable L1 and L2 are one Ledger part again, and A2 is the first Atlas part.
    brain = applyWrite(brain, { kind: "delete", target: "atlas", id: "a1" }, 8);
    const joined = freezeHead(root, "g4", brain, head.units, new Map());
    assert.deepEqual(joined.ids, ["ledger", "atlas"], "not the default order (Atlas first)");
    assert.equal(joined.text.slice(0, l1.length), l1, "the bytes up to the end of L1 are the old ones");
    const body = (part) => part.split("\n").slice(1).join("\n");
    assert.equal(joined.text, `${l1}\n${body(l2)}\n\nAtlas — what you understand about the project\n${body(a2)}`);
    assert.doesNotMatch(joined.text, /— continued/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stable-first head: a sidecar written before units existed gives the default order", () => {
  const root = tempRoot();
  try {
    writeFileSync(join(root, "keep.txt"), BIG);
    let brain = headBrain();
    const paths = writeSnapshot(root, "g0", projectContext(brain, new Map([["keep.txt", BIG]]), PERSON), at(1));
    const old = JSON.parse(readFileSync(paths.sidecar, "utf8"));
    delete old.units;
    chmodSync(paths.sidecar, 0o644);
    writeFileSync(paths.sidecar, JSON.stringify(old));
    brain = applyWrite(brain, { kind: "atlas.upsert", node: headNote(`${"x".repeat(400)} v1`, 7) }, 7);
    rewriteHeadSnapshot(root, "g0", brain, PERSON, at(7));
    const text = readFileSync(paths.markdown, "utf8");
    const sidecar = JSON.parse(readFileSync(paths.sidecar, "utf8"));
    assert.deepEqual(sidecar.parts.map((part) => part.id), ["atlas", "ledger", "chat", "files"]);
    assert.equal(text, projectContext(brain, new Map([["keep.txt", BIG]]), PERSON, { chat: new Set(["c1", "c2"]) }).text);
    assert.equal(sidecar.units.length, 6, "the rewritten sidecar records its units");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("stable-first head: pinned items are units; a changed one goes after the unchanged ones under a continued title", () => {
  const root = tempRoot();
  try {
    const pin = (id, text) => ({ kind: "ephemeral.pin", item: { id, kind: "plainText", text, createdAt: 4, pinned: "user" } });
    let brain = applyWrite(headBrain(), pin("x-one", "first kept"), 7);
    brain = applyWrite(brain, pin("x-two", "second kept"), 8);
    const g0 = freezeHead(root, "g0", brain, []);
    assert.deepEqual(g0.ids, ["atlas", "ledger", "chat", "files", "ephemera"]);
    brain = applyWrite(brain, pin("x-one", "first kept, edited"), 9);
    brain = applyWrite(brain, { kind: "atlas.upsert", node: headNote(`${"x".repeat(400)} v1`, 10) }, 10);
    const head = freezeHead(root, "g1", brain, g0.units);
    assert.deepEqual(head.ids, ["ledger", "chat", "files", "ephemera", "atlas", "ephemera"]);
    const handles = new Map(projectContext(brain, new Map(), PERSON).ephemeralItems.map(({ handle, item }) => [item.id, handle]));
    assert.match(head.text, new RegExp(`\\n\\nPinned — what ${PERSON} kept in front of you\\n${handles.get("x-two")} \\[plainText\\] second kept\\n\\nAtlas — `));
    assert.ok(head.text.endsWith(`\n\nPinned — continued\n${handles.get("x-one")} [plainText] first kept, edited`));
    const ledgerAt = g0.text.indexOf("Ledger — ");
    const atlasStart = head.text.indexOf("\n\nAtlas — ");
    const stableOld = g0.text.slice(ledgerAt).replace(`\n${handles.get("x-one")} [plainText] first kept`, "");
    assert.equal(head.text.slice(0, atlasStart), stableOld, "the stable region is the old bytes without the edited item");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/** A head with every group split in two: all its units unchanged, in a crafted previous order. */
function splitHead() {
  let brain = emptyBrain();
  for (const n of [1, 2]) {
    brain = applyWrite(brain, { kind: "atlas.upsert", node: { id: `a${n}`, title: `map ${n}`, text: `note ${n}`, links: [], attachments: [], createdAt: n, updatedAt: n } }, n);
    brain = applyWrite(brain, { kind: "ledger.upsert", entry: { id: `l${n}`, kind: "goal", text: `goal ${n}`, status: "open", answer: null, createdAt: n, updatedAt: n } }, n);
    brain = applyWrite(brain, { kind: "file.pin", path: `f${n}.txt`, pinned: "user" }, n);
    brain = applyWrite(brain, { kind: "ephemeral.pin", item: { id: `x${n}`, kind: "plainText", text: `kept ${n}`, createdAt: n, pinned: "user" } }, n);
  }
  brain = applyWrite(brain, { kind: "chat.record", record: said("c1", 1) }, 3);
  const projection = projectContext(brain, new Map([["f1.txt", "file one\nAtlas — continued"], ["f2.txt", "file two"]]), PERSON);
  const unit = (part, key) => projection.units.find((candidate) => candidate.part === part && candidate.key === key);
  const order = [unit("atlas", "a1"), unit("ledger", "l1"), unit("files", "f1.txt"), unit("ephemera", "x1"), unit("chat", "c1"),
    unit("atlas", "a2"), unit("ledger", "l2"), unit("files", "f2.txt"), unit("ephemera", "x2")];
  const previous = order.map((candidate) => ({ part: candidate.part, key: candidate.key, hash: partHash(candidate) }));
  return { brain, projection: orderProjection(projection, previous) };
}

test("parseProjection reads a continued part of every group", () => {
  const { projection } = splitHead();
  assert.deepEqual(projection.parts.map((part) => part.id), ["atlas", "ledger", "files", "ephemera", "chat", "atlas", "ledger", "files", "ephemera"]);
  for (const title of ["Atlas — continued", "Ledger — continued", "Pinned files — continued", "Pinned — continued"]) {
    assert.ok(projection.text.includes(`\n\n${title}\n`), title);
  }
  const entries = parseProjection(projection.text);
  assert.deepEqual(entries.map((entry) => [entry.kind, entry.continued === true]), [
    ["atlas", false], ["ledger", false], ["files", false], ["ephemera", false], ["chat", false],
    ["atlas", true], ["ledger", true], ["files", true], ["ephemera", true],
  ]);
  assert.deepEqual(entries.filter((entry) => entry.kind !== "ephemera").map((entry) => entry.key), ["A1", "L1", "f1.txt", "C1", "A2", "L2", "f2.txt"]);
  // A file's text that looks like a continued title is still the file's text.
  assert.deepEqual(entries.find((entry) => entry.key === "f1.txt").body, ["file one", "Atlas — continued"]);
  assert.deepEqual(entries.find((entry) => entry.key === "f2.txt").body, ["file two"]);
  assert.deepEqual(entries.filter((entry) => entry.kind === "atlas").map((entry) => entry.body), [["  note 1"], ["  note 2"]]);
});

test("the Context view lists the head rows in the head's own order, continued parts named", () => {
  const { brain, projection } = splitHead();
  const headEphemera = new Map(projection.ephemeralItems.map(({ handle, item }) => [handle, item]));
  const view = new ContextView();
  view.setData({ brain, projectionText: projection.text, headEphemera, systemPrompt: "system", tools: [], transcriptMessages: [], toolWorkItems: [], stateBlockText: "" });
  const rows = view.promptSections()[0].nodes.slice(1);
  assert.deepEqual(rows.map((node) => node.kind), ["atlas", "ledger", "files", "ephemera", "chat", "atlas", "ledger", "files", "ephemera"]);
  assert.deepEqual(rows.map((node) => node.label.endsWith(" — continued")), [false, false, false, false, false, true, true, true, true]);
  assert.equal(rows[5].label, "atlas — continued");
  assert.deepEqual(rows.filter((node) => node.target !== undefined).map((node) => node.target.id),
    ["a1", "l1", "f1.txt", "x1", "c1", "a2", "l2", "f2.txt", "x2"]);
});

test("stable-first head: the real collapse puts unchanged records first", async () => {
  const root = tempRoot();
  try {
    writeFileSync(join(root, "keep.txt"), BIG);
    fakeGeneration(root, "gen-20261116T020000Z-live0sf", 1_700_000_100);
    const store = await openBrain(":memory:");
    try {
      await store.apply({ kind: "atlas.upsert", node: headNote(`${"x".repeat(400)} v0`, 1) }, at(1));
      await store.apply({ kind: "ledger.upsert", entry: { id: "l1", kind: "goal", text: "the goal", status: "open", answer: null, createdAt: 2, updatedAt: 2 } }, at(2));
      await store.apply({ kind: "chat.record", record: said("c1", 1) }, at(3));
      await store.apply({ kind: "chat.record", record: said("c2", 2) }, at(4));
      await store.apply({ kind: "chat.record", record: said("c3", 3) }, at(4));
      await store.apply({ kind: "file.pin", path: "keep.txt", pinned: "user" }, at(5));
      const first = await collapse(root, store, { now: () => at(100), person: PERSON });
      const before = readFileSync(generationPaths(root, first.generation).markdown, "utf8");
      assert.deepEqual(before.split("\n\n").map((part) => part.split("\n")[0].split(" — ")[0]), ["Atlas", "Ledger", "Chat", "Pinned files"]);
      await store.apply({ kind: "atlas.upsert", node: headNote(`${"x".repeat(400)} v1`, at(101)) }, at(101));
      await store.apply({ kind: "chat.update", id: "c2", text: "words of c2, edited", updatedAt: at(102) }, at(102));
      const second = await collapse(root, store, { now: () => at(200), person: PERSON });
      const paths = generationPaths(root, second.generation);
      const after = readFileSync(paths.markdown, "utf8");
      const sidecar = JSON.parse(readFileSync(paths.sidecar, "utf8"));
      assert.deepEqual(sidecar.parts.map((part) => part.id), ["ledger", "chat", "files", "atlas", "chat"]);
      const [, ledger, chat, files] = before.split("\n\n");
      const c1 = chat.slice(0, chat.indexOf("\nC2 "));
      assert.ok(after.startsWith([ledger, c1].join("\n\n") + "\n\n" + files + "\n\nAtlas — "), "the old Ledger, C1 and the file, byte for byte, then the changed Atlas");
      assert.match(after, /\n\nChat — continued\nC2 [^\n]*\n⟂ 1 line\nwords of c2, edited\nC3 [^\n]*\n⟂ 1 line\nwords of c3$/);
      assert.deepEqual(sidecar.chat, ["c1", "c2", "c3"]);
    } finally {
      await store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("discovery orders newest first and pairs store with snapshot", () => {
  const root = tempRoot();
  try {
    fakeGeneration(root, "gen-20261116T010000Z-aaaa01", 1_700_000_000);
    fakeGeneration(root, "gen-20261116T020000Z-bbbb02", 1_700_000_100);
    const generations = discoverGenerations(root);
    assert.equal(generations.length, 2);
    assert.equal(generations[0].generation, "gen-20261116T020000Z-bbbb02");
    assert.equal(generations[0].hasStore && generations[0].hasMarkdown && generations[0].hasSidecar, true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unjournaled store missing its snapshot is preserved for recovery", async () => {
  const root = tempRoot();
  try {
    fakeGeneration(root, "gen-20261116T010000Z-aaaa01", 1_700_000_000);
    const paths = generationPaths(root, "gen-20261116T020000Z-crashed");
    writeFileSync(paths.store, "bytes"); // store, but no snapshot: crashed mid-creation
    utimesSync(paths.store, new Date(1_700_000_200_000), new Date(1_700_000_200_000));

    const brain = await openBrain(join(root, ".brain", "brain.sqlite"));
    await assert.rejects(reconcileGenerations(root, brain), /missing its snapshot/);
    await brain.close();
    assert.equal(readFileSync(paths.store, "utf8"), "bytes");
    assert.equal(existsSync(generationPaths(root, "gen-20261116T010000Z-aaaa01").store), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("multiple unjournaled stores are preserved rather than guessed away", async () => {
  const root = tempRoot();
  try {
    fakeGeneration(root, "gen-20261116T010000Z-aaaa01", 1_700_000_000);
    fakeGeneration(root, "gen-20261116T020000Z-bbbb02", 1_700_000_100);
    fakeGeneration(root, "gen-20261116T030000Z-cccc03", 1_700_000_200);
    const brain = await openBrain(join(root, ".brain", "brain.sqlite"));
    await assert.rejects(reconcileGenerations(root, brain), /Multiple unjournaled/);
    await brain.close();
    for (const generation of ["gen-20261116T010000Z-aaaa01", "gen-20261116T020000Z-bbbb02", "gen-20261116T030000Z-cccc03"]) {
      assert.equal(existsSync(generationPaths(root, generation).store), true);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("collapse creates the new generation, sweeps the old store into the archive, and deletes it whole", async () => {
  const root = tempRoot();
  try {
    const live = fakeGeneration(root, "gen-20261116T020000Z-live001", 1_700_000_100);
    const store = await openBrain(join(root, ".brain", "brain.sqlite"));
    await store.apply({ kind: "chat.record", record: { id: "c1", author: "user", text: "before collapse", createdAt: at(1), updatedAt: at(1) } }, at(1));

    const report = await collapse(root, store);

    assert.equal(report.swept, "gen-20261116T020000Z-live001");
    assert.notEqual(report.swept, report.generation);
    // The old store is gone, not sealed: a real deletion (§3.4).
    assert.equal(existsSync(live.store), false);
    assert.equal(existsSync(live.markdown), false);
    assert.equal(existsSync(live.sidecar), false);
    // The new generation exists with a snapshot and carries the Brain's content.
    const newPaths = generationPaths(root, report.generation);
    assert.equal(existsSync(newPaths.markdown), true);
    assert.equal(existsSync(newPaths.sidecar), true);
    const markdown = readFileSync(newPaths.markdown, "utf8");
    assert.match(markdown, /Chat — what you and .* have said to each other\nC1 \[.*\] — .*\n⟂ 1 line\nbefore collapse/);
    await store.close();
  } finally {
    for (const name of ["gen-20261116T020000Z-live001.sqlite", "gen-20261116T020000Z-live001.projection.md", "gen-20261116T020000Z-live001.projection.json"]) {
      try { chmodSync(join(root, ".brain", "context", name), 0o644); } catch { /* gone */ }
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test("collapse preserves an unreadable live store instead of sweeping it as empty", async () => {
  const root = tempRoot();
  try {
    const live = fakeGeneration(root, "gen-20261116T020000Z-corrupt", 1_700_000_100);
    const bytes = "not a sqlite database: recover me";
    writeFileSync(live.store, bytes);
    const store = await openBrain(join(root, ".brain", "brain.sqlite"));
    try {
      await assert.rejects(collapse(root, store));
      assert.equal(readFileSync(live.store, "utf8"), bytes);
      assert.deepEqual((await store.readArchive()).items, []);
    } finally {
      await store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a record marked for archive leaves the Brain and lands in the archive", async () => {
  const root = tempRoot();
  try {
    fakeGeneration(root, "gen-20261116T020000Z-live004", 1_700_000_100);
    const store = await openBrain(":memory:");
    await store.apply({ kind: "chat.record", record: { id: "c1", author: "user", text: "keep me", createdAt: at(1), updatedAt: at(1) } }, at(1));
    await store.apply({ kind: "mark.set", target: "chat", id: "c1", action: "archive", author: "user" }, at(2));

    const report = await collapse(root, store);

    assert.deepEqual(report.archived, ["c1"]);
    // The head the new generation is built from does not carry the swept record
    // (§2: the context is rebuilt from the Brain alone, nothing hidden by a mark).
    const head = readFileSync(generationPaths(root, report.generation).markdown, "utf8");
    assert.equal(head.includes("keep me"), false);
    const brain = await store.read();
    assert.equal(brain.chat.length, 0, "archiving moves the record out of the Brain (§4.1)");
    const archive = await store.readArchive();
    const item = archive.items.find((candidate) => candidate.layer === "record");
    assert.ok(item !== undefined);
    assert.equal(item.record?.kind, "chat");
    // The sweep was stamped with the generation the collapse was working on.
    assert.equal(typeof item.sweptAtGeneration, "string");
    assert.equal(item.sweptAtCollapse, 1);
    await store.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the agent can mark Atlas, Ledger, and Chat records for archive at collapse", async () => {
  const root = tempRoot();
  let store;
  try {
    fakeGeneration(root, "gen-20261116T020000Z-agentarchive", 1_700_000_100);
    store = await openBrain(":memory:");
    await store.apply({ kind: "atlas.upsert", node: { id: "a1", title: "Done", text: "atlas work", links: [], attachments: [], createdAt: at(1), updatedAt: at(1) } }, at(1));
    await store.apply({ kind: "ledger.upsert", entry: { id: "l1", kind: "note", text: "ledger work", status: "open", answer: null, createdAt: at(1), updatedAt: at(1) } }, at(1));
    await store.apply({ kind: "chat.record", record: { id: "c1", author: "agent", text: "chat work", createdAt: at(1), updatedAt: at(1) } }, at(1));
    const session = { person: "OracleToes", pending: [], tree: { anchor: root, depth: 2 }, collapseRequested: null, generation: "gen-20261116T020000Z-agentarchive", readOnly: false };
    const { collapseTool } = toolsFor(root, store, session);
    await collapseTool.execute(fields({ archive: ["A1", "L1", "C1"] }), { now: () => at(2), callId: "archive-all" }, {});
    const before = await store.read();
    for (const record of [before.atlas[0], before.ledger[0], before.chat[0]]) {
      assert.deepEqual(record.mark, { action: "archive", author: "agent" });
    }
    const report = await collapse(root, store);
    const after = await store.read();
    assert.deepEqual([...after.atlas, ...after.ledger, ...after.chat].map((record) => record.id).filter((id) => ["a1", "l1", "c1"].includes(id)), []);
    const paths = generationPaths(root, report.generation);
    const sidecar = JSON.parse(readFileSync(paths.sidecar, "utf8"));
    const head = frozenTranscript(readFileSync(paths.markdown, "utf8"), after, sidecar.chat, new Map(), "OracleToes");
    assert.equal(head.some((entry) => entry.text === "chat work"), false, "archived Chat is absent from the new prompt and transcript");
    const archived = (await store.readArchive()).items.filter((item) => item.layer === "record");
    assert.deepEqual(archived.map((item) => item.record.kind).sort(), ["atlas", "chat", "ledger"]);
  } finally {
    if (store !== undefined) await store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a record marked for delete is deleted for real at the collapse and leaves nothing behind", async () => {
  const root = tempRoot();
  try {
    fakeGeneration(root, "gen-20261116T020000Z-live007", 1_700_000_100);
    const store = await openBrain(":memory:");
    await store.apply({ kind: "chat.record", record: { id: "c1", author: "agent", text: "gone at collapse", createdAt: at(1), updatedAt: at(1) } }, at(1));
    await store.apply({ kind: "mark.set", target: "chat", id: "c1", action: "delete", author: "user" }, at(2));

    const report = await collapse(root, store);

    assert.deepEqual(report.archived, [], "a delete mark archives nothing");
    assert.equal((await store.read()).chat.length, 0);
    assert.equal((await store.readArchive()).items.length, 0, "a deleted record is not kept in the archive");
    await store.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("items archived between collapses expire at the next collapse, while new sweep items wait", async () => {
  const root = tempRoot();
  try {
    const generation = "gen-20261116T020000Z-live0aa";
    fakeGeneration(root, generation, 1_700_000_100);
    const store = await openBrain(":memory:");
    try {
      const entry = (id) => ({ id, kind: "note", text: id, status: "open", answer: null, createdAt: at(1), updatedAt: at(1) });
      await store.apply({ kind: "ledger.upsert", entry: entry("immediate") }, at(1));
      await store.applyRecordAction({ kind: "ledger", id: "immediate", action: "archive", generation, now: at(2) });
      await store.archiveEphemeral({ id: "ephemeral-now", layer: "ephemeral", ephemeral: { kind: "plainText", text: "archived now" } }, generation, at(2));
      await store.apply({ kind: "ledger.upsert", entry: entry("new-sweep") }, at(1));
      await store.apply({ kind: "mark.set", target: "ledger", id: "new-sweep", action: "archive", author: "user" }, at(2));
      const report = await collapse(root, store);
      assert.deepEqual(new Set(report.dropped), new Set(["record:ledger:immediate", "ephemeral-now"]));
      const remaining = (await store.readArchive()).items;
      assert.deepEqual(remaining.map((item) => item.record?.value.id), ["new-sweep"], "the current collapse's sweep is not dropped immediately");
      const next = await collapse(root, store);
      assert.deepEqual(next.dropped, ["record:ledger:new-sweep"]);
      assert.equal((await store.readArchive()).items.length, 0, "the expired item is actually removed");
    } finally {
      await store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("archived Chat records, the person's and the agent's, never expire unpinned", async () => {
  const root = tempRoot();
  try {
    const generation = "gen-20261116T020000Z-live0ac";
    fakeGeneration(root, generation, 1_700_000_100);
    const store = await openBrain(":memory:");
    try {
      const chat = (id, author) => ({ id, author, text: id, createdAt: at(1), updatedAt: at(1) });
      // One archived between collapses, one swept by a collapse.
      await store.apply({ kind: "chat.record", record: chat("person-said", "user") }, at(1));
      await store.applyRecordAction({ kind: "chat", id: "person-said", action: "archive", generation, now: at(2) });
      await store.apply({ kind: "chat.record", record: chat("agent-said", "agent") }, at(1));
      await store.apply({ kind: "mark.set", target: "chat", id: "agent-said", action: "archive", author: "agent" }, at(2));
      await store.archiveEphemeral({ id: "ephemeral-beside", layer: "ephemeral", ephemeral: { kind: "plainText", text: "still has grace" } }, generation, at(2));
      const first = await collapse(root, store);
      assert.deepEqual(first.dropped, ["ephemeral-beside"], "only the ephemeral item is reported dropped");
      for (let n = 0; n < 2; n += 1) {
        assert.deepEqual((await collapse(root, store)).dropped, [], "an archived Chat record is never reported dropped");
      }
      const left = (await store.readArchive()).items;
      assert.deepEqual(left.map((item) => item.id).sort(), ["record:chat:agent-said", "record:chat:person-said"]);
      assert.ok(left.every((item) => item.pinned === undefined && item.mark === undefined), "they stay unpinned and unmarked");
    } finally {
      await store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the person's delete still removes an archived Chat record, marked or now", async () => {
  const root = tempRoot();
  try {
    const generation = "gen-20261116T020000Z-live0ad";
    fakeGeneration(root, generation, 1_700_000_100);
    const store = await openBrain(":memory:");
    try {
      const chat = (id, author) => ({ id, author, text: id, createdAt: at(1), updatedAt: at(1) });
      for (const [id, author] of [["marked", "user"], ["now", "agent"]]) {
        await store.apply({ kind: "chat.record", record: chat(id, author) }, at(1));
        await store.applyRecordAction({ kind: "chat", id, action: "archive", generation, now: at(2) });
      }
      // `d`: a delete mark the next collapse applies.
      await store.applyArchive({ kind: "mark", id: "record:chat:marked", action: "delete", author: "user" });
      const report = await collapse(root, store);
      assert.deepEqual(report.deleted, ["record:chat:marked"]);
      assert.deepEqual(report.dropped, [], "a delete is not reported as expiry");
      // `dd`: the drop the archive view applies now.
      await store.applyArchive({ kind: "drop", id: "record:chat:now" });
      assert.deepEqual((await store.readArchive()).items, [], "both are gone for good");
    } finally {
      await store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a pinned archive item is never dropped; a restore puts it back as its type", async () => {
  const root = tempRoot();
  try {
    fakeGeneration(root, "gen-20261116T020000Z-live006", 1_700_000_100);
    const store = await openBrain(":memory:");
    await store.apply({ kind: "ledger.upsert", entry: { id: "l1", kind: "note", text: "a note", status: "open", answer: null, createdAt: at(1), updatedAt: at(1) } }, at(1));
    await store.apply({ kind: "mark.set", target: "ledger", id: "l1", action: "archive", author: "agent" }, at(2));
    await collapse(root, store);
    const item = (await store.readArchive()).items[0];
    assert.ok(item !== undefined);
    assert.deepEqual(await store.readArchiveCounts(), { total: 1, pinned: 0 });
    await store.applyArchive({ kind: "pin", id: item.id, pinned: "user" });
    assert.deepEqual(await store.readArchiveCounts(), { total: 1, pinned: 1 });

    await collapse(root, store);
    await collapse(root, store);
    assert.equal((await store.readArchive()).items.length, 1, "a pin suspends grace");

    const restored = await store.applyArchive({ kind: "restore", id: item.id });
    assert.equal(restored.item?.record?.kind, "ledger");
    assert.equal((await store.readArchive()).items.length, 0);
    // It is a Brain record again, of its original type (§3.3).
    const brain = await store.read();
    assert.equal(brain.ledger.length, 1);
    assert.equal(brain.ledger[0].text, "a note");
    await store.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an old pinned archive item expires on the first collapse after unpinning", async () => {
  const root = tempRoot();
  try {
    const generation = "gen-20261116T020000Z-live0ab";
    fakeGeneration(root, generation, 1_700_000_100);
    const store = await openBrain(":memory:");
    try {
      await store.archiveEphemeral({ id: "pinned-old", layer: "ephemeral", ephemeral: { kind: "plainText", text: "kept" } }, generation, at(1));
      await store.applyArchive({ kind: "pin", id: "pinned-old", pinned: "user" });
      assert.deepEqual((await collapse(root, store)).dropped, []);
      assert.deepEqual((await collapse(root, store)).dropped, []);
      await store.applyArchive({ kind: "pin", id: "pinned-old", pinned: null });
      assert.deepEqual((await collapse(root, store)).dropped, ["pinned-old"]);
    } finally {
      await store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("restore is a mark: the item waits in the archive, and the next collapse returns it as its type", async () => {
  const root = tempRoot();
  try {
    fakeGeneration(root, "gen-20261116T020000Z-live00b", 1_700_000_100);
    const store = await openBrain(":memory:");
    await store.apply({ kind: "ledger.upsert", entry: { id: "l1", kind: "note", text: "a marked note", status: "open", answer: null, createdAt: at(1), updatedAt: at(1) } }, at(1));
    await store.apply({ kind: "mark.set", target: "ledger", id: "l1", action: "archive", author: "agent" }, at(2));
    await collapse(root, store);
    const item = (await store.readArchive()).items[0];
    assert.ok(item !== undefined);

    // Marked, not moved: §4.1 says the mark is what the collapse applies.
    await store.applyArchive({ kind: "mark", id: item.id, action: "restore", author: "user" });
    const waiting = (await store.readArchive()).items;
    assert.equal(waiting.length, 1, "the item is still in the archive until a collapse runs");
    assert.deepEqual(waiting[0].mark, { action: "restore", author: "user" });
    assert.equal((await store.read()).ledger.length, 0, "and it is not in the Brain yet");

    const report = await collapse(root, store);
    assert.equal(report.restored.length, 1, "the collapse applied the mark");
    assert.equal((await store.readArchive()).items.length, 0, "it leaves the archive");
    const brain = await store.read();
    assert.equal(brain.ledger.length, 1, "and it is a Brain record again");
    assert.equal(brain.ledger[0].text, "a marked note", "of its original type");
    assert.match(readFileSync(generationPaths(root, report.generation).markdown, "utf8"), /a marked note/, "the restored record is in the frozen model head");
    await store.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("the person can withdraw either mark; the agent cannot withdraw the person's", async () => {
  const root = tempRoot();
  try {
    fakeGeneration(root, "gen-20261116T020000Z-live00d", 1_700_000_100);
    let store = await openBrain(join(root, ".brain", "brain.sqlite"));
    await store.apply({ kind: "ledger.upsert", entry: { id: "l1", kind: "note", text: "the person's call", status: "open", answer: null, createdAt: at(1), updatedAt: at(1) } }, at(1));
    await store.apply({ kind: "mark.set", target: "ledger", id: "l1", action: "archive", author: "user" }, at(2));
    // The same rule on the Brain's own marks: only the person withdraws theirs.
    await assert.rejects(
      store.apply({ kind: "mark.clear", target: "ledger", id: "l1", author: "agent" }, at(3)),
      /person/i,
      "the agent cannot withdraw a mark the person placed",
    );
    await store.apply({ kind: "mark.clear", target: "ledger", id: "l1", author: "user" }, at(4));
    assert.equal((await store.read()).ledger[0].mark, undefined, "the person withdrew their own");

    await store.apply({ kind: "mark.set", target: "ledger", id: "l1", action: "archive", author: "agent" }, at(5));
    await store.apply({ kind: "mark.clear", target: "ledger", id: "l1", author: "user" }, at(6));
    assert.equal((await store.read()).ledger[0].mark, undefined, "the person can also withdraw the agent's Brain mark");
    await store.apply({ kind: "mark.set", target: "ledger", id: "l1", action: "archive", author: "agent" }, at(7));
    await collapse(root, store);
    const item = (await store.readArchive()).items[0];
    await store.applyArchive({ kind: "mark", id: item.id, action: "delete", author: "user" });
    const refused = await store.applyArchive({ kind: "mark", id: item.id, action: null, author: "agent" });
    assert.equal(refused.refused, true, "the agent cannot withdraw the person's archive mark either");
    assert.deepEqual((await store.readArchive()).items[0].mark, { action: "delete", author: "user" });
    await store.applyArchive({ kind: "mark", id: item.id, action: null, author: "user" });
    assert.deepEqual((await store.readArchive()).items[0], item, "the person can withdraw their own archive mark without changing the item");

    await store.applyArchive({ kind: "mark", id: item.id, action: "restore", author: "agent" });
    const withdrawn = await store.applyArchive({ kind: "mark", id: item.id, action: null, author: "user" });
    assert.equal(withdrawn.refused, false, "the person can also withdraw the agent's mark");
    assert.deepEqual((await store.readArchive()).items[0], item, "the item remains in the archive unchanged");
    await store.close();
    store = await openBrain(join(root, ".brain", "brain.sqlite"));
    assert.deepEqual((await store.readArchive()).items[0], item, "the person's withdrawal survives reopening");

    await store.applyArchive({ kind: "mark", id: item.id, action: "delete", author: "agent" });
    const own = await store.applyArchive({ kind: "mark", id: item.id, action: null, author: "agent" });
    assert.equal(own.refused, false, "the agent can withdraw its own mark");
    await store.close();
    store = await openBrain(join(root, ".brain", "brain.sqlite"));
    assert.deepEqual((await store.readArchive()).items[0], item, "the withdrawal survives reopening");
    await store.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

/**
 * A real generation store: what pi writes, so the sweep reads what a session
 * actually leaves behind rather than a fixture shaped like the reader.
 */
async function realGeneration(root, generation, mtimeSeconds, rows, brain = emptyBrain()) {
  const paths = generationPaths(root, generation);
  const database = await openNodeSqliteDatabase(paths.store);
  await database.exec(
    "CREATE TABLE live_entries (id INTEGER PRIMARY KEY, conversation_id INTEGER NOT NULL, head INTEGER, commit_seq INTEGER NOT NULL, record TEXT NOT NULL)",
  );
  for (const [index, record] of rows.entries()) {
    await database.run(
      "INSERT INTO live_entries (id, conversation_id, commit_seq, record) VALUES (?, 1, ?, ?)",
      index + 1,
      index + 1,
      JSON.stringify(record),
    );
  }
  await database.close();
  // The snapshot is the one the session would have frozen: the Brain as it
  // stands, so a pinned item is in the head the way it would really be.
  writeSnapshot(root, generation, projectContext(brain), at(1));
  const when = new Date(mtimeSeconds * 1000);
  for (const path of [paths.store, paths.markdown, paths.sidecar]) utimesSync(path, when, when);
  return paths;
}

test("an interrupted collapse recovers on the correct side of the durable commit", async () => {
  for (const committed of [false, true]) {
    const root = tempRoot();
    let store;
    try {
      const generation = "gen-20261116T020000Z-source01";
      const source = await realGeneration(root, generation, 1_700_000_100, [
        { kind: "pi.user", model: [{ role: "user", content: "preserve this message" }] },
      ]);
      store = await openBrain(join(root, ".brain", "brain.sqlite"));
      const interrupted = { ...store, applyCollapse: async (change) => {
        if (committed) await store.applyCollapse(change);
        throw new Error("simulated crash");
      } };
      await assert.rejects(collapse(root, interrupted), /simulated crash/);
      const journal = await store.readCollapseJournal();
      assert.equal(journal.committed, committed);
      assert.equal(journal.source, generation);
      assert.ok(existsSync(source.store), "the source is intact at the crash point");
      await store.close();
      store = await openBrain(join(root, ".brain", "brain.sqlite"));
      const reconciled = await reconcileGenerations(root, store);
      assert.equal(reconciled.live.generation, committed ? journal.destination : generation);
      assert.equal(await store.readCollapseJournal(), undefined);
      if (committed) {
        assert.equal(existsSync(source.store), false);
        assert.ok(existsSync(generationPaths(root, journal.destination).store));
        assert.ok((await store.readArchive()).items.some((item) => item.ephemeral?.text === "preserve this message"));
      } else {
        assert.ok(existsSync(source.store));
        assert.equal(existsSync(generationPaths(root, journal.destination).store), false);
        assert.ok((await readGenerationEphemera(source.store, generation)).some((item) => item.ephemeral?.text === "preserve this message"));
        assert.equal((await store.readArchive()).items.length, 0);
      }
    } finally {
      if (store) await store.close();
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("collapse refuses a snapshot made stale by concurrent Brain or archive changes", async () => {
  for (const changed of ["brain", "archive"]) {
    const root = tempRoot();
    try {
      const sourceId = `gen-20261116T020000Z-${changed}change`;
      const source = await realGeneration(root, sourceId, 1_700_000_100, [
        { kind: "pi.user", model: [{ role: "user", content: "keep this live" }] },
      ]);
      const store = await openBrain(join(root, ".brain", "brain.sqlite"));
      try {
        const racing = { ...store, applyCollapse: async (change) => {
          if (changed === "brain") {
            await store.apply({ kind: "ledger.upsert", entry: { id: "concurrent", kind: "note", text: "new note", status: "open", answer: null, createdAt: at(1), updatedAt: at(1) } }, at(1));
          } else {
            await store.archiveEphemeral({ id: "concurrent", layer: "ephemeral", ephemeral: { kind: "plainText", text: "new archive item" } }, sourceId, at(1));
          }
          return store.applyCollapse(change);
        } };
        await assert.rejects(collapse(root, racing), /changed during collapse/);
        assert.equal((await store.readCollapseJournal()).committed, false);
        const result = await reconcileGenerations(root, store);
        assert.equal(result.live.generation, sourceId);
        assert.ok(existsSync(source.store));
        if (changed === "brain") assert.equal((await store.read()).ledger[0].text, "new note");
        else assert.ok((await store.readArchive()).items.some((item) => item.id === "concurrent"));
      } finally {
        await store.close();
      }
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  }
});

test("a failed Brain transaction cannot mark an uncommitted sweep as committed", async () => {
  const root = tempRoot();
  try {
    const source = "gen-20261116T020000Z-source05";
    const destination = "gen-20261116T030000Z-dest0005";
    await realGeneration(root, source, 1_700_000_100, []);
    const store = await openBrain(join(root, ".brain", "brain.sqlite"));
    try {
      await store.beginCollapse(source, destination);
      const bad = { kind: "plainText", text: "cannot be serialized" };
      bad.data = bad;
      await assert.rejects(store.applyCollapse({ source, generation: destination, expected: { brain: await store.read(), archive: await store.readArchive() }, writes: [], incoming: [{ id: "bad", layer: "ephemeral", ephemeral: bad }], now: at(1) }));
      assert.equal((await store.readCollapseJournal()).committed, false);
      assert.equal((await store.readArchive()).items.length, 0);
      await recoverCollapse(root, store);
      assert.ok(existsSync(generationPaths(root, source).store));
    } finally {
      await store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("recovery discards an incomplete destination when the sweep has not committed", async () => {
  const root = tempRoot();
  try {
    const sourceId = "gen-20261116T020000Z-source03";
    const destination = "gen-20261116T030000Z-dest0003";
    const source = await realGeneration(root, sourceId, 1_700_000_100, [
      { kind: "pi.user", model: [{ role: "user", content: "still here" }] },
    ]);
    const store = await openBrain(join(root, ".brain", "brain.sqlite"));
    try {
      await store.beginCollapse(sourceId, destination);
      writeFileSync(generationPaths(root, destination).markdown, "partial destination");
      const result = await reconcileGenerations(root, store);
      assert.equal(result.live.generation, sourceId);
      assert.ok(existsSync(source.store));
      assert.equal(existsSync(generationPaths(root, destination).markdown), false);
      assert.equal(await store.readCollapseJournal(), undefined);
    } finally {
      await store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("reconciliation cannot mistake a still-running collapse for a crash", async () => {
  const root = tempRoot();
  try {
    const sourceId = "gen-20261116T020000Z-source04";
    const source = await realGeneration(root, sourceId, 1_700_000_100, [
      { kind: "pi.user", model: [{ role: "user", content: "concurrent recovery" }] },
    ]);
    const store = await openBrain(join(root, ".brain", "brain.sqlite"));
    try {
      let reached;
      let release;
      const arrived = new Promise((resolve) => { reached = resolve; });
      const gate = new Promise((resolve) => { release = resolve; });
      const slowed = { ...store, applyCollapse: async (change) => {
        reached();
        await gate;
        return store.applyCollapse(change);
      } };
      const collapsing = collapse(root, slowed);
      await arrived;
      try {
        await assert.rejects(reconcileGenerations(root, store), /still running/);
        assert.ok(existsSync(source.store));
      } finally {
        release();
      }
      const report = await collapsing;
      assert.notEqual(report.generation, sourceId);
      assert.ok((await store.readArchive()).items.some((item) => item.ephemeral?.text === "concurrent recovery"));
    } finally {
      await store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("recovery does not interfere with a collapse owned by another live process", async () => {
  const root = tempRoot();
  try {
    const sourceId = "gen-20261116T020000Z-source06";
    const destination = "gen-20261116T030000Z-dest0006";
    const source = await realGeneration(root, sourceId, 1_700_000_100, []);
    const path = join(root, ".brain", "brain.sqlite");
    const store = await openBrain(path);
    try {
      await store.beginCollapse(sourceId, destination);
      const db = await openNodeSqliteDatabase(path);
      try { await db.run("UPDATE collapse_journal SET owner_pid = ? WHERE id = 1", process.ppid); }
      finally { await db.close(); }
      await assert.rejects(recoverCollapse(root, store), /Another process/);
      assert.ok(existsSync(source.store));
      assert.notEqual(await store.readCollapseJournal(), undefined);
    } finally {
      await store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("recovery preserves the source if a committed destination is missing", async () => {
  const root = tempRoot();
  try {
    const source = await realGeneration(root, "gen-20261116T020000Z-source02", 1_700_000_100, [
      { kind: "pi.user", model: [{ role: "user", content: "do not delete" }] },
    ]);
    const store = await openBrain(join(root, ".brain", "brain.sqlite"));
    try {
      const interrupted = { ...store, applyCollapse: async (change) => {
        await store.applyCollapse(change);
        throw new Error("simulated crash");
      } };
      await assert.rejects(collapse(root, interrupted), /simulated crash/);
      const journal = await store.readCollapseJournal();
      rmSync(generationPaths(root, journal.destination).store);
      await assert.rejects(recoverCollapse(root, store), /complete generation/);
      assert.ok(existsSync(source.store));
      assert.ok((await store.readArchive()).items.some((item) => item.ephemeral?.text === "do not delete"));
      assert.equal((await store.readCollapseJournal()).committed, true);
    } finally {
      await store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a collapse sweeps the store's ephemera into the archive, item by item, and deletes the store", async () => {
  const root = tempRoot();
  try {
    const live = await realGeneration(root, "gen-20261116T020000Z-live008", 1_700_000_100, [
      { kind: "pi.user", model: [{ role: "user", content: "make the dice soft" }] },
      {
        kind: "pi.assistant",
        model: [
          {
            role: "assistant",
            content: [
              { type: "thinking", thinking: "the corner needs a spring" },
              { type: "toolCall", id: "call-1", name: "read", arguments: { path: "src/die.ts" } },
            ],
          },
        ],
      },
      { kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: "call-1", content: [{ type: "text", text: "export class Die {}" }] }] },
    ]);
    const store = await openBrain(join(root, ".brain", "brain.sqlite"));

    const reported = await readGenerationEphemera(live.store, "gen-20261116T020000Z-live008");
    assert.ok(reported.length >= 2, "the sweep reads the entries the store holds");
    assert.ok(reported.every((item) => item.layer === "ephemeral"));

    await collapse(root, store);

    // The store is gone, so the archive is the only place the text still exists
    // (§3.4), and it holds what was there rather than a summary of it.
    assert.equal(existsSync(live.store), false);
    const items = (await store.readArchive()).items;
    const texts = items.flatMap((item) => (item.ephemeral === undefined ? [] : [item.ephemeral.text]));
    assert.ok(texts.some((text) => text.includes("the corner needs a spring")), "reasoning is kept as reasoning");
    assert.ok(texts.some((text) => text.includes("make the dice soft")), "the person's message is kept");
    const read = items.find((item) => item.ephemeral?.kind === "readResult");
    assert.ok(read !== undefined, "a read's result keeps its own kind, so a restore can make it true again");
    assert.deepEqual(
      read.ephemeral.data,
      { callId: "call-1", tool: "read", path: "src/die.ts" },
      "the entity that produced it rides on it, path included: a restore needs to know what was read",
    );
    await store.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unpinned ephemeral is swept; a pinned one is carried into the head instead", async () => {
  const root = tempRoot();
  try {
    const store = await openBrain(join(root, ".brain", "brain.sqlite"));
    const pinId = "gen-20261116T020000Z-live009:1:t0";
    await store.apply(
      {
        kind: "ephemeral.pin",
        item: { id: pinId, text: "this one is worth keeping", kind: "reasoning", createdAt: at(1), pinned: "user" },
      },
      at(1),
    );
    // The store holds that item, and the frozen prefill was written with the
    // pin in it, which is where a pinned item lives (§5.1).
    await realGeneration(
      root,
      "gen-20261116T020000Z-live009",
      1_700_000_100,
      [
        {
          kind: "pi.assistant",
          model: [
            {
              role: "assistant",
              content: [
                { type: "thinking", thinking: "this one is worth keeping" },
                { type: "thinking", thinking: "this one is not" },
              ],
            },
          ],
        },
      ],
      await store.read(),
    );

    const report = await collapse(root, store, { person: "OracleToes" });
    const paths = generationPaths(root, report.generation);
    const sidecar = JSON.parse(readFileSync(paths.sidecar, "utf8"));
    const head = frozenTranscript(readFileSync(paths.markdown, "utf8"), await store.read(), sidecar.chat, new Map(sidecar.ephemeralItems.map(({ handle, item }) => [handle, item])), "OracleToes");
    assert.deepEqual(head.map((entry) => entry.text), ["this one is worth keeping"], "the transcript follows the new head, not the swept store");
    assert.equal(head[0].sourceId, pinId);
    const archived = (await store.readArchive()).items;
    assert.equal(
      archived.some((item) => item.ephemeral?.text === "this one is worth keeping"),
      false,
      "a pin keeps its item out of the archive",
    );
    assert.equal(
      archived.some((item) => item.ephemeral?.text === "this one is not"),
      true,
      "the pin protects the one item, not the store it was in",
    );
    // It went on into the rebuilt head, after Chat, under a handle of its own.
    const markdown = readFileSync(generationPaths(root, report.generation).markdown, "utf8");
    assert.match(markdown, /Pinned — what OracleToes kept in front of you/);
    assert.match(markdown, /X1 \[reasoning\] this one is worth keeping/);
    assert.equal((await store.read()).ephemera.length, 1, "the pin survives the collapse it carried it through");
    await store.close();
    const reopened = await openBrain(join(root, ".brain", "brain.sqlite"));
    try {
      const reopenedSidecar = JSON.parse(readFileSync(paths.sidecar, "utf8"));
      const reopenedHead = frozenTranscript(readFileSync(paths.markdown, "utf8"), await reopened.read(), reopenedSidecar.chat, new Map(reopenedSidecar.ephemeralItems.map(({ handle, item }) => [handle, item])), "OracleToes");
      assert.deepEqual(reopenedHead, head, "reopening recovers the same head and actionable item identity");
    } finally {
      await reopened.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("deferred ephemeral deletion bypasses archive and removes a pin", async () => {
  const root = tempRoot();
  try {
    const generation = "gen-20261116T020000Z-live014";
    await realGeneration(root, generation, 1_700_000_100, [
      { kind: "pi.user", model: [{ role: "user", content: "delete me" }] },
      { kind: "pi.user", model: [{ role: "user", content: "archive me" }] },
    ]);
    const store = await openBrain(join(root, ".brain", "brain.sqlite"));
    try {
      const items = await readGenerationEphemera(generationPaths(root, generation).store, generation);
      const target = items.find((item) => item.ephemeral?.text === "delete me");
      assert.ok(target);
      await store.apply({ kind: "ephemeral.pin", item: { id: target.id, text: "delete me", kind: "personMessage", pinned: "user", createdAt: at(1) } }, at(1));
      await store.apply({ kind: "ephemeral.delete-mark", id: target.id, marked: true }, at(2));
      await collapse(root, store);
      assert.ok(!(await store.readArchive()).items.some((item) => item.ephemeral?.text === "delete me"));
      assert.ok((await store.readArchive()).items.some((item) => item.ephemeral?.text === "archive me"));
      const brain = await store.read();
      assert.ok(!brain.ephemera.some((item) => item.id === target.id));
      assert.ok(!brain.ephemeralDeletes.includes(target.id));
    } finally {
      await store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("Chat is swept like any Brain record: a recorded message is not archived as a line, and a carried one is not in the head", async () => {
  const root = tempRoot();
  try {
    await realGeneration(root, "gen-20261116T020000Z-live0c1", 1_700_000_100, [
      { kind: "pi.user", model: [{ role: "user", content: "said and recorded" }] },
      { kind: "pi.user", model: [{ role: "user", content: "carried on" }] },
      { kind: "pi.user", model: [{ role: "user", content: "never recorded" }] },
    ]);
    const store = await openBrain(join(root, ".brain", "brain.sqlite"));
    try {
      for (const [id, text, n] of [["c1", "said and recorded", 1], ["c2", "carried on", 2]]) {
        await store.apply({ kind: "chat.record", record: { id, author: "user", text, createdAt: at(n), updatedAt: at(n) } }, at(n));
      }
      const report = await collapse(root, store, { person: "OracleToes", carriedTexts: ["carried on"] });
      const archived = (await store.readArchive()).items.map((item) => item.ephemeral?.text).filter((text) => text !== undefined);
      assert.deepEqual(archived, ["never recorded"], "only the line with no record behind it is swept as a line");
      assert.equal((await store.read()).chat.length, 2, "no Chat leaves the Brain without a mark");
      const head = readFileSync(generationPaths(root, report.generation).markdown, "utf8");
      assert.match(head, /said and recorded/);
      assert.doesNotMatch(head, /carried on/, "the carried message is the new generation's first turn, so it is not also in the head");

      // A rebuild in the middle of the generation keeps to the Chat the head held.
      const later = applyWrite(await store.read(), { kind: "chat.record", record: { id: "c3", author: "user", text: "said since the freeze", createdAt: at(5), updatedAt: at(5) } }, at(5));
      rewriteHeadSnapshot(root, report.generation, later, "OracleToes", at(6));
      const rebuilt = readFileSync(generationPaths(root, report.generation).markdown, "utf8");
      assert.match(rebuilt, /said and recorded/);
      assert.doesNotMatch(rebuilt, /said since the freeze|carried on/, "the body holds what was said since; the head waits for the next collapse");
    } finally {
      await store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a carried Chat identity excludes only that record from the frozen head", async () => {
  const root = tempRoot();
  try {
    await realGeneration(root, "gen-20261116T020000Z-live0c2", 1_700_000_100, []);
    const store = await openBrain(join(root, ".brain", "brain.sqlite"));
    try {
      for (const [id, n] of [["first", 1], ["second", 2]]) {
        await store.apply({ kind: "chat.record", record: { id, author: "user", text: "same", createdAt: at(n), updatedAt: at(n) } }, at(n));
      }
      const report = await collapse(root, store, { person: "OracleToes", carriedChatIds: ["first"] });
      const sidecar = JSON.parse(readFileSync(generationPaths(root, report.generation).sidecar, "utf8"));
      assert.deepEqual(sidecar.chat, ["second"]);
    } finally {
      await store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("restoring an ephemeral returns it to the archive's absence and the live context's keeping, without pinning it", async () => {
  const root = tempRoot();
  try {
    await realGeneration(root, "gen-20261116T020000Z-live00a", 1_700_000_100, [
      { kind: "pi.user", model: [{ role: "user", content: "a line worth recovering" }] },
    ]);
    const store = await openBrain(join(root, ".brain", "brain.sqlite"));
    await collapse(root, store);
    const item = (await store.readArchive()).items.find((candidate) => candidate.ephemeral?.text === "a line worth recovering");
    assert.ok(item !== undefined, "the sweep put it in the archive");

    const restored = await store.applyArchive({ kind: "restore", id: item.id });
    assert.equal(restored.item?.ephemeral?.kind, "personMessage", "it comes back as the kind it was");
    assert.equal((await store.readArchive()).items.length, 1, "the source stays until the live context acknowledges it");
    await store.applyArchive({ kind: "restore-complete", id: item.id });
    assert.equal((await store.readArchive()).items.length, 0, "the acknowledgement removes the source");
    // It went back to the live context, which the store is not: the Brain holds
    // no pin for it, because restoring does not also pin (§3.3).
    assert.equal((await store.read()).ephemera.length, 0, "restoring does not pin it into the head");
    await store.close();
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("applying one archive action leaves other pending marks untouched", async () => {
  const root = tempRoot();
  try {
    await realGeneration(root, "gen-20261116T020000Z-live010", 1_700_000_100, [
      { kind: "pi.user", model: [{ role: "user", content: "first" }] },
      { kind: "pi.user", model: [{ role: "user", content: "second" }] },
    ]);
    const store = await openBrain(join(root, ".brain", "brain.sqlite"));
    try {
      await collapse(root, store);
      const items = (await store.readArchive()).items;
      const first = items.find((item) => item.ephemeral?.text === "first");
      const second = items.find((item) => item.ephemeral?.text === "second");
      assert.ok(first && second);
      await store.applyArchive({ kind: "mark", id: second.id, action: "delete", author: "user" });
      await store.applyArchive({ kind: "drop", id: first.id });
      const remaining = (await store.readArchive()).items;
      assert.equal(remaining.length, 1);
      assert.deepEqual(remaining[0].mark, { action: "delete", author: "user" });
    } finally {
      await store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a collapse keeps an ephemeral restore in the archive until acknowledgement", async () => {
  const root = tempRoot();
  try {
    await realGeneration(root, "gen-20261116T020000Z-live011", 1_700_000_100, [
      { kind: "pi.user", model: [{ role: "user", content: "recover after crash" }] },
    ]);
    const store = await openBrain(join(root, ".brain", "brain.sqlite"));
    try {
      await collapse(root, store);
      const item = (await store.readArchive()).items.find((candidate) => candidate.ephemeral?.text === "recover after crash");
      assert.ok(item);
      await store.applyArchive({ kind: "mark", id: item.id, action: "restore", author: "user" });
      const report = await collapse(root, store);
      assert.equal(report.restored.some((candidate) => candidate.id === item.id), true);
      assert.equal((await store.readArchive()).items.some((candidate) => candidate.id === item.id), true);
      await store.applyArchive({ kind: "restore-complete", id: item.id });
      assert.equal((await store.readArchive()).items.some((candidate) => candidate.id === item.id), false);
    } finally {
      await store.close();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a pinned file is read again at the collapse, so the head holds the file and not a quotation", async () => {
  const root = tempRoot();
  try {
    fakeGeneration(root, "gen-20261116T020000Z-live011", 1_700_000_100);
    writeFileSync(join(root, "notes.md"), "first draft\n");
    const store = await openBrain(join(root, ".brain", "brain.sqlite"));
    await store.apply({ kind: "file.pin", path: "notes.md", pinned: "user" }, at(1));

    // The file moves on after the pin: the collapse must carry the new text,
    // because a pin is a promise the head holds the file (§5.1, §5.5).
    writeFileSync(join(root, "notes.md"), "second draft\n");
    const report = await collapse(root, store, { person: "OracleToes" });

    const markdown = readFileSync(generationPaths(root, report.generation).markdown, "utf8");
    assert.ok(markdown.includes("second draft"), "the head holds the file as it now stands");
    assert.ok(!markdown.includes("first draft"), "and not the text from before the pin");
    assert.match(markdown, /notes\.md · pinned by OracleToes/, "the pin says who placed it");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("pins follow project symlinks outside the project and refresh at collapse, but never read Brain links", async () => {
  const root = tempRoot();
  const outside = tempRoot();
  const alias = `${root}-alias`;
  let store;
  try {
    symlinkSync(root, alias, "dir");
    writeFileSync(join(root, "notes.md"), "linked project markdown\n");
    writeFileSync(join(outside, "private.md"), "outside secret\n");
    symlinkSync(join(root, "notes.md"), join(root, "inside.md"));
    symlinkSync(join(root, "notes.md"), join(root, "retargeted.md"));
    symlinkSync(join(outside, "private.md"), join(root, "outside.md"));
    fakeGeneration(alias, "gen-20261116T020000Z-link01", 1_700_000_100);
    writeFileSync(join(root, ".brain", "secret.md"), "brain secret\n");
    symlinkSync(join(root, ".brain", "secret.md"), join(root, "brain.md"));
    store = await openBrain(join(root, ".brain", "brain.sqlite"));
    const state = { pending: [], tree: { anchor: alias, depth: 1 }, collapseRequested: null, generation: "gen-link", person: "OracleToes", readOnly: false };
    const keep = keepWith(createTools({ root: alias, brain: store, session: state }));
    const shown = (await browser({ root: alias, brain: store, session: state }).execute({ depth: 1 })).output[0].text;
    const handles = { get: (path) => new RegExp(`${path.split("/").pop().replace(".", "\\.")}\\S*\\s+\\S+\\s+(F\\d+)`).exec(shown)[1] };
    const kept = ["notes.md", "inside.md", "retargeted.md"].map((name) => handles.get(join(alias, name)));
    await keep(...kept);
    rmSync(join(root, "retargeted.md"));
    symlinkSync(join(outside, "private.md"), join(root, "retargeted.md"));
    assert.doesNotThrow(() => assertPinnableFile(alias, join(alias, "outside.md")), "the Tree view can pin this link too");
    await keep(...kept, handles.get(join(alias, "outside.md")));
    await assert.rejects(keep(...kept, handles.get(join(alias, "brain.md"))), /\.brain/);
    // A pre-existing forbidden pin is retained as stale, not read.
    await store.apply({ kind: "file.pin", path: join(alias, "brain.md"), pinned: "user" }, at(1));
    const report = await collapse(alias, store);
    const markdown = readFileSync(generationPaths(alias, report.generation).markdown, "utf8");
    assert.equal((markdown.match(/linked project markdown/g) ?? []).length, 2);
    assert.equal((markdown.match(/outside secret/g) ?? []).length, 2);
    assert.doesNotMatch(markdown, /brain secret/);
    assert.equal((markdown.match(/this file could not be read at the collapse/g) ?? []).length, 1);
    const files = (await store.read()).files;
    assert.equal(files.find((file) => file.path === join(alias, "inside.md")).stale, undefined);
    assert.equal(files.find((file) => file.path === join(alias, "outside.md")).stale, undefined);
    assert.equal(files.find((file) => file.path === join(alias, "retargeted.md")).stale, undefined);
    writeFileSync(join(outside, "private.md"), "outside updated\n");
    const next = await collapse(alias, store);
    const updated = readFileSync(generationPaths(alias, next.generation).markdown, "utf8");
    assert.equal((updated.match(/outside updated/g) ?? []).length, 2);
    assert.doesNotMatch(updated, /outside secret|brain secret/);
    rmSync(join(outside, "private.md"));
    const missing = await collapse(alias, store);
    const afterRemoval = readFileSync(generationPaths(alias, missing.generation).markdown, "utf8");
    assert.equal((afterRemoval.match(/this file could not be read at the collapse/g) ?? []).length, 3);
    assert.equal((await store.read()).files.find((file) => file.path === join(alias, "outside.md")).stale, true);
  } finally {
    await store?.close();
    rmSync(alias, { force: true });
    rmSync(root, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
  }
});

test("a pinned file in the head carries its F handle and path, the same F the tree holds", async () => {
  const root = tempRoot();
  try {
    fakeGeneration(root, "gen-20261116T020000Z-live013", 1_700_000_100);
    mkdirSync(join(root, "src"), { recursive: true });
    writeFileSync(join(root, "src", "a.ts"), "export const a = 1;\n");
    writeFileSync(join(root, "src", "b.ts"), "export const b = 2;\n");
    const store = await openBrain(join(root, ".brain", "brain.sqlite"));
    const table = await store.treeHandles(root);
    // a.ts was met by the tree already; b.ts was never browsed, so the collapse assigns it.
    const [seen] = await table.assign([join(root, "src", "a.ts")], "file");
    await store.apply({ kind: "file.pin", path: "src/a.ts", pinned: "user" }, at(1));
    await store.apply({ kind: "file.pin", path: "src/b.ts", pinned: "agent" }, at(2));
    const report = await collapse(root, store, { person: "OracleToes" });
    const markdown = readFileSync(generationPaths(root, report.generation).markdown, "utf8");
    assert.ok(markdown.includes(`${seen} src/a.ts · pinned by OracleToes\n`), "the head shows the tree's own F beside the path");
    const assigned = await table.handleOfPath(join(root, "src", "b.ts"));
    assert.match(assigned ?? "", /^F\d+$/, "a pinned file with no handle was given one");
    assert.ok(markdown.includes(`${assigned} src/b.ts · pinned by you\n`), "and the head shows it");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a stale pinned file shows its bare path with no live handle", async () => {
  const root = tempRoot();
  try {
    fakeGeneration(root, "gen-20261116T020000Z-live014", 1_700_000_100);
    writeFileSync(join(root, "gone.md"), "here for now\n");
    const store = await openBrain(join(root, ".brain", "brain.sqlite"));
    const table = await store.treeHandles(root);
    await table.assign([join(root, "gone.md")], "file");
    await store.apply({ kind: "file.pin", path: "gone.md", pinned: "user" }, at(1));
    rmSync(join(root, "gone.md"));
    const report = await collapse(root, store, { person: "OracleToes" });
    const markdown = readFileSync(generationPaths(root, report.generation).markdown, "utf8");
    assert.match(markdown, /^gone\.md · pinned by OracleToes · \[stale/m, "no handle in front of the stale path");
    assert.doesNotMatch(markdown, /F\d+ gone\.md/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a pinned file that is gone is carried as stale, not dropped in silence", async () => {
  const root = tempRoot();
  try {
    fakeGeneration(root, "gen-20261116T020000Z-live012", 1_700_000_100);
    writeFileSync(join(root, "gone.md"), "here for now\n");
    const store = await openBrain(join(root, ".brain", "brain.sqlite"));
    await store.apply({ kind: "file.pin", path: "gone.md", pinned: "user" }, at(1));
    rmSync(join(root, "gone.md"));

    const report = await collapse(root, store, { person: "OracleToes" });
    const brain = await store.read();
    assert.equal(brain.files[0]?.stale, true, "the pin records that the file is gone");

    const markdown = readFileSync(generationPaths(root, report.generation).markdown, "utf8");
    assert.match(markdown, /gone\.md · pinned by OracleToes · \[stale/, "the head says so where the file would be");
    assert.match(markdown, /could not be read at the collapse/, "and says what is missing rather than nothing");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("a pinned read result is refreshed at the collapse, and says so when the file is gone", async () => {
  const root = tempRoot();
  try {
    writeFileSync(join(root, "src.txt"), "the first thing\n");
    const live = fakeGeneration(root, "gen-20261116T020000Z-live013", 1_700_000_100);
    const store = await openBrain(join(root, ".brain", "brain.sqlite"));
    // A pinned result of a `read`, carrying the path it read (§5.5).
    await store.apply(
      {
        kind: "ephemeral.pin",
        item: {
          id: `${"gen-20261116T020000Z-live013"}:e1:r`,
          text: "the first thing\n",
          kind: "readResult",
          createdAt: at(1),
          pinned: "user",
          entity: { callId: "call-1", tool: "read", path: "src.txt" },
        },
      },
      at(1),
    );

    writeFileSync(join(root, "src.txt"), "the second thing\n");
    const report = await collapse(root, store);
    const markdown = readFileSync(generationPaths(root, report.generation).markdown, "utf8");
    assert.ok(markdown.includes("the second thing"), "the pin kept the file, not the reading");

    // The file disappears: the pin keeps the text it last had and the item is
    // still there, rather than a pin quietly vanishing (§5.5).
    rmSync(join(root, "src.txt"));
    const second = await collapse(root, store);
    const after = readFileSync(generationPaths(root, second.generation).markdown, "utf8");
    assert.ok(after.includes("the second thing"), "the last true reading survives");
    void live;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// A pinned slice stays a slice (§5.5): the collapse reads the same offset and
// limit again, not the whole file.
const numbered = (count, edit = {}) => Array.from({ length: count }, (_, index) => edit[index + 1] ?? `line ${index + 1}`).join("\n") + "\n";
const readEntries = (args) => [
  { id: 1, kind: "a", model: [{ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: args }], stopReason: "toolUse", timestamp: 1 }], partKeys: ["c0"] },
  { id: 2, kind: "r", model: [{ role: "toolResult", toolCallId: "c1", toolName: "read", isError: false, timestamp: 2, content: [{ type: "text", text: "as read" }] }] },
];
const pinnedReadOf = (args) => promptItemsOf(readEntries(args), "gen-20261116T020000Z-slice").find((candidate) => candidate.kind === "result").item;

test("a pinned slice of a read comes back as only that slice, from the file as it now stands", async () => {
  const root = tempRoot();
  let store;
  try {
    writeFileSync(join(root, "big.txt"), numbered(3000));
    fakeGeneration(root, "gen-20261116T020000Z-slice", 1_700_000_100);
    store = await openBrain(join(root, ".brain", "brain.sqlite"));
    const item = pinnedReadOf({ path: "big.txt", offset: 10, limit: 5 });
    assert.deepEqual(item.entity, { callId: "c1", tool: "read", path: "big.txt", offset: 10, limit: 5 }, "the pin keeps the slice the read took");
    await store.apply({ kind: "ephemeral.pin", item: { ...item, pinned: "user" } }, at(1));

    writeFileSync(join(root, "big.txt"), numbered(3000, { 11: "EDITED eleven" }));
    const report = await collapse(root, store);
    const expected = "line 10\nEDITED eleven\nline 12\nline 13\nline 14\n<harness>\n[info] 2987 more lines in file. Use offset=15 to continue.\n</harness>";
    assert.equal((await store.read()).ephemera[0].text, expected, "the slice, read again, with the note a fresh read gives");
    const head = readFileSync(generationPaths(root, report.generation).markdown, "utf8");
    assert.ok(head.includes(expected), "the head holds the slice");
    assert.equal(head.includes("line 9\n"), false, "nothing before the slice");
    assert.equal(head.includes("line 15\n"), false, "nothing after the slice");

    // The file shrinks below the offset: the read's own answer, not a crash.
    writeFileSync(join(root, "big.txt"), numbered(3));
    await collapse(root, store);
    assert.equal((await store.read()).ephemera[0].text, "<harness>\n[error] Offset 10 is beyond end of file (4 lines total)\n</harness>");
  } finally {
    if (store !== undefined) await store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a read whose offset and limit came as strings is pinned as the slice the read took", async () => {
  const root = tempRoot();
  let store;
  try {
    writeFileSync(join(root, "big.txt"), numbered(3000));
    fakeGeneration(root, "gen-20261116T020000Z-slice", 1_700_000_100);
    store = await openBrain(join(root, ".brain", "brain.sqlite"));
    // A small model sends "10"; the harness coerces it before `read` runs, the transcript keeps the string.
    const item = pinnedReadOf({ path: "big.txt", offset: "10", limit: "5" });
    assert.deepEqual(item.entity, { callId: "c1", tool: "read", path: "big.txt", offset: 10, limit: 5 });
    await store.apply({ kind: "ephemeral.pin", item: { ...item, pinned: "user" } }, at(1));
    await collapse(root, store);
    assert.equal((await store.read()).ephemera[0].text, "line 10\nline 11\nline 12\nline 13\nline 14\n<harness>\n[info] 2987 more lines in file. Use offset=15 to continue.\n</harness>");
  } finally {
    if (store !== undefined) await store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("`collapse` `keep` of a sliced R keeps the slice", async () => {
  const root = tempRoot();
  let store;
  try {
    writeFileSync(join(root, "big.txt"), numbered(3000));
    fakeGeneration(root, "gen-20261116T020000Z-slice", 1_700_000_100);
    store = await openBrain(join(root, ".brain", "brain.sqlite"));
    const first = { ...pinnedReadOf({ path: "big.txt", offset: 10, limit: 2 }), id: "gen-20261116T020000Z-slice:2:r", handle: "R1" };
    const second = { ...pinnedReadOf({ path: "big.txt", offset: 50, limit: 2 }), id: "gen-20261116T020000Z-slice:4:r", handle: "R2" };
    const session = { ...collapseFieldsSession(root, "gen-20261116T020000Z-slice"), liveEphemera: new Map([["R1", first], ["R2", second]]) };
    const { collapseTool } = toolsFor(root, store, session);
    const kept = await collapseTool.execute(fields({ keep: ["R1", "R2"] }), { now: () => at(2), callId: "collapse-keep-r" }, {});
    assert.equal(kept.control?.terminate, true);
    const entities = Object.fromEntries((await store.read()).ephemera.map((pin) => [pin.handle, pin.entity]));
    assert.equal(entities.R1?.offset, 10, "keep keeps the offset");
    assert.equal(entities.R2?.limit, 2, "keep keeps the limit");
    await collapse(root, store, { person: "OracleToes" });
    const texts = Object.fromEntries((await store.read()).ephemera.map((pin) => [pin.handle, pin.text]));
    assert.ok(texts.R1.startsWith("line 10\nline 11\n<harness>"), "R1 comes back as its slice");
    assert.ok(texts.R2.startsWith("line 50\nline 51\n<harness>"), "R2 comes back as its slice");
  } finally {
    if (store !== undefined) await store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("an unsliced pinned read, and an old pin without slice fields, are still read whole", async () => {
  const root = tempRoot();
  let store;
  try {
    // Over the read tool's 2,000 lines, so a whole-file pin rendered as a slice would show.
    writeFileSync(join(root, "whole.txt"), numbered(2500));
    writeFileSync(join(root, "old.txt"), numbered(2500));
    fakeGeneration(root, "gen-20261116T020000Z-slice", 1_700_000_100);
    store = await openBrain(join(root, ".brain", "brain.sqlite"));
    const item = pinnedReadOf({ path: "whole.txt" });
    assert.deepEqual(item.entity, { callId: "c1", tool: "read", path: "whole.txt" }, "no slice fields on a whole-file read");
    await store.apply({ kind: "ephemeral.pin", item: { ...item, pinned: "user" } }, at(1));
    // Stored before reads kept their slice: only callId, tool and path.
    await store.apply({ kind: "ephemeral.pin", item: { id: "gen-old:e9:r", text: "line 1\n", kind: "readResult", createdAt: at(1), pinned: "user", entity: { callId: "c9", tool: "read", path: "old.txt" } } }, at(1));

    writeFileSync(join(root, "whole.txt"), numbered(2500, { 7: "changed" }));
    await collapse(root, store);
    const texts = Object.fromEntries((await store.read()).ephemera.map((pin) => [pin.entity.path, pin.text]));
    assert.equal(texts["whole.txt"], numbered(2500, { 7: "changed" }), "the whole file, byte for byte");
    assert.equal(texts["old.txt"], numbered(2500), "the old pin is read whole");
  } finally {
    if (store !== undefined) await store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("the head-limit forecast counts only a pinned slice, not its whole file", () => {
  const root = tempRoot();
  try {
    writeFileSync(join(root, "big.txt"), numbered(3000));
    const pin = (id, entity) => ({ kind: "ephemeral.pin", item: { id, text: "x", kind: "readResult", createdAt: at(1), pinned: "agent", entity } });
    const sliced = applyWrite(emptyBrain(), pin("g:1:r", { callId: "c1", tool: "read", path: "big.txt", offset: 100, limit: 80 }), at(1));
    const whole = applyWrite(emptyBrain(), pin("g:1:r", { callId: "c1", tool: "read", path: "big.txt" }), at(1));
    const slicedForecast = forecastCollapse(root, sliced, "OracleToes", { now: at(2) });
    const wholeForecast = forecastCollapse(root, whole, "OracleToes", { now: at(2) });
    const text = slicedForecast.brain.ephemera[0].text;
    assert.ok(text.startsWith("line 100\n") && text.includes("line 179\n<harness>"), "the forecast reads the slice");
    assert.equal(text.includes("line 180\n"), false);
    assert.ok(slicedForecast.projection.sizes.ephemera * 10 < wholeForecast.projection.sizes.ephemera, "the slice costs a fraction of the whole file");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// The `collapse` tool's own fields: `next`, `keep` and `archive` (§4, §7).
const collapseFieldsSession = (root, generation) => ({ person: "OracleToes", pending: [], tree: { anchor: root, depth: 2 }, collapseRequested: null, generation, readOnly: false });
const toolsFor = (root, store, session) => {
  const tools = createTools({ root, brain: store, session });
  return { collapseTool: tools.find((tool) => tool.name === "collapse"), ledgerTool: tools.find((tool) => tool.name === "ledger") };
};
const fields = (extra) => ({ message: "Collapsing.", next: "Build the parser.", keep: [], archive: [], ...extra });

test("collapse `keep` pins what it lists, drops the agent's other pins, and never the person's", async () => {
  const root = tempRoot();
  let store;
  try {
    fakeGeneration(root, "gen-20261116T020000Z-keep", 1_700_000_100);
    for (const name of ["old.txt", "new.txt", "theirs.txt"]) writeFileSync(join(root, name), `${name} body\n`);
    store = await openBrain(join(root, ".brain", "brain.sqlite"));
    const session = collapseFieldsSession(root, "gen-20261116T020000Z-keep");
    const { collapseTool } = toolsFor(root, store, session);
    await store.apply({ kind: "file.pin", path: join(root, "old.txt"), pinned: "agent" }, at(1));
    await store.apply({ kind: "file.pin", path: "theirs.txt", pinned: "user" }, at(1));

    const result = await collapseTool.execute(fields({ keep: ["new.txt"] }), { now: () => at(2), callId: "collapse-keep" }, {});
    assert.equal(result.control?.terminate, true);
    assert.equal(session.collapseRequested, "the agent collapsed");
    const pins = Object.fromEntries((await store.read()).files.map((file) => [file.path.split("/").at(-1), file.pinned]));
    assert.deepEqual(pins, { "new.txt": "agent", "theirs.txt": "user" }, "keep pins new.txt, drops old.txt, leaves the person's pin");

    const report = await collapse(root, store, { person: "OracleToes" });
    const head = readFileSync(generationPaths(root, report.generation).markdown, "utf8");
    assert.ok(head.includes("new.txt body"), "the kept file is in the rebuilt head");
    assert.ok(head.includes("theirs.txt body"), "the person's pin is in the rebuilt head");
    assert.equal(head.includes("old.txt body"), false, "the dropped pin is gone from the rebuilt head");
  } finally {
    if (store !== undefined) await store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// feature/atlas-index: the Atlas pin. A node of three lines is cut in an index head, so its last line shows whether the head holds it whole.
const atlasPinText = (id) => `${id} first line.\n${id} middle.\n${id} last line.`;
const seedAtlasPinNodes = async (store, ids) => {
  for (const id of ids) await store.apply({ kind: "atlas.upsert", node: { id, title: id, text: atlasPinText(id), links: [], attachments: [], createdAt: at(1), updatedAt: at(1) } }, at(1));
};
const atlasPins = async (store) => Object.fromEntries((await store.read()).atlas.filter((node) => node.pinned !== undefined).map((node) => [node.id, node.pinned]));
const atlasHandle = async (store, id) => handleOf((await store.read()).handles, "atlas", id);

// Breaks: (1) a rules or plan node the agent pinned comes back as one line
// after the collapse; (2) a pin that no collapse removes, so the index head
// grows back to the whole Atlas; (3) a collapse removes the person's pin.
test("an index head holds a pinned Atlas node whole; `keep` keeps the agent's pin, a collapse without it removes it, and the person's pin stays", async () => {
  const root = tempRoot();
  let store;
  try {
    const generation = "gen-20261116T020000Z-atlaspin";
    fakeGeneration(root, generation, 1_700_000_100);
    store = await openBrain(join(root, ".brain", "brain.sqlite"));
    await seedAtlasPinNodes(store, ["rules", "plan", "map", "theirs"]);
    const session = { ...collapseFieldsSession(root, generation), atlasMode: "index" };
    const { collapseTool } = toolsFor(root, store, session);
    await collapseTool.execute(fields({ keep: [await atlasHandle(store, "rules"), await atlasHandle(store, "plan")] }), { now: () => at(1), callId: "keep-both" }, {});
    await store.apply({ kind: "atlas.pin", id: "theirs", pinned: "user", author: "user" }, at(1));
    assert.deepEqual(await atlasPins(store), { rules: "agent", plan: "agent", theirs: "user" });

    await collapseTool.execute(fields({ keep: [await atlasHandle(store, "rules")] }), { now: () => at(2), callId: "collapse-keep-node" }, {});
    assert.deepEqual(await atlasPins(store), { rules: "agent", theirs: "user" }, "keep holds rules, drops plan, leaves the person's pin");
    const report = await collapse(root, store, { person: "OracleToes", atlasMode: "index" });
    const head = readFileSync(generationPaths(root, report.generation).markdown, "utf8");
    assert.ok(head.includes("rules last line."), "the kept node is whole in the index head");
    assert.ok(head.includes("theirs last line."), "the node the person pinned is whole");
    assert.equal(head.includes("plan last line."), false, "the node whose pin was dropped is an index entry again");
    assert.equal(head.includes("map last line."), false, "a node never pinned is an index entry");
    assert.ok(head.includes(`read ${await atlasHandle(store, "map")}`), "and the entry says how to read it");

    // The next collapse does not list it: the agent's pin goes, the person's does not.
    const later = { ...collapseFieldsSession(root, report.generation), atlasMode: "index" };
    await toolsFor(root, store, later).collapseTool.execute(fields(), { now: () => at(3), callId: "collapse-keep-none" }, {});
    assert.deepEqual(await atlasPins(store), { theirs: "user" });
  } finally {
    if (store !== undefined) await store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// Breaks: (1) the `atlas` tool rewrites a node from its fields, so an update
// would drop the pin; (2) the agent unpins or archives a node the person
// pinned as a standing rule; (3) the agent's own pin blocks its own archive
// with "pinned by <person>"; (4) a full head, where a pin changes nothing,
// stores pins that an index head later shows whole; (5) the agent's pin
// becomes an archive pin and the archived node is never dropped.
test("an Atlas pin survives an update, yields to the person's pin, comes off when `keep` leaves it out, is not written under a full head, and only the person's moves to the archive", async () => {
  const root = tempRoot();
  let store;
  try {
    const generation = "gen-20261116T020000Z-atlaspinrules";
    fakeGeneration(root, generation, 1_700_000_100);
    store = await openBrain(":memory:");
    await seedAtlasPinNodes(store, ["rules", "theirs"]);
    const session = { ...collapseFieldsSession(root, generation), atlasMode: "index" };
    const { collapseTool } = toolsFor(root, store, session);
    const call = (callId) => ({ now: () => at(2), callId });
    const rules = await atlasHandle(store, "rules");
    const theirs = await atlasHandle(store, "theirs");
    const indexHead = async () => projectContext(await store.read(), new Map(), PERSON, { atlasMode: "index" }).text;

    await collapseTool.execute(fields({ keep: [rules] }), call("keep"), {});
    // What the `atlas` tool writes on an update: the node from its fields, with no pin among them.
    await store.apply({ kind: "atlas.upsert", node: { id: "rules", title: "rules", text: `${atlasPinText("rules")}\nrules added line.`, links: [], attachments: [], createdAt: at(1), updatedAt: at(2) } }, at(2));
    assert.deepEqual(await atlasPins(store), { rules: "agent" }, "an update keeps the pin");
    assert.ok((await indexHead()).includes("rules added line."));
    // The agent's own pin does not hold the node against the agent.
    await collapseTool.execute(fields({ keep: [rules], archive: [rules] }), call("archive-own"), {});
    assert.equal((await store.read()).atlas.find((node) => node.id === "rules").mark?.action, "archive");
    await store.apply({ kind: "mark.clear", target: "atlas", id: "rules", author: "agent" }, at(2));

    await store.apply({ kind: "atlas.pin", id: "theirs", pinned: "user", author: "user" }, at(2));
    await collapseTool.execute(fields({ keep: [rules, theirs] }), call("keep-theirs"), {});
    for (const field of ["archive", "delete"]) await assert.rejects(collapseTool.execute(fields({ [field]: [theirs] }), call(`${field}-theirs`), {}), /is pinned by OracleToes, so it stays/);
    await assert.rejects(store.apply({ kind: "mark.set", target: "atlas", id: "theirs", action: "delete", author: "agent" }, at(2)), /The person pinned this Atlas node/);
    await assert.rejects(store.apply({ kind: "atlas.pin", id: "theirs", pinned: null, author: "agent" }, at(2)), /Only the person can remove or replace their pin/);
    assert.deepEqual(await atlasPins(store), { rules: "agent", theirs: "user" });

    await collapseTool.execute(fields(), call("keep-none"), {});
    assert.deepEqual(await atlasPins(store), { theirs: "user" });
    assert.equal((await indexHead()).includes("rules added line."), false, "unpinned, it is an index entry again");
    await assert.rejects(collapseTool.execute(fields({ keep: ["A77"] }), call("keep-unknown"), {}), /No Atlas node here has the handle A77/);

    // A full head holds every node whole already.
    const full = toolsFor(root, store, collapseFieldsSession(root, generation)).collapseTool;
    await full.execute(fields({ keep: [rules] }), call("keep-full"), {});
    assert.deepEqual(await atlasPins(store), { theirs: "user" });

    // Into the archive: the person's pin moves with the record, the agent's does not.
    assert.equal(archivedRecordOf({ id: "n", pinned: "agent" }).pinned, undefined);
    assert.equal(archivedRecordOf({ id: "n", pinned: "user" }).pinned, "user");
    assert.equal("pinned" in archivedRecordOf({ id: "n", pinned: "agent" }).value, false);
  } finally {
    if (store !== undefined) await store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("collapse `archive` archives A and L records at this collapse", async () => {
  const root = tempRoot();
  let store;
  try {
    fakeGeneration(root, "gen-20261116T020000Z-archivefield", 1_700_000_100);
    store = await openBrain(":memory:");
    await store.apply({ kind: "atlas.upsert", node: { id: "a1", title: "Done step", text: "finished atlas work", links: [], attachments: [], createdAt: at(1), updatedAt: at(1) } }, at(1));
    await store.apply({ kind: "ledger.upsert", entry: { id: "l1", kind: "progress", text: "finished ledger work", status: "closed", answer: null, createdAt: at(1), updatedAt: at(1) } }, at(1));
    const session = collapseFieldsSession(root, "gen-20261116T020000Z-archivefield");
    const { collapseTool } = toolsFor(root, store, session);
    await collapseTool.execute(fields({ archive: ["A1", "l1"] }), { now: () => at(2), callId: "collapse-archive" }, {});

    const report = await collapse(root, store);
    assert.deepEqual([...report.archived].sort(), ["a1", "l1"]);
    const after = await store.read();
    assert.equal(after.atlas.length, 0, "the Atlas record left the Brain");
    assert.deepEqual(after.ledger.map((entry) => entry.text), ["Next: Build the parser."], "only the next-step record is left in the Ledger");
    const head = readFileSync(generationPaths(root, report.generation).markdown, "utf8");
    assert.equal(head.includes("finished atlas work") || head.includes("finished ledger work"), false, "neither is in the rebuilt head");
    assert.ok(head.includes("Next: Build the parser."), "the next step is in the rebuilt head");
    const archived = (await store.readArchive()).items.filter((item) => item.layer === "record");
    assert.deepEqual(archived.map((item) => item.record.kind).sort(), ["atlas", "ledger"]);
  } finally {
    if (store !== undefined) await store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("collapse `next` owns one Ledger record, updated in place across collapses", async () => {
  const root = tempRoot();
  let store;
  try {
    fakeGeneration(root, "gen-20261116T020000Z-next", 1_700_000_100);
    store = await openBrain(":memory:");
    const { handleOf } = await import("../dist/domain/handles.js");
    const first = toolsFor(root, store, collapseFieldsSession(root, "gen-20261116T020000Z-next")).collapseTool;
    await first.execute(fields({ next: "Write the lexer." }), { now: () => at(2), callId: "collapse-1" }, {});
    const once = await store.read();
    assert.equal(once.ledger.length, 1);
    assert.deepEqual({ kind: once.ledger[0].kind, status: once.ledger[0].status, text: once.ledger[0].text }, { kind: "progress", status: "open", text: "Next: Write the lexer." });
    const handle = handleOf(once.handles, "ledger", once.ledger[0].id);
    assert.ok(handle?.startsWith("L"));

    const report = await collapse(root, store);
    const second = toolsFor(root, store, collapseFieldsSession(root, report.generation)).collapseTool;
    await second.execute(fields({ next: "The work is done." }), { now: () => at(3), callId: "collapse-2" }, {});
    const twice = await store.read();
    assert.equal(twice.ledger.length, 1, "the second collapse updates the record, not a new one");
    assert.equal(twice.ledger[0].text, "Next: The work is done.");
    assert.equal(handleOf(twice.handles, "ledger", twice.ledger[0].id), handle, "the record keeps its handle");
  } finally {
    if (store !== undefined) await store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("the next-step record cannot be edited by the agent, and the head labels it", async () => {
  const root = tempRoot();
  let store;
  try {
    fakeGeneration(root, "gen-20261116T020000Z-ownednext", 1_700_000_100);
    store = await openBrain(":memory:");
    const { handleOf } = await import("../dist/domain/handles.js");
    const session = collapseFieldsSession(root, "gen-20261116T020000Z-ownednext");
    const { collapseTool, ledgerTool } = toolsFor(root, store, session);
    await collapseTool.execute(fields({ next: "Write the lexer." }), { now: () => at(2), callId: "collapse-1" }, {});
    const before = await store.read();
    const handle = handleOf(before.handles, "ledger", before.ledger[0].id);
    const pending = [...session.pending];

    await assert.rejects(
      ledgerTool.execute({ handle, kind: "progress", text: "Step 1 DONE", status: "open" }, { now: () => at(3), callId: "ledger-1" }, {}),
      { message: `${handle} is the next step, set by \`collapse\`. Write your notes in a new Ledger record (leave \`handle\` out), and name the next step in \`collapse\`'s \`next\`.` },
    );
    assert.deepEqual(await store.read(), before, "nothing changed");
    assert.deepEqual(session.pending, pending, "no write was recorded");

    const report = await collapse(root, store);
    const head = readFileSync(generationPaths(root, report.generation).markdown, "utf8");
    assert.ok(head.includes(`${handle} [next (set by collapse)] Next: Write the lexer.`), "the head labels it with its handle");
    assert.equal(head.includes("[progress · open]"), false, "no kind or status on that line");
  } finally {
    if (store !== undefined) await store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// feature/update-inherits. Break: the agent lists the next-step record in
// `archive` (VoidRoids, 3 times), the whole collapse is refused, and it has to
// write `message`, `next`, `keep` and `archive` a second time.
test("collapse `archive` naming the next-step record leaves it out and still collapses", async () => {
  const root = tempRoot();
  let store;
  try {
    fakeGeneration(root, "gen-20261116T020000Z-nextinarchive", 1_700_000_100);
    store = await openBrain(":memory:");
    const { handleOf } = await import("../dist/domain/handles.js");
    const session = collapseFieldsSession(root, "gen-20261116T020000Z-nextinarchive");
    const { collapseTool, ledgerTool } = toolsFor(root, store, session);
    await collapseTool.execute(fields({ next: "Write the lexer." }), { now: () => at(2), callId: "collapse-1" }, {});
    await ledgerTool.execute({ kind: "progress", text: "Lexer done." }, { now: () => at(3), callId: "done" }, {});
    const before = await store.read();
    const nextHandle = handleOf(before.handles, "ledger", before.ledger[0].id);
    const doneHandle = handleOf(before.handles, "ledger", "ledger:done");
    session.collapseRequested = null;

    const result = await collapseTool.execute(fields({ next: "Write the parser.", archive: [nextHandle, doneHandle] }), { now: () => at(4), callId: "collapse-2" }, {});
    assert.equal(result.control?.terminate, true, "the collapse goes ahead");
    assert.equal(session.collapseRequested, "the agent collapsed");
    assert.ok(result.output[0].text.includes(`${nextHandle} was left in place`), "the result says what was left out");
    const after = await store.read();
    const next = after.ledger.find((entry) => entry.id === before.ledger[0].id);
    assert.equal(next.text, "Next: Write the parser.", "the next step is written");
    assert.equal(next.mark, undefined, "the next-step record carries no archive mark");
    assert.equal(after.ledger.find((entry) => entry.id === "ledger:done").mark?.action, "archive", "the other handle is still archived");
  } finally {
    if (store !== undefined) await store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// feature/fewer-tools: `delete` took over from the `mark` tool. Breaks: (1) the
// text is still readable in the archive after a delete; (2) a record named in
// both lists is deleted, which cannot be undone; (3) `next` is deleted; (4) a
// call without `delete`, the common one, is refused.
test("collapse `delete` removes a record for good, refuses one that is also in `archive`, and leaves the next step", async () => {
  const root = tempRoot();
  let store;
  try {
    fakeGeneration(root, "gen-20261116T020000Z-deletefield", 1_700_000_100);
    store = await openBrain(":memory:");
    for (const id of ["wrong", "done"]) await store.apply({ kind: "ledger.upsert", entry: { id, kind: "note", text: `${id} text`, status: "open", answer: null, createdAt: at(1), updatedAt: at(1) } }, at(1));
    const session = collapseFieldsSession(root, "gen-20261116T020000Z-deletefield");
    const { collapseTool } = toolsFor(root, store, session);
    const before = await store.read();
    await assert.rejects(collapseTool.execute(fields({ archive: ["L1"], delete: ["l1"] }), { now: () => at(2), callId: "both" }, {}), /delete L1: it is in `archive` too/);
    assert.deepEqual(await store.read(), before, "nothing was written");
    await collapseTool.execute(fields({ archive: ["L2"], delete: ["L1"] }), { now: () => at(2), callId: "delete-1" }, {});
    await collapse(root, store);
    const after = await store.read();
    assert.deepEqual(after.ledger.map((entry) => entry.text), ["Next: Build the parser."]);
    const archived = JSON.stringify((await store.readArchive()).items);
    assert.ok(archived.includes("done text"));
    assert.equal(archived.includes("wrong text"), false, "a deleted record is not in the archive");
    const next = handleOf(after.handles, "ledger", after.ledger[0].id);
    const kept = await collapseTool.execute(fields({ delete: [next] }), { now: () => at(3), callId: "delete-next" }, {});
    assert.ok(kept.output[0].text.includes(`${next} was left in place`));
    assert.equal((await store.read()).ledger[0].mark, undefined);
  } finally {
    if (store !== undefined) await store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// Breaks found in review: the agent's `delete` replaces the person's archive
// mark, so text they wanted kept is gone for good; a node in `keep` and
// `delete` is deleted.
test("collapse `archive` and `delete` leave the person's marks, and `delete` refuses a node that `keep` names", async () => {
  const root = tempRoot();
  let store;
  try {
    fakeGeneration(root, "gen-20261116T020000Z-personmarks", 1_700_000_100);
    store = await openBrain(":memory:");
    for (const id of ["a1", "a2", "a3"]) await store.apply({ kind: "atlas.upsert", node: { id, title: id, text: id, links: [], attachments: [], createdAt: at(1), updatedAt: at(1) } }, at(1));
    await store.apply({ kind: "mark.set", target: "atlas", id: "a1", action: "archive", author: "user" }, at(1));
    await store.apply({ kind: "mark.set", target: "atlas", id: "a2", action: "delete", author: "user" }, at(1));
    const { collapseTool } = toolsFor(root, store, { ...collapseFieldsSession(root, "gen-20261116T020000Z-personmarks"), atlasMode: "index" });
    const before = await store.read();
    await assert.rejects(collapseTool.execute(fields({ keep: ["A3"], delete: ["A3"] }), { now: () => at(2), callId: "keep-delete" }, {}), /delete A3: it is in `keep` too/);
    assert.deepEqual(await store.read(), before);
    const said = await collapseTool.execute(fields({ archive: ["A2"], delete: ["A1"] }), { now: () => at(2), callId: "over-marks" }, {});
    assert.match(said.output[0].text, /A2 keeps OracleToes's mark: delete, not archive\. A1 keeps OracleToes's mark: archive, not delete\./);
    const marks = Object.fromEntries((await store.read()).atlas.map((node) => [node.id, node.mark]));
    assert.deepEqual(marks, { a1: { action: "archive", author: "user" }, a2: { action: "delete", author: "user" }, a3: undefined });
  } finally {
    if (store !== undefined) await store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a bad handle in `keep` or `archive` lists every one and changes nothing", async () => {
  const root = tempRoot();
  let store;
  try {
    fakeGeneration(root, "gen-20261116T020000Z-badfields", 1_700_000_100);
    writeFileSync(join(root, "held.txt"), "held\n");
    store = await openBrain(join(root, ".brain", "brain.sqlite"));
    await store.apply({ kind: "atlas.upsert", node: { id: "a1", title: "Keep", text: "atlas", links: [], attachments: [], createdAt: at(1), updatedAt: at(1) } }, at(1));
    await store.apply({ kind: "chat.record", record: { id: "c1", author: "user", text: "hello", createdAt: at(1), updatedAt: at(1) } }, at(1));
    await store.apply({ kind: "file.pin", path: "held.txt", pinned: "agent" }, at(1));
    const session = collapseFieldsSession(root, "gen-20261116T020000Z-badfields");
    const { collapseTool } = toolsFor(root, store, session);
    const before = await store.read();

    await assert.rejects(
      collapseTool.execute(fields({ keep: ["missing.txt", "C1"], archive: ["A1", "X3", "L9"] }), { now: () => at(2), callId: "collapse-bad" }, {}),
      (error) => {
        for (const part of ["keep missing.txt", "keep C1", "archive X3", "archive L9"]) assert.ok(error.message.includes(part), `the error names ${part}: ${error.message}`);
        assert.equal(error.message.includes("archive A1"), false, "a good handle is not listed");
        return true;
      },
    );
    const after = await store.read();
    assert.deepEqual(after.chat, before.chat, "no Chat record");
    assert.deepEqual(after.ledger, before.ledger, "no Ledger record");
    assert.deepEqual(after.atlas, before.atlas, "no mark");
    assert.deepEqual(after.files, before.files, "no pin changed");
    assert.equal(session.collapseRequested, null, "no collapse requested");
    assert.deepEqual(session.pending, []);
  } finally {
    if (store !== undefined) await store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// An unpinned item is archived at the collapse, whoever unpinned it and whichever generation pinned it (§3.1).
test("unpinned items go to the archive at the collapse, once each, restorable; a delete mark wins; a failed collapse changes nothing", async () => {
  const root = tempRoot();
  let store;
  try {
    const generation = "gen-20261116T020000Z-release";
    writeFileSync(join(root, "big.txt"), numbered(3000));
    store = await openBrain(join(root, ".brain", "brain.sqlite"));
    // Pinned in an earlier generation: only the Brain holds them.
    const pin = (id, text, kind, handle, pinned, entity) => ({ id, text, kind, createdAt: at(1), pinned, handle, ...(entity === undefined ? {} : { entity }) });
    const earlier = pin("gen-old:1:s", "EARLIER_RESULT", "toolResult", "S90", "agent", { callId: "c-old", tool: "bash" });
    const slice = pin("gen-old:2:r", "OLD_SLICE", "readResult", "R90", "agent", { callId: "c-slice", tool: "read", path: "big.txt", offset: 10, limit: 2 });
    const doomed = pin("gen-old:3:s", "DOOMED_RESULT", "toolResult", "S91", "agent", { callId: "c-doom", tool: "bash" });
    const theirs = pin("gen-old:4:s", "THEIRS_RESULT", "toolResult", "S92", "user");
    const unpinnedByPerson = pin("gen-old:5:t", "PERSON_UNPINNED_THOUGHT", "reasoning", "X90", "user");
    const call = pin("gen-old:6:c", 'bash {"command":"echo PINNED_CALL"}', "toolCall", "X91", "agent", { callId: "c-call", tool: "bash" });
    // The person's own messages, pinned by the person: one is also a Chat record, one is not.
    const said = pin("gen-old:7:x0", "SAID_AND_RECORDED", "personMessage", undefined, "user");
    const unsaid = pin("gen-old:8:x0", "SAID_NOT_RECORDED", "personMessage", undefined, "user");
    await store.apply({ kind: "chat.record", record: { id: "c-said", author: "user", text: "SAID_AND_RECORDED", createdAt: at(1), updatedAt: at(1) } }, at(1));
    for (const item of [earlier, slice, doomed, theirs, unpinnedByPerson, call, said, unsaid]) await store.apply({ kind: "ephemeral.pin", item }, at(1));
    const paths = await realGeneration(root, generation, 1_700_000_100, [
      { kind: "pi.assistant", model: [{ role: "assistant", content: [{ type: "toolCall", id: "call-cur", name: "bash", arguments: { command: "true" } }], api: "orig-api", provider: "orig-provider", model: "orig-model", stopReason: "toolUse", timestamp: 1 }] },
      { kind: "pi.tool-result", model: [{ role: "toolResult", toolCallId: "call-cur", toolName: "bash", isError: false, timestamp: 2, content: [{ type: "text", text: "CURRENT_LINE" }] }] },
    ], await store.read());
    // Pinned in this generation: the store holds it too.
    const current = (await readGenerationEphemera(paths.store, generation)).find((item) => item.ephemeral?.text === "CURRENT_LINE");
    assert.ok(current, "the store holds this generation's item");
    await store.apply({ kind: "ephemeral.pin", item: { id: current.id, text: "CURRENT_LINE", kind: current.ephemeral.kind, entity: { callId: "call-cur", tool: "bash" }, createdAt: at(2), pinned: "agent" } }, at(2));
    const headBefore = readFileSync(paths.markdown, "utf8");
    assert.match(headBefore, /EARLIER_RESULT/);

    const session = { ...collapseFieldsSession(root, generation), headEphemera: new Map([earlier, slice, doomed, theirs, unpinnedByPerson].map((item) => [item.handle, item])) };
    const { collapseTool } = toolsFor(root, store, session);
    const requested = await collapseTool.execute(fields({ keep: [] }), { now: () => at(3), callId: "collapse-release" }, {});
    assert.equal(requested.control?.terminate, true);
    for (const item of [unpinnedByPerson, said, unsaid]) await store.apply({ kind: "ephemeral.unpin", id: item.id }, at(3));
    await store.apply({ kind: "ephemeral.delete-mark", id: doomed.id, marked: true }, at(3));
    const released = await store.read();
    assert.deepEqual(released.ephemera.map((item) => item.id), [theirs.id], "the agent's pins are gone; the person's other pin is untouched");
    assert.deepEqual(released.releasedEphemera.map((item) => item.id).sort(), [earlier.id, slice.id, doomed.id, unpinnedByPerson.id, current.id, call.id, said.id, unsaid.id].sort(), "each unpinned item waits for the collapse");
    assert.equal(readFileSync(paths.markdown, "utf8"), headBefore, "the frozen head is not touched before the collapse");

    // A collapse that fails at its transaction leaves the Brain and the archive as they were.
    const archiveBefore = await store.readArchive();
    const failing = new Proxy(store, {
      get(target, key) {
        if (key === "applyCollapse") return async () => { throw new Error("disk full"); };
        const value = target[key];
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    await assert.rejects(collapse(root, failing, { person: "OracleToes" }), /disk full/);
    assert.deepEqual(await store.read(), released, "the Brain is as it was, released items included");
    assert.deepEqual(await store.readArchive(), archiveBefore, "nothing was archived");

    const stamp = { api: "faux-api", provider: "faux-provider", model: "faux-model" };
    const report = await collapse(root, store, { person: "OracleToes", model: stamp });
    const archive = (await store.readArchive()).items;
    for (const item of [earlier, slice, unpinnedByPerson, current, call, unsaid]) assert.equal(archive.filter((candidate) => candidate.id === item.id).length, 1, `${item.id} archived once`);
    assert.equal(archive.filter((candidate) => candidate.ephemeral?.text === "CURRENT_LINE").length, 1, "this generation's item is archived once");
    assert.equal(archive.find((candidate) => candidate.id === current.id).ephemeral.model[0].provider, "orig-provider", "by the sweep, with its original messages, not rebuilt from its pin");
    assert.ok(!archive.some((candidate) => candidate.id === doomed.id || candidate.ephemeral?.text === "DOOMED_RESULT"), "the person's delete mark wins");
    assert.ok(!archive.some((candidate) => candidate.id === theirs.id), "a pinned item is not archived");
    const archivedSlice = archive.find((candidate) => candidate.id === slice.id);
    assert.deepEqual(archivedSlice.ephemeral.model[0].content[0].arguments, { path: "big.txt", offset: 10, limit: 2 }, "the slice keeps its offset and limit");
    assert.deepEqual(archivedSlice.ephemeral.data, { callId: "c-slice", tool: "read", path: "big.txt", offset: 10, limit: 2 }, "and its data says the same");
    assert.deepEqual(archive.find((candidate) => candidate.id === call.id).ephemeral.model[0].content[0].arguments, { command: "echo PINNED_CALL" }, "a pinned call's command comes back from its text");
    assert.ok(!archive.some((candidate) => candidate.id === said.id || candidate.ephemeral?.text === "SAID_AND_RECORDED"), "a person's message its Chat record holds is not archived again as a line");
    const archivedEarlier = archive.find((candidate) => candidate.id === earlier.id);
    assert.equal(archivedEarlier.ephemeral.text, "EARLIER_RESULT");
    assert.equal(archivedEarlier.ephemeral.model[0].provider, "faux-provider", "the restore payload is stamped with the collapse's model");
    assert.equal(archive.find((candidate) => candidate.id === unpinnedByPerson.id).ephemeral.model[0].content[0].thinking, "PERSON_UNPINNED_THOUGHT");

    const after = await store.read();
    assert.equal("releasedEphemera" in after, false, "the collapse empties the list in its own transaction");
    assert.deepEqual(after.ephemera.map((item) => item.id), [theirs.id]);
    const head = readFileSync(generationPaths(root, report.generation).markdown, "utf8");
    assert.match(head, /THEIRS_RESULT/);
    assert.doesNotMatch(head, /EARLIER_RESULT|OLD_SLICE|DOOMED_RESULT|PERSON_UNPINNED_THOUGHT|CURRENT_LINE/, "an unpinned item is not in the next head");

    const restored = await store.applyArchive({ kind: "restore", id: earlier.id });
    assert.equal(restored.item?.ephemeral?.kind, "toolResult", "the person can restore it");
  } finally {
    if (store !== undefined) await store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

// The person's pin on a Chat record (§3.2): it holds the record against the agent.
test("a Chat record the person pinned: the agent cannot mark, archive or pin it; the pin withdraws the agent's mark, stays out of the head, and survives collapse and reopen", async () => {
  const root = tempRoot();
  const path = join(root, ".brain", "brain.sqlite");
  mkdirSync(join(root, ".brain"), { recursive: true });
  let store;
  try {
    fakeGeneration(root, "gen-20261116T020000Z-chatpin", 1_700_000_100);
    store = await openBrain(path);
    const { handleOf } = await import("../dist/domain/handles.js");
    await store.apply({ kind: "chat.record", record: { id: "c1", author: "user", text: "keep my words", createdAt: at(1), updatedAt: at(1) } }, at(1));
    await store.apply({ kind: "chat.record", record: { id: "c2", author: "agent", text: "an answer", createdAt: at(1), updatedAt: at(1) } }, at(1));
    const c1 = handleOf((await store.read()).handles, "chat", "c1");
    const c2 = handleOf((await store.read()).handles, "chat", "c2");
    const session = collapseFieldsSession(root, "gen-20261116T020000Z-chatpin");
    const { collapseTool } = toolsFor(root, store, session);

    // The agent marked it first; the person's pin wins and withdraws that mark.
    await store.apply({ kind: "mark.set", target: "chat", id: "c2", action: "archive", author: "agent" }, at(2));
    assert.equal((await store.read()).chat.find((record) => record.id === "c2").mark?.author, "agent");
    await store.apply({ kind: "chat.pin", id: "c2", pinned: true }, at(2));
    await store.apply({ kind: "chat.pin", id: "c1", pinned: true }, at(2));
    let brain = await store.read();
    assert.equal(brain.chat.find((record) => record.id === "c2").mark, undefined, "the agent's pending mark is withdrawn");
    assert.equal(brain.chat.find((record) => record.id === "c2").pinned, "user");

    // Every agent path refuses, names the handle, and writes nothing.
    const before = await store.read();
    const pending = [...session.pending];
    for (const field of ["archive", "delete"]) {
      await assert.rejects(
        collapseTool.execute(fields({ [field]: [c2] }), { now: () => at(3), callId: `${field}-c` }, {}),
        (error) => error.message.includes(`${field} ${c2}: ${c2} is pinned by OracleToes, so it stays: you cannot archive or delete it. Only OracleToes can unpin it or retire it.`),
      );
    }
    await assert.rejects(collapseTool.execute(fields({ keep: [c2] }), { now: () => at(3), callId: "keep-c" }, {}), new RegExp(`${c2} is a Chat record.*Only OracleToes can pin`));
    await assert.rejects(
      collapseTool.execute(fields({ archive: [c1] }), { now: () => at(3), callId: "collapse-pinned" }, {}),
      (error) => error.message.includes(`archive ${c1}: ${c1} is pinned by OracleToes`) && error.message.startsWith("Nothing was written"),
    );
    assert.deepEqual(await store.read(), before, "nothing was written");
    assert.deepEqual(session.pending, pending, "no write was recorded");
    assert.equal(session.collapseRequested, null, "no collapse requested");
    assert.throws(() => applyWrite(before, { kind: "mark.set", target: "chat", id: "c2", action: "delete", author: "agent" }, at(3)), /pinned this Chat record/, "the Brain refuses it too");

    // The head never shows a Chat pin (§3.2): its bytes do not depend on it. The pin survives the collapse and a reopen.
    const report = await collapse(root, store, { person: "OracleToes" });
    const head = readFileSync(generationPaths(root, report.generation).markdown, "utf8");
    assert.match(head, new RegExp(`^${c2} \\[you\\] — \\S+$`, "m"));
    assert.doesNotMatch(head, /pinned by/, "no Chat header names the pin");
    assert.equal(parseProjection(head).find((entry) => entry.key === c2)?.body.join("\n"), "an answer", "the reader keeps the record's text");
    await store.close();
    store = await openBrain(path);
    brain = await store.read();
    assert.deepEqual(brain.chat.map((record) => [record.id, record.pinned]), [["c1", "user"], ["c2", "user"]], "both pins survive");

    // The person's own marks still work, with no unpin first.
    await store.apply({ kind: "mark.set", target: "chat", id: "c1", action: "delete", author: "user" }, at(4));
    await store.apply({ kind: "mark.set", target: "chat", id: "c2", action: "archive", author: "user" }, at(4));
    await collapse(root, store, { person: "OracleToes" });
    assert.deepEqual((await store.read()).chat, [], "the person deleted one and archived the other");
    const archived = (await store.readArchive()).items.filter((item) => item.layer === "record");
    assert.deepEqual(archived.map((item) => [item.record.value.id, item.pinned]), [["c2", "user"]], "the pin carries into the archive");
    assert.equal(archived[0].record.value.pinned, undefined, "the archived record itself carries no pin");
    // A restore actually run brings the record back, unpinned (§3.3).
    await store.applyArchive({ kind: "restore", id: archived[0].id });
    const back = (await store.read()).chat.find((record) => record.id === "c2");
    assert.equal(back?.text, "an answer", "the record is back in the Brain");
    assert.equal(back.pinned, undefined, "and it is not pinned");
  } finally {
    if (store !== undefined) await store.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("the collapse schema requires `next`, `keep` and `archive`", () => {
  const root = tempRoot();
  try {
    const { collapseTool } = toolsFor(root, {}, collapseFieldsSession(root, "gen-schema"));
    const validate = compile(collapseTool.parameters);
    assert.equal(validate.check(fields()), true);
    for (const missing of ["next", "keep", "archive"]) {
      const args = fields();
      delete args[missing];
      assert.equal(validate.check(args), false, `missing ${missing} is rejected`);
    }
    assert.equal(validate.check(fields({ next: "" })), false, "an empty next is rejected");
    assert.equal(validate.check(fields({ keep: "F1" })), false, "keep is a list");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
});
