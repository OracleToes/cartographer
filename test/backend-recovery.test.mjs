import assert from "node:assert/strict";
import test from "node:test";

import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";

import { backendFailed, markServerFailure, unloadUrl, withBackendRecovery } from "../dist/runtime/backend-recovery.js";
import { openBrain } from "../dist/runtime/brain-store.js";
import { closeLiveSession, openLiveSession, submitInput } from "../dist/runtime/live-session.js";
import { configuredModels } from "../dist/runtime/llama-swap-model.js";

const failed = (errorMessage) => ({ stopReason: "error", errorMessage });

/** A registry whose streams end with the queued messages, and that records the fetch each stream was given. */
const fakeModels = (results) => {
  const fetches = [];
  const stream = (_model, _context, options = {}) => {
    fetches.push(options.fetch);
    const message = results.shift();
    return { result: () => Promise.resolve(message) };
  };
  return { models: { stream, streamSimple: stream }, fetches };
};

const SWAP = { provider: "llama-swap", id: "Qwen4-JB", baseUrl: "http://localhost:8888/v1" };
const settle = () => new Promise((resolve) => setImmediate(resolve));

test("a failure of the server is told from an overflow, a wait answer, an abort and an answer", () => {
  assert.equal(backendFailed(failed("503 the engine stopped unexpectedly (process exited); the next request restarts it")), true);
  assert.equal(backendFailed(failed("Stream ended without finish_reason")), true);
  assert.equal(backendFailed(failed("Connection error.")), true);
  assert.equal(backendFailed(failed("503 The engine stopped 3 times in 10 minutes, so it is not started again for now")), true);
  assert.equal(backendFailed(failed("503 the engine is starting (a minute or two); try again shortly")), false);
  assert.equal(backendFailed(failed("429 too many requests")), false);
  assert.equal(backendFailed(failed("400 the request exceeds the available context size")), false);
  assert.equal(backendFailed(failed("400 the request is malformed")), false);
  assert.equal(backendFailed({ stopReason: "aborted" }), false);
  assert.equal(backendFailed({ stopReason: "stop" }), false);
});

test("the unload address is llama-swap's, beside the /v1 endpoint", () => {
  assert.equal(unloadUrl("http://localhost:8888/v1", "Qwen4-JB"), "http://localhost:8888/api/models/unload/Qwen4-JB");
  assert.equal(unloadUrl("http://host:1/v1/", "org/model x"), "http://host:1/api/models/unload/org/model%20x");
});

test("after a server failure the model is unloaded, and the next request waits for the unload", async () => {
  const { models, fetches } = fakeModels([failed("503 the engine stopped unexpectedly"), { stopReason: "stop" }]);
  const order = [];
  let finishUnload;
  const unloaded = [];
  const recovered = withBackendRecovery(models, {
    fetchImpl: (url, init) => {
      order.push(`unload ${init.method} ${url}`);
      return new Promise((resolve) => { finishUnload = () => { order.push("unload answered"); resolve(new Response("OK")); }; });
    },
    onUnload: (id) => unloaded.push(id),
  });
  const request = async () => { order.push("request"); return new Response("{}"); };

  recovered.stream(SWAP, {}, { fetch: request });
  await settle();
  assert.deepEqual(unloaded, ["Qwen4-JB"]);
  assert.deepEqual(order, ["unload POST http://localhost:8888/api/models/unload/Qwen4-JB"]);

  recovered.streamSimple(SWAP, {}, { fetch: request });
  const sent = fetches[1]("http://localhost:8888/v1/chat/completions", {});
  await settle();
  assert.equal(order.includes("request"), false, "the retry must not be sent while the unload is under way");
  finishUnload();
  await sent;
  assert.deepEqual(order.slice(1), ["unload answered", "request"]);
});

test("no unload for an answer, an overflow, a model of another provider, and a failed unload does not stop the next request", async () => {
  const { models, fetches } = fakeModels([
    { stopReason: "stop" },
    failed("400 the request exceeds the available context size"),
    failed("503 overloaded"),
    failed("Connection error."),
    { stopReason: "stop" },
  ]);
  let unloads = 0;
  const recovered = withBackendRecovery(models, { fetchImpl: async () => { unloads += 1; throw new Error("connection refused"); } });
  const request = async () => new Response("{}");
  recovered.stream(SWAP, {}, { fetch: request });
  recovered.stream(SWAP, {}, { fetch: request });
  const other = { fetch: request };
  recovered.stream({ provider: "anthropic", id: "claude", baseUrl: "https://example.invalid" }, {}, other);
  await settle();
  assert.equal(unloads, 0);
  assert.equal(fetches[2], request, "another provider's request is passed through untouched");

  recovered.stream(SWAP, {}, { fetch: request });
  await settle();
  assert.equal(unloads, 1);
  recovered.stream(SWAP, {}, { fetch: request });
  assert.equal((await fetches[4]("http://localhost:8888/v1/chat/completions", {})).status, 200);
});

const ENGINE_DIED = "the engine stopped unexpectedly (process exited; status unavailable); the next request restarts it";

// Breaks caught: a server from localProviders left out of the recovery; an
// unload that hangs on one computer holding the requests to another.
test("a named local server is unloaded at its own address, and only its own requests wait", async () => {
  const { models, fetches } = fakeModels([failed("503 the engine stopped unexpectedly"), { stopReason: "stop" }]);
  const unloads = [];
  const recovered = withBackendRecovery(models, { fetchImpl: (url) => { unloads.push(url); return new Promise(() => undefined); } });
  const request = async () => new Response("{}");
  recovered.stream({ provider: "desktop", id: "Qwen", baseUrl: "http://desktop:8888/v1" }, {}, { fetch: request });
  await settle();
  assert.deepEqual(unloads, ["http://desktop:8888/api/models/unload/Qwen"]);
  recovered.stream(SWAP, {}, { fetch: request });
  const answered = await Promise.race([fetches[1](SWAP.baseUrl, {}).then(() => true), settle().then(settle).then(() => false)]);
  assert.equal(answered, true, "a request to another server must not wait for this unload");
});

test("an engine death reported inside a stream is a server failure, and is marked so pi retries it", () => {
  assert.equal(backendFailed(failed(ENGINE_DIED)), true);
  assert.equal(backendFailed(failed("the engine restarted while this request was running; it was not completed")), true);
  assert.equal(backendFailed(failed("the engine's logits became non-finite (#879)")), true);
  assert.equal(backendFailed(failed("the reply did not match the schema")), false);

  const died = { provider: "llama-swap", ...failed(ENGINE_DIED) };
  assert.equal(isRetryableAssistantError(died), false, "pi alone would end the run on this text");
  markServerFailure(died);
  assert.equal(isRetryableAssistantError(died), true);
  assert.ok(died.errorMessage.endsWith(ENGINE_DIED), "the server's own words are kept");

  for (const untouched of [
    { provider: "anthropic", ...failed(ENGINE_DIED) },
    { provider: "llama-swap", ...failed("503 overloaded") },
    { provider: "llama-swap", ...failed("the reply did not match the schema") },
    { provider: "llama-swap", ...failed("400 the request exceeds the available context size") },
    { provider: "llama-swap", stopReason: "stop" },
  ]) {
    const before = untouched.errorMessage;
    markServerFailure(untouched);
    assert.equal(untouched.errorMessage, before);
  }
});

test("an engine death in the middle of a stream is unloaded and retried, and the run goes on", async () => {
  const root = mkdtempSync(join(tmpdir(), "carto-recover-project-"));
  mkdirSync(join(root, ".brain"));
  const order = [];
  const server = createServer((req, res) => {
    if (req.method === "POST" && req.url === "/api/models/unload/Swift") {
      order.push("unload");
      res.end("OK");
    } else if (req.method === "POST" && req.url === "/v1/chat/completions") {
      req.resume();
      req.on("end", () => {
        const first = !order.includes("request");
        order.push("request");
        const frame = (delta, finish) => `data: ${JSON.stringify({ choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
        res.writeHead(200, { "content-type": "text/event-stream" });
        if (first) {
          // What a Strata server writes when its engine dies under a started stream.
          res.write(frame({ role: "assistant", content: "Let me" }, null));
          res.end(`data: ${JSON.stringify({ error: { type: "server_error", message: ENGINE_DIED } })}\n\ndata: [DONE]\n\n`);
          return;
        }
        res.write(frame({ role: "assistant", tool_calls: [{ index: 0, id: "sleep-1", type: "function", function: { name: "sleep", arguments: "{}" } }] }, null));
        res.end(`${frame({}, "tool_calls")}data: [DONE]\n\n`);
      });
    } else {
      res.writeHead(404);
      res.end();
    }
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const model = { provider: "llama-swap", modelId: "Swift" };
  const models = configuredModels({ version: 1, model: "llama-swap/Swift", llamaSwapEndpoint: `http://127.0.0.1:${server.address().port}/v1` }, model);
  const brain = await openBrain(":memory:");
  // pi waits two seconds before it tries again; here that time passes at once.
  let clock = Date.now();
  const setTimer = (callback, delay) => { const timer = setImmediate(() => { clock += delay; callback(); }); return () => clearImmediate(timer); };
  const session = await openLiveSession({ root, brain, models, model, now: () => clock, setTimer });
  try {
    assert.equal((await (await submitInput(session, "hello")).wait(BACKGROUND_CONTEXT)).status, "done");
    assert.deepEqual(order, ["request", "unload", "request"], "the failed request, the unload, then the retry that the run goes on with");
  } finally {
    await closeLiveSession(session);
    await brain.close();
    await new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); });
    rmSync(root, { recursive: true, force: true });
  }
});
