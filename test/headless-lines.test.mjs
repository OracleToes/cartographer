import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { describe, test } from "node:test";

import { openBrain } from "../dist/runtime/brain-store.js";
import { runHeadless } from "../dist/runtime/headless.js";
import { configuredModels } from "../dist/runtime/llama-swap-model.js";

const chunk = (delta, finish_reason = null) => `data: ${JSON.stringify({ id: "x", object: "chat.completion.chunk", created: 1, model: "Lines", choices: [{ index: 0, delta, finish_reason }] })}\n\n`;
const call = (res, name, args) => {
  res.end(`${chunk({ role: "assistant", tool_calls: [{ index: 0, id: `c${Math.random()}`, type: "function", function: { name, arguments: JSON.stringify(args) } }] })}${chunk({}, "tool_calls")}data: [DONE]\n\n`);
};

/** Headless Carto on a model server the test answers for: each request waits until the test takes it. */
async function carto(scenario) {
  const root = mkdtempSync(join(tmpdir(), "carto-lines-"));
  mkdirSync(join(root, ".brain"));
  let brain = await openBrain(":memory:");
  const requests = [];
  let wake = () => undefined;
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (part) => { body += part; });
    req.on("end", () => {
      if (req.method !== "POST") return res.end(JSON.stringify({ data: [{ id: "Lines" }] }));
      res.writeHead(200, { "content-type": "text/event-stream" });
      requests.push({ body, res });
      wake();
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  let text = "";
  const sink = () => new Writable({ write(part, _encoding, done) { text += part; wake(); done(); } });
  const until = async (ready, what) => {
    const late = setTimeout(() => wake(new Error(`not seen: ${what}\n${text.split("end the session").at(-1)}`)), 5_000);
    try {
      for (;;) {
        const found = ready();
        if (found) return found;
        await new Promise((resolve, reject) => { wake = (error) => (error ? reject(error) : resolve()); });
      }
    } finally { clearTimeout(late); }
  };
  const input = new PassThrough();
  const model = { provider: "llama-swap", modelId: "Lines" };
  const models = configuredModels({ version: 1, model: "llama-swap/Lines", llamaSwapEndpoint: `http://127.0.0.1:${server.address().port}/v1` }, model);
  const done = runHeadless({ root, brain, models, model, input, output: sink(), error: sink(), resetProjectBrain: async () => {
    await brain.close();
    brain = await openBrain(":memory:");
    return { brain };
  } });
  let taken = 0;
  try {
    await scenario({
      send: (...lines) => input.write(`${lines.join("\n")}\n`),
      request: async () => { const index = taken++; return until(() => requests[index], `request ${index + 1}`); },
      requests: () => requests.length,
      sees: (words) => until(() => text.includes(words), words),
      text: () => text,
      end: () => input.end(),
      ended: () => Promise.race([done, new Promise((_, reject) => { setTimeout(() => reject(new Error(`Carto did not end after ${requests.length} requests\n${text.split("end the session").at(-1)}`)), 5_000).unref(); })]),
    });
  } finally {
    input.end("/quit\n");
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    await done.catch(() => undefined);
    await brain.close();
    rmSync(root, { recursive: true, force: true });
  }
}

describe("headless reads lines while the agent works", { concurrency: true }, () => {
  // Break caught: a steer waits until the whole run is over (VESSEL, 2026-12-22: 40 minutes).
  test("`/steer` reaches the run at its next step; a message and `/quit` wait for its end, in order", async () => {
    await carto(async ({ send, request, ended, requests }) => {
      send("start the work");
      const first = await request();
      send("PLAIN_LINE", "/steer STEER_LINE", "/quit");
      // The steer is admitted before the step it is to be read after has ended.
      await new Promise((resolve) => { setTimeout(resolve, 150); });
      call(first.res, "bash", { command: "echo step" });
      const second = await request();
      assert.match(second.body, /STEER_LINE/);
      assert.doesNotMatch(second.body, /PLAIN_LINE/, "an ordinary message waits");
      call(second.res, "sleep", {});
      const third = await request();
      assert.match(third.body, /PLAIN_LINE/);
      call(third.res, "sleep", {});
      assert.equal(await ended(), 0);
      assert.equal(requests(), 3);
    });
  });

  // Break caught: `/pause` is read when nothing is left to pause, or what waited goes out during the pause.
  test("`/pause` holds a reply in its stream, keeps what waits, and `/pause off` lets both go on", async () => {
    await carto(async ({ send, request, sees, requests, ended }) => {
      send("start the work");
      const first = await request();
      first.res.write(chunk({ role: "assistant", content: "Part one " }));
      send("WAITING_LINE");
      await new Promise((resolve) => { setTimeout(resolve, 100); });
      send("/pause on", "/jobs");
      await sees("/pause off lets it continue");
      await sees("no persistent jobs");
      send("/pause off");
      await sees("on again");
      call(first.res, "sleep", {});
      const second = await request();
      assert.match(second.body, /WAITING_LINE/);
      assert.match(second.body, /Part one/, "the held reply was kept");
      call(second.res, "sleep", {});
      send("/quit");
      assert.equal(await ended(), 0);
      assert.equal(requests(), 2);
    });
  });

  test("a pause between two steps ends the run, and what waited is sent when the pause ends", async () => {
    await carto(async ({ send, request, sees, requests, ended }) => {
      send("start the work", "WAITING_LINE");
      call((await request()).res, "bash", { command: "sleep 20" });
      await new Promise((resolve) => { setTimeout(resolve, 150); });
      send("/pause on");
      await sees("the agent is interrupted where it stands");
      await new Promise((resolve) => { setTimeout(resolve, 200); });
      assert.equal(requests(), 1, "nothing goes out during the pause");
      send("/pause off");
      const second = await request();
      assert.match(second.body, /WAITING_LINE/);
      call(second.res, "sleep", {});
      send("/quit");
      assert.equal(await ended(), 0);
    });
  });

  // Break caught: a reply held by a pause keeps Carto alive with nobody left to end the pause.
  for (const how of ["/quit", "the end of the input"]) {
    test(`${how} during a pause lets go of the held reply and ends Carto`, async () => {
      await carto(async ({ send, end, request, requests, sees, ended }) => {
        send("start the work");
        (await request()).res.write(chunk({ role: "assistant", content: "Part one " }));
        await new Promise((resolve) => { setTimeout(resolve, 100); });
        send("/pause on");
        await sees("held in its stream");
        if (how === "/quit") send("/quit"); else end();
        assert.equal(await ended(), 0);
        assert.equal(requests(), 1, "the reply is not asked for again");
      });
    });
  }

  // Break caught: a message that waits behind a run the agent started itself blocks the pause sent after it.
  test("`/pause` and `/steer` reach a run that follows a collapse on the agent's own time, past a waiting message", async () => {
    await carto(async ({ send, request, sees, ended }) => {
      send("start the work");
      call((await request()).res, "sleep", { seconds: 1 });
      call((await request()).res, "collapse", { message: "a step is done", next: "go on", keep: [], archive: [] });
      const own = await request();
      await sees("context collapsed and rebuilt");
      own.res.write(chunk({ role: "assistant", content: "Part one " }));
      await new Promise((resolve) => { setTimeout(resolve, 100); });
      send("WAITING_LINE", "/pause on");
      await sees("held in its stream");
      send("/steer STEER_LINE", "/pause off");
      await sees("on again");
      call(own.res, "bash", { command: "echo step" });
      const next = await request();
      assert.match(next.body, /STEER_LINE/);
      assert.doesNotMatch(next.body, /WAITING_LINE/);
      call(next.res, "sleep", {});
      const last = await request();
      assert.match(last.body, /WAITING_LINE/);
      call(last.res, "sleep", {});
      send("/quit");
      assert.equal(await ended(), 0);
    });
  });

  // Breaks caught: a message ends a pause, but the next `/pause` says it is on already; what was steered before the pause
  // is lost when `/quit` ends it.
  test("a message ends a pause for good, and a steer sent before a pause is answered before `/quit`", async () => {
    await carto(async ({ send, request, sees, ended }) => {
      const part = async () => {
        const next = await request();
        next.res.write(chunk({ role: "assistant", content: "Part one " }));
        await new Promise((resolve) => { setTimeout(resolve, 100); });
        return next;
      };
      send("start the work");
      await part();
      send("/pause on", "NEW_LINE");
      await sees("the held reply ends here");
      const second = await part();
      assert.match(second.body, /NEW_LINE/);
      send("/steer STEER_LINE", "/pause", "/quit");
      const third = await request();
      assert.match(third.body, /STEER_LINE/);
      call(third.res, "chat", { text: "answered the steer" });
      call((await request()).res, "sleep", {});
      await sees("carto: answered the steer");
      assert.equal(await ended(), 0);
    });
  });

  // Break caught: `/wipe` during a pause is cancelled by a message that waited, which then goes to the fresh session.
  test("a wipe during a pause is carried out at once and drops what waited", async () => {
    await carto(async ({ send, request, sees, requests, ended }) => {
      send("start the work", "WAITING_LINE");
      (await request()).res.write(chunk({ role: "assistant", content: "Part one " }));
      await new Promise((resolve) => { setTimeout(resolve, 100); });
      send("/pause on", "/wipe", "/wipe confirm", "NEW_LINE", "/quit");
      await sees("1 waiting line is dropped");
      await sees("fresh session ready");
      const fresh = await request();
      assert.match(fresh.body, /NEW_LINE/);
      assert.doesNotMatch(fresh.body, /WAITING_LINE/);
      call(fresh.res, "sleep", {});
      assert.equal(await ended(), 0);
      assert.equal(requests(), 2);
    });
  });

  // Break caught: a steer with no run to steer is lost, or `/quit` ends Carto before it is answered.
  test("`/steer` with nothing running starts a run, and `/quit` waits for it", async () => {
    await carto(async ({ send, request, sees, ended }) => {
      send("/steer", "/steer STEER_LINE", "/quit");
      const first = await request();
      assert.match(first.body, /STEER_LINE/);
      assert.doesNotMatch(first.body, /\/steer STEER_LINE/);
      call(first.res, "sleep", {});
      await sees("(/steer <message>)");
      assert.equal(await ended(), 0);
    });
  });
});
