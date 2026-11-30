import "./agent-reminder.mjs";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { openNodeSqliteDatabase } from "@earendil-works/chord/sqlite/node";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { Harness, createRegistry } from "@earendil-works/pi-durable";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider } from "@earendil-works/pi-ai/providers/faux";

import { openBrain, inspectDelegateChildArchiveReceipts } from "../dist/runtime/brain-store.js";
import { prepareReturnSweepRecords } from "../dist/runtime/delegate-sweep-records.js";
import { prepareBoundReturnSweep, prepareChildInputArchive } from "../dist/runtime/delegate-sweep-reconcile.js";
import { delegateReturnChat, DelegationDoc, DelegateMainBarrierDoc, prepareDelegation, startDelegation, returnDelegation } from "../dist/runtime/delegation-record.js";
import { DelegateInputCheckpointDoc } from "../dist/runtime/delegate-inputs.js";
import { DelegateChildArchiveMarkerDoc, DelegateInputReplayDoc, clearedInputReplay, markDelegateChildArchive, stageNextDelegateInput, stageNextMainInputWithChildArchive } from "../dist/runtime/delegate-input-replay.js";
import { delegateSweepDigest } from "../dist/runtime/delegate-source-seal.js";
import { projectionBytesDigest, snapshotBytes, writeSnapshot } from "../dist/runtime/projection-files.js";
import { generationPaths, readStoredDelegation, recoverCollapse } from "../dist/runtime/collapse.js";
import { acknowledgeDelegationReturn, admitDelegationReturn, admitDelegationReturnWithChildArchive, DelegateChildReturnAnswerDoc, persistDelegationAnswerWithChildArchive, placeDelegationTransfer, prepareDelegationDestinationWithChildArchive, preserveAcknowledgedChildCheckpoint, preserveAcknowledgedChildHandoff, recordDelegationAnswerWithChildArchive, restoreAcknowledgedChildCheckpoint, restoreAcknowledgedChildHandoff, restoreAcknowledgedChildReturn, restoreDelegateChildRecovery, retainDelegateChildRecovery, verifyDelegateChildRecovery } from "../dist/runtime/delegate-return.js";
import { createDelegateMainBarrier } from "../dist/runtime/delegate-barrier.js";
import { projectContext } from "../dist/domain/projection.js";
import { applyWrite } from "../dist/domain/brain.js";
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

test("legacy child dispositions gain a private recovery column without changing their receipt", async () => {
  const { path, cleanup } = tempBrain();
  const receipt = { source: "gen-source", destination: "gen-next", handoffId: "legacy", sourceSweepDigest: "a".repeat(64), checkpointDigest: "b".repeat(64), childArchiveDigest: "c".repeat(64) };
  try {
    const legacy = await openNodeSqliteDatabase(path);
    await legacy.exec("CREATE TABLE delegate_child_archive_receipt (source TEXT PRIMARY KEY, destination TEXT NOT NULL UNIQUE, document TEXT NOT NULL)");
    await legacy.run("INSERT INTO delegate_child_archive_receipt (source, destination, document) VALUES (?, ?, ?)", receipt.source, receipt.destination, JSON.stringify(receipt));
    await legacy.close();
    assert.deepEqual(await inspectDelegateChildArchiveReceipts(path), [receipt]);
    const store = await openBrain(path);
    try {
      assert.deepEqual(await store.readDelegateChildArchiveReceipts(), [receipt]);
      assert.equal(await store.readDelegateChildRecovery(receipt.destination), undefined);
      await assert.rejects(store.beginCollapse("gen-other", "gen-later"), /protects the archive from collapse/);
    } finally { await store.close(); }
    assert.deepEqual(await inspectDelegateChildArchiveReceipts(path), [receipt]);
  } finally { cleanup(); }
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

test("delete is single-step and stays deleted across reopening", async () => {
  const { path, cleanup } = tempBrain();
  try {
    const store = await openBrain(path);
    await store.apply({ kind: "chat.record", record: chat("c1", "ephemeral", at(1)) }, at(1));
    await store.apply({ kind: "delete", target: "chat", id: "c1" }, at(2));
    await store.compact();
    await store.close();

    const again = await openBrain(path);
    assert.equal((await again.read()).chat.length, 0);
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

    await store.close();
  } finally {
    cleanup();
  }
});

test("return record planning matches the Brain sweep and refuses overwriting archive or restored records", async () => {
  const { path, cleanup } = tempBrain();
  const store = await openBrain(path);
  try {
    await store.apply({ kind: "chat.record", record: chat("old", "restore me", at(1)) }, at(1));
    await store.applyRecordAction({ kind: "chat", id: "old", action: "archive", generation: "gen-old", now: at(2) });
    await store.applyArchive({ kind: "mark", id: "record:chat:old", action: "restore", author: "user" });
    await store.archiveEphemeral({ id: "past-work", layer: "ephemeral", ephemeral: { kind: "personMessage", text: "later" } }, "gen-old", at(2));
    await store.applyArchive({ kind: "mark", id: "past-work", action: "restore", author: "user" });
    for (const id of ["archive", "delete"]) {
      await store.apply({ kind: "chat.record", record: chat(id, id, at(3)) }, at(3));
      await store.apply({ kind: "mark.set", target: "chat", id, action: id, author: "user" }, at(4));
    }
    const expected = { brain: await store.read(), archive: await store.readArchive() };
    const incoming = [{ id: "live-work", layer: "ephemeral", ephemeral: { kind: "plainText", text: "delegate work" } }];
    const original = structuredClone(expected);
    const plan = prepareReturnSweepRecords(expected.brain, expected.archive, incoming, [], at(5));
    assert.deepEqual(expected, original, "planning does not mutate either snapshot");
    assert.deepEqual(plan.nextBrain.chat.map((record) => record.id), ["old"]);
    assert.ok(plan.incoming.some((item) => item.id === "record:chat:archive" && item.record.value.mark === undefined));
    assert.ok(!plan.incoming.some((item) => item.id === "record:chat:delete"));
    assert.deepEqual(plan.pendingEphemeralRestores.map((item) => item.id), ["past-work"]);
    assert.throws(() => prepareReturnSweepRecords(expected.brain, expected.archive, [incoming[0], incoming[0]], [], at(5)), /archive identity conflicts/);
    assert.throws(() => prepareReturnSweepRecords(expected.brain, expected.archive, [{ ...incoming[0], id: "past-work" }], [], at(5)), /archive identity conflicts/);
    const colliding = structuredClone(expected.brain);
    colliding.chat.push(chat("old", "different", at(1)));
    assert.throws(() => prepareReturnSweepRecords(colliding, expected.archive, incoming, [], at(5)), /restore conflicts with the Brain/);
    const repeated = structuredClone(expected.brain);
    repeated.chat.push(repeated.chat[0]);
    assert.throws(() => prepareReturnSweepRecords(repeated, expected.archive, incoming, [], at(5)), /Ambiguous Brain record/);
    await store.beginCollapse("gen-source", "gen-next");
    const change = { source: "gen-source", generation: "gen-next", expected, writes: plan.writes, incoming: plan.incoming, now: at(5) };
    await assert.rejects(store.applyCollapse({ ...change, destinationHeadDigest: "invalid" }), /Invalid collapse destination head receipt/);
    assert.deepEqual(await store.read(), expected.brain, "a bad head receipt rolls back the sweep");
    assert.equal((await store.readCollapseJournal()).committed, false);
    assert.equal(await store.readCollapseHead(), undefined);
    const applied = await store.applyCollapse({ ...change, destinationHeadDigest: "a".repeat(64) });
    assert.deepEqual(await store.readCollapseHead(), { generation: "gen-next", digest: "a".repeat(64) });
    assert.deepEqual(applied.brain, plan.nextBrain);
    assert.deepEqual(applied.restored, plan.restored);
    assert.equal(applied.archive.items.find((item) => item.id === "past-work").restorePending, true);
    assert.ok(applied.archive.items.some((item) => item.id === "record:chat:archive"));
    assert.ok(applied.archive.items.some((item) => item.id === "live-work"));
  } finally { await store.close(); cleanup(); }
});

test("captured return sweep binds the transaction and projection without authorizing deletion", async () => {
  const { path, cleanup } = tempBrain();
  let store = await openBrain(path);
  try {
    const expected = { brain: await store.read(), archive: await store.readArchive() };
    const handoff = { active: null };
    prepareDelegation(handoff, { id: "delegate:binding", role: "capture", instruction: "Inspect", doneWhen: "Report" });
    startDelegation(handoff, "delegate:binding", 2);
    returnDelegation(handoff, "delegate:binding", { kind: "person-ended", reason: "stop" });
    const stored = {
      documentId: 1, revision: 1, content: JSON.stringify(handoff),
      inputCheckpoint: { documentId: 2, revision: 1, content: JSON.stringify({ handoffId: "delegate:binding", inputs: [] }),
        barrier: { documentId: 3, revision: 1, content: JSON.stringify({ sourceId: "delegate:binding", admittedId: null, submissionId: null }) } },
    };
    const sourceSeal = { version: 1, algorithm: "sha256", source: "gen-source", digest: "a".repeat(64) };
    const projection = projectContext(expected.brain, new Map(), "Person");
    const binding = { sourceSeal, sourceHeadDigest: "b".repeat(64), stored, sourceSubmissions: [], expected, writes: [], incoming: [], projection, now: at(1) };
    const captured = { ...binding, sourceSweepDigest: delegateSweepDigest(binding), returnChat: undefined };
    const prepared = prepareBoundReturnSweep(captured, "gen-next");
    const change = prepared.change;
    const transfer = change.delegationTransfer;
    const bytes = snapshotBytes("gen-next", projection, binding.now);
    assert.deepEqual(prepared.snapshot, bytes);
    assert.equal(change.destinationHeadDigest, projectionBytesDigest(bytes.markdown, bytes.sidecar));
    assert.throws(() => prepareBoundReturnSweep(captured, "gen-source"), /Invalid bound return sweep/);
    assert.throws(() => prepareBoundReturnSweep({ ...captured, incoming: [{ id: "changed", layer: "ephemeral" }] }, "gen-next"), /differs from its captured plan/);
    const mutable = structuredClone(captured);
    const detached = prepareBoundReturnSweep(mutable, "gen-next");
    mutable.projection.text = "later mutation";
    assert.equal(detached.change.delegateProjection.text, projection.text);
    await store.beginCollapse(change.source, change.generation);
    await assert.rejects(store.applyCollapse({ ...change, incoming: [{ id: "injected", layer: "ephemeral" }] }), /differs from its captured plan/);
    await assert.rejects(store.applyCollapse({ ...change, now: at(2) }), /differs from its captured plan/);
    await assert.rejects(store.applyCollapse({ ...change, delegateProjection: { ...projection, text: "changed" } }), /differs from its captured plan/);
    await assert.rejects(store.applyCollapse({ ...change, destinationHeadDigest: "c".repeat(64) }), /Incomplete delegate sweep binding/);
    await assert.rejects(store.applyCollapse({ ...change, delegationTransfer: { ...transfer, sourceHeadDigest: "d".repeat(64) } }), /differs from its captured plan/);
    await assert.rejects(store.applyCollapse({ ...change, delegationTransfer: { ...transfer, sourceSubmissions: [{ id: 1, conversationId: 1, type: "continue", status: "unanswered", reason: "faulted" }] } }), /differs from its captured plan/);
    const reported = structuredClone(handoff);
    reported.active.result = { kind: "delegate", report: { status: "done", findings: "found", changes: "none", checks: "none", uncertainty: "none", remaining: "none", mainMessage: "Report" } };
    await assert.rejects(store.applyCollapse({ ...change, delegationTransfer: { ...transfer, content: JSON.stringify(reported) } }), /return Chat is missing/);
    await assert.rejects(store.applyCollapse({ ...change, delegationTransfer: { ...transfer, sourceSweepDigest: undefined } }), /no captured sweep binding/);
    assert.equal((await store.readCollapseJournal()).committed, false);
    assert.deepEqual(await store.read(), expected.brain);
    await store.applyCollapse(change);
    await store.close();
    store = await openBrain(path);
    assert.deepEqual(await store.readDelegationTransfer(), transfer);
    assert.deepEqual(await store.readCollapseHead(), { generation: "gen-next", digest: change.destinationHeadDigest });
    const database = await openNodeSqliteDatabase(path);
    try {
      await database.run("UPDATE collapse_head SET digest = ? WHERE id = 1", "d".repeat(64));
      await assert.rejects(store.recoverCollapseJournal(async () => { throw new Error("must not reach cleanup"); }), /destination receipt conflict/);
      assert.equal((await store.readCollapseJournal()).committed, true);
      await database.run("UPDATE collapse_head SET digest = ? WHERE id = 1", change.destinationHeadDigest);
    } finally { await database.close(); }
    const root = dirname(path);
    writeSnapshot(root, "gen-source", projection, binding.now);
    writeSnapshot(root, "gen-next", projection, binding.now);
    const sourceFiles = generationPaths(root, "gen-source");
    const destinationFiles = generationPaths(root, "gen-next");
    const sourceDb = await openNodeSqliteDatabase(sourceFiles.store); await sourceDb.close();
    const destinationDb = await openNodeSqliteDatabase(destinationFiles.store); await destinationDb.close();
    const sidecar = readFileSync(destinationFiles.sidecar);
    writeFileSync(destinationFiles.sidecar, "tampered");
    await assert.rejects(recoverCollapse(root, store), /destination projection changed/);
    assert.equal((await store.readCollapseJournal()).committed, true);
    assert.equal(existsSync(sourceFiles.store), true);
    assert.equal(existsSync(destinationFiles.store), true);
    writeFileSync(destinationFiles.sidecar, sidecar);
    await store.recoverCollapseJournal(async (journal, retained) => {
      assert.equal(journal.committed, true);
      assert.equal(retained.sourceSweepDigest, transfer.sourceSweepDigest);
    });
    await store.acknowledgeDelegationTransfer(transfer);
    const terminals = [
      { id: 10, conversationId: 1, type: "write", status: "unanswered", reason: "aborted", detail: { explanation: "not placed" } },
      { id: 11, conversationId: 2, type: "continue", status: "unanswered", reason: "faulted", detail: "provider failed" },
    ];
    const expectedAgain = { brain: await store.read(), archive: await store.readArchive() };
    const bindingAgain = { ...binding, sourceSubmissions: terminals, expected: expectedAgain };
    const transferAgain = { ...transfer, sourceSubmissions: terminals, sourceSweepDigest: delegateSweepDigest(bindingAgain) };
    await store.beginCollapse(change.source, change.generation);
    await store.applyCollapse({ ...change, expected: expectedAgain, delegationTransfer: transferAgain });
    await store.close();
    store = await openBrain(path);
    assert.deepEqual((await store.readDelegationTransfer()).sourceSubmissions, terminals);
    const evidence = { source: "gen-source", handoffId: "delegate:binding", sourceSweepDigest: transferAgain.sourceSweepDigest, submissions: terminals };
    assert.deepEqual(await store.readDelegateSubmissionEvidence(), [evidence]);
    const evidenceDb = await openNodeSqliteDatabase(path);
    try {
      const changed = structuredClone(evidence);
      changed.submissions[0].detail.explanation = "changed";
      await evidenceDb.run("UPDATE delegate_submission_evidence SET document = ? WHERE source = ?", JSON.stringify(changed), evidence.source);
      await assert.rejects(store.recoverCollapseJournal(async () => { throw new Error("must not reach cleanup"); }), /evidence is missing or changed/);
      await evidenceDb.run("DELETE FROM delegate_submission_evidence WHERE source = ?", evidence.source);
      await assert.rejects(store.recoverCollapseJournal(async () => { throw new Error("must not reach cleanup"); }), /evidence is missing or changed/);
      await evidenceDb.run("INSERT INTO delegate_submission_evidence (source, document) VALUES (?, ?)", evidence.source, JSON.stringify(evidence));
    } finally { await evidenceDb.close(); }
    await assert.rejects(recoverCollapse(root, store), /evidence requires generation preservation/);
    assert.equal(existsSync(sourceFiles.store), true);
    // Simulate a future independently safe resolution of the journal. This
    // test-only mutation is not a production cleanup or resolution path.
    const beforeAck = await openNodeSqliteDatabase(path);
    try {
      await beforeAck.run("DELETE FROM collapse_journal WHERE id = 1");
      await beforeAck.run("DELETE FROM delegate_submission_evidence WHERE source = ?", evidence.source);
      await assert.rejects(store.acknowledgeDelegationTransfer(transferAgain), /evidence is missing or changed/);
      assert.deepEqual(await store.readDelegationTransfer(), transferAgain);
      await beforeAck.run("INSERT INTO delegate_submission_evidence (source, document) VALUES (?, ?)", evidence.source, JSON.stringify(evidence));
    } finally { await beforeAck.close(); }
    await store.acknowledgeDelegationTransfer(transferAgain);
    assert.equal(await store.readDelegationTransfer(), undefined);
    const repeatedExpected = { brain: await store.read(), archive: await store.readArchive() };
    const repeatedTransfer = { ...transferAgain, sourceSweepDigest: delegateSweepDigest({ ...bindingAgain, expected: repeatedExpected }) };
    await assert.rejects(store.beginCollapse(change.source, change.generation), /evidence already exists/);
    await assert.rejects(store.beginCollapse("gen-other", evidence.source), /evidence already exists/);
    assert.equal(await store.readCollapseJournal(), undefined);
    // Simulate journals reserved by older code: neither source cleanup after a
    // commit nor destination cleanup before a commit may reach the callback.
    const legacy = await openNodeSqliteDatabase(path);
    try {
      for (const [source, destination, committed] of [[evidence.source, "gen-next", 1], ["gen-other", evidence.source, 0]]) {
        await legacy.run("INSERT INTO collapse_journal (id, source, destination, owner_pid, committed) VALUES (1, ?, ?, ?, ?)", source, destination, process.pid, committed);
        await assert.rejects(store.recoverCollapseJournal(async () => { throw new Error("must not reach cleanup"); }), /evidence requires generation preservation/);
        assert.equal((await store.readCollapseJournal()).committed, Boolean(committed));
        await legacy.run("DELETE FROM collapse_journal WHERE id = 1");
      }
      await legacy.run("INSERT INTO collapse_journal (id, source, destination, owner_pid, committed) VALUES (1, ?, ?, ?, 0)", change.source, change.generation, process.pid);
      await assert.rejects(store.applyCollapse({ ...change, expected: repeatedExpected, delegationTransfer: repeatedTransfer }), /evidence already exists/);
      await assert.rejects(store.applyCollapse({ source: change.source, generation: change.generation, expected: repeatedExpected, writes: [], incoming: [], now: at(2) }), /evidence already exists/);
      assert.equal((await store.readCollapseJournal()).committed, false);
      await legacy.run("DELETE FROM collapse_journal WHERE id = 1");
      await legacy.run("INSERT INTO collapse_journal (id, source, destination, owner_pid, committed) VALUES (1, ?, ?, ?, 0)", "gen-other", evidence.source, process.pid);
      await assert.rejects(store.applyCollapse({ source: "gen-other", generation: evidence.source, expected: repeatedExpected, writes: [], incoming: [], now: at(2) }), /evidence already exists/);
      await legacy.run("DELETE FROM collapse_journal WHERE id = 1");
    } finally { await legacy.close(); }
    assert.deepEqual(await store.readDelegateSubmissionEvidence(), [evidence]);
    await store.beginCollapse("gen-next", "gen-later");
    await store.applyCollapse({ source: "gen-next", generation: "gen-later", expected: { brain: await store.read(), archive: await store.readArchive() }, writes: [], incoming: [], now: at(2) });
    await store.recoverCollapseJournal(async () => {});
    await store.close();
    store = await openBrain(path);
    assert.deepEqual(await store.readDelegateSubmissionEvidence(), [evidence]);
  } finally { await store.close(); cleanup(); }
});

test("a bound sweep atomically archives child inputs and their Chat without sending them to main", async () => {
  const { path, cleanup } = tempBrain();
  let store = await openBrain(path);
  try {
    const person = chat("child-chat", "pending", at(1));
    await store.apply({ kind: "chat.record", record: person }, at(1));
    const expected = { brain: await store.read(), archive: await store.readArchive() };
    const handoff = { active: null };
    prepareDelegation(handoff, { id: "delegate:child", role: "capture", instruction: "Inspect", doneWhen: "Report" });
    startDelegation(handoff, "delegate:child", 2);
    returnDelegation(handoff, "delegate:child", { kind: "person-ended", reason: "" });
    const content = [{ type: "text", text: "pending" }, { type: "image", data: "YQ==", mimeType: "image/png" }];
    const checkpoint = { handoffId: "delegate:child", inputs: [
      { submissionId: 3, conversationId: 1, placement: "queued", whenBusy: "followUp", content: "main pending", entry: { kind: "pi.user" } },
      { submissionId: 7, conversationId: 2, placement: "queued", whenBusy: "steer", content, entry: { kind: "carto.user", data: { chatRecordId: person.id } } },
      { submissionId: 8, conversationId: 1, placement: "queued", whenBusy: "steer", content: "main after child", entry: { kind: "pi.user" } },
    ] };
    const links = [
      { submissionId: 3, conversationId: 1, placement: "queued", status: "queued", entryId: null, active: false, contentVerified: true },
      { submissionId: 7, conversationId: 2, placement: "queued", status: "unanswered", entryId: null, active: false, contentVerified: false },
      { submissionId: 8, conversationId: 1, placement: "queued", status: "queued", entryId: null, active: false, contentVerified: true },
    ];
    const input = prepareChildInputArchive(checkpoint, links, "gen-source", at(1))[0];
    const incoming = [input, { id: "record:chat:child-chat", layer: "record", record: { kind: "chat", value: person } }];
    const writes = [{ write: { kind: "delete", target: "chat", id: person.id }, now: at(1) }];
    const projection = projectContext(applyWrite(expected.brain, writes[0].write, at(1)), new Map(), "Person");
    const terminals = [{ id: 7, conversationId: 2, type: "input", status: "unanswered", reason: "aborted" }];
    const stored = { documentId: 1, revision: 1, content: JSON.stringify(handoff), inputCheckpoint: {
      documentId: 2, revision: 1, content: JSON.stringify(checkpoint), barrier: { documentId: 3, revision: 1, content: JSON.stringify({ sourceId: "delegate:child", admittedId: null, submissionId: null }) },
    } };
    const binding = { sourceSeal: { version: 1, algorithm: "sha256", source: "gen-source", digest: "a".repeat(64) }, sourceHeadDigest: "b".repeat(64),
      stored, sourceSubmissions: terminals, expected, writes, incoming, projection, now: at(1) };
    const captured = { ...binding, sourceSweepDigest: delegateSweepDigest(binding), returnChat: undefined };
    const { change } = prepareBoundReturnSweep(captured, "gen-next");
    const absent = { ...binding, incoming: [incoming[1]] };
    assert.throws(() => prepareBoundReturnSweep({ ...captured, ...absent, sourceSweepDigest: delegateSweepDigest(absent) }, "gen-next"), /Child input archive is incomplete/);
    await store.beginCollapse("gen-source", "gen-next");
    await assert.rejects(store.applyCollapse({ ...change, incoming: absent.incoming, delegationTransfer: { ...change.delegationTransfer, sourceSweepDigest: delegateSweepDigest(absent) } }), /Child input archive is incomplete/);
    const altered = structuredClone(binding); altered.incoming[0].ephemeral.model[0].content[0].text = "changed";
    await assert.rejects(store.applyCollapse({ ...change, incoming: altered.incoming, delegationTransfer: { ...change.delegationTransfer, sourceSweepDigest: delegateSweepDigest(altered) } }), /differs from its checkpoint/);
    const noMove = { ...binding, writes: [] };
    await assert.rejects(store.applyCollapse({ ...change, writes: [], delegationTransfer: { ...change.delegationTransfer, sourceSweepDigest: delegateSweepDigest(noMove) } }), /Child input Chat archive conflicts/);
    assert.deepEqual(await store.read(), expected.brain);
    assert.deepEqual(await store.readArchive(), expected.archive);
    await assert.rejects(store.applyCollapse({ ...change, delegationTransfer: { ...change.delegationTransfer, childArchiveDigest: "a".repeat(64) } }), /must be computed by Brain/);
    await store.applyCollapse(change);
    await store.close(); store = await openBrain(path);
    assert.equal((await store.read()).chat.length, 0);
    const archived = await store.readArchive();
    assert.deepEqual(archived.items.find((item) => item.id === input.id).ephemeral.model[0].content, content);
    assert.deepEqual(archived.items.find((item) => item.id === incoming[1].id).record.value, person);
    assert.deepEqual((await store.readChat()).map((record) => record.id), [person.id]);
    const transfer = await store.readDelegationTransfer();
    assert.match(transfer.childArchiveDigest, /^[0-9a-f]{64}$/);
    const protectedInput = archived.items.find((item) => item.id === input.id);
    const protectedChat = archived.items.find((item) => item.id === incoming[1].id);
    // The pending transfer already protects its sweep, even before placement.
    await assert.rejects(store.applyArchive({ kind: "drop", id: input.id }), /protects this sweep/);
    await assert.rejects(store.editArchivedRecord(protectedChat, JSON.stringify({ ...person, text: "changed" }), at(2)), /protects this sweep/);
    const sibling = { id: "sibling-work", layer: "ephemeral", ephemeral: { kind: "plainText", text: "task work" } };
    await assert.rejects(store.archiveEphemeral(sibling, "gen-next", at(2)), /protects this sweep/);
    const db = await openNodeSqliteDatabase(path);
    try {
      const row = await db.get("SELECT document FROM archive_item WHERE id = ?", input.id);
      const damaged = JSON.parse(row.document); damaged.ephemeral.model[0].content[0].text = "changed";
      await db.run("UPDATE archive_item SET document = ? WHERE id = ?", JSON.stringify(damaged), input.id);
      await assert.rejects(store.recoverCollapseJournal(async () => { throw new Error("must not clean up"); }), /Child input archive changed/);
      // Model a future safe resolution of the journal, not a cleanup path.
      await db.run("DELETE FROM collapse_journal WHERE id = 1");
      await assert.rejects(store.acknowledgeDelegationTransfer(transfer), /Child input archive changed/);
      assert.deepEqual(await store.readDelegationTransfer(), transfer);
      await db.run("DELETE FROM archive_item WHERE id = ?", input.id);
      await assert.rejects(store.acknowledgeDelegationTransfer(transfer), /missing or ambiguous/);
      await db.run("INSERT INTO archive_item (id, swept_at_collapse, swept_at_generation, pinned, document) VALUES (?, ?, ?, ?, ?)",
        input.id, archived.items.find((item) => item.id === input.id).sweptAtCollapse, "gen-next", null, row.document);
      const missingReceipt = { ...transfer }; delete missingReceipt.childArchiveDigest;
      await db.run("UPDATE delegation_transfer SET document = ? WHERE id = 1", JSON.stringify(missingReceipt));
      await assert.rejects(store.acknowledgeDelegationTransfer(missingReceipt), /receipt is missing/);
      await db.run("UPDATE delegation_transfer SET document = ? WHERE id = 1", JSON.stringify(transfer));
      const conflict = { source: "gen-other", destination: "gen-next", handoffId: "other", sourceSweepDigest: "a".repeat(64), checkpointDigest: "b".repeat(64), childArchiveDigest: "c".repeat(64) };
      await db.run("INSERT INTO delegate_child_archive_receipt (source, destination, document) VALUES (?, ?, ?)", conflict.source, conflict.destination, JSON.stringify(conflict));
      await assert.rejects(store.acknowledgeDelegationTransfer(transfer), /already protects a generation/);
      assert.deepEqual(await store.readDelegationTransfer(), transfer);
      await db.run("DELETE FROM delegate_child_archive_receipt WHERE source = ?", conflict.source);
      await store.acknowledgeDelegationTransfer(transfer);
      assert.equal(await store.readDelegationTransfer(), undefined);
      const receipts = await store.readDelegateChildArchiveReceipts();
      assert.equal(receipts.length, 1);
      assert.equal(receipts[0].source, "gen-source");
      assert.equal(receipts[0].destination, "gen-next");
      assert.equal(receipts[0].childArchiveDigest, transfer.childArchiveDigest);
      assert.deepEqual(receipts[0].archiveIds, [input.id, incoming[1].id].sort());
      assert.equal(JSON.stringify(receipts).includes("pending"), false, "receipt does not store the input payload");
      assert.deepEqual(await inspectDelegateChildArchiveReceipts(path), receipts);
      assert.deepEqual(await store.verifyDelegateChildArchive("gen-next", checkpoint), receipts[0]);
      await store.archiveEphemeral(sibling, "gen-next", at(2));
      // Older receipts lack IDs and still protect every row in the sweep.
      const older = { ...receipts[0] }; delete older.archiveIds;
      await db.run("UPDATE delegate_child_archive_receipt SET document = ?", JSON.stringify(older));
      await assert.rejects(store.applyArchive({ kind: "drop", id: sibling.id }), /protects this sweep/);
      await db.run("UPDATE delegate_child_archive_receipt SET document = ?", JSON.stringify(receipts[0]));
      // A corrupted identity list cannot be used to narrow protection.
      const wrongIds = { ...receipts[0], archiveIds: [sibling.id] };
      await db.run("UPDATE delegate_child_archive_receipt SET document = ?", JSON.stringify(wrongIds));
      await assert.rejects(store.applyArchive({ kind: "drop", id: input.id }), /Child input archive changed/);
      await assert.rejects(store.verifyDelegateChildArchive("gen-next", checkpoint), /Child input archive changed/);
      await db.run("UPDATE delegate_child_archive_receipt SET document = ?", JSON.stringify(receipts[0]));
      const malformedIds = { ...receipts[0], archiveIds: [input.id, input.id] };
      await db.run("UPDATE delegate_child_archive_receipt SET document = ?", JSON.stringify(malformedIds));
      await assert.rejects(store.applyArchive({ kind: "drop", id: sibling.id }), /Invalid child archive disposition/);
      await db.run("UPDATE delegate_child_archive_receipt SET document = ?", JSON.stringify(receipts[0]));
      // With verified identities, unrelated rows from that sweep remain usable.
      await store.applyArchive({ kind: "drop", id: sibling.id });
      // The exact-ID guard does not rely on mutable sweep metadata.
      await db.run("UPDATE archive_item SET document = ? WHERE id = ?", JSON.stringify({ ...protectedInput, sweptAtGeneration: "gen-other" }), input.id);
      await assert.rejects(store.applyArchive({ kind: "drop", id: input.id }), /protects this sweep/);
      await db.run("UPDATE archive_item SET document = ? WHERE id = ?", row.document, input.id);
      await assert.rejects(store.editArchivedEphemeral(protectedInput, "changed"), /protects this sweep/);
      for (const write of [{ kind: "drop", id: input.id }, { kind: "restore", id: input.id },
        { kind: "restore-complete", id: input.id, expected: protectedInput }, { kind: "restore", id: protectedChat.id }]) {
        await assert.rejects(store.applyArchive(write), /protects this sweep/);
      }
      // Marks and pins can still be chosen, but cannot be applied while pending.
      await store.applyArchive({ kind: "mark", id: input.id, action: "delete", author: "user" });
      await store.applyArchive({ kind: "pin", id: input.id, pinned: "user" });
      assert.deepEqual(await store.verifyDelegateChildArchive("gen-next", checkpoint), receipts[0]);
      await store.applyArchive({ kind: "mark", id: input.id, action: null, author: "user" });
      await store.applyArchive({ kind: "pin", id: input.id, pinned: null });
      await store.apply({ kind: "chat.record", record: person }, at(2));
      await assert.rejects(store.applyRecordAction({ kind: "chat", id: person.id, action: "archive", generation: "gen-other", now: at(2) }), /protects this sweep/);
      assert.equal((await store.read()).chat.some((item) => item.id === person.id), true);
      await store.apply({ kind: "delete", target: "chat", id: person.id }, at(2));
      const unrelated = { id: "unrelated", layer: "ephemeral", ephemeral: { kind: "plainText", text: "other" } };
      await store.archiveEphemeral(unrelated, "gen-other", at(2));
      await store.applyArchive({ kind: "drop", id: unrelated.id });
      await assert.rejects(store.beginCollapse("gen-other", "gen-later"), /protects the archive from collapse/);
      // Recheck on the commit line for a journal reserved by an older writer.
      await db.run("INSERT INTO collapse_journal (id, source, destination, owner_pid, committed) VALUES (1, ?, ?, ?, 0)", "gen-other", "gen-later", process.pid);
      await assert.rejects(store.applyCollapse({ source: "gen-other", generation: "gen-later", expected: { brain: await store.read(), archive: await store.readArchive() }, writes: [], incoming: [], now: at(2) }), /protects the archive from collapse/);
      await db.run("DELETE FROM collapse_journal WHERE id = 1");
      assert.deepEqual(await store.verifyDelegateChildArchive("gen-next", checkpoint), receipts[0]);
      const changedCheckpoint = structuredClone(checkpoint); changedCheckpoint.inputs[1].content[0].text = "different";
      await assert.rejects(store.verifyDelegateChildArchive("gen-next", changedCheckpoint), /conflicts with the checkpoint/);
      await assert.rejects(store.verifyDelegateChildArchive("gen-other", checkpoint), /conflicts with the checkpoint/);
      await db.run("UPDATE archive_item SET document = ? WHERE id = ?", JSON.stringify(damaged), input.id);
      await assert.rejects(store.verifyDelegateChildArchive("gen-next", checkpoint), /Child input archive changed/);
      await db.run("UPDATE archive_item SET document = ? WHERE id = ?", row.document, input.id);
      await assert.rejects(store.beginCollapse("gen-next", "gen-later"), /child archive disposition protects/);
      await assert.rejects(store.beginCollapse("gen-other", "gen-next"), /child archive disposition protects/);
      // Old writers may have reserved a journal before the disposition existed.
      await db.run("INSERT INTO collapse_journal (id, source, destination, owner_pid, committed) VALUES (1, ?, ?, ?, 0)", "gen-other", "gen-next", process.pid);
      await assert.rejects(store.recoverCollapseJournal(async () => { throw new Error("must not clean up"); }), /child archive disposition requires/);
      await assert.rejects(store.applyCollapse({ source: "gen-other", generation: "gen-next", expected: { brain: await store.read(), archive: await store.readArchive() }, writes: [], incoming: [], now: at(2) }), /child archive disposition protects/);
      await db.run("DELETE FROM collapse_journal WHERE id = 1");
    } finally { await db.close(); }
    await store.close(); store = await openBrain(path);
    const disposition = (await store.readDelegateChildArchiveReceipts())[0];
    assert.deepEqual(await store.verifyDelegateChildArchive("gen-next", checkpoint), disposition);
    assert.match(disposition.handoffDigest, /^[0-9a-f]{64}$/);
    assert.deepEqual((await store.readDelegateSubmissionEvidence())[0].submissions, terminals);
    const otherBrain = await openNodeSqliteDatabase(path, { busyTimeoutMs: 0 });
    const piPath = join(dirname(path), "destination.sqlite");
    let piDb = await openNodeSqliteDatabase(piPath);
    const faux = fauxProvider({ provider: "faux-test", models: [{ id: "faux-model", contextWindow: 100_000 }] });
    const models = createModels(); models.setProvider(faux.provider);
    const barrier = createDelegateMainBarrier();
    const registry = createRegistry(); registry.install(barrier);
    const options = { models, registry };
    let harness = await Harness.open(await SqliteStorage.open(piDb, { prefix: "live_" }), options, BACKGROUND_CONTEXT);
    let release = () => {};
    try {
      let main = await harness.root(BACKGROUND_CONTEXT, { agent: { model: { provider: "faux-test", modelId: "faux-model" }, cwd: dirname(path), extensions: [barrier], compaction: { enabled: false } } });
      await main.commit(async (tx) => {
        (await tx.doc(DelegationDoc, main.id)).active = structuredClone(handoff.active);
        Object.assign(await tx.doc(DelegateInputCheckpointDoc, main.id), structuredClone(checkpoint));
      }, BACKGROUND_CONTEXT);
      await store.withVerifiedDelegateChildArchive("gen-next", checkpoint, async () => {
        await assert.rejects(otherBrain.exec("BEGIN IMMEDIATE"), /locked|busy/i);
      });
      await otherBrain.exec("BEGIN IMMEDIATE"); await otherBrain.exec("ROLLBACK");
      const interrupted = { ...store, withVerifiedDelegateChildArchive: async (...args) => {
        await store.withVerifiedDelegateChildArchive(...args); throw new Error("crash after Pi marker");
      } };
      await assert.rejects(markDelegateChildArchive(interrupted, main, "gen-next", checkpoint.handoffId, BACKGROUND_CONTEXT), /crash after Pi marker/);
      assert.deepEqual(await harness.snapshot(DelegateChildArchiveMarkerDoc, main.id, BACKGROUND_CONTEXT), { receipt: disposition });
      await harness.close(BACKGROUND_CONTEXT); await piDb.close();
      piDb = await openNodeSqliteDatabase(piPath);
      harness = await Harness.open(await SqliteStorage.open(piDb, { prefix: "live_" }), options, BACKGROUND_CONTEXT);
      main = await harness.root(BACKGROUND_CONTEXT);
      await markDelegateChildArchive(store, main, "gen-next", checkpoint.handoffId, BACKGROUND_CONTEXT);
      assert.deepEqual(await harness.snapshot(DelegateInputCheckpointDoc, main.id, BACKGROUND_CONTEXT), checkpoint);
      assert.deepEqual(await harness.snapshot(DelegateChildArchiveMarkerDoc, main.id, BACKGROUND_CONTEXT), { receipt: disposition });
      await assert.rejects(stageNextDelegateInput(main, checkpoint.handoffId, BACKGROUND_CONTEXT), /child inputs cannot be staged/);
      assert.equal(clearedInputReplay(await harness.snapshot(DelegateInputReplayDoc, main.id, BACKGROUND_CONTEXT)), true);
      assert.equal((await main.context(BACKGROUND_CONTEXT)).messages.length, 0, "the marker does not deliver either input");
      await main.commit(async (tx) => { Object.assign(await tx.doc(DelegateInputCheckpointDoc, main.id), { handoffId: null, inputs: [] }); }, BACKGROUND_CONTEXT);
      await assert.rejects(readStoredDelegation(piPath, true), /child archive marker is awaiting reconciliation/);
      await assert.rejects(admitDelegationReturn(main, checkpoint.handoffId, BACKGROUND_CONTEXT), /Child archive marker awaits reconciliation/);
      await main.commit(async (tx) => { Object.assign(await tx.doc(DelegateInputCheckpointDoc, main.id), structuredClone(checkpoint)); (await tx.doc(DelegationDoc, main.id)).active.result.reason = "changed"; }, BACKGROUND_CONTEXT);
      await assert.rejects(markDelegateChildArchive(store, main, "gen-next", checkpoint.handoffId, BACKGROUND_CONTEXT), /conflicts with the checkpoint or handoff/);
      await main.commit(async (tx) => { (await tx.doc(DelegationDoc, main.id)).active = structuredClone(handoff.active); (await tx.doc(DelegateMainBarrierDoc, main.id)).admittedId = "other"; }, BACKGROUND_CONTEXT);
      await assert.rejects(markDelegateChildArchive(store, main, "gen-next", checkpoint.handoffId, BACKGROUND_CONTEXT), /conflicts with the checkpoint or handoff/);
      await main.commit(async (tx) => { (await tx.doc(DelegateMainBarrierDoc, main.id)).admittedId = null; (await tx.doc(DelegateChildArchiveMarkerDoc, main.id)).receipt.childArchiveDigest = "0".repeat(64); }, BACKGROUND_CONTEXT);
      await assert.rejects(markDelegateChildArchive(store, main, "gen-next", checkpoint.handoffId, BACKGROUND_CONTEXT), /marker conflicts with the disposition/);
      await main.commit(async (tx) => { (await tx.doc(DelegateChildArchiveMarkerDoc, main.id)).receipt = structuredClone(disposition); }, BACKGROUND_CONTEXT);
      const legacy = { ...disposition }; delete legacy.handoffDigest;
      await otherBrain.run("UPDATE delegate_child_archive_receipt SET document = ?", JSON.stringify(legacy));
      await assert.rejects(markDelegateChildArchive(store, main, "gen-next", checkpoint.handoffId, BACKGROUND_CONTEXT), /lacks a handoff binding/);
      await otherBrain.run("UPDATE delegate_child_archive_receipt SET document = ?", JSON.stringify(disposition));
      const archivedRow = await otherBrain.get("SELECT document FROM archive_item WHERE id = ?", input.id);
      const pendingRestore = { ...JSON.parse(archivedRow.document), restorePending: true };
      await otherBrain.run("UPDATE archive_item SET document = ? WHERE id = ?", JSON.stringify(pendingRestore), input.id);
      await assert.rejects(stageNextMainInputWithChildArchive(store, main, "gen-next", checkpoint.handoffId, BACKGROUND_CONTEXT), /Pending archive restores/);
      await assert.rejects(prepareDelegationDestinationWithChildArchive(store, harness, main, "gen-next", checkpoint.handoffId, BACKGROUND_CONTEXT), /Pending archive restores need a destination/);
      await assert.rejects(prepareDelegationDestinationWithChildArchive(store, harness, main, "gen-next", checkpoint.handoffId, BACKGROUND_CONTEXT, async () => {}), /restores remain unplaced/);
      await assert.rejects(prepareDelegationDestinationWithChildArchive(store, harness, main, "gen-next", checkpoint.handoffId, BACKGROUND_CONTEXT, async (items) => {
        assert.deepEqual(items.map((item) => item.id), [input.id]);
        await otherBrain.run("UPDATE archive_item SET document = ? WHERE id = ?", archivedRow.document, input.id);
        throw new Error("interrupted after restoration");
      }), /interrupted after restoration/);
      assert.equal(clearedInputReplay(await harness.snapshot(DelegateInputReplayDoc, main.id, BACKGROUND_CONTEXT)), true);
      await main.commit(async (tx) => { (await tx.doc(DelegateChildArchiveMarkerDoc, main.id)).receipt.childArchiveDigest = "0".repeat(64); }, BACKGROUND_CONTEXT);
      await assert.rejects(stageNextMainInputWithChildArchive(store, main, "gen-next", checkpoint.handoffId, BACKGROUND_CONTEXT), /marker conflicts/);
      await main.commit(async (tx) => { (await tx.doc(DelegateChildArchiveMarkerDoc, main.id)).receipt = structuredClone(disposition); }, BACKGROUND_CONTEXT);
      await assert.rejects(stageNextMainInputWithChildArchive(interrupted, main, "gen-next", checkpoint.handoffId, BACKGROUND_CONTEXT), /crash after Pi marker/);
      assert.equal((await harness.snapshot(DelegateInputReplayDoc, main.id, BACKGROUND_CONTEXT)).submissions.length, 1);
      await harness.close(BACKGROUND_CONTEXT); await piDb.close();
      piDb = await openNodeSqliteDatabase(piPath);
      harness = await Harness.open(await SqliteStorage.open(piDb, { prefix: "live_" }), options, BACKGROUND_CONTEXT);
      main = await harness.root(BACKGROUND_CONTEXT);
      const stagedReceipt = await harness.snapshot(DelegateInputReplayDoc, main.id, BACKGROUND_CONTEXT);
      await assert.rejects(admitDelegationReturnWithChildArchive(store, main, "gen-next", checkpoint.handoffId, BACKGROUND_CONTEXT), /staging is incomplete/);
      assert.equal(faux.state.callCount, 0);
      await main.commit(async (tx) => { (await tx.doc(DelegateInputReplayDoc, main.id)).submissions[0] = 999; }, BACKGROUND_CONTEXT);
      await assert.rejects(stageNextMainInputWithChildArchive(store, main, "gen-next", checkpoint.handoffId, BACKGROUND_CONTEXT), /staged delegate input submission conflicts/);
      await main.commit(async (tx) => { Object.assign(await tx.doc(DelegateInputReplayDoc, main.id), structuredClone(stagedReceipt)); }, BACKGROUND_CONTEXT);
      await otherBrain.run("UPDATE archive_item SET document = ? WHERE id = ?", JSON.stringify(pendingRestore), input.id);
      let restoredOutOfOrder = false;
      await assert.rejects(prepareDelegationDestinationWithChildArchive(store, harness, main, "gen-next", checkpoint.handoffId, BACKGROUND_CONTEXT, async () => { restoredOutOfOrder = true; }), /after return staging/);
      assert.equal(restoredOutOfOrder, false);
      await otherBrain.run("UPDATE archive_item SET document = ? WHERE id = ?", archivedRow.document, input.id);
      await assert.rejects(prepareDelegationDestinationWithChildArchive(interrupted, harness, main, "gen-next", checkpoint.handoffId, BACKGROUND_CONTEXT), /crash after Pi marker/);
      assert.equal(await stageNextMainInputWithChildArchive(store, main, "gen-next", checkpoint.handoffId, BACKGROUND_CONTEXT), false);
      assert.deepEqual((await main.context(BACKGROUND_CONTEXT)).messages.map((message) => message.content), ["main pending", "main after child"]);
      assert.equal((await harness.snapshot(DelegateInputReplayDoc, main.id, BACKGROUND_CONTEXT)).submissions.length, 2);
      await assert.rejects(admitDelegationReturn(main, checkpoint.handoffId, BACKGROUND_CONTEXT), /Child archive marker awaits reconciliation/);
      const stagedEntry = (await main.context(BACKGROUND_CONTEXT)).entries.find((entry) => entry.model?.[0]?.content === "main pending");
      const edit = async (change, target = stagedEntry.id) => {
        const submission = await main.submit({ type: "write", entry: { kind: "test.edit", edits: [{ target, ...change }] } }, BACKGROUND_CONTEXT);
        assert.equal((await submission.wait(BACKGROUND_CONTEXT)).status, "done");
      };
      await edit({ action: "omit" });
      await assert.rejects(admitDelegationReturnWithChildArchive(store, main, "gen-next", checkpoint.handoffId, BACKGROUND_CONTEXT), /absent or edited/);
      await edit({ action: "replace", messages: stagedEntry.model });
      await otherBrain.run("UPDATE archive_item SET document = ? WHERE id = ?", JSON.stringify(pendingRestore), input.id);
      await assert.rejects(admitDelegationReturnWithChildArchive(store, main, "gen-next", checkpoint.handoffId, BACKGROUND_CONTEXT), /Pending archive restores/);
      await otherBrain.run("DELETE FROM archive_item WHERE id = ?", input.id);
      await assert.rejects(admitDelegationReturnWithChildArchive(store, main, "gen-next", checkpoint.handoffId, BACKGROUND_CONTEXT), /missing or ambiguous/);
      await otherBrain.run("INSERT INTO archive_item (id, swept_at_collapse, swept_at_generation, pinned, document) VALUES (?, ?, ?, ?, ?)",
        input.id, archived.items.find((item) => item.id === input.id).sweptAtCollapse, "gen-next", null, archivedRow.document);
      let started; let captured;
      const running = new Promise((resolve) => { started = resolve; });
      const hold = new Promise((resolve) => { release = resolve; });
      faux.setResponses([async (context) => { captured = structuredClone(context.messages); started(); await hold; return fauxAssistantMessage("answer"); }]);
      let verifiedCalls = 0;
      const interruptedAdmission = { ...store, withVerifiedDelegateChildArchive: async (...args) => {
        const result = await store.withVerifiedDelegateChildArchive(...args);
        if (++verifiedCalls === 2) throw new Error("crash after admission");
        return result;
      } };
      await assert.rejects(prepareDelegationDestinationWithChildArchive(interruptedAdmission, harness, main, "gen-next", checkpoint.handoffId, BACKGROUND_CONTEXT), /crash after admission/);
      await running;
      const returnId = await prepareDelegationDestinationWithChildArchive(store, harness, main, "gen-next", checkpoint.handoffId, BACKGROUND_CONTEXT);
      assert.deepEqual(captured.filter((message) => message.role === "user").slice(0, 2).map((message) => message.content), ["main pending", "main after child"]);
      assert.equal(captured.some((message) => Array.isArray(message.content) && message.content.some((part) => part.type === "image" && part.data === "YQ==")), false);
      await assert.rejects(recordDelegationAnswerWithChildArchive(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /has not been answered/);
      assert.equal((await harness.snapshot(DelegateChildReturnAnswerDoc, main.id, BACKGROUND_CONTEXT))?.answer ?? null, null);
      release();
      const answered = await (await harness.submission(returnId, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);
      assert.equal(answered.status, "done");
      await main.waitForIdle(BACKGROUND_CONTEXT);
      assert.equal(await prepareDelegationDestinationWithChildArchive(store, harness, main, "gen-next", checkpoint.handoffId, BACKGROUND_CONTEXT), returnId);
      await assert.rejects(prepareDelegationDestinationWithChildArchive(store, harness, main, "gen-other", checkpoint.handoffId, BACKGROUND_CONTEXT), /disposition conflicts/);
      await assert.rejects(acknowledgeDelegationReturn(main, checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /Child archive marker awaits reconciliation/);
      await assert.rejects(recordDelegationAnswerWithChildArchive(store, main, "gen-next", checkpoint.handoffId, 999, BACKGROUND_CONTEXT), /has not been answered/);
      await edit({ action: "omit" });
      await assert.rejects(recordDelegationAnswerWithChildArchive(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /absent or edited/);
      await edit({ action: "replace", messages: stagedEntry.model });
      const answeredView = await main.context(BACKGROUND_CONTEXT);
      const returnedEntry = answeredView.entries.find((item) => item.id === answered.entry);
      const answerEntry = answeredView.entries.find((item) => item.id === answered.answer);
      await edit({ action: "omit" }, returnedEntry.id);
      await assert.rejects(recordDelegationAnswerWithChildArchive(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /return or answer is absent or edited/);
      await edit({ action: "replace", messages: returnedEntry.model }, returnedEntry.id);
      await edit({ action: "omit" }, answerEntry.id);
      await assert.rejects(recordDelegationAnswerWithChildArchive(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /return or answer is absent or edited/);
      await edit({ action: "replace", messages: answerEntry.model }, answerEntry.id);
      await otherBrain.run("UPDATE archive_item SET document = ? WHERE id = ?", JSON.stringify(pendingRestore), input.id);
      await assert.rejects(recordDelegationAnswerWithChildArchive(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /Pending archive restores/);
      await otherBrain.run("UPDATE archive_item SET document = ? WHERE id = ?", archivedRow.document, input.id);
      await assert.rejects(recordDelegationAnswerWithChildArchive(interrupted, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /crash after Pi marker/);
      assert.deepEqual(await harness.snapshot(DelegateChildReturnAnswerDoc, main.id, BACKGROUND_CONTEXT), { answer: { receipt: disposition, submissionId: returnId } });
      await harness.close(BACKGROUND_CONTEXT); await piDb.close();
      piDb = await openNodeSqliteDatabase(piPath);
      harness = await Harness.open(await SqliteStorage.open(piDb, { prefix: "live_" }), options, BACKGROUND_CONTEXT);
      main = await harness.root(BACKGROUND_CONTEXT);
      assert.equal(await recordDelegationAnswerWithChildArchive(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), false);
      await main.commit(async (tx) => { (await tx.doc(DelegateChildReturnAnswerDoc, main.id)).answer.submissionId = 999; }, BACKGROUND_CONTEXT);
      await assert.rejects(recordDelegationAnswerWithChildArchive(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /answer evidence conflicts/);
      await assert.rejects(admitDelegationReturnWithChildArchive(store, main, "gen-next", checkpoint.handoffId, BACKGROUND_CONTEXT), /answer evidence conflicts/);
      await main.commit(async (tx) => { (await tx.doc(DelegateChildReturnAnswerDoc, main.id)).answer = null; }, BACKGROUND_CONTEXT);
      await assert.rejects(persistDelegationAnswerWithChildArchive(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /answer evidence conflicts/);
      assert.deepEqual((await store.readDelegateChildArchiveReceipts())[0], disposition);
      await main.commit(async (tx) => { (await tx.doc(DelegateChildReturnAnswerDoc, main.id)).answer = { receipt: structuredClone(disposition), submissionId: returnId }; }, BACKGROUND_CONTEXT);
      await assert.rejects(preserveAcknowledgedChildCheckpoint(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /Brain delegate answer evidence is missing/);
      await otherBrain.run("UPDATE archive_item SET document = ? WHERE id = ?", JSON.stringify(pendingRestore), input.id);
      await assert.rejects(persistDelegationAnswerWithChildArchive(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /Pending archive restores/);
      await otherBrain.run("UPDATE archive_item SET document = ? WHERE id = ?", archivedRow.document, input.id);
      const interruptedBrainAnswer = { ...store, recordDelegateChildAnswer: async (...args) => {
        await store.recordDelegateChildAnswer(...args); throw new Error("crash after Brain answer commit");
      } };
      await assert.rejects(persistDelegationAnswerWithChildArchive(interruptedBrainAnswer, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /crash after Brain answer commit/);
      await store.close(); store = await openBrain(path);
      assert.deepEqual((await store.readDelegateChildArchiveReceipts())[0], { ...disposition, answerSubmissionId: returnId });
      assert.equal(await persistDelegationAnswerWithChildArchive(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), false);
      assert.equal(await recordDelegationAnswerWithChildArchive(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), false, "Pi markers bind the unchanged disposition");
      await assert.rejects(persistDelegationAnswerWithChildArchive(store, main, "gen-next", checkpoint.handoffId, 999, BACKGROUND_CONTEXT), /Brain delegate answer evidence conflicts/);
      await main.commit(async (tx) => { (await tx.doc(DelegateChildReturnAnswerDoc, main.id)).answer.submissionId = 999; }, BACKGROUND_CONTEXT);
      await assert.rejects(persistDelegationAnswerWithChildArchive(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /answer evidence conflicts/);
      await main.commit(async (tx) => { (await tx.doc(DelegateChildReturnAnswerDoc, main.id)).answer.submissionId = returnId; }, BACKGROUND_CONTEXT);
      await assert.rejects(store.beginCollapse("gen-other", "gen-later"), /protects the archive from collapse/);
      const replayBeforeOrphan = await harness.snapshot(DelegateInputReplayDoc, main.id, BACKGROUND_CONTEXT);
      const barrierBeforeOrphan = await harness.snapshot(DelegateMainBarrierDoc, main.id, BACKGROUND_CONTEXT);
      assert.equal(await store.readDelegateChildRecovery("gen-next"), undefined);
      await assert.rejects(verifyDelegateChildRecovery(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /recovery copy is missing/);
      await edit({ action: "omit" });
      await assert.rejects(retainDelegateChildRecovery(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /absent or edited/);
      await edit({ action: "replace", messages: stagedEntry.model });
      await otherBrain.run("UPDATE archive_item SET document = ? WHERE id = ?", JSON.stringify(pendingRestore), input.id);
      await assert.rejects(retainDelegateChildRecovery(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /Pending archive restores/);
      await otherBrain.run("UPDATE archive_item SET document = ? WHERE id = ?", archivedRow.document, input.id);
      const interruptedRecovery = { ...store, recordDelegateChildRecovery: async (...args) => {
        await store.recordDelegateChildRecovery(...args); throw new Error("crash after Brain recovery copy");
      } };
      await assert.rejects(retainDelegateChildRecovery(interruptedRecovery, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /crash after Brain recovery copy/);
      await store.close(); store = await openBrain(path);
      assert.deepEqual(await store.readDelegateChildRecovery("gen-next"), { checkpoint, handoff, replay: replayBeforeOrphan });
      const recoveryReceipt = (await inspectDelegateChildArchiveReceipts(path))[0];
      assert.match(recoveryReceipt.recoveryDigest, /^[0-9a-f]{64}$/);
      assert.equal(JSON.stringify(recoveryReceipt).includes("main pending"), false, "inspection does not expose recovery content");
      assert.equal(await retainDelegateChildRecovery(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), false);
      await verifyDelegateChildRecovery(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT);
      await store.withVerifiedDelegateChildRecovery("gen-next", checkpoint, returnId, async (receipt, copy) => {
        assert.deepEqual(receipt, disposition);
        assert.deepEqual(copy, { checkpoint, handoff, replay: replayBeforeOrphan });
        await assert.rejects(otherBrain.exec("BEGIN IMMEDIATE"), /locked|busy/i);
      });
      await otherBrain.run("INSERT INTO collapse_journal (id, source, destination, owner_pid, committed) VALUES (1, ?, ?, ?, 0)", "gen-other", "gen-later", process.pid);
      await assert.rejects(verifyDelegateChildRecovery(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /transfer is still pending/);
      await otherBrain.run("DELETE FROM collapse_journal WHERE id = 1");
      const racingMain = {
        id: main.id, commit: (...args) => main.commit(...args),
        context: async (...args) => { const view = await main.context(...args); await edit({ action: "omit" }); return view; },
      };
      await assert.rejects(verifyDelegateChildRecovery(store, racingMain, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /context changed/);
      await edit({ action: "replace", messages: stagedEntry.model });
      await assert.rejects(verifyDelegateChildRecovery(store, main, "gen-next", checkpoint.handoffId, 999, BACKGROUND_CONTEXT), /Brain delegate answer evidence/);
      await edit({ action: "omit" });
      await assert.rejects(verifyDelegateChildRecovery(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /absent or edited/);
      await edit({ action: "replace", messages: stagedEntry.model });
      await edit({ action: "omit" }, answerEntry.id);
      await assert.rejects(verifyDelegateChildRecovery(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /return or answer is absent or edited/);
      await edit({ action: "replace", messages: answerEntry.model }, answerEntry.id);
      await otherBrain.run("UPDATE archive_item SET document = ? WHERE id = ?", JSON.stringify(pendingRestore), input.id);
      await assert.rejects(verifyDelegateChildRecovery(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /Pending archive restores/);
      await otherBrain.run("UPDATE archive_item SET document = ? WHERE id = ?", archivedRow.document, input.id);
      const recoveryRow = await otherBrain.get("SELECT document, recovery FROM delegate_child_archive_receipt WHERE destination = ?", "gen-next");
      const alteredCopy = JSON.parse(recoveryRow.recovery);
      alteredCopy.replay.submissions[0] += 1000;
      const alteredContent = JSON.stringify(alteredCopy);
      const alteredReceipt = { ...JSON.parse(recoveryRow.document), recoveryDigest: createHash("sha256").update(alteredContent).digest("hex") };
      await otherBrain.run("UPDATE delegate_child_archive_receipt SET document = ?, recovery = ? WHERE destination = ?", JSON.stringify(alteredReceipt), alteredContent, "gen-next");
      await assert.rejects(verifyDelegateChildRecovery(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /recovery evidence conflicts/, "a validly digested but different recovery replay is not accepted");
      await otherBrain.run("UPDATE delegate_child_archive_receipt SET document = ?, recovery = ? WHERE destination = ?", recoveryRow.document, recoveryRow.recovery, "gen-next");
      await verifyDelegateChildRecovery(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT);
      await otherBrain.run("UPDATE delegate_child_archive_receipt SET recovery = ? WHERE destination = ?", "{}", "gen-next");
      await assert.rejects(store.readDelegateChildRecovery("gen-next"), /recovery copy conflicts/);
      await assert.rejects(verifyDelegateChildRecovery(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /recovery copy conflicts/);
      await assert.rejects(retainDelegateChildRecovery(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /recovery copy conflicts/);
      await assert.rejects(restoreDelegateChildRecovery(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /recovery copy conflicts/);
      await otherBrain.run("UPDATE delegate_child_archive_receipt SET recovery = ? WHERE destination = ?", recoveryRow.recovery, "gen-next");
      await assert.rejects(restoreDelegateChildRecovery(store, main, "gen-next", checkpoint.handoffId, 999, BACKGROUND_CONTEXT), /disposition conflicts/);
      await main.commit(async (tx) => { (await tx.doc(DelegateMainBarrierDoc, main.id)).submissionId = 999; }, BACKGROUND_CONTEXT);
      await assert.rejects(restoreDelegateChildRecovery(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /recovery evidence conflicts/);
      await main.commit(async (tx) => { (await tx.doc(DelegateMainBarrierDoc, main.id)).submissionId = returnId; }, BACKGROUND_CONTEXT);
      assert.equal(await restoreDelegateChildRecovery(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), false);
      await main.commit(async (tx) => {
        (await tx.doc(DelegationDoc, main.id)).active = null;
        Object.assign(await tx.doc(DelegateInputCheckpointDoc, main.id), { handoffId: null, inputs: [] });
        Object.assign(await tx.doc(DelegateInputReplayDoc, main.id), { handoffId: "other", digest: null, submissions: [] });
      }, BACKGROUND_CONTEXT);
      await assert.rejects(restoreDelegateChildRecovery(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /recovery evidence conflicts/);
      assert.deepEqual(await harness.snapshot(DelegationDoc, main.id, BACKGROUND_CONTEXT), { active: null }, "conflicting replay prevents all target writes");
      assert.deepEqual(await harness.snapshot(DelegateInputCheckpointDoc, main.id, BACKGROUND_CONTEXT), { handoffId: null, inputs: [] });
      await main.commit(async (tx) => {
        Object.assign(await tx.doc(DelegateInputReplayDoc, main.id), { handoffId: null, digest: null, submissions: [] });
        (await tx.doc(DelegateChildArchiveMarkerDoc, main.id)).receipt = null;
        Object.assign(await tx.doc(DelegateMainBarrierDoc, main.id), { sourceId: null, admittedId: null, submissionId: null });
      }, BACKGROUND_CONTEXT);
      await assert.rejects(restoreDelegateChildRecovery(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /recovery evidence conflicts/, "two missing markers are ambiguous");
      assert.deepEqual(await harness.snapshot(DelegationDoc, main.id, BACKGROUND_CONTEXT), { active: null }, "no target is restored when markers are ambiguous");
      await main.commit(async (tx) => { Object.assign(await tx.doc(DelegateMainBarrierDoc, main.id), structuredClone(barrierBeforeOrphan)); }, BACKGROUND_CONTEXT);
      await otherBrain.run("DELETE FROM archive_item WHERE id = ?", input.id);
      const pendingDuringRecovery = { ...pendingRestore, id: "pending-during-recovery", sweptAtGeneration: "gen-other" };
      await otherBrain.run("INSERT INTO archive_item (id, swept_at_collapse, swept_at_generation, pinned, document) VALUES (?, ?, ?, ?, ?)",
        pendingDuringRecovery.id, protectedInput.sweptAtCollapse, "gen-other", null, JSON.stringify(pendingDuringRecovery));
      const crashRecovery = { id: main.id, commit: async (...args) => { await main.commit(...args); throw new Error("crash after Pi recovery"); } };
      await assert.rejects(restoreDelegateChildRecovery(store, crashRecovery, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /crash after Pi recovery/);
      await harness.close(BACKGROUND_CONTEXT); await piDb.close();
      piDb = await openNodeSqliteDatabase(piPath);
      harness = await Harness.open(await SqliteStorage.open(piDb, { prefix: "live_" }), options, BACKGROUND_CONTEXT);
      main = await harness.root(BACKGROUND_CONTEXT);
      assert.deepEqual(await harness.snapshot(DelegationDoc, main.id, BACKGROUND_CONTEXT), handoff);
      assert.deepEqual(await harness.snapshot(DelegateInputCheckpointDoc, main.id, BACKGROUND_CONTEXT), checkpoint);
      assert.deepEqual(await harness.snapshot(DelegateInputReplayDoc, main.id, BACKGROUND_CONTEXT), replayBeforeOrphan);
      assert.deepEqual(await harness.snapshot(DelegateMainBarrierDoc, main.id, BACKGROUND_CONTEXT), barrierBeforeOrphan);
      assert.deepEqual(await harness.snapshot(DelegateChildArchiveMarkerDoc, main.id, BACKGROUND_CONTEXT), { receipt: disposition }, "missing child marker was restored in the same Pi commit");
      assert.equal(await restoreDelegateChildRecovery(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), false, "retry keeps the Brain copy and Pi protections");
      await main.commit(async (tx) => { (await tx.doc(DelegateChildReturnAnswerDoc, main.id)).answer = null; }, BACKGROUND_CONTEXT);
      assert.equal(await restoreDelegateChildRecovery(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), true, "a missing answer marker is restored");
      assert.deepEqual(await harness.snapshot(DelegateChildReturnAnswerDoc, main.id, BACKGROUND_CONTEXT), { answer: { receipt: disposition, submissionId: returnId } });
      await main.commit(async (tx) => { Object.assign(await tx.doc(DelegateMainBarrierDoc, main.id), { sourceId: null, admittedId: null, submissionId: null }); }, BACKGROUND_CONTEXT);
      assert.equal(await restoreDelegateChildRecovery(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), true, "a missing barrier is restored");
      assert.deepEqual(await harness.snapshot(DelegateMainBarrierDoc, main.id, BACKGROUND_CONTEXT), barrierBeforeOrphan);
      await main.commit(async (tx) => {
        (await tx.doc(DelegateChildReturnAnswerDoc, main.id)).answer = null;
        (await tx.doc(DelegateChildArchiveMarkerDoc, main.id)).receipt.handoffId = "other";
      }, BACKGROUND_CONTEXT);
      await assert.rejects(restoreDelegateChildRecovery(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /recovery evidence conflicts/, "a nonempty conflicting witness cannot repair an answer");
      assert.deepEqual(await harness.snapshot(DelegateChildReturnAnswerDoc, main.id, BACKGROUND_CONTEXT), { answer: null });
      await main.commit(async (tx) => { (await tx.doc(DelegateChildArchiveMarkerDoc, main.id)).receipt = structuredClone(disposition); }, BACKGROUND_CONTEXT);
      assert.equal(await restoreDelegateChildRecovery(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), true);
      assert.deepEqual(await store.readDelegateChildRecovery("gen-next"), { checkpoint, handoff, replay: replayBeforeOrphan });
      await otherBrain.run("DELETE FROM archive_item WHERE id = ?", pendingDuringRecovery.id);
      assert.deepEqual(await store.readDelegateChildRecovery("gen-next"), { checkpoint, handoff, replay: replayBeforeOrphan }, "recovery data remains readable even when archive is missing");
      await assert.rejects(verifyDelegateChildRecovery(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /missing or ambiguous/);
      await otherBrain.run("INSERT INTO archive_item (id, swept_at_collapse, swept_at_generation, pinned, document) VALUES (?, ?, ?, ?, ?)",
        input.id, protectedInput.sweptAtCollapse, "gen-next", null, archivedRow.document);
      await main.commit(async (tx) => {
        (await tx.doc(DelegationDoc, main.id)).active = null;
        Object.assign(await tx.doc(DelegateInputCheckpointDoc, main.id), { handoffId: null, inputs: [] });
        Object.assign(await tx.doc(DelegateInputReplayDoc, main.id), { handoffId: null, digest: null, submissions: [] });
        (await tx.doc(DelegateChildArchiveMarkerDoc, main.id)).receipt = null;
        Object.assign(await tx.doc(DelegateMainBarrierDoc, main.id), { sourceId: null, admittedId: null, submissionId: null });
      }, BACKGROUND_CONTEXT);
      await assert.rejects(readStoredDelegation(piPath, true), /answer evidence is awaiting reconciliation/);
      await assert.rejects(admitDelegationReturn(main, checkpoint.handoffId, BACKGROUND_CONTEXT), /answer evidence awaits reconciliation/);
      await assert.rejects(acknowledgeDelegationReturn(main, checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /answer evidence awaits reconciliation/);
      const replayTransfer = { ...store, readDelegationTransfer: async () => transfer };
      await assert.rejects(placeDelegationTransfer(replayTransfer, harness, main, "gen-next", BACKGROUND_CONTEXT), /answer evidence conflicts with the transfer/);
      await main.commit(async (tx) => {
        (await tx.doc(DelegationDoc, main.id)).active = structuredClone(handoff.active);
        Object.assign(await tx.doc(DelegateInputCheckpointDoc, main.id), structuredClone(checkpoint));
        Object.assign(await tx.doc(DelegateInputReplayDoc, main.id), structuredClone(replayBeforeOrphan));
        (await tx.doc(DelegateChildArchiveMarkerDoc, main.id)).receipt = structuredClone(disposition);
        Object.assign(await tx.doc(DelegateMainBarrierDoc, main.id), structuredClone(barrierBeforeOrphan));
      }, BACKGROUND_CONTEXT);
      await otherBrain.run("DELETE FROM archive_item WHERE id = ?", input.id);
      await assert.rejects(store.archiveEphemeral(input, "gen-other", at(2)), /missing or ambiguous/);
      await assert.rejects(admitDelegationReturnWithChildArchive(store, main, "gen-next", checkpoint.handoffId, BACKGROUND_CONTEXT), /missing or ambiguous/);
      await assert.rejects(recordDelegationAnswerWithChildArchive(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /missing or ambiguous/);
      assert.deepEqual(await harness.snapshot(DelegationDoc, main.id, BACKGROUND_CONTEXT), handoff);
      assert.deepEqual(await harness.snapshot(DelegateInputCheckpointDoc, main.id, BACKGROUND_CONTEXT), checkpoint);
      assert.deepEqual(await harness.snapshot(DelegateChildArchiveMarkerDoc, main.id, BACKGROUND_CONTEXT), { receipt: disposition });
      await otherBrain.run("INSERT INTO archive_item (id, swept_at_collapse, swept_at_generation, pinned, document) VALUES (?, ?, ?, ?, ?)",
        input.id, protectedInput.sweptAtCollapse, "gen-next", null, archivedRow.document);
      await otherBrain.run("UPDATE archive_item SET document = ? WHERE id = ?", JSON.stringify(pendingRestore), input.id);
      await assert.rejects(preserveAcknowledgedChildCheckpoint(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /Pending archive restores/);
      await otherBrain.run("UPDATE archive_item SET document = ? WHERE id = ?", archivedRow.document, input.id);
      await edit({ action: "omit" });
      await assert.rejects(preserveAcknowledgedChildCheckpoint(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /absent or edited/);
      await edit({ action: "replace", messages: stagedEntry.model });
      const interruptedCheckpoint = { ...store, withVerifiedDelegateChildAnswer: async (...args) => {
        await store.withVerifiedDelegateChildAnswer(...args); throw new Error("crash after checkpoint move");
      } };
      await assert.rejects(preserveAcknowledgedChildCheckpoint(interruptedCheckpoint, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /crash after checkpoint move/);
      assert.deepEqual(await harness.snapshot(DelegateInputCheckpointDoc, main.id, BACKGROUND_CONTEXT), { handoffId: null, inputs: [] });
      assert.deepEqual(await harness.snapshot(DelegateChildReturnAnswerDoc, main.id, BACKGROUND_CONTEXT), { answer: { receipt: disposition, submissionId: returnId }, checkpointBackup: checkpoint });
      await harness.close(BACKGROUND_CONTEXT); await piDb.close();
      piDb = await openNodeSqliteDatabase(piPath);
      harness = await Harness.open(await SqliteStorage.open(piDb, { prefix: "live_" }), options, BACKGROUND_CONTEXT);
      main = await harness.root(BACKGROUND_CONTEXT);
      assert.equal(await preserveAcknowledgedChildCheckpoint(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), false);
      assert.equal(await restoreAcknowledgedChildReturn(main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), true, "a checkpoint-only move is recoverable");
      assert.equal(await restoreAcknowledgedChildReturn(main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), false);
      assert.equal(await preserveAcknowledgedChildCheckpoint(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), true);
      await assert.rejects(readStoredDelegation(piPath, true), /child archive marker is awaiting reconciliation/);
      await assert.rejects(acknowledgeDelegationReturn(main, checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /Child archive marker awaits reconciliation/);
      await main.commit(async (tx) => { (await tx.doc(DelegateChildReturnAnswerDoc, main.id)).checkpointBackup.inputs[1].content[0].text = "changed"; }, BACKGROUND_CONTEXT);
      await assert.rejects(preserveAcknowledgedChildCheckpoint(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /disposition conflicts/);
      await assert.rejects(restoreAcknowledgedChildCheckpoint(main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /recovery evidence conflicts/);
      await main.commit(async (tx) => { (await tx.doc(DelegateChildReturnAnswerDoc, main.id)).checkpointBackup = structuredClone(checkpoint); }, BACKGROUND_CONTEXT);
      await main.commit(async (tx) => { (await tx.doc(DelegateChildArchiveMarkerDoc, main.id)).receipt.childArchiveDigest = "0".repeat(64); }, BACKGROUND_CONTEXT);
      await assert.rejects(restoreAcknowledgedChildCheckpoint(main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /recovery evidence conflicts/);
      await main.commit(async (tx) => { (await tx.doc(DelegateChildArchiveMarkerDoc, main.id)).receipt = structuredClone(disposition); }, BACKGROUND_CONTEXT);
      await assert.rejects(restoreAcknowledgedChildCheckpoint(main, "gen-other", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /recovery evidence conflicts/);
      await main.commit(async (tx) => { (await tx.doc(DelegateInputCheckpointDoc, main.id)).handoffId = "another-handoff"; }, BACKGROUND_CONTEXT);
      await assert.rejects(restoreAcknowledgedChildCheckpoint(main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /recovery evidence conflicts/);
      assert.equal((await harness.snapshot(DelegateInputCheckpointDoc, main.id, BACKGROUND_CONTEXT)).handoffId, "another-handoff");
      await main.commit(async (tx) => { (await tx.doc(DelegateInputCheckpointDoc, main.id)).handoffId = null; }, BACKGROUND_CONTEXT);
      // A new restore and an edited context prevent forward acknowledgement,
      // but must not prevent putting the full checkpoint back for recovery.
      await edit({ action: "omit" });
      await otherBrain.run("UPDATE archive_item SET document = ? WHERE id = ?", JSON.stringify(pendingRestore), input.id);
      const interruptedRollback = { id: main.id, commit: async (...args) => {
        await main.commit(...args); throw new Error("crash after checkpoint restoration");
      } };
      await assert.rejects(restoreAcknowledgedChildCheckpoint(interruptedRollback, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /crash after checkpoint restoration/);
      assert.deepEqual(await harness.snapshot(DelegateInputCheckpointDoc, main.id, BACKGROUND_CONTEXT), checkpoint);
      assert.deepEqual(await harness.snapshot(DelegateChildReturnAnswerDoc, main.id, BACKGROUND_CONTEXT), { answer: { receipt: disposition, submissionId: returnId } });
      await otherBrain.run("DELETE FROM archive_item WHERE id = ?", input.id);
      await harness.close(BACKGROUND_CONTEXT); await piDb.close();
      piDb = await openNodeSqliteDatabase(piPath);
      harness = await Harness.open(await SqliteStorage.open(piDb, { prefix: "live_" }), options, BACKGROUND_CONTEXT);
      main = await harness.root(BACKGROUND_CONTEXT);
      assert.equal(await restoreAcknowledgedChildCheckpoint(main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), false);
      await otherBrain.run("INSERT INTO archive_item (id, swept_at_collapse, swept_at_generation, pinned, document) VALUES (?, ?, ?, ?, ?)",
        input.id, protectedInput.sweptAtCollapse, "gen-next", null, JSON.stringify(pendingRestore));
      await assert.rejects(preserveAcknowledgedChildCheckpoint(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /Pending archive restores/);
      await otherBrain.run("UPDATE archive_item SET document = ? WHERE id = ?", archivedRow.document, input.id);
      await assert.rejects(preserveAcknowledgedChildCheckpoint(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /absent or edited/);
      await edit({ action: "replace", messages: stagedEntry.model });
      assert.equal(await preserveAcknowledgedChildCheckpoint(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), true);
      await otherBrain.run("DELETE FROM archive_item WHERE id = ?", input.id);
      assert.equal(await restoreAcknowledgedChildCheckpoint(main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), true, "a missing archive cannot strand the backup");
      assert.deepEqual(await harness.snapshot(DelegateInputCheckpointDoc, main.id, BACKGROUND_CONTEXT), checkpoint);
      await otherBrain.run("INSERT INTO archive_item (id, swept_at_collapse, swept_at_generation, pinned, document) VALUES (?, ?, ?, ?, ?)",
        input.id, protectedInput.sweptAtCollapse, "gen-next", null, archivedRow.document);
      assert.equal(await preserveAcknowledgedChildCheckpoint(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), true);
      const interruptedHandoff = { ...store, withVerifiedDelegateChildAnswer: async (...args) => {
        await store.withVerifiedDelegateChildAnswer(...args); throw new Error("crash after handoff move");
      } };
      await assert.rejects(preserveAcknowledgedChildHandoff(interruptedHandoff, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /crash after handoff move/);
      assert.deepEqual(await harness.snapshot(DelegationDoc, main.id, BACKGROUND_CONTEXT), { active: null });
      assert.deepEqual(await harness.snapshot(DelegateChildReturnAnswerDoc, main.id, BACKGROUND_CONTEXT), {
        answer: { receipt: disposition, submissionId: returnId }, checkpointBackup: checkpoint, handoffBackup: handoff,
      });
      await main.commit(async (tx) => { (await tx.doc(DelegateChildReturnAnswerDoc, main.id)).handoffBackup.active.result.reason = "changed"; }, BACKGROUND_CONTEXT);
      await assert.rejects(restoreDelegateChildRecovery(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /recovery evidence conflicts/);
      assert.deepEqual(await harness.snapshot(DelegateInputCheckpointDoc, main.id, BACKGROUND_CONTEXT), { handoffId: null, inputs: [] });
      await main.commit(async (tx) => { (await tx.doc(DelegateChildReturnAnswerDoc, main.id)).handoffBackup = structuredClone(handoff); }, BACKGROUND_CONTEXT);
      assert.equal(await restoreDelegateChildRecovery(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), true);
      assert.deepEqual(await harness.snapshot(DelegateChildReturnAnswerDoc, main.id, BACKGROUND_CONTEXT), { answer: { receipt: disposition, submissionId: returnId } });
      assert.equal(await preserveAcknowledgedChildCheckpoint(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), true);
      assert.equal(await preserveAcknowledgedChildHandoff(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), true);
      await assert.rejects(readStoredDelegation(piPath, true), /child archive marker is awaiting reconciliation/);
      await main.commit(async (tx) => { (await tx.doc(DelegationDoc, main.id)).active = structuredClone(handoff.active); }, BACKGROUND_CONTEXT);
      await assert.rejects(restoreAcknowledgedChildHandoff(main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /handoff recovery evidence conflicts/);
      await assert.rejects(restoreAcknowledgedChildReturn(main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /return recovery evidence conflicts/);
      assert.deepEqual(await harness.snapshot(DelegationDoc, main.id, BACKGROUND_CONTEXT), handoff, "a conflicting handoff is not overwritten");
      assert.deepEqual(await harness.snapshot(DelegateInputCheckpointDoc, main.id, BACKGROUND_CONTEXT), { handoffId: null, inputs: [] }, "neither target is changed");
      await main.commit(async (tx) => { (await tx.doc(DelegationDoc, main.id)).active = null; (await tx.doc(DelegateInputCheckpointDoc, main.id)).handoffId = "other"; }, BACKGROUND_CONTEXT);
      await assert.rejects(restoreAcknowledgedChildReturn(main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /return recovery evidence conflicts/);
      assert.deepEqual(await harness.snapshot(DelegationDoc, main.id, BACKGROUND_CONTEXT), { active: null }, "a conflicting checkpoint prevents either restoration");
      await main.commit(async (tx) => { (await tx.doc(DelegateInputCheckpointDoc, main.id)).handoffId = null; }, BACKGROUND_CONTEXT);
      await main.commit(async (tx) => { (await tx.doc(DelegateChildReturnAnswerDoc, main.id)).handoffBackup.active.result.reason = "changed"; }, BACKGROUND_CONTEXT);
      await assert.rejects(restoreAcknowledgedChildHandoff(main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /handoff recovery evidence conflicts/);
      await main.commit(async (tx) => { (await tx.doc(DelegateChildReturnAnswerDoc, main.id)).handoffBackup = structuredClone(handoff); }, BACKGROUND_CONTEXT);
      await harness.close(BACKGROUND_CONTEXT); await piDb.close();
      piDb = await openNodeSqliteDatabase(piPath);
      harness = await Harness.open(await SqliteStorage.open(piDb, { prefix: "live_" }), options, BACKGROUND_CONTEXT);
      main = await harness.root(BACKGROUND_CONTEXT);
      assert.equal(await preserveAcknowledgedChildHandoff(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), false);
      await otherBrain.run("UPDATE archive_item SET document = ? WHERE id = ?", JSON.stringify(pendingRestore), input.id);
      await assert.rejects(preserveAcknowledgedChildHandoff(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /Pending archive restores/);
      assert.deepEqual(await harness.snapshot(DelegationDoc, main.id, BACKGROUND_CONTEXT), handoff, "failed retry leaves the handoff restored");
      await otherBrain.run("UPDATE archive_item SET document = ? WHERE id = ?", archivedRow.document, input.id);
      await edit({ action: "omit" });
      await assert.rejects(preserveAcknowledgedChildHandoff(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /absent or edited/);
      await edit({ action: "replace", messages: stagedEntry.model });
      assert.equal(await preserveAcknowledgedChildHandoff(store, main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), true);
      await edit({ action: "omit" });
      await otherBrain.run("DELETE FROM archive_item WHERE id = ?", input.id);
      const otherPending = { ...pendingRestore, id: "other-pending", sweptAtGeneration: "gen-other" };
      await otherBrain.run("INSERT INTO archive_item (id, swept_at_collapse, swept_at_generation, pinned, document) VALUES (?, ?, ?, ?, ?)",
        otherPending.id, protectedInput.sweptAtCollapse, "gen-other", null, JSON.stringify(otherPending));
      assert.equal((await store.readArchive()).items.find((item) => item.id === otherPending.id).restorePending, true);
      const interruptedReturnRollback = { id: main.id, commit: async (...args) => {
        await main.commit(...args); throw new Error("crash after return restoration");
      } };
      await assert.rejects(restoreAcknowledgedChildReturn(interruptedReturnRollback, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), /crash after return restoration/);
      assert.deepEqual(await harness.snapshot(DelegationDoc, main.id, BACKGROUND_CONTEXT), handoff);
      assert.deepEqual(await harness.snapshot(DelegateInputCheckpointDoc, main.id, BACKGROUND_CONTEXT), checkpoint);
      assert.deepEqual(await harness.snapshot(DelegateChildReturnAnswerDoc, main.id, BACKGROUND_CONTEXT), { answer: { receipt: disposition, submissionId: returnId } });
      await harness.close(BACKGROUND_CONTEXT); await piDb.close();
      piDb = await openNodeSqliteDatabase(piPath);
      harness = await Harness.open(await SqliteStorage.open(piDb, { prefix: "live_" }), options, BACKGROUND_CONTEXT);
      main = await harness.root(BACKGROUND_CONTEXT);
      assert.equal(await restoreAcknowledgedChildReturn(main, "gen-next", checkpoint.handoffId, returnId, BACKGROUND_CONTEXT), false);
      await otherBrain.run("DELETE FROM archive_item WHERE id = ?", otherPending.id);
      await otherBrain.run("INSERT INTO archive_item (id, swept_at_collapse, swept_at_generation, pinned, document) VALUES (?, ?, ?, ?, ?)",
        input.id, protectedInput.sweptAtCollapse, "gen-next", null, archivedRow.document);
      await assert.rejects(store.beginCollapse("gen-next", "gen-later"), /child archive disposition protects/);
      assert.deepEqual(await harness.snapshot(DelegationDoc, main.id, BACKGROUND_CONTEXT), handoff);
      assert.deepEqual(await harness.snapshot(DelegateInputReplayDoc, main.id, BACKGROUND_CONTEXT), replayBeforeOrphan);
    } finally { release(); await harness.close(BACKGROUND_CONTEXT); await piDb.close(); await otherBrain.close(); }
  } finally { await store.close(); cleanup(); }
});

test("a missing delegate report commits a bound system notice without inventing findings", async () => {
  const { path, cleanup } = tempBrain();
  let store = await openBrain(path);
  try {
    const expected = { brain: await store.read(), archive: await store.readArchive() };
    const handoff = { active: null };
    prepareDelegation(handoff, { id: "delegate:failure", role: "implementation", instruction: "Change only the requested part", doneWhen: "Report" });
    startDelegation(handoff, "delegate:failure", 2);
    const explanation = 'provider overflow: "window exceeded"';
    returnDelegation(handoff, "delegate:failure", { kind: "failure", explanation });
    const content = JSON.stringify(handoff);
    const stored = { documentId: 1, revision: 1, content,
      inputCheckpoint: { documentId: 2, revision: 1, content: JSON.stringify({ handoffId: "delegate:failure", inputs: [] }),
        barrier: { documentId: 3, revision: 1, content: JSON.stringify({ sourceId: "delegate:failure", admittedId: null, submissionId: null }) } } };
    const notice = delegateReturnChat(content, "delegate:failure", "gen-source", at(1));
    assert.equal(notice.author, "system");
    assert.match(notice.text, /without a report/);
    assert.ok(notice.text.includes(JSON.stringify(explanation)), "preserve and quote the actual failure detail");
    assert.match(notice.text, /Inspect the partial work/);
    const write = { write: { kind: "chat.record", record: notice }, now: at(1) };
    const projection = projectContext(applyWrite(expected.brain, write.write, at(1)), new Map(), "Person");
    assert.ok(projection.chatIds.includes(notice.id));
    assert.match(projection.text, /\[system\]/);
    const binding = { sourceSeal: { version: 1, algorithm: "sha256", source: "gen-source", digest: "a".repeat(64) },
      sourceHeadDigest: "b".repeat(64), stored, sourceSubmissions: [], expected, writes: [write], incoming: [], projection, now: at(1) };
    const captured = { ...binding, returnChat: notice, sourceSweepDigest: delegateSweepDigest(binding) };
    const { change } = prepareBoundReturnSweep(captured, "gen-next");
    assert.throws(() => prepareBoundReturnSweep({ ...captured, returnChat: undefined }, "gen-next"), /differs from its captured plan/);
    await store.beginCollapse(change.source, change.generation);
    await assert.rejects(store.applyCollapse({ ...change, delegationTransfer: { ...change.delegationTransfer, returnChat: undefined } }), /return Chat is missing/);
    await assert.rejects(store.applyCollapse({ ...change, writes: [] }), /differs from its captured plan/);
    await store.applyCollapse(change);
    await store.close();
    store = await openBrain(path);
    assert.deepEqual((await store.read()).chat, [notice]);
    const transfer = await store.readDelegationTransfer();
    const raw = await openNodeSqliteDatabase(path);
    try {
      const withoutNotice = { ...transfer }; delete withoutNotice.returnChat;
      await raw.run("UPDATE delegation_transfer SET document = ? WHERE id = 1", JSON.stringify(withoutNotice));
      await assert.rejects(store.recoverCollapseJournal(async () => { throw new Error("must not reach cleanup"); }), /return Chat is missing/);
      await raw.run("UPDATE delegation_transfer SET document = ? WHERE id = 1", JSON.stringify(transfer));
    } finally { await raw.close(); }
    await store.apply({ kind: "chat.update", id: notice.id, text: "forged", updatedAt: notice.updatedAt }, at(1));
    await assert.rejects(store.recoverCollapseJournal(async () => { throw new Error("must not reach cleanup"); }), /return Chat changed/);
    await store.apply({ kind: "chat.update", id: notice.id, text: notice.text, updatedAt: notice.updatedAt }, at(1));
    await store.recoverCollapseJournal(async (_journal, retained) => assert.deepEqual(retained, transfer));
    assert.deepEqual((await store.read()).chat, [notice]);
  } finally { await store.close(); cleanup(); }
});

test("report Chat commits with its handoff and sweep and remains checked during recovery", async () => {
  const { path, cleanup } = tempBrain();
  let store = await openBrain(path);
  try {
    await store.apply({ kind: "chat.record", record: chat("old", "restore me", at(1)) }, at(1));
    await store.applyRecordAction({ kind: "chat", id: "old", action: "archive", generation: "gen-old", now: at(2) });
    await store.applyArchive({ kind: "mark", id: "record:chat:old", action: "restore", author: "user" });
    const expected = { brain: await store.read(), archive: await store.readArchive() };
    const handoff = { active: null };
    prepareDelegation(handoff, { id: "delegate:9", role: "capture", instruction: "Inspect", doneWhen: "Report" });
    startDelegation(handoff, "delegate:9", 2);
    const report = { status: "done", findings: "found", changes: "none", checks: "none", uncertainty: "none", remaining: "none", mainMessage: "Exact report message" };
    returnDelegation(handoff, "delegate:9", { kind: "delegate", report });
    const content = JSON.stringify(handoff);
    const returnChat = delegateReturnChat(content, "delegate:9", "gen-source", at(5));
    const chatStep = { write: { kind: "chat.record", record: returnChat }, now: at(5) };
    const recordSource = applyWrite(expected.brain, chatStep.write, chatStep.now);
    const plan = prepareReturnSweepRecords(recordSource, expected.archive, [], [], at(5));
    const transfer = { source: "gen-source", destination: "gen-next", documentId: 1, revision: 1, content, returnChat };
    const change = { source: "gen-source", generation: "gen-next", expected, writes: [chatStep, ...plan.writes], incoming: plan.incoming, delegationTransfer: transfer, now: at(5) };
    await store.beginCollapse(change.source, change.generation);
    await assert.rejects(store.applyCollapse({ ...change, delegationTransfer: { ...transfer, content: JSON.stringify({ ...handoff, futureData: { keep: true } }) } }), /Invalid delegation record/);
    await assert.rejects(store.applyCollapse({ ...change, writes: [] }), /return Chat write is missing/);
    await assert.rejects(store.applyCollapse({ ...change, writes: [chatStep, chatStep] }), /return Chat write is missing/);
    await assert.rejects(store.applyCollapse({ ...change, delegationTransfer: { ...transfer, returnChat: { ...returnChat, text: "forged" } } }), /return Chat conflicts/);
    await assert.rejects(store.applyCollapse({ ...change, incoming: [{ id: "conflict", layer: "record", record: { kind: "chat", value: returnChat } }] }), /return Chat conflicts/);
    assert.deepEqual(await store.read(), expected.brain);
    assert.equal((await store.readCollapseJournal()).committed, false);
    assert.equal(await store.readDelegationTransfer(), undefined);
    const applied = await store.applyCollapse(change);
    assert.deepEqual(applied.brain, plan.nextBrain, "projection planning and committed Chat order agree");
    assert.deepEqual(applied.brain.chat.map((record) => record.id), [returnChat.id, "old"]);
    assert.equal((await store.readCollapseJournal()).committed, true);
    assert.deepEqual(await store.readDelegationTransfer(), transfer);
    await store.close();
    store = await openBrain(path);
    await assert.rejects(store.applyCollapse(change), /no matching uncommitted journal/);
    assert.equal((await store.read()).chat.filter((record) => record.id === returnChat.id).length, 1);
    await store.apply({ kind: "chat.update", id: returnChat.id, text: "changed", updatedAt: at(5) }, at(5));
    await assert.rejects(store.recoverCollapseJournal(async () => { throw new Error("must not reach cleanup"); }), /return Chat changed/);
    assert.equal((await store.readCollapseJournal()).committed, true);
    await store.apply({ kind: "chat.update", id: returnChat.id, text: returnChat.text, updatedAt: at(5) }, at(5));
    await assert.rejects(store.recoverCollapseJournal(async () => { throw new Error("simulated crash before cleanup"); }), /simulated crash/);
    assert.equal((await store.readCollapseJournal()).committed, true);
    await store.recoverCollapseJournal(async (journal, retained) => {
      assert.equal(journal.committed, true);
      assert.deepEqual(retained, transfer);
    });
    assert.equal(await store.readCollapseJournal(), undefined);
    assert.deepEqual(await store.readDelegationTransfer(), transfer);
  } finally { await store.close(); cleanup(); }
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

test("compact runs secure-delete and VACUUM and loses nothing", async () => {
  const { path, cleanup } = tempBrain();
  try {
    const store = await openBrain(path);
    await store.apply({ kind: "chat.record", record: chat("c1", "remembered", at(1)) }, at(1));
    await store.compact();
    const brain = await store.read();
    assert.equal(brain.chat.length, 1);
    assert.equal(brain.chat[0].text, "remembered");
    await store.close();
  } finally {
    cleanup();
  }
});
