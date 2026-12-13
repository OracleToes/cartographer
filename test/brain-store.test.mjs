import "./agent-reminder.mjs";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { openBrain } from "../dist/runtime/brain-store.js";
import { handleOf } from "../dist/domain/handles.js";

function tempBrain() {
  const directory = mkdtempSync(join(tmpdir(), "carto-brain-"));
  return { path: join(directory, "brain.sqlite"), cleanup: () => rmSync(directory, { recursive: true, force: true }) };
}

const at = (n) => 1_700_000_000_000 + n * 1_000;
const chat = (id, text, createdAt) => ({ id, author: "user", text, createdAt, updatedAt: createdAt });

test("a fresh Brain opens empty, and a write survives reopening", async () => {
  const { path, cleanup } = tempBrain();
  try {
    const first = await openBrain(path);
    assert.equal((await first.read()).chat.length, 0);
    await first.apply({ kind: "chat.record", record: chat("c1", "remember this", at(1)) }, at(1));
    await first.close();

    const second = await openBrain(path);
    const brain = await second.read();
    assert.equal(brain.chat.length, 1);
    assert.equal(brain.chat[0].text, "remember this");
    assert.equal(handleOf(brain.handles, "chat", "c1"), "C1");
    await second.close();
  } finally {
    cleanup();
  }
});

test("structured book edits validate JSON and reject concurrent changes", async () => {
  const { path, cleanup } = tempBrain();
  const store = await openBrain(path);
  try {
    const node = { id: "a1", title: "old", text: "detail", links: [], attachments: [], createdAt: at(1), updatedAt: at(1) };
    const entry = { id: "l1", kind: "question", text: "question", status: "open", answer: null, createdAt: at(1), updatedAt: at(1) };
    await store.apply({ kind: "atlas.upsert", node }, at(1));
    await store.apply({ kind: "ledger.upsert", entry }, at(1));
    const original = { kind: "atlas", value: (await store.read()).atlas[0] };
    const updated = { ...original.value, title: "new", attachments: [{ kind: "file", path: "src/a.ts" }] };
    await store.editBookRecord(original, JSON.stringify(updated), at(2));
    assert.equal((await store.read()).atlas[0].title, "new");
    assert.equal((await store.read()).atlas[0].updatedAt, at(2));
    await assert.rejects(store.editBookRecord(original, JSON.stringify(updated), at(3)), /changed or disappeared/);
    const ledger = { kind: "ledger", value: (await store.read()).ledger[0] };
    await assert.rejects(store.editBookRecord(ledger, "{", at(2)), SyntaxError);
    await assert.rejects(store.editBookRecord(ledger, JSON.stringify({ ...entry, status: "broken" }), at(2)), /Invalid ledger/);
    await assert.rejects(store.editBookRecord(ledger, JSON.stringify({ ...entry, id: "other" }), at(2)), /id and createdAt/);
    await assert.rejects(store.editBookRecord(ledger, JSON.stringify({ ...entry, createdAt: at(2) }), at(2)), /id and createdAt/);
    await assert.rejects(store.editBookRecord(ledger, JSON.stringify({ ...entry, mark: { action: "delete", author: "user" } }), at(2)), /mark controls/);
    assert.deepEqual((await store.read()).ledger[0], ledger.value, "rejected edits leave the record intact");
    await store.editBookRecord(ledger, JSON.stringify({ ...entry, status: "answered", answer: { text: "yes" } }), at(3));
    assert.equal((await store.read()).ledger[0].answer.text, "yes");
    await store.applyRecordAction({ kind: "ledger", id: "l1", action: "archive", generation: "g", now: at(4) });
    const archived = (await store.readArchive()).items[0];
    await store.editArchivedRecord(archived, JSON.stringify({ ...archived.record.value, text: "archived change" }), at(5));
    assert.equal((await store.readArchive()).items[0].record.value.text, "archived change");
    await assert.rejects(store.editArchivedRecord(archived, JSON.stringify(archived.record.value), at(6)), /changed or disappeared/);
    await store.applyArchive({ kind: "restore", id: archived.id });
    assert.equal((await store.read()).ledger[0].text, "archived change");
  } finally { await store.close(); cleanup(); }
});

test("Chat and pinned work edits validate, preserve identities, and reject stale originals", async () => {
  const { path, cleanup } = tempBrain();
  const store = await openBrain(path);
  try {
    const record = chat("chat-one", "old", at(1));
    await store.apply({ kind: "chat.record", record }, at(1));
    await store.editBookRecord({ kind: "chat", value: record }, JSON.stringify({ ...record, text: "new" }), at(2));
    assert.equal((await store.read()).chat[0].text, "new");
    await assert.rejects(store.editBookRecord({ kind: "chat", value: record }, JSON.stringify(record), at(3)), /changed or disappeared/);
    const updated = (await store.read()).chat[0];
    await assert.rejects(store.editBookRecord({ kind: "chat", value: updated }, JSON.stringify({ ...updated, author: "agent" }), at(3)), /author cannot/);
    const pin = { id: "pin", kind: "toolCall", text: 'read {"path":"old"}', createdAt: at(1), pinned: "user", entity: { callId: "call" } };
    await store.apply({ kind: "ephemeral.pin", item: pin }, at(1));
    await assert.rejects(store.editPinnedEphemeral(pin, "[]"), /JSON object/);
    await store.editPinnedEphemeral(pin, '{"path":"new"}');
    assert.deepEqual((await store.read()).ephemera[0], { ...pin, text: 'read {"path":"new"}' });
    await assert.rejects(store.editPinnedEphemeral(pin, "{}"), /changed or disappeared/);
    const readPin = { ...pin, id: "result", kind: "readResult", text: "data", entity: { callId: "call", path: "src/file" } };
    await store.apply({ kind: "ephemeral.pin", item: readPin }, at(1));
    await assert.rejects(store.editPinnedEphemeral(readPin, "new"), /source file/);
  } finally { await store.close(); cleanup(); }
});

test("archived tool calls edit JSON arguments while preserving restore identity", async () => {
  const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai/providers/faux");
  const { archivedEphemeralText } = await import("../dist/domain/archive-editor.js");
  const { path, cleanup } = tempBrain();
  const store = await openBrain(path);
  try {
    const model = [fauxAssistantMessage([fauxToolCall("read", { path: "old" }, { id: "call-a" })], { stopReason: "toolUse" })];
    await store.archiveEphemeral({ id: "item", layer: "ephemeral", ephemeral: { kind: "toolCall", text: 'read {"path":"old"}', model } }, "g", at(1));
    const item = (await store.readArchive()).items[0];
    assert.match(archivedEphemeralText(item), /old/);
    await assert.rejects(store.editArchivedEphemeral(item, "[]"), /JSON object/);
    await store.editArchivedEphemeral(item, '{"path":"new"}');
    const updated = (await store.readArchive()).items[0];
    assert.equal(updated.ephemeral.text, 'read {"path":"new"}');
    assert.equal(updated.ephemeral.model[0].content[0].id, "call-a");
    assert.equal(updated.ephemeral.model[0].content[0].arguments.path, "new");
  } finally { await store.close(); cleanup(); }
});

test("signed, malformed, or restore-pending archived work cannot be edited", async () => {
  const { fauxAssistantMessage, fauxToolCall } = await import("@earendil-works/pi-ai/providers/faux");
  const { editArchivedEphemeral } = await import("../dist/domain/archive-editor.js");
  const { path, cleanup } = tempBrain();
  const store = await openBrain(path);
  try {
    const cases = [
      { id: "signed-thought", kind: "reasoning", part: { type: "thinking", thinking: "private", thinkingSignature: "signature" } },
      { id: "redacted-thought", kind: "reasoning", part: { type: "thinking", thinking: "private", redacted: true } },
      { id: "signed-call", kind: "toolCall", part: { ...fauxToolCall("read", { path: "old" }, { id: "call-a" }), thoughtSignature: "signature" } },
    ];
    for (const { id, kind, part } of cases) {
      await store.archiveEphemeral({ id, layer: "ephemeral", ephemeral: { kind, text: "original", model: [fauxAssistantMessage([part])] } }, "g", at(1));
    }
    const before = await store.readArchive();
    for (const item of before.items) {
      await assert.rejects(store.editArchivedEphemeral(item, '{}'), /signed|redacted/i);
    }
    assert.deepEqual(await store.readArchive(), before, "refused edits do not alter signed payloads");
    assert.throws(() => editArchivedEphemeral({ ...before.items[0], restorePending: true }, "changed"), /cannot be edited/);

    // A result paired with the wrong call cannot safely be edited for restore.
    const call = fauxAssistantMessage([fauxToolCall("read", { path: "old" }, { id: "call-a" })], { stopReason: "toolUse" });
    const result = { role: "toolResult", toolCallId: "call-b", toolName: "read", content: [{ type: "text", text: "original result" }], isError: false, timestamp: at(1) };
    await store.archiveEphemeral({ id: "bad-pair", layer: "ephemeral", ephemeral: { kind: "readResult", text: "original result", model: [call, result] } }, "g", at(1));
    const withMalformed = await store.readArchive();
    const malformed = withMalformed.items.find((item) => item.id === "bad-pair");
    await assert.rejects(store.editArchivedEphemeral(malformed, "replacement"), /pairing/);
    assert.deepEqual(await store.readArchive(), withMalformed, "an invalid call/result pair remains intact for recovery");
  } finally { await store.close(); cleanup(); }
});

test("compaction preserves live records and deletion across reopening", async () => {
  const { path, cleanup } = tempBrain();
  try {
    const store = await openBrain(path);
    await store.apply({ kind: "chat.record", record: chat("c1", "ephemeral", at(1)) }, at(1));
    await store.apply({ kind: "chat.record", record: chat("c2", "remembered", at(1)) }, at(1));
    await store.apply({ kind: "delete", target: "chat", id: "c1" }, at(2));
    await store.compact();
    await store.close();

    const again = await openBrain(path);
    const records = (await again.read()).chat;
    assert.deepEqual(records.map((record) => record.text), ["remembered"], "only the undeleted record survives");
    await again.close();
  } finally {
    cleanup();
  }
});

test("applying a record's mark now moves it to the archive or deletes it, in one step", async () => {
  // §4.1: applying an action now is the mark's own application. An archived
  // record leaves the Brain and is in the archive — moved, not copied — and a
  // deleted one leaves the Brain and goes nowhere. A record that is not there
  // changes nothing: the person may have acted on it a moment ago.
  const { path, cleanup } = tempBrain();
  try {
    const store = await openBrain(path);
    await store.apply({ kind: "chat.record", record: chat("c1", "keep me in the archive", at(1)) }, at(1));
    await store.apply({ kind: "chat.record", record: chat("c2", "gone for good", at(2)) }, at(2));

    const archived = await store.applyRecordAction({ kind: "chat", id: "c1", action: "archive", generation: "gen-now", now: at(3) });
    assert.equal(archived.found, true);
    assert.equal(archived.brain.chat.length, 1, "the archived record is not in the Brain any more");
    const items = (await store.readArchive()).items;
    assert.equal(items.length, 1);
    assert.equal(items[0].record?.kind, "chat");
    assert.equal(items[0].record?.value.text, "keep me in the archive");
    assert.equal(items[0].sweptAtGeneration, "gen-now");

    const deleted = await store.applyRecordAction({ kind: "chat", id: "c2", action: "delete", generation: "gen-now", now: at(4) });
    assert.equal(deleted.found, true);
    assert.equal(deleted.brain.chat.length, 0, "a deleted record is gone, not archived");
    assert.equal((await store.readArchive()).items.length, 1, "a delete archives nothing");

    const missing = await store.applyRecordAction({ kind: "chat", id: "c2", action: "archive", generation: "gen-now", now: at(5) });
    assert.equal(missing.found, false);
    assert.equal((await store.readArchive()).items.length, 1, "and a record that is not there changes nothing");

    // The person's apply-now archive of a Chat record they pinned: the pin
    // moves onto the archive item, and a restore brings the record back unpinned (§3.2, §3.3).
    await store.apply({ kind: "chat.record", record: chat("c3", "pinned, then archived", at(6)) }, at(6));
    await store.apply({ kind: "chat.pin", id: "c3", pinned: true }, at(6));
    await store.applyRecordAction({ kind: "chat", id: "c3", action: "archive", generation: "gen-now", now: at(7) });
    const pinnedItem = (await store.readArchive()).items.find((item) => item.id === "record:chat:c3");
    assert.equal(pinnedItem?.pinned, "user", "the archive item carries the person's pin");
    assert.equal(pinnedItem.record?.value.pinned, undefined, "the archived record itself does not");
    await store.applyArchive({ kind: "restore", id: pinnedItem.id });
    const restored = (await store.read()).chat.find((record) => record.id === "c3");
    assert.equal(restored?.text, "pinned, then archived", "the restore put the record back");
    assert.equal(restored.pinned, undefined, "unpinned");

    await store.close();
  } finally {
    cleanup();
  }
});

test("a corrupt Brain document throws; it never reads as empty", async () => {
  const { path, cleanup } = tempBrain();
  try {
    const store = await openBrain(path);
    await store.close();
    writeFileSync(path, "not a sqlite database");
    await assert.rejects(openBrain(path));
  } finally {
    cleanup();
  }
});
