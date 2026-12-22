import assert from "node:assert/strict";
import test from "node:test";

import { applyWrite, BrainError } from "../dist/domain/brain.js";
import { emptyBrain } from "../dist/domain/records.js";

const at = (n) => 1_700_000_000_000 + n * 1_000;
const chat = (id, author, text, createdAt) => ({ id, author, text, createdAt, updatedAt: createdAt });
const ledger = (id, kind, text, createdAt) => ({ id, kind, text, status: "open", answer: null, createdAt, updatedAt: createdAt });
const node = (id, title, text, createdAt, links = [], attachments = []) => ({ id, title, text, links, attachments, createdAt, updatedAt: createdAt });

test("chat.update replaces text and stamps updatedAt; unknown id throws", () => {
  const brain = applyWrite(emptyBrain(), { kind: "chat.record", record: chat("c1", "user", "hello", at(1)) }, at(1));
  const updated = applyWrite(brain, { kind: "chat.update", id: "c1", text: "edited", updatedAt: at(2) }, at(2));
  assert.equal(updated.chat[0].text, "edited");
  assert.equal(updated.chat[0].updatedAt, at(2));
  assert.throws(() => applyWrite(brain, { kind: "chat.update", id: "nope", text: "x", updatedAt: at(2) }, at(2)), BrainError);
});

test("ledger.upsert creates then replaces", () => {
  let brain = applyWrite(emptyBrain(), { kind: "ledger.upsert", entry: ledger("g1", "instruction", "keep the tests green", at(1)) }, at(1));
  assert.equal(brain.ledger[0].kind, "instruction");
  brain = applyWrite(brain, { kind: "ledger.upsert", entry: ledger("g1", "instruction", "keep the build green", at(2)) }, at(2));
  assert.equal(brain.ledger.length, 1);
  assert.equal(brain.ledger[0].text, "keep the build green");
});

test("atlas.upsert stores links as written; unconnected nodes float freely", () => {
  const brain = applyWrite(emptyBrain(), { kind: "atlas.upsert", node: node("a1", "title", "c", at(1), ["ghost"]) }, at(1));
  assert.equal(brain.atlas[0].links.length, 1);
  assert.equal(brain.atlas[0].links[0], "ghost");
  const floating = applyWrite(brain, { kind: "atlas.upsert", node: node("a2", "solo", "c", at(2)) }, at(2));
  assert.equal(floating.atlas.length, 2);
  assert.equal(floating.atlas[1].links.length, 0);
});

test("links survive deletion as written (no cascade); stale is a marker on the entry", () => {
  let brain = applyWrite(emptyBrain(), { kind: "atlas.upsert", node: node("a1", "one", "c", at(1)) }, at(1));
  brain = applyWrite(brain, { kind: "atlas.upsert", node: node("a2", "two", "c", at(2), ["a1"]) }, at(2));
  brain = applyWrite(brain, { kind: "delete", target: "atlas", id: "a1" }, at(3));
  // No cascade: the link to the deleted node stays as written; the agent tends it.
  assert.equal(brain.atlas.length, 1);
  assert.equal(brain.atlas[0].links.length, 1);
  assert.equal(brain.atlas[0].links[0], "a1");

  brain = applyWrite(brain, { kind: "atlas.stale", id: "a2", stale: true }, at(6));
  assert.equal(brain.atlas[0].stale, true);
  brain = applyWrite(brain, { kind: "atlas.stale", id: "a2", stale: false }, at(7));
  assert.equal(brain.atlas[0].stale, undefined);
  assert.ok(!("stale" in brain.atlas[0]), "a cleared stale mark removes the key, not a phantom undefined");

  // An update re-asserts the entry: the stale marker is collapse-time truth and is cleared.
  brain = applyWrite(brain, { kind: "atlas.stale", id: "a2", stale: true }, at(8));
  brain = applyWrite(brain, { kind: "atlas.upsert", node: node("a2", "two", "c", at(9), ["a1"], []) }, at(9));
  assert.equal(brain.atlas[0].stale, undefined);
});

test("an update keeps the mark the person placed, and drops the agent's own", () => {
  const entry = (text) => ({ id: "l1", kind: "note", text, status: "open", answer: null, createdAt: at(1), updatedAt: at(1) });
  for (const [author, kept] of [["user", { action: "archive", author: "user" }], ["agent", undefined]]) {
    let brain = applyWrite(emptyBrain(), { kind: "ledger.upsert", entry: entry("a") }, at(1));
    brain = applyWrite(brain, { kind: "atlas.upsert", node: node("a1", "one", "a", at(1), [], []) }, at(1));
    for (const [target, id] of [["ledger", "l1"], ["atlas", "a1"]]) brain = applyWrite(brain, { kind: "mark.set", target, id, action: "archive", author }, at(2));
    brain = applyWrite(brain, { kind: "ledger.upsert", entry: entry("b") }, at(3));
    brain = applyWrite(brain, { kind: "atlas.upsert", node: node("a1", "one", "b", at(3), [], []) }, at(3));
    assert.deepEqual([brain.ledger[0].text, brain.atlas[0].text], ["b", "b"], "the update is written");
    assert.deepEqual([brain.ledger[0].mark, brain.atlas[0].mark], [kept, kept], `the mark of the ${author}`);
  }
});

test("deleting an unknown record in any Brain layer throws", () => {
  for (const target of ["chat", "ledger", "atlas"]) {
    assert.throws(
      () => applyWrite(emptyBrain(), { kind: "delete", target, id: "ghost" }, at(1)),
      BrainError,
      `delete ${target} of unknown id`,
    );
  }
});


test("an unpin releases the item for the next collapse's sweep; a re-pin, a drop or the sweep take it back out", () => {
  const item = (id, pinned) => ({ id, text: `text of ${id}`, kind: "toolResult", createdAt: at(1), pinned });
  let brain = applyWrite(emptyBrain(), { kind: "ephemeral.pin", item: item("a", "agent") }, at(1));
  brain = applyWrite(brain, { kind: "ephemeral.pin", item: item("b", "agent") }, at(1));
  brain = applyWrite(brain, { kind: "ephemeral.pin", item: item("p", "user") }, at(1));
  assert.equal(brain.releasedEphemera, undefined, "nothing released: the field is absent, as in an older Brain");

  brain = applyWrite(brain, { kind: "ephemeral.unpin", id: "a", author: "agent" }, at(2));
  brain = applyWrite(brain, { kind: "ephemeral.unpin", id: "b" }, at(2));
  assert.deepEqual(brain.ephemera.map((pin) => pin.id), ["p"], "released items are not pinned");
  assert.deepEqual(brain.releasedEphemera.map((pin) => [pin.id, pin.text]), [["a", "text of a"], ["b", "text of b"]], "each keeps the text a sweep needs");
  assert.throws(() => applyWrite(brain, { kind: "ephemeral.unpin", id: "p", author: "agent" }, at(2)), BrainError, "the agent still cannot remove the person's pin");
  assert.equal(applyWrite(brain, { kind: "ephemeral.unpin", id: "a" }, at(2)).releasedEphemera.length, 2, "unpinning what is not pinned changes nothing");

  const repinned = applyWrite(brain, { kind: "ephemeral.pin", item: item("a", "agent") }, at(3));
  assert.deepEqual(repinned.releasedEphemera.map((pin) => pin.id), ["b"], "pinned again: carried, not swept");
  const dropped = applyWrite(brain, { kind: "ephemeral.unpin", id: "b", drop: true }, at(3));
  assert.deepEqual(dropped.releasedEphemera.map((pin) => pin.id), ["a"], "a drop forgets a released item too");
  const droppedPin = applyWrite(brain, { kind: "ephemeral.unpin", id: "p", drop: true }, at(3));
  assert.ok(!droppedPin.ephemera.some((pin) => pin.id === "p") && !droppedPin.releasedEphemera.some((pin) => pin.id === "p"), "a dropped pin is not released");
  const swept = applyWrite(brain, { kind: "ephemeral.released-swept" }, at(4));
  assert.equal("releasedEphemera" in swept, false, "the sweep empties the list to the older shape");
});
