import assert from "node:assert/strict";
import test from "node:test";

import { emptyBrain } from "../dist/domain/records.js";
import { findByHandle, handleOf, reconcileHandles } from "../dist/domain/handles.js";

const at = (n) => 1_700_000_000_000 + n * 1_000;

function brainWith() {
  const brain = emptyBrain();
  brain.chat.push({ id: "chat-b", author: "agent", text: "later", createdAt: at(20), updatedAt: at(20) });
  brain.chat.push({ id: "chat-a", author: "user", text: "earlier", createdAt: at(10), updatedAt: at(10) });
  brain.ledger.push({ id: "ledger-1", kind: "goal", text: "goal", status: "open", answer: null, createdAt: at(30), updatedAt: at(30) });
  return brain;
}

test("a record keeps its handle, and a deleted record's number is never given to another", () => {
  let brain = reconcileHandles(brainWith());
  assert.deepEqual(brain.handles.entries.map((entry) => [entry.handle, entry.id]), [["C1", "chat-a"], ["C2", "chat-b"], ["L1", "ledger-1"]], "in the order they were made, whatever the order they are stored in");

  // The newest one goes: counting what is left, or the highest number left, would give C2 again.
  brain = reconcileHandles({ ...brain, chat: brain.chat.filter((record) => record.id !== "chat-b") });
  assert.equal(findByHandle(brain.handles, "C2"), undefined);
  brain = reconcileHandles({ ...brain, chat: [...brain.chat, { id: "chat-c", author: "agent", text: "new", createdAt: at(40), updatedAt: at(40) }] });
  assert.equal(handleOf(brain.handles, "chat", "chat-a"), "C1");
  assert.equal(handleOf(brain.handles, "chat", "chat-c"), "C3");
  assert.equal(findByHandle(brain.handles, "C2"), undefined);
});
