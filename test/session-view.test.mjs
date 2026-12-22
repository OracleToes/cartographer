import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxProvider } from "@earendil-works/pi-ai/providers/faux";

import { openBrain } from "../dist/runtime/brain-store.js";
import { applyOmitNow, closeLiveSession, openLiveSession, sessionTranscript } from "../dist/runtime/live-session.js";
import { sharedContext, whenChanged } from "../dist/runtime/session-view.js";

test("the session is loaded again only when an entry was committed, and an apply-now edit is one", async () => {
  const root = mkdtempSync(join(tmpdir(), "carto-view-"));
  mkdirSync(join(root, ".brain"), { recursive: true });
  const brain = await openBrain(":memory:");
  const faux = fauxProvider({ provider: "faux-view", models: [{ id: "m", contextWindow: 32_768 }] });
  const models = createModels();
  models.setProvider(faux.provider);
  const session = await openLiveSession({ root, brain, models, model: { provider: "faux-view", modelId: "m" } });
  try {
    const say = async (text) => {
      const sent = await session.conversation.submit(
        { type: "write", entry: { kind: "carto.restored", data: null, model: [{ role: "user", content: text, timestamp: 1 }] } },
        BACKGROUND_CONTEXT,
      );
      await sent.wait(BACKGROUND_CONTEXT);
    };
    const texts = async () => (await sessionTranscript(session)).flatMap((entry) => entry.model.map((message) => message.content));
    let loads = 0;
    const load = session.conversation.context.bind(session.conversation);
    session.conversation.context = (...args) => { loads += 1; return load(...args); };

    const empty = await sessionTranscript(session);
    assert.deepEqual(empty, []);
    assert.equal(await sessionTranscript(session), empty, "a session with no entry yet is quiet too");
    assert.equal(loads, 0, "opening the session loaded it");

    await say("one");
    assert.deepEqual(await texts(), ["one"]);
    assert.deepEqual(await texts(), ["one"]);
    await session.state.readContextMessages();
    assert.equal(loads, 1, "a quiet session is not loaded again, whoever asks");

    await say("two");
    assert.deepEqual(await texts(), ["one", "two"]);
    assert.equal(loads, 2);

    const first = (await sessionTranscript(session))[0];
    assert.equal(await applyOmitNow(session, `${session.generation}:${first.id}:x0`), true);
    assert.deepEqual(await texts(), ["two"], "an omitted message leaves the shared view at once");
    assert.deepEqual(await sharedContext(session.conversation), await load(BACKGROUND_CONTEXT), "the shared view is pi's own");
  } finally {
    await closeLiveSession(session);
    await brain.close();
    rmSync(root, { recursive: true, force: true });
  }
});

test("a read asked for after a commit has that entry, also while an older load is under way", async () => {
  const committed = [{ id: 1 }];
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let first = true;
  const conversation = {
    entries: async ({ minEntryId }) => ({ items: committed.filter((entry) => entry.id >= minEntryId).slice(0, 1) }),
    context: async () => {
      const entries = committed.map((entry) => ({ ...entry }));
      if (first) { first = false; await held; }
      return { entries, contributions: [], messages: [] };
    },
  };
  const older = sharedContext(conversation);
  await new Promise((resolve) => setImmediate(resolve));
  committed.push({ id: 2 });
  const newer = sharedContext(conversation);
  release();
  assert.deepEqual((await older).entries.map((entry) => entry.id), [1]);
  assert.deepEqual((await newer).entries.map((entry) => entry.id), [1, 2]);
});

test("the quiet timer refreshes for a change, for one that lands during a refresh, and again after a failure", async () => {
  let value = "a";
  let refreshes = 0;
  let during = () => {};
  const tick = whenChanged(async () => [value], async () => { refreshes += 1; during(); });
  assert.equal(await tick(), true);
  assert.equal(await tick(), false);

  value = "b";
  during = () => { value = "c"; during = () => {}; };
  assert.equal(await tick(), true);
  assert.equal(await tick(), true, "a change during the refresh is not taken for shown");
  assert.equal(await tick(), false);

  value = "d";
  during = () => { during = () => {}; throw new Error("read failed"); };
  await assert.rejects(tick(), /read failed/);
  assert.equal(await tick(), true, "a failed refresh is tried again");
  assert.equal(refreshes, 5);
});
