import "./agent-reminder.mjs";
import assert from "node:assert/strict";
import test from "node:test";

import { backendFailed, unloadUrl, withBackendRecovery } from "../dist/runtime/backend-recovery.js";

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
