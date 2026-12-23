import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

import { openBrain } from "../dist/runtime/brain-store.js";
import { runHeadless } from "../dist/runtime/headless.js";
import {
  closeLiveSession,
  openLiveSession,
  resumeSession,
  togglePause,
  waitForRunEnd,
} from "../dist/runtime/live-session.js";

async function fixture() {
  const root = mkdtempSync(join(tmpdir(), "carto-resume-"));
  mkdirSync(join(root, ".brain"), { recursive: true });
  const brain = await openBrain(":memory:");
  return {
    root,
    brain,
    cleanup: async () => {
      await brain.close();
      rmSync(root, { recursive: true, force: true });
    },
  };
}

test("resumeSession wakes a sleeping agent immediately and unpauses an idle paused agent", async () => {
  const { root, brain, cleanup } = await fixture();
  const faux = fauxProvider({
    provider: "faux-resume-sleep",
    models: [{ id: "m", contextWindow: 32_768 }],
  });
  const models = createModels();
  models.setProvider(faux.provider);

  let turns = 0;
  faux.setResponses([
    () => {
      turns += 1;
      return fauxAssistantMessage([fauxToolCall("sleep", { seconds: 600 }, { id: "s1" })], { stopReason: "toolUse" });
    },
    () => {
      turns += 1;
      return fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "s2" })], { stopReason: "toolUse" });
    },
  ]);

  const session = await openLiveSession({
    root,
    brain,
    models,
    model: { provider: "faux-resume-sleep", modelId: "m" },
  });
  try {
    // First turn puts the agent into a 600s sleep.
    const first = await resumeSession(session);
    assert.equal(first.kind, "started");
    await first.submission.wait(BACKGROUND_CONTEXT);
    await waitForRunEnd(session);
    assert.equal(turns, 1);

    // Pause while idle, then resumeSession unpauses AND wakes immediately.
    await togglePause(session, true);
    assert.equal(session.state.paused, true);
    const second = await resumeSession(session);
    assert.equal(second.kind, "started");
    assert.equal(session.state.paused, false);
    await second.submission.wait(BACKGROUND_CONTEXT);
    await waitForRunEnd(session);
    assert.equal(turns, 2);
  } finally {
    await closeLiveSession(session);
    await cleanup();
  }
});

test("headless /resume starts an idle agent on a full state block, without sending a person message", async () => {
  const { root, brain, cleanup } = await fixture();
  const faux = fauxProvider({
    provider: "faux-headless-resume",
    models: [{ id: "m", contextWindow: 32_768 }],
  });
  const models = createModels();
  models.setProvider(faux.provider);

  let asked;
  faux.setResponses([
    (context) => {
      asked = structuredClone(context.messages);
      return fauxAssistantMessage(
        [
          fauxToolCall("chat", { text: "resumed in headless" }, { id: "h1" }),
          fauxToolCall("sleep", {}, { id: "h2" }),
        ],
        { stopReason: "toolUse" },
      );
    },
  ]);

  const input = new PassThrough();
  const out = [];
  const output = new Writable({
    write(chunk, _enc, cb) {
      out.push(String(chunk));
      cb();
    },
  });
  const error = new Writable({ write(_c, _e, cb) { cb(); } });

  try {
    const run = runHeadless({
      root,
      brain,
      models,
      model: { provider: "faux-headless-resume", modelId: "m" },
      input,
      output,
      error,
    });
    input.write("/resume\n/quit\n");
    input.end();
    const code = await run;
    assert.equal(code, 0);
    assert.match(out.join(""), /carto: resumed in headless/);
    assert.equal(asked.at(-1).role, "user");
    assert.match(JSON.stringify(asked.at(-1).content), /<carto-state>/);
    assert.deepEqual((await brain.read()).chat.map((c) => c.author), ["agent"], "no message of the person's is made up");
  } finally {
    await cleanup();
  }
});
