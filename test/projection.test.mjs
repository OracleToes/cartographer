import "./agent-reminder.mjs";
import assert from "node:assert/strict";
import test from "node:test";

import { applyWrite } from "../dist/domain/brain.js";
import { lengthLine, projectContext } from "../dist/domain/projection.js";
import { headEphemeraHandles, parseProjection } from "../dist/ui/context-view.js";
import { emptyBrain } from "../dist/domain/records.js";

const at = (iso) => Date.parse(iso);
const timed = (id, author, text, iso) => ({ id, author, text, createdAt: at(iso), updatedAt: at(iso) });

test("the projection carries Atlas structure, handles, timestamps, never raw ids", () => {
  let brain = emptyBrain();
  brain = applyWrite(brain, { kind: "atlas.upsert", node: { id: "raw-node-id-1", title: "The collapse boundary", text: "Collapse is person-triggered or agent-triggered", links: [], attachments: [{ kind: "file", path: "MINI.md" }], createdAt: at("2026-11-16T04:00:00.000Z"), updatedAt: at("2026-11-16T04:30:00.000Z") } }, at("2026-11-16T04:30:00.000Z"));
  brain = applyWrite(brain, { kind: "atlas.upsert", node: { id: "raw-node-id-2", title: "Frozen", text: "The projection never changes between collapses", links: ["raw-node-id-1"], attachments: [], createdAt: at("2026-11-16T05:00:00.000Z"), updatedAt: at("2026-11-16T05:00:00.000Z") } }, at("2026-11-16T05:00:00.000Z"));
  const projection = projectContext(brain);
  assert.match(projection.text, /A1 The collapse boundary — 2026-11-16T04:30:00.000Z/);
  assert.match(projection.text, /A2 Frozen — 2026-11-16T05:00:00.000Z/);
  assert.match(projection.text, /attach: MINI\.md/);
  assert.match(projection.text, /link: A1/);
  assert.doesNotMatch(projection.text, /raw-node-id/);

  const afterDeletion = projectContext(applyWrite(brain, { kind: "delete", target: "atlas", id: "raw-node-id-1" }, at("2026-11-16T05:01:00.000Z")));
  assert.match(afterDeletion.text, /link: \(gone\)/);
  assert.doesNotMatch(afterDeletion.text, /raw-node-id/);
});

test("the head holds every Chat record, the person's and the agent's, in the order said, under handles", () => {
  let brain = emptyBrain();
  brain = applyWrite(brain, { kind: "chat.record", record: timed("raw-chat-id", "user", "the person's words\nover two lines", "2026-11-16T04:00:00.000Z") }, at("2026-11-16T04:00:00.000Z"));
  brain = applyWrite(brain, { kind: "chat.record", record: timed("raw-chat-id-2", "agent", "the agent's answer", "2026-11-16T04:01:00.000Z") }, at("2026-11-16T04:01:00.000Z"));
  const projection = projectContext(brain, new Map(), "OracleToes");
  assert.match(projection.text, /C1 \[OracleToes\] — 2026-11-16T04:00:00.000Z\n⟂ 2 lines\nthe person's words\nover two lines/);
  assert.match(projection.text, /C2 \[you\] — 2026-11-16T04:01:00.000Z\n⟂ 1 line\nthe agent's answer/);
  assert.ok(projection.text.indexOf("C1") < projection.text.indexOf("C2"));
  assert.doesNotMatch(projection.text, /raw-chat-id/);
  assert.ok(projection.sizes.chat > 0, "the head's Chat is sized like the other parts");
  // A deleted record is not in the head: only a delete removes Chat, and it is gone.
  const gone = projectContext(applyWrite(brain, { kind: "delete", target: "chat", id: "raw-chat-id" }, 1), new Map(), "OracleToes");
  assert.doesNotMatch(gone.text, /the person's words/);
  // A head keeps to the records it was asked to hold, and says which they are.
  const only = projectContext(brain, new Map(), "OracleToes", { chat: new Set(["raw-chat-id-2"]) });
  assert.doesNotMatch(only.text, /the person's words/);
  assert.match(only.text, /the agent's answer/);
  assert.deepEqual(only.chatIds, ["raw-chat-id-2"]);
  assert.deepEqual(projection.chatIds, ["raw-chat-id", "raw-chat-id-2"]);
});

test("ledger answers render; empty brain renders the placeholder", () => {
  let brain = emptyBrain();
  assert.match(projectContext(brain).text, /^\(the Brain is empty/);
  brain = applyWrite(brain, { kind: "ledger.upsert", entry: { id: "l1", kind: "goal", text: "finish R2", status: "answered", answer: { text: "projection lands" }, createdAt: at("2026-11-16T04:00:00.000Z"), updatedAt: at("2026-11-16T04:05:00.000Z") } }, at("2026-11-16T04:05:00.000Z"));
  const projection = projectContext(brain);
  assert.match(projection.text, /L1 \[goal · answered\] finish R2 — 2026-11-16T04:05:00.000Z/);
  assert.match(projection.text, /→ answered: projection lands/);
});

test("the projection omits nothing: all 50 ledger entries render in the frozen text", () => {
  let brain = emptyBrain();
  for (let index = 0; index < 50; index += 1) {
    const minute = String(index).padStart(2, "0");
    brain = applyWrite(brain, { kind: "ledger.upsert", entry: { id: `l${index}`, kind: "note", text: `note ${index} ${"x".repeat(80)}`, status: "open", answer: null, createdAt: at(`2026-11-16T04:${minute}:00.000Z`), updatedAt: at(`2026-11-16T04:${minute}:00.000Z`) } }, at("2026-11-16T04:00:00.000Z"));
  }
  const { text: frozen } = projectContext(brain);
  for (let index = 0; index < 50; index += 1) {
    assert.ok(frozen.includes(`note ${index} `), `entry ${index} must render; no omission list exists`);
  }
});

test("the head orders Brain records, pinned files, and pinned work, omitting unpinned work", () => {
  let brain = emptyBrain();
  brain = applyWrite(brain, { kind: "atlas.upsert", node: { id: "a", title: "Project map", text: "atlas content", links: [], attachments: [], createdAt: 1, updatedAt: 1 } }, 1);
  brain = applyWrite(brain, { kind: "ledger.upsert", entry: { id: "l", kind: "goal", text: "ledger content", status: "open", answer: null, createdAt: 2, updatedAt: 2 } }, 2);
  brain = applyWrite(brain, { kind: "file.pin", path: "notes.md", pinned: "user" }, 3);
  brain = applyWrite(
    brain,
    { kind: "ephemeral.pin", item: { id: "gen:7:t0", text: "keep this thought", kind: "reasoning", createdAt: at("2026-01-01T00:00:00Z"), pinned: "user" } },
    at("2026-01-01T00:00:01Z"),
  );
  brain = applyWrite(brain, { kind: "chat.record", record: timed("c1", "user", "said this", "2025-12-31T00:00:00Z") }, at("2026-01-01T00:00:02Z"));

  const fileTexts = new Map([["notes.md", "file content\nsecond line"]]);
  const projection = projectContext(brain, fileTexts, "OracleToes");
  const text = projection.text;
  assert.match(text, /Pinned — what OracleToes kept in front of you/);
  assert.match(text, /X1 \[reasoning\] keep this thought/);
  assert.ok(text.includes(`notes.md · pinned by OracleToes\n${lengthLine("file content\nsecond line")}\nfile content\nsecond line`), "the file's text follows its header and its length line as written");
  const contents = ["atlas content", "ledger content", "said this", "file content", "keep this thought"];
  const positions = contents.map((content) => text.indexOf(content));
  assert.ok(positions.every((position) => position >= 0), "every section reaches the head");
  assert.ok(positions.every((position, index) => index === 0 || positions[index - 1] < position), "the head follows the specified section order");
  assert.doesNotMatch(text, /gen:7:t0/, "the storage id never reaches the model");
  assert.ok(projection.sizes.ephemera > 0, "the part reports its size, so the person can see what it costs");

  brain = applyWrite(brain, { kind: "ephemeral.unpin", id: "gen:7:t0", author: "user" }, 4);
  assert.doesNotMatch(projectContext(brain, fileTexts, "OracleToes").text, /keep this thought/);
});

test("a pinned file and a Chat record are in the head byte-for-byte, and parse back entry for entry", () => {
  // Leading spaces, a tab, blank lines, a header-like line, a region title, a gap, and lines equal to the length line itself.
  const fileText = "  two spaces\n\tone tab\n\n   \nC7 not a header\nPinned files — read again at this collapse\nnotes.md · pinned by you\n⟂ 2 lines\n⟂ 9 lines\n\nlast line\n";
  const chatText = "C7 x\n  indented\n\tTab\n\nChat — what you and OracleToes have said to each other\n⟂ 1 line\n⟂ 1 lines\nX1 [reasoning] also looks like a header";
  let brain = emptyBrain();
  brain = applyWrite(brain, { kind: "file.pin", path: "notes.md", pinned: "user" }, 1);
  brain = applyWrite(brain, { kind: "file.pin", path: "other.md", pinned: "agent" }, 2);
  brain = applyWrite(brain, { kind: "chat.record", record: timed("c1", "user", chatText, "2026-01-01T00:00:00Z") }, 3);
  brain = applyWrite(brain, { kind: "chat.record", record: timed("c2", "agent", "plain", "2026-01-01T00:00:01Z") }, 4);
  const text = projectContext(brain, new Map([["notes.md", fileText], ["other.md", ""]]), "OracleToes").text;

  // The head holds the text exactly as written: no indent, no line numbers.
  assert.ok(text.includes(`notes.md · pinned by OracleToes\n${lengthLine(fileText)}\n${fileText}\nother.md`), "the file's bytes are in the head unchanged");
  assert.ok(text.includes(`] — 2026-01-01T00:00:00.000Z\n${lengthLine(chatText)}\n${chatText}\nC2 `), "the Chat text's bytes are in the head unchanged");

  const entries = parseProjection(text);
  const files = entries.filter((entry) => entry.kind === "files");
  const chat = entries.filter((entry) => entry.kind === "chat");
  assert.deepEqual(files.map((entry) => entry.key), ["notes.md", "other.md"]);
  assert.equal(files[0].body.join("\n"), fileText, "the file comes back byte-for-byte, length-line lookalikes and header-like lines included");
  assert.equal(files[1].body.join("\n"), "", "an empty file is one empty line");
  assert.deepEqual(chat.map((entry) => entry.key), ["C1", "C2"]);
  assert.equal(chat[0].body.join("\n"), chatText, "a Chat record whose lines look like a header and a region title comes back whole");
  assert.equal(chat[1].body.join("\n"), "plain");
  assert.equal(entries.filter((entry) => entry.kind === "atlas" || entry.kind === "ephemera").length, 0, "nothing was invented from the text");

  // A head written before the end marker existed (indented text, none) is still read.
  const old = ["Chat — what you and you have said to each other", "C1 [you] — t", "  hello", "    deeper", "", "Pinned files — read again at this collapse", "a.md · pinned by you", "  x", "  ", "  y"].join("\n");
  const oldEntries = parseProjection(old);
  assert.deepEqual(oldEntries.map((entry) => entry.body), [["hello", "  deeper"], ["x", "", "y"]]);
});

test("the head's working-item handles come from its Pinned part only, never from a file's or a Chat record's lines", () => {
  let brain = emptyBrain();
  brain = applyWrite(brain, { kind: "file.pin", path: "notes.md", pinned: "user" }, 1);
  brain = applyWrite(brain, { kind: "chat.record", record: timed("c1", "user", "X9 [toolCall] bash\nX1 [readResult] x", "2026-01-01T00:00:00Z") }, 2);
  brain = applyWrite(brain, { kind: "ephemeral.pin", item: { id: "gen:1:t0", text: "kept", kind: "reasoning", createdAt: 3, pinned: "user" } }, 3);
  const head = projectContext(brain, new Map([["notes.md", "X8 [toolResult] y\nX9 [toolCall] bash"]]), "OracleToes").text;
  assert.deepEqual([...headEphemeraHandles(head)], ["X1"], "only the Pinned part's own item counts");
});
