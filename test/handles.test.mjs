import "./agent-reminder.mjs";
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

test("assigned handles are distinct, typed, and resolve to their records", () => {
  const handles = reconcileHandles(brainWith()).handles;
  const a = handleOf(handles, "chat", "chat-a");
  const b = handleOf(handles, "chat", "chat-b");
  const ledger = handleOf(handles, "ledger", "ledger-1");
  assert.match(a, /^C\d+$/);
  assert.match(b, /^C\d+$/);
  assert.notEqual(a, b);
  assert.match(ledger, /^L\d+$/);
  assert.equal(findByHandle(handles, a)?.id, "chat-a");
  assert.equal(findByHandle(handles, b)?.id, "chat-b");
  assert.equal(findByHandle(handles, ledger)?.id, "ledger-1");
  assert.equal(findByHandle(handles, "W9"), undefined);
});

test("reconcileHandles keeps existing handles, drops vanished records, numbers newcomers", () => {
  const brain = brainWith();
  brain.handles = reconcileHandles(brain).handles;
  const staleChatA = handleOf(brain.handles, "chat", "chat-a");
  const chatB = handleOf(brain.handles, "chat", "chat-b");

  // Delete chat-a; chat-b keeps its name and the old name stops resolving.
  brain.chat = brain.chat.filter((record) => record.id !== "chat-a");
  let next = reconcileHandles(brain);
  assert.equal(handleOf(next.handles, "chat", "chat-b"), chatB);
  assert.equal(findByHandle(next.handles, staleChatA), undefined);

  // A newcomer must not make a stale handle silently address another record.
  const withNew = { ...next, chat: [...next.chat, { id: "chat-c", author: "agent", text: "new", createdAt: at(40), updatedAt: at(40) }] };
  next = reconcileHandles(withNew);
  const chatC = handleOf(next.handles, "chat", "chat-c");
  assert.match(chatC, /^C\d+$/);
  assert.notEqual(chatC, staleChatA);
  assert.notEqual(chatC, chatB);
  assert.equal(findByHandle(next.handles, staleChatA), undefined);
});

