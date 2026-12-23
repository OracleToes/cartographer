/**
 * R4: global config, advertised-capacity discovery, the llama-swap provider,
 * and the placeholder headless driver. Everything here is offline: discovery
 * runs against injected fakes, the driver against the faux provider, and the
 * CLI against a fresh CARTO_HOME that never reaches the network.
 */
import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Readable, Writable } from "node:stream";
import test, { describe } from "node:test";

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { createModels } from "@earendil-works/pi-ai";
import { fauxAssistantMessage, fauxProvider, fauxToolCall } from "@earendil-works/pi-ai/providers/faux";

import { openBrain } from "../dist/runtime/brain-store.js";
import { bashWaitLimits, loadGlobalConfig, parseConfig, parseModelRef, ConfigError, saveGlobalConfig, updateConfigModel } from "../dist/runtime/config.js";
import { advertisedCapacityOf, advertisedVisionOf, catalogModel, configuredModels, modelsForConfig, UNKNOWN_MAX_TOKENS } from "../dist/runtime/llama-swap-model.js";
import { findModel, refreshErrorLine } from "../dist/runtime/model-catalog.js";
import { runHeadless, applyCapacityRefresh } from "../dist/runtime/headless.js";
import { brainDatabasePath, wipeProjectBrain } from "../dist/runtime/paths.js";
import { openLiveSession, closeLiveSession, submitInput, applyRecordActionNow } from "../dist/runtime/live-session.js";
import { runEndText } from "../dist/runtime/run-end.js";
import { ATLAS_INDEX_TITLE } from "../dist/domain/projection.js";
import { isOlder, MINIMUM_NODE } from "../dist/runtime/versions.js";
import { createServer } from "node:http";

const tempDir = () => mkdtempSync(join(tmpdir(), "carto-r4-"));
const FIXED_NOW = () => 1_700_000_000_000;

const fakeFetch = (body, { ok = true } = {}) => async () => ({ ok, json: async () => body });
const captureStream = () => {
  let text = "";
  const stream = new Writable({ write(chunk, _encoding, callback) { text += chunk.toString(); callback(); } });
  return { stream, text: () => text };
};

// Each test has its own temporary home, project, models, and HTTP server.
// Running independent cases concurrently avoids a serial headless/CLI tail.
describe("configuration and headless", { concurrency: 3 }, () => {
// ---------- config ----------

test("parseModelRef splits on the first slash; the model id keeps the rest", () => {
  assert.deepEqual(parseModelRef("llama-swap/ByteShape"), { provider: "llama-swap", modelId: "ByteShape" });
  assert.deepEqual(parseModelRef("llama-swap/unsloth/Qwen3.8-27B-GGUF"), { provider: "llama-swap", modelId: "unsloth/Qwen3.8-27B-GGUF" });
  assert.throws(() => parseModelRef("ByteShape"), ConfigError);
  assert.throws(() => parseModelRef("/ByteShape"), ConfigError);
  assert.throws(() => parseModelRef("llama-swap/"), ConfigError);
});

test("parseConfig rejects a bad version, model, endpoint, context window, and collapse warning", () => {
  assert.throws(() => parseConfig({ version: 2, model: "llama-swap/x" }), /version must be 1/);
  assert.throws(() => parseConfig({ version: 1, model: 42 }), /model must be a string/);
  assert.throws(() => parseConfig({ version: 1, model: "llama-swap/x", llamaSwapEndpoint: "not-a-url" }), /not a valid URL/);
  assert.throws(() => parseConfig({ version: 1, model: "llama-swap/x", llamaSwapEndpoint: "file:///etc/passwd" }), /must be http/);
  assert.throws(() => parseConfig({ version: 1, model: "llama-swap/x", contextWindow: -1 }), /at least 0/);
  assert.throws(() => parseConfig({ version: 1, model: "llama-swap/x", contextWindow: "many" }), /integer/);
  assert.equal(parseConfig({ version: 1, model: "llama-swap/x", contextWindow: 512 }).contextWindow, 512, "the pin is the person's number — any integer ≥ 0 wins");
  assert.equal(parseConfig({ version: 1, model: "llama-swap/x", contextWindow: 0 }).contextWindow, 0, "0 is the valid 'no pin' pin");
  assert.throws(() => parseConfig({ version: 1, model: "llama-swap/x", collapseWarningPercent: 0 }), /from 1 to 100/);
  assert.throws(() => parseConfig({ version: 1, model: "llama-swap/x", collapseWarningPercent: 101 }), /from 1 to 100/);
  assert.throws(() => parseConfig({ version: 1, model: "llama-swap/x", collapseWarningPercent: 0.75 }), /from 1 to 100/);
  assert.throws(() => parseConfig({ version: 1, model: "llama-swap/x", collapseWarningPercent: "75" }), /from 1 to 100/);
  assert.equal(parseConfig({ version: 1, model: "llama-swap/x" }).collapseWarningPercent, undefined);
  assert.equal(parseConfig({ version: 1, model: "llama-swap/x", collapseWarningPercent: 1 }).collapseWarningPercent, 1);
  assert.equal(parseConfig({ version: 1, model: "llama-swap/x", collapseWarningPercent: 100 }).collapseWarningPercent, 100);
});

// Breaks caught: a misspelt mode read as "full" in silence (the person thinks
// the index is on and benchmarks the old head against itself); the error not
// naming the two values.
test("atlasMode is \"full\" or \"index\", and anything else is refused by name", () => {
  const base = { version: 1, model: "llama-swap/x" };
  assert.equal(parseConfig({ ...base, atlasMode: "full" }).atlasMode, "full");
  assert.equal(parseConfig({ ...base, atlasMode: "index" }).atlasMode, "index");
  for (const value of ["summary", "Index", "", true, 1, null]) {
    assert.throws(() => parseConfig({ ...base, atlasMode: value }), /atlasMode must be "full" .* or "index" .*; got /);
  }
});

test("the two bash waits are validated, and the longest wait is never below the default wait", () => {
  const base = { version: 1, model: "llama-swap/x" };
  for (const value of [0, -1, 0.0001, 2147484, "10", null]) {
    assert.throws(() => parseConfig({ ...base, bashTimeoutSeconds: value }), /bashTimeoutSeconds must be/);
    assert.throws(() => parseConfig({ ...base, bashMaxWaitSeconds: value }), /bashMaxWaitSeconds must be/);
  }
  assert.deepEqual(bashWaitLimits(undefined, undefined), { defaultSeconds: 10, maxSeconds: 600 });
  assert.deepEqual(bashWaitLimits(5, 900), { defaultSeconds: 5, maxSeconds: 900 });
  // A config that raised only the default above the longest wait still gets its default.
  assert.deepEqual(bashWaitLimits(1200, undefined), { defaultSeconds: 1200, maxSeconds: 1200 });
  assert.deepEqual(bashWaitLimits(30, 5), { defaultSeconds: 30, maxSeconds: 30 });
});

// Breaks caught: a setting parsed but dropped when the file is loaded, so the
// session never sees it; a setting, or a key this version does not know, lost
// when the model is changed; a key left from an older config stopping the
// start; a command-line override written into the file.
test("every setting survives loading, an override for one run, and a model change", async () => {
  const home = tempDir();
  const onDisk = () => JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
  try {
    const config = {
      version: 1, model: "llama-swap/ModelA", llamaSwapEndpoint: "http://localhost:8888/v1",
      localProviders: { desktop: { endpoint: "http://desktop:8888/v1", contextWindow: 9_000, visionModels: ["Qwen"] } },
      contextWindow: 75_000, anthropicContextWindow: 300_000, collapseWarningPercent: 80, userName: "OracleToes",
      bashTimeoutSeconds: 12.5, bashMaxWaitSeconds: 900, jobReminderMinutes: 3, atlasMode: "full", visionModels: ["vision/model"],
    };
    await saveGlobalConfig(config, home);
    assert.deepEqual(onDisk(), config);
    // Keys this version does not know: two left from an older config, one misspelt. They are the person's text, and stay.
    const written = { ...onDisk(), treePageSize: "many", collapseHeadLimitPercent: 60, contextwindow: 9 };
    writeFileSync(join(home, "config.json"), JSON.stringify(written));
    assert.deepEqual((await loadGlobalConfig({ home })).config, config);

    const overridden = await loadGlobalConfig({ home, modelOverride: "llama-swap/ModelB", contextWindowOverride: 40_960, llamaSwapEndpointOverride: "http://example:9/v1", collapseWarningPercentOverride: 60, userNameOverride: "Momo" });
    assert.deepEqual(overridden.config, { ...config, model: "llama-swap/ModelB", contextWindow: 40_960, llamaSwapEndpoint: "http://example:9/v1", collapseWarningPercent: 60, userName: "Momo" });
    assert.deepEqual(onDisk(), written, "an override is for one run");

    assert.equal(await updateConfigModel("llama-swap/ModelC", home), true);
    assert.deepEqual(onDisk(), { ...written, model: "llama-swap/ModelC" });
    assert.equal(await updateConfigModel("llama-swap/ModelC", home), false, "the same model again writes nothing");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("the head limit follows the collapse warning: 10 points under it, never below 20%", async () => {
  const { headLimitPercent } = await import("../dist/runtime/head-limit.js");
  for (const [warning, limit] of [[undefined, 65], [75, 65], [70, 60], [100, 90], [31, 21], [30, 20], [25, 20], [1, 20]]) {
    assert.equal(headLimitPercent(warning), limit, `warning ${warning}`);
  }
});

test("vision comes from visionModels or from the server's listing, on every catalog path", async () => {
  const config = { version: 1, model: "llama-swap/vision/model", llamaSwapEndpoint: "http://localhost:8888/v1", visionModels: ["vision/model"] };
  for (const visionModels of [null, "vision/model", [""], [" padded "], [2]]) {
    assert.throws(() => parseConfig({ ...config, visionModels }), /visionModels must be/);
  }
  const models = configuredModels(config, { provider: "llama-swap", modelId: "vision/model" }, {
    fetchImpl: fakeFetch({ data: [
      { id: "vision/model", context_length: 4096 },
      { id: "text", context_length: 4096 },
      { id: "advertised", context_length: 4096, architecture: { input_modalities: ["text", "image"] } },
    ] }),
  });
  assert.deepEqual(models.getModel("llama-swap", "vision/model").input, ["text", "image"], "before the server has answered");
  await models.refresh({ providers: ["llama-swap"] });
  assert.deepEqual(models.getModel("llama-swap", "vision/model").input, ["text", "image"]);
  assert.deepEqual(models.getModel("llama-swap", "text").input, ["text"]);
  assert.deepEqual(models.getModel("llama-swap", "advertised").input, ["text", "image"], "an advertised vision model needs no config");
  const noCapacity = configuredModels(config, { provider: "llama-swap", modelId: "vision/model" }, {
    fetchImpl: async (url) => ({ ok: true, json: async () => url.includes("/props?") ? { n_ctx: 4096 } : { data: [{ id: "vision/model" }] } }),
  });
  await noCapacity.refresh({ providers: ["llama-swap"] });
  assert.deepEqual(noCapacity.getModel("llama-swap", "vision/model").input, ["text", "image"], "the window came from /props");
});

test("the Brain ignores its own files in Git without changing project rules", () => {
  const root = tempDir();
  try {
    execFileSync("git", ["init", "-q", root]);
    const projectIgnore = "# project rules\n*.tmp\n";
    writeFileSync(join(root, ".gitignore"), projectIgnore);
    writeFileSync(join(root, "project.txt"), "project");
    const db = brainDatabasePath(root);
    writeFileSync(db, "private database");
    mkdirSync(join(root, ".brain", "context"));
    writeFileSync(join(root, ".brain", "context", "generation.sqlite"), "private context");
    writeFileSync(join(root, ".brain", "collapse-log.jsonl"), "private log");
    const ignore = join(root, ".brain", ".gitignore");
    const original = readFileSync(ignore, "utf8");
    assert.match(original, /^# Carto session data\n\*\n$/);
    assert.equal(brainDatabasePath(root), db);
    assert.equal(readFileSync(ignore, "utf8"), original);
    assert.equal(readFileSync(join(root, ".gitignore"), "utf8"), projectIgnore);
    const status = execFileSync("git", ["-C", root, "status", "--short", "--untracked-files=all"], { encoding: "utf8" });
    assert.match(status, /\?\? project\.txt/);
    assert.match(status, /\?\? \.gitignore/);
    assert.doesNotMatch(status, /\.brain/);
    // Ignore rules protect untracked files, but never untrack a forced add.
    execFileSync("git", ["-C", root, "add", "-f", ".brain/brain.sqlite"]);
    assert.match(execFileSync("git", ["-C", root, "status", "--short"], { encoding: "utf8" }), /A  \.brain\/brain\.sqlite/);
  } finally { rmSync(root, { recursive: true, force: true }); }
});

test("existing Brain ignore rules are preserved and an unsafe symlink is refused", () => {
  const root = tempDir(), elsewhere = tempDir();
  try {
    mkdirSync(join(root, ".brain"));
    const ignore = join(root, ".brain", ".gitignore");
    writeFileSync(ignore, "# existing\n!important");
    brainDatabasePath(root);
    const updated = readFileSync(ignore, "utf8");
    assert.match(updated, /^# existing\n!important\n# Carto session data\n\*\n$/);
    brainDatabasePath(root);
    assert.equal(readFileSync(ignore, "utf8"), updated);
    rmSync(ignore);
    const target = join(elsewhere, "target");
    writeFileSync(target, "untouched");
    symlinkSync(target, ignore);
    assert.throws(() => brainDatabasePath(root), /regular file/);
    assert.equal(readFileSync(target, "utf8"), "untouched");
    rmSync(join(root, ".brain"), { recursive: true });
    symlinkSync(elsewhere, join(root, ".brain"));
    assert.throws(() => brainDatabasePath(root), /real directory/);
    assert.equal(readFileSync(target, "utf8"), "untouched");
  } finally { rmSync(root, { recursive: true, force: true }); rmSync(elsewhere, { recursive: true, force: true }); }
});

test("a missing config with --model is created; a later load reads it back", async () => {
  const home = tempDir();
  try {
    const first = await loadGlobalConfig({ home, modelOverride: "llama-swap/ByteShape", llamaSwapEndpointOverride: "http://localhost:8888/v1/", contextWindowOverride: 75_000, collapseWarningPercentOverride: 80 });
    assert.equal(first.created, true);
    assert.equal(first.config.llamaSwapEndpoint, "http://localhost:8888/v1");
    const raw = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
    assert.deepEqual(raw, { version: 1, model: "llama-swap/ByteShape", llamaSwapEndpoint: "http://localhost:8888/v1", contextWindow: 75_000, collapseWarningPercent: 80 });

    const second = await loadGlobalConfig({ home });
    assert.equal(second.created, false);
    assert.deepEqual(second.config, first.config);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("a corrupt config names its path and the parse failure", async () => {
  const home = tempDir();
  try {
    writeFileSync(join(home, "config.json"), "{ not json");
    await assert.rejects(loadGlobalConfig({ home }), (error) => {
      assert.match(error.message, /config\.json/);
      assert.match(error.message, /not valid JSON/);
      return true;
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ---------- advertised capacity ----------

test("capacity advertisement is read from context_length, then context_window, then legacy meta.n_ctx", () => {
  const base = { id: "ByteShape" };
  assert.deepEqual(advertisedCapacityOf({ ...base, context_length: 131_072 }), { capacity: 131_072, source: "context_length" });
  assert.deepEqual(advertisedCapacityOf({ ...base, context_window: 98_304 }), { capacity: 98_304, source: "context_window" });
  assert.deepEqual(advertisedCapacityOf({ ...base, meta: { n_ctx: 65_536 } }), { capacity: 65_536, source: "meta.n_ctx" });
  assert.deepEqual(advertisedCapacityOf({ ...base, context_length: 131_072, context_window: 98_304, meta: { n_ctx: 65_536 } }), { capacity: 131_072, source: "context_length" });
  assert.deepEqual(advertisedCapacityOf({ ...base, context_length: -1, context_window: 98_304, meta: { n_ctx: 65_536 } }), { capacity: 98_304, source: "context_window" });
  assert.equal(advertisedCapacityOf(base), undefined);
  assert.equal(advertisedCapacityOf("junk"), undefined);
});

test("a listing entry maps to a Model: the configured pin wins, then the advertised window, else unknown", () => {
  const pinnedHigh = catalogModel({ id: "ByteShape", context_length: 131_072 }, 75_000, "http://x/v1");
  assert.equal(pinnedHigh.contextWindow, 75_000, "the pin wins over an advertised window above it");
  assert.equal(pinnedHigh.maxTokens, 75_000);
  const pinnedLow = catalogModel({ id: "ByteShape", context_length: 65_536 }, 131_072, "http://x/v1");
  assert.equal(pinnedLow.contextWindow, 131_072, "the pin can raise the server above its advertised window");
  const silentPin = catalogModel({ id: "ByteShape" }, 75_000, "http://x/v1");
  assert.equal(silentPin.contextWindow, 75_000, "the pin serves a silent server");
  const advertised = catalogModel({ id: "ByteShape", context_length: 65_536 }, undefined, "http://x/v1");
  assert.deepEqual([advertised.contextWindow, advertised.maxTokens], [65_536, 65_536], "no pin: the server's advertised window is the truth");
  const zeroPin = catalogModel({ id: "ByteShape", context_length: 65_536 }, 0, "http://x/v1");
  assert.equal(zeroPin.contextWindow, 65_536, "a configured 0 means no pin, so the advertised window stands");
  const unknown = catalogModel({ id: "ByteShape" }, undefined, "http://x/v1");
  assert.deepEqual([unknown.contextWindow, unknown.maxTokens], [0, UNKNOWN_MAX_TOKENS], "no pin and no advertisement: the window is unknown and generation is uncapped");
  assert.equal(catalogModel({ context_length: 65_536 }, 75_000, "http://x/v1"), undefined);
  assert.equal(catalogModel({ id: "  " }, 75_000, "http://x/v1"), undefined);
});

test("vision advertisement is read from architecture.input_modalities, with visionModels as an explicit allowlist", () => {
  // The advertisement reader.
  assert.equal(advertisedVisionOf({ id: "m", architecture: { input_modalities: ["text", "image"] } }), true);
  assert.equal(advertisedVisionOf({ id: "m", architecture: { input_modalities: ["image"] } }), true);
  assert.equal(advertisedVisionOf({ id: "m", input_modalities: ["text", "image"] }), true, "a top-level input_modalities also counts");
  assert.equal(advertisedVisionOf({ id: "m", architecture: { input_modalities: ["text"] } }), false);
  assert.equal(advertisedVisionOf({ id: "m", architecture: { input_modalities: "image" } }), false, "a non-array advertisement is not vision");
  assert.equal(advertisedVisionOf({ id: "m" }), false);
  assert.equal(advertisedVisionOf("junk"), false);

  // The listing entry maps to a Model: an advertised vision model needs no config.
  const strataLike = { id: "Qwen4-35B-A3B", context_length: 131_072, architecture: { input_modalities: ["text", "image"], output_modalities: ["text"] } };
  assert.deepEqual(catalogModel(strataLike, undefined, "http://x/v1").input, ["text", "image"]);
  assert.deepEqual(catalogModel({ ...strataLike, architecture: { input_modalities: ["text"] } }, undefined, "http://x/v1").input, ["text"], "a text-only advertisement stays text-only");
  // visionModels still enables image for a silent server that advertises nothing.
  assert.deepEqual(catalogModel({ id: "Bonsai-2.5", context_length: 4096 }, undefined, "http://x/v1", ["Bonsai-2.5"]).input, ["text", "image"]);
  // …and neither signal means text.
  assert.deepEqual(catalogModel({ id: "Bonsai-2.5", context_length: 4096 }, undefined, "http://x/v1", ["other"]).input, ["text"]);
});

// ---------- the llama-swap provider ----------

const swapConfig = { version: 1, model: "llama-swap/ByteShape", llamaSwapEndpoint: "http://localhost:8888/v1", contextWindow: 75_000 };

test("a provider that is neither built in nor in localProviders fails plainly", () => {
  assert.throws(() => modelsForConfig(swapConfig, { provider: "openrouter", modelId: "x" }), /No provider named "openrouter" is configured/);
  assert.throws(() => configuredModels(swapConfig, { provider: "openrouter", modelId: "x" }), /No provider named "openrouter" is configured/);
  assert.throws(() => modelsForConfig({ version: 1, model: "llama-swap/x" }, { provider: "llama-swap", modelId: "x" }), /llamaSwapEndpoint/);
});

// ---------- both providers in one run ----------

const noCredential = {};
const withKey = { ANTHROPIC_API_KEY: "sk-ant-test" };
const providerIds = (models) => models.getProviders().map((provider) => provider.id).sort();

test("a llama-swap run also lists Anthropic models when the environment holds a credential, and only then", () => {
  const ref = { provider: "llama-swap", modelId: "ByteShape" };
  assert.deepEqual(providerIds(configuredModels(swapConfig, ref, { environment: noCredential })), ["llama-swap"]);
  assert.deepEqual(providerIds(configuredModels(swapConfig, ref, { environment: { ANTHROPIC_API_KEY: "" } })), ["llama-swap"], "an empty value is no credential");
  const both = configuredModels(swapConfig, ref, { environment: withKey });
  assert.deepEqual(providerIds(both), ["anthropic", "llama-swap"]);
  assert.equal(both.getModel("llama-swap", "ByteShape").contextWindow, 75_000, "the starting model keeps its baseline");
  assert.equal(both.getModel("anthropic", "claude-sonnet-5-5").api, "anthropic-messages");
  for (const environment of [
    { ANTHROPIC_AUTH_TOKEN: "t" },
    { ANTHROPIC_OAUTH_TOKEN: "t" },
    { ANTHROPIC_FEDERATION_RULE_ID: "r", ANTHROPIC_ORGANIZATION_ID: "o", ANTHROPIC_IDENTITY_TOKEN_FILE: "/f" },
  ]) {
    assert.deepEqual(providerIds(configuredModels(swapConfig, ref, { environment })), ["anthropic", "llama-swap"], JSON.stringify(Object.keys(environment)));
  }
  assert.deepEqual(
    providerIds(configuredModels(swapConfig, ref, { environment: { ANTHROPIC_FEDERATION_RULE_ID: "r", ANTHROPIC_ORGANIZATION_ID: "o" } })),
    ["llama-swap"],
    "workload identity needs all three values",
  );
});

test("an Anthropic run also lists the llama-swap server's models when the config has an endpoint", async () => {
  const ref = { provider: "anthropic", modelId: "claude-sonnet-5-5" };
  const config = { version: 1, model: "anthropic/claude-sonnet-5-5", llamaSwapEndpoint: "http://localhost:8888/v1" };
  const listing = { data: [{ id: "ByteShape", context_length: 65_536 }, { id: "Bonsai" }] };
  const models = configuredModels(config, ref, { environment: noCredential, fetchImpl: fakeFetch(listing), activeModelId: () => undefined });
  assert.deepEqual(providerIds(models), ["anthropic", "llama-swap"]);
  assert.deepEqual(models.getModels("llama-swap"), [], "no baseline: nothing is listed before the server answers");
  const result = await models.refresh({ providers: ["llama-swap", "anthropic"] });
  assert.equal(result.errors.size, 0);
  assert.deepEqual(models.getModels("llama-swap").map((model) => model.id).sort(), ["Bonsai", "ByteShape"]);
  assert.equal(models.getModel("llama-swap", "ByteShape").contextWindow, 65_536);
  assert.equal(models.getModel("anthropic", "claude-sonnet-5-5").contextWindow, 1_000_000, "the refresh leaves the Anthropic catalog alone");
});

test("a bare llama-server is mirrored onto the active llama-swap model only, never onto an Anthropic model id", async () => {
  const ref = { provider: "anthropic", modelId: "claude-sonnet-5-5" };
  const config = { version: 1, model: "anthropic/claude-sonnet-5-5", llamaSwapEndpoint: "http://localhost:8888/v1" };
  const bare = { data: [{ id: "Qwen.gguf", owned_by: "llamacpp", meta: { n_ctx: 32_768 } }] };
  let active;
  const urls = [];
  const fetchImpl = async (url) => { urls.push(url); return { ok: true, json: async () => bare }; };
  const models = configuredModels(config, ref, { environment: noCredential, fetchImpl, activeModelId: () => active });
  await models.refresh({ providers: ["llama-swap"] });
  assert.deepEqual(models.getModels("llama-swap").map((model) => model.id), ["Qwen.gguf"], "on an Anthropic model the listing stands as given");
  assert.deepEqual(urls, ["http://localhost:8888/v1/models"], "and no /props request is made for a model that is not llama-swap's");
  active = "Route";
  await models.refresh({ providers: ["llama-swap"] });
  assert.equal(models.getModel("llama-swap", "Route").contextWindow, 32_768, "after a switch to llama-swap the active id is mirrored");
});

// ---------- named local servers ----------

const namedConfig = {
  version: 1,
  model: "desktop/Qwen",
  llamaSwapEndpoint: "http://localhost:8888/v1",
  contextWindow: 35_000,
  localProviders: {
    desktop: { endpoint: "http://desktop:8888/v1", visionModels: ["Qwen"] },
    laptop: { endpoint: "http://laptop:9000/v1", contextWindow: 16_384 },
  },
};

// Breaks caught: a name that shadows a built-in provider or cannot be typed as
// "name/model"; a server with no address accepted and failing only at a request.
test("localProviders is validated: names, endpoints, windows and vision lists", () => {
  const parse = (localProviders) => parseConfig({ version: 1, model: "llama-swap/x", localProviders });
  assert.deepEqual(parse({ desktop: { endpoint: "http://desktop:8888/v1/" } }).localProviders, { desktop: { endpoint: "http://desktop:8888/v1" } });
  for (const name of ["llama-swap", "anthropic"]) assert.throws(() => parse({ [name]: { endpoint: "http://h/v1" } }), /cannot use the name/);
  for (const name of ["", "My PC", "a/b", "Desktop"]) assert.throws(() => parse({ [name]: { endpoint: "http://h/v1" } }), /must be lower-case/);
  for (const value of [null, [], "http://h/v1"]) assert.throws(() => parse(value), /localProviders must be an object/);
  assert.throws(() => parse({ desktop: "http://h/v1" }), /localProviders\.desktop must be an object/);
  assert.throws(() => parse({ desktop: {} }), /localProviders\.desktop needs an endpoint/);
  assert.throws(() => parse({ desktop: { endpoint: "desktop" } }), /localProviders\.desktop\.endpoint is not a valid URL/);
  assert.throws(() => parse({ desktop: { endpoint: "http://h/v1", contextWindow: -1 } }), /localProviders\.desktop\.contextWindow must be/);
  assert.throws(() => parse({ desktop: { endpoint: "http://h/v1", visionModels: "Qwen" } }), /localProviders\.desktop\.visionModels must be/);
});

// Breaks caught: the servers lost when the picker saves a model; --endpoint or
// --context-window landing on llama-swap when the run starts on a named server.
test("named servers survive a model change, and the command line's endpoint and window go to the server the run starts on", async () => {
  const home = tempDir(), fresh = tempDir();
  try {
    await saveGlobalConfig(namedConfig, home);
    await updateConfigModel("laptop/Small", home);
    const loaded = (await loadGlobalConfig({ home })).config;
    assert.equal(loaded.model, "laptop/Small");
    assert.deepEqual(loaded.localProviders, namedConfig.localProviders);

    // Break caught: a server given with --endpoint for one run saved as the
    // default model, so that the next plain start finds no such provider.
    await assert.rejects(updateConfigModel("elsewhere/Big", home), /^ConfigError: elsewhere\/Big is for this run only\. To keep it, add "elsewhere" to localProviders/);
    const { llamaSwapEndpoint: _address, ...namedOnly } = namedConfig;
    await saveGlobalConfig(namedOnly, fresh);
    await assert.rejects(updateConfigModel("llama-swap/x", fresh), /llama-swap\/x is for this run only\. To keep it, add llamaSwapEndpoint/);
    assert.equal((await loadGlobalConfig({ home: fresh })).config.model, "desktop/Qwen");
    rmSync(join(fresh, "config.json"));
    assert.equal((await loadGlobalConfig({ home })).config.model, "laptop/Small");

    const onDesktop = (await loadGlobalConfig({ home, modelOverride: "desktop/Qwen", llamaSwapEndpointOverride: "http://10.0.0.2:1/v1", contextWindowOverride: 9_000 })).config;
    assert.deepEqual(onDesktop.localProviders.desktop, { endpoint: "http://10.0.0.2:1/v1", visionModels: ["Qwen"], contextWindow: 9_000 });
    assert.deepEqual(onDesktop.localProviders.laptop, namedConfig.localProviders.laptop);
    assert.equal(onDesktop.llamaSwapEndpoint, "http://localhost:8888/v1");
    assert.equal(onDesktop.contextWindow, 35_000);

    const onSwap = (await loadGlobalConfig({ home, modelOverride: "llama-swap/x", llamaSwapEndpointOverride: "http://10.0.0.2:1/v1" })).config;
    assert.equal(onSwap.llamaSwapEndpoint, "http://10.0.0.2:1/v1");
    assert.deepEqual(onSwap.localProviders, namedConfig.localProviders);
    assert.deepEqual(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).localProviders, namedConfig.localProviders, "an override is for one run");

    await assert.rejects(loadGlobalConfig({ home: fresh, modelOverride: "desktop/Qwen" }), /No provider named "desktop"/);
    assert.equal(existsSync(join(fresh, "config.json")), false, "a config that cannot start is not written");
    await loadGlobalConfig({ home: fresh, modelOverride: "desktop/Qwen", llamaSwapEndpointOverride: "http://desktop:8888/v1", contextWindowOverride: 9_000 });
    assert.deepEqual((await loadGlobalConfig({ home: fresh })).config, { version: 1, model: "desktop/Qwen", localProviders: { desktop: { endpoint: "http://desktop:8888/v1", contextWindow: 9_000 } } });
  } finally { rmSync(home, { recursive: true, force: true }); rmSync(fresh, { recursive: true, force: true }); }
});

// Breaks caught: two servers with the same model id sharing one address or
// window; the top-level pin or vision list leaking onto a named server; the
// active id of one server added to the list of another.
test("every local server is listed under its own name, address, window and vision list, whichever one the run starts on", async () => {
  const fetchImpl = async (url) => ({ ok: true, json: async () => ({ data: [{ id: "Qwen", context_length: url.includes("//desktop") ? 131_072 : 65_536 }] }) });
  for (const [provider, modelId] of [["desktop", "Qwen"], ["llama-swap", "Qwen"], ["anthropic", "claude-sonnet-5-5"]]) {
    const models = configuredModels(namedConfig, { provider, modelId }, { environment: noCredential, fetchImpl, activeModelId: (asked) => (asked === provider ? modelId : undefined) });
    assert.equal((await models.refresh()).errors.size, 0);
    const seen = Object.fromEntries(["llama-swap", "desktop", "laptop"].map((name) => [name, models.getModels(name).map((m) => [m.id, m.provider, m.baseUrl, m.contextWindow, m.input.includes("image")])]));
    assert.deepEqual(seen, {
      "llama-swap": [["Qwen", "llama-swap", "http://localhost:8888/v1", 35_000, false]],
      desktop: [["Qwen", "desktop", "http://desktop:8888/v1", 131_072, true]],
      laptop: [["Qwen", "laptop", "http://laptop:9000/v1", 16_384, false]],
    }, `started on ${provider}`);
  }
});

// Break caught: a computer that is asleep holds the start of a run and the
// model picker until the system gives up on the connection, minutes later.
test("a server that never answers is given up on, and the others are still listed", { timeout: 3_000 }, async () => {
  const fetchImpl = (url, { signal }) => url.includes("//laptop")
    ? new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)))
    : Promise.resolve({ ok: true, json: async () => ({ data: [{ id: "Qwen" }] }) });
  const models = configuredModels(namedConfig, { provider: "desktop", modelId: "Qwen" }, { environment: noCredential, fetchImpl, listTimeoutMs: 20 });
  // The deadline's timer does not keep the process alive by itself.
  const alive = setInterval(() => undefined, 1_000);
  try {
    const { errors } = await models.refresh();
    assert.deepEqual([...errors.keys()], ["laptop"]);
    assert.match(String(errors.get("laptop").cause ?? errors.get("laptop")), /laptop did not answer within 0\.02 s/);
    assert.equal(models.getModel("desktop", "Qwen").id, "Qwen");
  } finally { clearInterval(alive); }
});

// Breaks caught: a typed /model that asks every server, so one that is asleep
// holds up a switch to another; a server that is off reported as a typo.
test("a typed model asks only the server it is on, and a failure names the server or the choices", async () => {
  let asked = [];
  const fetchImpl = async (url) => {
    const host = new URL(url).hostname;
    if (!url.includes("/props")) asked.push(host);
    if (host === "laptop") throw new TypeError("fetch failed", { cause: Object.assign(new Error("refused"), { code: "ECONNREFUSED" }) });
    return { ok: true, json: async () => ({ data: [{ id: "Qwen" }, { id: "Both" }, { id: `only-${host}` }] }) };
  };
  const active = { provider: "anthropic", modelId: "claude-sonnet-5-5" };
  const models = configuredModels(namedConfig, active, { environment: noCredential, fetchImpl });
  const find = async (spec, options) => { asked = []; return findModel(models, spec, active, options); };

  assert.deepEqual(await find("desktop/Qwen"), { model: { provider: "desktop", modelId: "Qwen" } });
  assert.deepEqual(asked, ["desktop"]);
  assert.deepEqual(await find("desktop/Qwen"), { model: { provider: "desktop", modelId: "Qwen" } });
  assert.deepEqual(asked, [], "a known model needs no list");
  await find("desktop/Qwen", { refreshKnown: true });
  assert.deepEqual(asked, ["desktop"]);
  assert.deepEqual(await find("only-localhost"), { model: { provider: "llama-swap", modelId: "only-localhost" } });
  assert.deepEqual(asked.sort(), ["desktop", "laptop", "localhost"], "a bare id can be on any server");

  assert.match((await find("laptop/Small")).problem, /unknown model "laptop\/Small" \(laptop gave no model list at http:\/\/laptop:9000\/v1\/models \(ECONNREFUSED\)\)/);
  assert.match((await find("Both")).problem, /"Both" is on more than one server: .*desktop\/Both/);
  assert.equal(refreshErrorLine([{ provider: "a", message: "x" }, { provider: "b", message: "y" }]), "no model list from a, b");
});

test("the Anthropic pin is its own setting; contextWindow is the pin only when it is unset", () => {
  const ref = { provider: "anthropic", modelId: "claude-sonnet-5-5" };
  const modelOf = (config) => configuredModels({ version: 1, model: "anthropic/claude-sonnet-5-5", ...config }, ref).getModel("anthropic", "claude-sonnet-5-5");
  const window = (config) => modelOf(config).contextWindow;
  assert.equal(window({}), 1_000_000, "no pin: the window of pi-ai's catalog");
  assert.equal(modelOf({ contextWindow: 35_000 }).maxTokens, 35_000, "a pin lowers the output cap too");
  assert.equal(window({ anthropicContextWindow: 200_000 }), 200_000);
  assert.equal(window({ anthropicContextWindow: 200_000, contextWindow: 35_000 }), 200_000, "the Anthropic pin wins over contextWindow");
  assert.equal(window({ contextWindow: 35_000 }), 35_000, "unset: contextWindow is the pin, as before");
  assert.equal(window({ anthropicContextWindow: 0, contextWindow: 35_000 }), 1_000_000, "0 means no pin, whatever contextWindow says");
  assert.equal(window({ anthropicContextWindow: 5_000_000 }), 1_000_000, "it never raises the window");

  const swapRef = { provider: "llama-swap", modelId: "ByteShape" };
  const both = configuredModels({ ...swapConfig, anthropicContextWindow: 200_000 }, swapRef, { environment: withKey });
  assert.equal(both.getModel("llama-swap", "ByteShape").contextWindow, 75_000, "the Anthropic pin never touches a llama-swap window");
  assert.equal(both.getModel("anthropic", "claude-sonnet-5-5").contextWindow, 200_000);
});

test("--context-window pins the provider of the model the run starts on", async () => {
  assert.throws(() => parseConfig({ version: 1, model: "llama-swap/x", anthropicContextWindow: -1 }), /anthropicContextWindow must be an integer of at least 0/);
  assert.equal(parseConfig({ version: 1, model: "llama-swap/x", anthropicContextWindow: 200_000 }).anthropicContextWindow, 200_000);
  const home = tempDir();
  try {
    await saveGlobalConfig({ version: 1, model: "llama-swap/ByteShape", llamaSwapEndpoint: "http://localhost:8888/v1", contextWindow: 75_000, anthropicContextWindow: 300_000 }, home);
    const plain = (await loadGlobalConfig({ home })).config;
    assert.deepEqual([plain.contextWindow, plain.anthropicContextWindow], [75_000, 300_000]);
    const onClaude = (await loadGlobalConfig({ home, modelOverride: "anthropic/claude-sonnet-5-5", contextWindowOverride: 200_000 })).config;
    assert.deepEqual([onClaude.contextWindow, onClaude.anthropicContextWindow], [75_000, 200_000], "an Anthropic start: the flag is the Anthropic pin and the llama-swap pin stands");
    const onSwap = (await loadGlobalConfig({ home, contextWindowOverride: 40_960 })).config;
    assert.deepEqual([onSwap.contextWindow, onSwap.anthropicContextWindow], [40_960, 300_000], "a llama-swap start: the flag is the llama-swap pin and the Anthropic pin stands");
    assert.equal(JSON.parse(readFileSync(join(home, "config.json"), "utf8")).anthropicContextWindow, 300_000, "the file is untouched");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  const fresh = tempDir();
  try {
    await loadGlobalConfig({ home: fresh, modelOverride: "anthropic/claude-sonnet-5-5", contextWindowOverride: 200_000 });
    assert.deepEqual(JSON.parse(readFileSync(join(fresh, "config.json"), "utf8")), { version: 1, model: "anthropic/claude-sonnet-5-5", anthropicContextWindow: 200_000 }, "a new file for an Anthropic model saves the Anthropic pin");
  } finally {
    rmSync(fresh, { recursive: true, force: true });
  }
});

// ---------- the headless driver (faux provider, scripted) ----------

const headlessFixture = async () => {
  const root = tempDir();
  mkdirSync(join(root, ".brain"), { recursive: true });
  mkdirSync(join(root, "src"), { recursive: true });
  writeFileSync(join(root, "src", "verify-me.ts"), "export const answer = 42;\n");
  // These headless cases do not reopen the Brain; persistence is covered by
  // the Brain and recovery suites, while the live generation remains on disk.
  const brain = await openBrain(":memory:");
  return { root, brain, cleanup: async () => { await brain.close(); rmSync(root, { recursive: true, force: true }); } };
};
const fauxFor = (contextWindow = 100_000) => {
  const faux = fauxProvider({ provider: "faux-test", models: [{ id: "faux-model", contextWindow }] });
  const models = createModels();
  models.setProvider(faux.provider);
  return { faux, models, ref: { provider: "faux-test", modelId: "faux-model" } };
};
const inputFrom = (lines) => Readable.from([lines.join("\n") + "\n"]);

test("stdin that is not a terminal and carries no lines announces itself instead of dying silently", async () => {
  const { root, brain, cleanup } = await headlessFixture();
  const { models, ref } = fauxFor();
  const out = captureStream();
  const err = captureStream();
  try {
    // Readable.from with an immediately-ended stream, like a closed stdin:
    const code = await runHeadless({ root, brain, models, model: ref, input: Readable.from([]), output: out.stream, error: err.stream, now: FIXED_NOW });
    assert.equal(code, 0);
    assert.match(err.text(), /nothing arrived on stdin and there was no terminal to type into/);
  } finally {
    await cleanup();
  }
});

test("a wipe keeps headless open and the next message reaches a genuinely fresh session", async () => {
  const root = tempDir();
  mkdirSync(join(root, ".brain"));
  let brain = await openBrain(join(root, ".brain", "brain.sqlite"));
  const { faux, models, ref } = fauxFor();
  const out = captureStream();
  const contexts = [];
  await brain.apply({ kind: "chat.record", record: { id: "old", author: "user", text: "OLD_SECRET_MESSAGE", createdAt: 1, updatedAt: 1 } }, 1);
  await brain.archiveEphemeral({ id: "old-archive", layer: "ephemeral", ephemeral: { kind: "plainText", text: "old archive" } }, "gen-old", 1);
  faux.setResponses([
    (context) => { contexts.push(JSON.stringify(context.messages)); return fauxAssistantMessage([fauxToolCall("chat", { text: "fresh answer" }, { id: "fresh-chat" })], { stopReason: "toolUse" }); },
    () => fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "fresh-sleep" })], { stopReason: "toolUse" }),
  ]);
  try {
    const code = await runHeadless({
      root, brain, models, model: ref, input: inputFrom(["/mode read-only", "/mode relaxed", "/wipe", "/wipe confirm", "/mode", "new question", "/quit"]), output: out.stream,
      resetProjectBrain: async () => { await brain.close(); await wipeProjectBrain(root); brain = await openBrain(join(root, ".brain", "brain.sqlite")); return { brain }; },
    });
    assert.equal(code, 0);
    assert.match(out.text(), /fresh session ready/);
    assert.match(out.text(), /mode: edit · file scope: strict/);
    assert.match(out.text(), /carto: fresh answer/);
    assert.ok(contexts.length > 0);
    assert.doesNotMatch(contexts[0], /OLD_SECRET_MESSAGE/);
    assert.match(contexts[0], /new question/);
    assert.deepEqual((await brain.read()).chat.map((entry) => entry.text), ["new question", "fresh answer"]);
    assert.equal((await brain.readArchive()).items.length, 0);
  } finally { await brain.close(); rmSync(root, { recursive: true, force: true }); }
});

// Break caught: chat is printed only when the run ends, minutes after it was said (VESSEL, 2026-12-22).
test("headless waits for consecutive tool rounds and prints their chat when it is said", async () => {
  const { root, brain, cleanup } = await headlessFixture();
  const { faux, models, ref } = fauxFor();
  faux.setResponses([
    () => fauxAssistantMessage([fauxToolCall("bash", { command: "echo 1" }, { id: "round-1" })], { stopReason: "toolUse" }),
    () => fauxAssistantMessage([fauxToolCall("bash", { command: "echo 2" }, { id: "round-2" })], { stopReason: "toolUse" }),
    () => fauxAssistantMessage([fauxToolCall("chat", { text: "rounds checked" }, { id: "round-chat" })], { stopReason: "toolUse" }),
    () => { duringRun = out.text(); return fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "round-stop" })], { stopReason: "toolUse" }); },
  ]);
  let duringRun = "";
  const out = captureStream();
  try {
    const code = await runHeadless({ root, brain, models, model: ref, input: inputFrom(["look", "/quit"]), output: out.stream, now: FIXED_NOW });
    assert.equal(code, 0);
    assert.match(duringRun, /carto: rounds checked/, "said while the run goes on");
    assert.equal(out.text().split("carto: rounds checked").length, 2, "and once");
    assert.match(out.text(), /carto · faux-test\/faux-model/);
  } finally {
    await cleanup();
  }
});

test("a run the model could not answer says why, in the workspace's words and the line driver's", async () => {
  assert.equal(runEndText({ status: "unanswered", reason: "model_error", detail: "Connection\n  error." }), "the model did not answer: Connection error.");
  assert.equal(runEndText({ status: "unanswered", reason: "model_error", detail: "x".repeat(5000) }).length, "the model did not answer: ".length + 301);
  // A code in it would clear the screen: none is left, a cut-off one and a bare control character included.
  assert.equal(runEndText({ status: "unanswered", reason: "model_error", detail: "\x1b[31mred \x1b[2J key\x07 refused\x1b[0m \x1b[" }).replace(/[^\x20-\x7e]/g, "#"), "the model did not answer: red key refused [");
  assert.equal(runEndText({ status: "unanswered", reason: "aborted" }), "the run was stopped");
  assert.equal(runEndText({ status: "unanswered", reason: "turn_limit", detail: "9 turns" }), "the run ended without an answer: turn limit (9 turns)");
  assert.equal(runEndText({ status: "withdrawn" }), 'the run ended with status "withdrawn"');

  const { root, brain, cleanup } = await headlessFixture();
  const { faux, models, ref } = fauxFor();
  faux.setResponses([() => fauxAssistantMessage([], { stopReason: "error", errorMessage: "401 no such key" })]);
  const out = captureStream();
  const err = captureStream();
  try {
    await runHeadless({ root, brain, models, model: ref, input: inputFrom(["look", "/quit"]), output: out.stream, error: err.stream, now: FIXED_NOW });
    assert.match(err.text(), /\(the model did not answer: 401 no such key\)/);
    assert.doesNotMatch(err.text(), /nothing was left to do/);
  } finally {
    await cleanup();
  }
});

test("a turn with no chat tool call ends quietly: silence, never model prose", async () => {
  const { root, brain, cleanup } = await headlessFixture();
  const { faux, models, ref } = fauxFor();
  faux.setResponses([
    (context) => fauxAssistantMessage([{ type: "text", text: "some plain prose the person must not see" }]),
  ]);
  const out = captureStream();
  try {
    const code = await runHeadless({ root, brain, models, model: ref, input: inputFrom(["think out loud", "/quit"]), output: out.stream, now: FIXED_NOW });
    assert.equal(code, 0);
    assert.doesNotMatch(out.text(), /some plain prose/);
    // Nothing to say is a legitimate end of a turn, not a condition to report.
    assert.doesNotMatch(out.text(), /no chat message|status/);
  } finally {
    await cleanup();
  }
});

test("/collapse runs the ceremony on the spot and reports it; /quit ends before later lines", async () => {
  const { root, brain, cleanup } = await headlessFixture();
  const { models, ref } = fauxFor();
  const out = captureStream();
  try {
    const code = await runHeadless({ root, brain, models, model: ref, input: inputFrom(["/collapse", "/quit", "must not be admitted"]), output: out.stream, now: FIXED_NOW });
    assert.equal(code, 0);
    assert.match(out.text(), /context collapsed and rebuilt from the Brain/);
    assert.match(out.text(), /swept gen-/);
    assert.ok(!(await brain.read()).chat.some((record) => record.text === "must not be admitted"), "lines after quit never reach the session");
  } finally {
    await cleanup();
  }
});

// Breaks caught: `/rule` sent as an ordinary message (the agent archives the
// rule a few collapses later and the person repeats it); the command word
// kept in the rule's text; a bare `/rule` sent to the agent as a message; a
// plain line pinned too; the agent never told the record is pinned.
test("/rule sends the message as a Chat record the person pinned; a bare /rule sends nothing; a plain line is not pinned", async () => {
  const { root, brain, cleanup } = await headlessFixture();
  const { faux, models, ref } = fauxFor();
  const seen = [];
  const rest = (context) => { seen.push(JSON.stringify(context.messages)); return fauxAssistantMessage([fauxToolCall("sleep", {}, { id: `rest-${seen.length}` })], { stopReason: "toolUse" }); };
  faux.setResponses([rest, rest]);
  const out = captureStream();
  const err = captureStream();
  try {
    const code = await runHeadless({ root, brain, models, model: ref, input: inputFrom(["/rule", "/rule Never use tabs.", "a plain line", "/quit"]), output: out.stream, error: err.stream, now: FIXED_NOW });
    assert.equal(code, 0);
    const said = (await brain.read()).chat.filter((record) => record.author === "user");
    assert.deepEqual(said.map((record) => [record.text, record.pinned]), [["Never use tabs.", "user"], ["a plain line", undefined]]);
    assert.match(err.text(), /\(\/rule <message>\)/, "a bare /rule says how to use it");
    assert.match(out.text(), /sent as a rule: C1 is pinned — the agent cannot archive or delete it/);
    assert.equal(seen.length, 2, "the bare /rule started no run");
    assert.match(seen[0], /P C1 · placed by [^\\]+ · you cannot archive or delete it/, "the agent's first state after the rule lists the pin");
    assert.doesNotMatch(seen[0], /\/rule/, "the agent reads the rule's words, not the command");
  } finally {
    await cleanup();
  }
});

// Breaks caught: the rule's pin placed in a second write after the record (or
// not at all), so the agent's `archive` gets in; a collapse dropping the pin or
// the record.
test("a rule holds against the agent's `archive` and is still pinned Chat after a collapse", async () => {
  const { root, brain, cleanup } = await headlessFixture();
  const { faux, models, ref } = fauxFor();
  let afterMark = "";
  faux.setResponses([
    () => fauxAssistantMessage([fauxToolCall("collapse", { message: "m", next: "n", keep: [], archive: ["C1"] }, { id: "archive-rule" })], { stopReason: "toolUse" }),
    (context) => { afterMark = JSON.stringify(context.messages); return fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "rest" })], { stopReason: "toolUse" }); },
  ]);
  const out = captureStream();
  try {
    const code = await runHeadless({ root, brain, models, model: ref, input: inputFrom(["/rule Never use tabs.", "/collapse", "/quit"]), output: out.stream, now: FIXED_NOW });
    assert.equal(code, 0);
    assert.match(afterMark, /C1 is pinned by [^\\]+, so it stays: you cannot archive or delete it/);
    assert.match(out.text(), /context collapsed and rebuilt from the Brain/);
    const after = await brain.read();
    const rule = after.chat.find((record) => record.text === "Never use tabs.");
    assert.equal(rule?.pinned, "user", "the rule is live Chat, pinned, after the collapse");
    assert.equal(rule?.mark, undefined);
  } finally {
    await cleanup();
  }
});

// ---------- atlasMode "index": every head the session builds is the index ----------

// One Atlas node far larger than the window allows: ~14,000 tokens of text in
// a 20,000-token window. Whole, it could not be collapsed onto (the head limit
// is 65%); as an index entry it is three lines.
const BIG_NODE_LINES = 700;
const bigNodeText = () => ["What this node holds, in one line.", ...Array.from({ length: BIG_NODE_LINES }, (_, index) => `detail line ${index} ${"lorem ipsum dolor sit amet ".repeat(3)}`)].join("\n");
const seedBigNode = async (brain, id = "big", title = "The big map") => {
  await brain.apply({ kind: "atlas.upsert", node: { id, title, text: bigNodeText(), links: [], attachments: [], createdAt: 1_700_000_000_000, updatedAt: 1_700_000_000_000 } }, 1_700_000_000_000);
};

// Breaks caught, each one a place the mode has to reach: the first head built
// full (the option not read when the session opens); the `collapse` tool's
// head limit costed full (the agent's collapse refused for a node the index
// would cut); the collapse itself building a full head (the index gone after
// the first collapse).
test("with atlasMode index, the first head, the collapse tool's head limit and the head after a collapse are all the index", async () => {
  const { root, brain, cleanup } = await headlessFixture();
  const { faux, models, ref } = fauxFor(20_000);
  await seedBigNode(brain);
  const seen = [];
  faux.setResponses([
    (context) => { seen.push(JSON.stringify(context)); return fauxAssistantMessage([fauxToolCall("collapse", { message: "Collapsing.", next: "Go on.", keep: [], archive: [] }, { id: "collapse-index" })], { stopReason: "toolUse" }); },
    (context) => { seen.push(JSON.stringify(context)); return fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "rest-index" })], { stopReason: "toolUse" }); },
  ]);
  const out = captureStream();
  try {
    const code = await runHeadless({ root, brain, models, model: ref, atlasMode: "index", input: inputFrom(["look", "/quit"]), output: out.stream, now: FIXED_NOW });
    assert.equal(code, 0);
    assert.equal(seen.length, 2, "the agent's collapse went through and the new context ran");
    assert.match(out.text(), /context collapsed and rebuilt from the Brain/);
    for (const [index, sent] of seen.entries()) {
      const which = index === 0 ? "the first head" : "the head after the collapse";
      assert.ok(sent.includes(ATLAS_INDEX_TITLE), `${which} carries the index title`);
      assert.ok(sent.includes("What this node holds, in one line."), `${which} shows the node's first line`);
      assert.match(sent, new RegExp(`… ${BIG_NODE_LINES + 1} lines, ~[\\d,]+ tokens in all: read A1`), `${which} says how large the node is and how to read it`);
      assert.ok(!sent.includes("detail line 0 "), `${which} leaves the node's later lines out`);
      // Break caught: the mode reaching the head but not the words, so the
      // model is sent cut nodes and never told they are cut.
      assert.ok(sent.includes("The Atlas in your context is an index:"), `${which} comes with the system prompt's index paragraph`);
      assert.ok(sent.includes("The index in your context shows a node's title and the first line of its text"), `${which} comes with the \`atlas\` tool's index words`);
    }
  } finally {
    await cleanup();
  }
});

// Break caught: the state's `after collapse:` line costed with the full Atlas
// while the head is the index: the agent reads that a collapse would leave the
// context nearly full (here over 90%) and is told a collapse would not help.
// The warning is set to 1% so the fill lines show in a small context.
test("with atlasMode index, the state's after-collapse forecast is the index head's size", async () => {
  const { root, brain, cleanup } = await headlessFixture();
  const { faux, models, ref } = fauxFor(20_000);
  await seedBigNode(brain);
  let sent = "";
  faux.setResponses([(context) => { sent = JSON.stringify(context); return fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "rest-forecast" })], { stopReason: "toolUse" }); }]);
  const out = captureStream();
  try {
    assert.equal(await runHeadless({ root, brain, models, model: ref, atlasMode: "index", collapseWarningPercent: 1, input: inputFrom(["look", "/quit"]), output: out.stream, now: FIXED_NOW }), 0);
    const after = /after collapse: ~(\d+)%/.exec(sent);
    assert.ok(after !== null, "the state carries the forecast line");
    assert.ok(Number(after[1]) < 40, `costed as the index, not the ~14,000-token node: ${after[0]}`);
  } finally {
    await cleanup();
  }
});

// Break caught: the index test above passing because the head is not in what
// the model is sent at all, or because the node is always cut. Without the
// option the head is the full Atlas, byte for byte as before.
test("without atlasMode the head holds every line of every Atlas node", async () => {
  const { root, brain, cleanup } = await headlessFixture();
  const { faux, models, ref } = fauxFor(200_000);
  await seedBigNode(brain);
  let sent = "";
  faux.setResponses([(context) => { sent = JSON.stringify(context); return fauxAssistantMessage([fauxToolCall("sleep", {}, { id: "rest-full" })], { stopReason: "toolUse" }); }]);
  const out = captureStream();
  try {
    assert.equal(await runHeadless({ root, brain, models, model: ref, input: inputFrom(["look", "/quit"]), output: out.stream, now: FIXED_NOW }), 0);
    assert.ok(sent.includes("detail line 0 ") && sent.includes(`detail line ${BIG_NODE_LINES - 1} `), "first and last detail lines are in the head");
    assert.ok(!sent.includes(ATLAS_INDEX_TITLE), "and the Atlas title is the full one");
    assert.ok(!sent.includes("is an index") && !sent.includes("The index in your context"), "and neither the prompt nor a tool speaks of an index");
  } finally {
    await cleanup();
  }
});

// Break caught: a head rebuilt in the middle of a context (the person applies
// a mark now, or removes a pin) built full, so one key press by the person
// puts the whole Atlas back into the context until the next collapse.
test("a head rebuilt mid-context keeps the index form", async () => {
  const { root, brain, cleanup } = await headlessFixture();
  const { models, ref } = fauxFor(20_000);
  await seedBigNode(brain);
  await seedBigNode(brain, "other", "A second map");
  const session = await openLiveSession({ root, brain, models, model: ref, atlasMode: "index", now: FIXED_NOW });
  try {
    const before = readFileSync(session.markdownPath, "utf8");
    assert.ok(before.includes(ATLAS_INDEX_TITLE) && before.includes("A second map") && !before.includes("detail line 0 "));
    assert.equal(await applyRecordActionNow(session, brain, root, "atlas", "other", "archive"), true);
    const after = readFileSync(session.markdownPath, "utf8");
    assert.ok(!after.includes("A second map"), "the head was rebuilt: the archived node is gone");
    assert.ok(after.includes(ATLAS_INDEX_TITLE) && after.includes("The big map"), "the rebuilt head is still the index");
    assert.ok(!after.includes("detail line 0 "), "and the node that stayed is still cut");
  } finally {
    await closeLiveSession(session).catch(() => undefined);
    await cleanup();
  }
});

test("applyCapacityRefresh follows the provider catalog: lowers the window, prints one line, idempotent", async () => {
  const { root, brain, cleanup } = await headlessFixture();
  const { faux, models, ref } = fauxFor(100_000);
  const session = await openLiveSession({ root, brain, models, model: ref, now: FIXED_NOW });
  assert.equal(session.state.contextWindow, 100_000);
  const out = captureStream();
  try {
    let catalog = { contextWindow: 100_000 };
    const stubModels = {
      refresh: async () => undefined,
      getModel: () => catalog,
    };
    const refresh = async () => { catalog = { contextWindow: 65_536 }; };
    await applyCapacityRefresh(session, refresh, stubModels, "faux-test", "faux-model", out.stream);
    assert.equal(session.state.contextWindow, 65_536);
    assert.match(out.text(), /context window 100,000 → 65,536 \(advertised by the server\)/);
    await applyCapacityRefresh(session, async () => undefined, stubModels, "faux-test", "faux-model", out.stream);
    assert.equal(out.text().match(/context window/g).length, 1, "no repeat line while nothing changes");
    // Break caught: a slow server's answer arrives after a switch, and its
    // window is written onto the model of another server.
    const late = async () => { session.state.activeModel = { provider: "desktop", modelId: "Qwen" }; catalog = { contextWindow: 1_000 }; };
    await applyCapacityRefresh(session, late, stubModels, "faux-test", "faux-model", out.stream);
    assert.equal(session.state.contextWindow, 65_536, "the answer was about the model before the switch");
  } finally {
    await closeLiveSession(session);
    await cleanup();
  }
});

// Breaks caught: a window asked for in a way that makes the server load
// another model; a server that names the window only in /props left unknown.
test("a window the listing leaves out is read from /props of the active model, without asking for a load", async () => {
  let active = "org/Swift";
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    if (url.endsWith("/v1/models")) return { ok: true, async json() { return { data: [{ id: "org/Swift" }, { id: "DaisyRose" }] }; } };
    if (new URL(url).searchParams.get("model") === "org/Swift") return { ok: true, async json() { return { default_generation_settings: { n_ctx: 49_152 } }; } };
    return { ok: false, status: 409, async json() { return {}; } };
  };
  const models = configuredModels(
    { version: 1, model: "llama-swap/org/Swift", llamaSwapEndpoint: "http://localhost:8888/v1" },
    { provider: "llama-swap", modelId: active },
    { fetchImpl, activeModelId: () => active },
  );
  const baseline = models.getModel("llama-swap", "org/Swift");
  assert.deepEqual([baseline.contextWindow, baseline.maxTokens], [0, UNKNOWN_MAX_TOKENS], "before the server answers: unknown, and generation is uncapped");
  await models.refresh({ providers: ["llama-swap"], force: true });
  assert.equal(models.getModel("llama-swap", "org/Swift").contextWindow, 49_152);
  active = "DaisyRose";
  await models.refresh({ providers: ["llama-swap"], force: true });
  const props = urls.filter((url) => new URL(url).pathname === "/props").map((url) => new URL(url).searchParams);
  assert.deepEqual(props.map((query) => [query.get("model"), query.get("autoload")]), [["org/Swift", "false"], ["DaisyRose", "false"]]);
  assert.equal(models.getModel("llama-swap", "DaisyRose").contextWindow, 0, "a cold model's capacity remains unknown");
});

test("cold llama-swap discovers the context window mid-first-run as soon as the model responds", async () => {
  const { root, brain, cleanup } = await headlessFixture();
  let loaded = false;
  let releaseStream;
  const held = new Promise((resolve) => { releaseStream = resolve; });
  const server = createServer((request, response) => {
    if (request.method === "GET" && request.url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" });
      const listing = loaded ? { data: [{ id: "ByteShape", context_length: 65_536 }] } : { data: [{ id: "ByteShape" }] };
      response.end(JSON.stringify(listing));
      return;
    }
    if (request.method === "POST" && request.url === "/v1/chat/completions") {
      request.resume();
      request.on("end", () => {
        loaded = true;
        response.writeHead(200, { "content-type": "text/event-stream" });
        // Send a prefill progress frame and hold the stream open so we can verify
        // that capacity discovery completes WHILE the first turn is still prefilling.
        response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { role: "assistant", content: null }, finish_reason: null }], prompt_progress: { total: 1000, cache: 200, processed: 600, time_ms: 500 } })}\n\n`);
        void held.then(() => {
          const call = { tool_calls: [{ index: 0, id: "call-1", type: "function", function: { name: "sleep", arguments: "{}" } }] };
          response.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: call, finish_reason: null }] })}\n\n`);
          response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }] })}\n\ndata: [DONE]\n\n`);
        });
      });
      return;
    }
    response.writeHead(404);
    response.end();
  });
  await new Promise((resolveListen) => server.listen(0, "127.0.0.1", resolveListen));
  const { port } = server.address();
  const models = configuredModels(
    { version: 1, model: "llama-swap/ByteShape", llamaSwapEndpoint: `http://127.0.0.1:${port}/v1` },
    { provider: "llama-swap", modelId: "ByteShape" },
  );
  await models.refresh({ providers: ["llama-swap"] });
  const session = await openLiveSession({ root, brain, models, model: { provider: "llama-swap", modelId: "ByteShape" }, now: FIXED_NOW });
  const out = captureStream();
  try {
    assert.equal(session.state.contextWindow, 0, "cold startup begins with window unknown");
    let refreshed;
    const discovered = new Promise((resolve) => { refreshed = resolve; });
    session.state.onResponse = () => {
      if (session.state.contextWindow <= 0) {
        void applyCapacityRefresh(
          session,
          () => models.refresh({ providers: ["llama-swap"] }).then(() => undefined),
          models,
          "llama-swap",
          "ByteShape",
          out.stream,
        ).then(refreshed);
      }
    };
    const submission = await submitInput(session, "hello");
    await discovered;
    assert.equal(session.state.contextWindow, 65_536, "window is discovered while the first response is still streaming");
    assert.equal(session.state.prefillActive, true, "discovered before generation even starts");
    releaseStream();
    await submission.wait(BACKGROUND_CONTEXT);
  } finally {
    releaseStream();
    await closeLiveSession(session);
    await new Promise((resolveClose) => {
      server.closeAllConnections();
      server.close(resolveClose);
    });
    await cleanup();
  }
});

// ---------- the CLI, end to end without a server ----------

const cliEnv = (home) => ({ ...process.env, CARTO_HOME: home });
const runCli = (args, { home, input, nodeArgs = [] } = {}) => new Promise((resolve, reject) => {
  const child = execFile(process.execPath, [...nodeArgs, "bin/carto.mjs", ...args], {
    cwd: join(process.cwd()),
    env: cliEnv(home),
    encoding: "utf8",
  }, (error, stdout, stderr) => {
    if (error) {
      error.status = error.code;
      error.stderr = stderr;
      reject(error);
    } else resolve(stdout);
  });
  child.stdin.end(input ?? "");
});
const cartoDirOf = (root) => join(root, ".scratch", "carto");
const projectRoot = () => {
  const root = tempDir();
  mkdirSync(join(root, "src"), { recursive: true });
  return root;
};

// Every CLI case owns its own CARTO_HOME and project, so they can run concurrently.
describe("the CLI, end to end, run concurrently", { concurrency: 4 }, () => {
  test("--help exits 0 and names the config file and the workspace TUI", async () => {
    // The line driver is no longer "the interface"; help must say plainly what
    // boots by default and how to force the driver.
    const home = tempDir();
    try {
      const help = await runCli(["--help"], { home });
      assert.match(help, /~\/\.carto\/config\.json/);
      assert.match(help, /workspace TUI/);
      assert.match(help, /--headless/);
      assert.match(help, /--model llama-swap\/ByteShape/);
      assert.match(help, /--collapse-warning <n>/);
      assert.match(help, /collapseWarningPercent/);
      assert.match(help, /--user <name>/);
      assert.match(help, /userName/);
    } finally { rmSync(home, { recursive: true, force: true }); }
  });

  test("a Node or a loaded SQLite below the minimum is refused before anything is written; --help still works", async () => {
    // The process is told it runs on an older version; everything else is the real CLI.
    const oldNode = `Object.defineProperty(process, "versions", { value: { ...process.versions, node: "26.13.0" } });`;
    const oldSqlite = `import { DatabaseSync } from "node:sqlite"; const { prepare } = DatabaseSync.prototype;
      DatabaseSync.prototype.prepare = function (sql) { return /sqlite_version/.test(sql) ? { get: () => ({ version: "3.54.0" }) } : prepare.call(this, sql); };`;
    for (const [code, message] of [
      [oldNode, /^carto: Carto needs Node 26\.13\.1 or later, and this is Node 26\.13\.0\./],
      [oldSqlite, /^carto: Carto needs SQLite 3\.54\.1 or later, and Node [\d.]+ loaded SQLite 3\.54\.0\./],
    ]) {
      const home = join(tempDir(), "home"), root = projectRoot();
      const nodeArgs = ["--import", `data:text/javascript,${encodeURIComponent(code)}`];
      try {
        await assert.rejects(runCli(["--headless", "--root", root, "--model", "llama-swap/ByteShape", "--endpoint", "http://127.0.0.1:9/v1"], { home, nodeArgs, input: "/quit\n" }), (error) => {
          assert.equal(error.status, 1);
          assert.match(error.stderr, message);
          return true;
        });
        assert.deepEqual([existsSync(home), existsSync(join(root, ".brain"))], [false, false], "no config file and no Brain");
        assert.match(await runCli(["--help"], { home, nodeArgs }), /^Usage: carto/);
      } finally { rmSync(dirname(home), { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); }
    }
    assert.equal(JSON.parse(readFileSync("package.json", "utf8")).engines.node, `>=${MINIMUM_NODE}`);
    // Compared as numbers, part by part: 26.9 is older than 26.13, and a newer major with a lower minor is not older.
    assert.deepEqual(["26.9.9", "25.99.0", "26.13.1", "26.14.0", "27.0.0"].map((version) => isOlder(version, "26.13.1")), [true, true, false, false, false]);
  });

  test("a real terminal returns from the editor, scrolls the tree, and closes cleanly", async (t) => {
    if (process.platform === "win32") return t.skip("POSIX PTYs are unavailable on Windows");
    const home = tempDir(), root = projectRoot();
    // Python's standard-library PTY gives the actual CLI a controlling terminal.
    // Wait for rendered output before each key rather than racing startup with sleeps.
    const driver = String.raw`
import fcntl, os, pty, select, signal, struct, sys, termios, time
pid, fd = pty.fork()
if pid == 0:
    os.execv(sys.argv[1], [sys.argv[1], 'bin/carto.mjs', '--model', 'llama-swap/ByteShape', '--endpoint', 'http://127.0.0.1:9/v1', '--root', sys.argv[2]])
fcntl.ioctl(fd, termios.TIOCSWINSZ, struct.pack('HHHH', 30, 100, 0, 0))
output = bytearray()
deadline = time.monotonic() + 4
reaped = False

def read_until(needle, since=0):
    while needle not in output[since:]:
        remaining = deadline - time.monotonic()
        if remaining <= 0 or not select.select([fd], [], [], remaining)[0]:
            raise RuntimeError('timed out waiting for ' + repr(needle))
        try:
            chunk = os.read(fd, 65536)
        except OSError as error:
            raise RuntimeError('terminal closed before ' + repr(needle)) from error
        if not chunk:
            raise RuntimeError('terminal closed before ' + repr(needle))
        output.extend(chunk)

try:
    read_until(b'message')
    assert b'\x1b[?1049h' in output, 'workspace did not enter the alternate screen'
    os.write(fd, b'\x07')
    read_until(b'EDITOR_READY')
    start = len(output)
    os.write(fd, b'\n')
    read_until(b'\x1b[?1049h', start)
    read_until(b'editor draft', start)
    os.write(fd, b'\x03')  # Clear the returned draft without quitting.
    os.write(fd, b'\x0f')
    read_until(b'one letter lands')
    start = len(output)
    os.write(fd, b't')
    read_until(b'entry-00.txt', start)
    read_until('┃'.encode(), start)
    start = len(output)
    os.write(fd, b'G')
    read_until(b'entry-39.txt', start)
    os.write(fd, b'\x03')
    read_until(b'press ^c again to leave')
    os.write(fd, b'\x03')
    read_until(b'\x1b[?1049l')
    while True:
        done, status = os.waitpid(pid, os.WNOHANG)
        if done:
            reaped = True
            assert os.waitstatus_to_exitcode(status) == 0, 'workspace did not exit cleanly'
            break
        if time.monotonic() >= deadline:
            raise RuntimeError('workspace did not exit after restoring the terminal')
        select.select([], [], [], 0.01)
except BaseException:
    sys.stderr.write('PTY output tail: ' + repr(bytes(output[-5000:])) + '\n')
    raise
finally:
    if not reaped:
        try: os.kill(pid, signal.SIGKILL)
        except ProcessLookupError: pass
        os.waitpid(pid, 0)
    os.close(fd)
`;
    try {
      for (let index = 0; index < 40; index += 1) {
        writeFileSync(join(root, `entry-${String(index).padStart(2, "0")}.txt`), "x");
      }
      const editor = join(home, "editor.sh");
      writeFileSync(editor, 'printf "EDITOR_READY\\n"; IFS= read -r _; printf "editor draft" > "$1"\n');
      const env = { ...cliEnv(home), TERM: "xterm-256color", EDITOR: `sh ${editor}` };
      delete env.VISUAL;
      await new Promise((resolve, reject) => {
        execFile("python3", ["-c", driver, process.execPath, root], {
          cwd: process.cwd(), env, encoding: "utf8",
        }, (error, _stdout, stderr) => {
          if (error) { error.stderr = stderr; reject(error); }
          else resolve();
        });
      });
    } catch (error) {
      if (error.code === "ENOENT") return t.skip("python3 is needed for the POSIX PTY test");
      throw error;
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("no config and no --model: exit 1 and the one-liner that creates it", async () => {
    const home = tempDir();
    try {
      let failed = null;
      try {
        await runCli([], { home });
      } catch (error) {
        failed = error;
      }
      assert.ok(failed, "expected a non-zero exit");
      assert.equal(failed.status, 1);
      assert.match(String(failed.stderr), /--model llama-swap\/ByteShape/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  test("--model and --user create the config and boot the headless driver at stdin EOF", async () => {
    const home = tempDir();
    const root = projectRoot();
    try {
      const first = await runCli(
        ["--model", "llama-swap/ByteShape", "--endpoint", "http://127.0.0.1:9/v1", "--context-window", "75000", "--collapse-warning", "65", "--user", "OracleToes", "--root", root],
        { home, input: "" },
      );
      assert.match(first, /carto · llama-swap\/ByteShape/);
      const raw = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
      assert.equal(raw.model, "llama-swap/ByteShape");
      assert.equal(raw.contextWindow, 75_000);
      assert.equal(raw.collapseWarningPercent, 65);
      assert.equal(raw.userName, "OracleToes", "--user is persisted instead of the login name");
    } finally {
      rmSync(home, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  test("wipe requires confirmation, closes storage, removes all project state, and leaves files and global config", async () => {
    const home = tempDir(), root = projectRoot();
    const brainDir = join(root, ".brain");
    mkdirSync(brainDir);
    writeFileSync(join(root, "src", "keep"), "project file");
    writeFileSync(join(brainDir, "settings.json"), JSON.stringify({ version: 1, readOnly: true, pathScope: "relaxed" }));
    const brain = await openBrain(join(brainDir, "brain.sqlite"));
    await brain.apply({ kind: "chat.record", record: { id: "old-chat", author: "user", text: "old session", createdAt: 1, updatedAt: 1 } }, 1);
    await brain.archiveEphemeral({ id: "old-archive", layer: "ephemeral", ephemeral: { kind: "plainText", text: "old archive" } }, "gen-old", 1);
    await brain.close();
    // Scratch: the agent's folder with planted files, and the project's own
    // .scratch content beside it. The first run's start prepares the ignore file.
    mkdirSync(join(root, ".scratch", "carto", "spills", "gen-1"), { recursive: true });
    writeFileSync(join(root, ".scratch", "carto", "probe.txt"), "probe");
    writeFileSync(join(root, ".scratch", "carto", "spills", "gen-1", "spill.log"), "long output");
    writeFileSync(join(root, ".scratch", "own.txt"), "mine");
    const args = ["--model", "llama-swap/ByteShape", "--endpoint", "http://127.0.0.1:9/v1", "--root", root, "--headless"];
    try {
      const cancelled = await runCli(args, { home, input: "/wipe confirm\n/wipe\n/help\n/wipe confirm\n/quit\n" });
      assert.match(cancelled, /wipe cancelled/);
      assert.ok(existsSync(join(brainDir, "brain.sqlite")));
      assert.ok(existsSync(join(brainDir, "settings.json")));
      assert.equal(readFileSync(join(root, ".scratch", "carto", "probe.txt"), "utf8"), "probe", "a cancelled wipe touches nothing");
      const done = await runCli(args, { home, input: "/wipe\n/wipe confirm\n/mode\n/mode read-only\n/quit\n" });
      assert.match(done, /wiped .*\.brain; fresh session ready/);
      assert.match(done, /mode: edit · file scope: strict/);
      assert.match(done, /mode: read-only · file scope: strict/);
      assert.equal(existsSync(brainDir), true, "a fresh session is open before quit");
      assert.match(readFileSync(join(brainDir, ".gitignore"), "utf8"), /\n\*\n$/);
      assert.equal(readFileSync(join(root, "src", "keep"), "utf8"), "project file");
      // The wipe removed the scratch folder and the fresh session recreated it.
      assert.equal(existsSync(cartoDirOf(root)), true, "the fresh session recreates .scratch/carto");
      assert.equal(readFileSync(join(cartoDirOf(root), ".gitignore"), "utf8"), "*\n");
      assert.equal(existsSync(join(cartoDirOf(root), "probe.txt")), false, "the wipe removed the agent's files");
      assert.equal(existsSync(join(cartoDirOf(root), "spills")), false);
      assert.equal(readFileSync(join(root, ".scratch", "own.txt"), "utf8"), "mine", "the project's own .scratch content stays");
      assert.equal(existsSync(join(root, ".scratch")), true, ".scratch itself is never removed");
      assert.ok(existsSync(join(home, "config.json")));
      const fresh = await openBrain(join(brainDir, "brain.sqlite"));
      try {
        assert.equal((await fresh.read()).chat.length, 0);
        assert.equal((await fresh.readArchive()).items.length, 0);
      } finally { await fresh.close(); }
    } finally { rmSync(home, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); }
  });

  // The break this catches: the cli not handing the default to the session
  // (the session's own meaning of an absent mode is "full", so a config with
  // no atlasMode would start with the whole Atlas in the head and nothing
  // would say so); and the default applied over a written "full".
  test("started with a config that has no atlasMode, the first head is the Atlas index; with \"full\" it is every line", async () => {
    const home = tempDir(), indexRoot = projectRoot(), fullRoot = projectRoot();
    const args = (root) => ["--model", "llama-swap/ByteShape", "--endpoint", "http://127.0.0.1:9/v1", "--root", root, "--headless"];
    const seed = async (root) => {
      mkdirSync(join(root, ".brain"));
      const brain = await openBrain(join(root, ".brain", "brain.sqlite"));
      await brain.apply({ kind: "atlas.upsert", node: { id: "map", title: "The map", text: "What the map holds, in one line.\nA detail below the first line.\nAnother detail.", links: [], attachments: [], createdAt: 1, updatedAt: 1 } }, 1);
      await brain.close();
    };
    const headOf = (root) => {
      const directory = join(root, ".brain", "context");
      const names = readdirSync(directory).filter((name) => name.endsWith(".projection.md"));
      assert.equal(names.length, 1, "the start built one generation");
      return readFileSync(join(directory, names[0]), "utf8");
    };
    try {
      await seed(indexRoot);
      await seed(fullRoot);
      // The first start writes the config; it has no atlasMode.
      await runCli(args(indexRoot), { home, input: "/quit\n" });
      const config = JSON.parse(readFileSync(join(home, "config.json"), "utf8"));
      assert.equal("atlasMode" in config, false, "the default is not written into the file");
      const index = headOf(indexRoot);
      assert.ok(index.includes(ATLAS_INDEX_TITLE), "no setting: the head has the index title");
      assert.ok(index.includes("What the map holds, in one line."), "the index shows the node's first line");
      assert.equal(index.includes("A detail below the first line."), false, "the index holds nothing below the first line");
      // The way back: the person writes "full".
      writeFileSync(join(home, "config.json"), JSON.stringify({ ...config, atlasMode: "full" }));
      await runCli(args(fullRoot), { home, input: "/quit\n" });
      const full = headOf(fullRoot);
      assert.equal(full.includes(ATLAS_INDEX_TITLE), false, "\"full\": no index title");
      assert.ok(full.includes("A detail below the first line."), "\"full\": every line of the node is in the head");
    } finally { for (const directory of [home, indexRoot, fullRoot]) rmSync(directory, { recursive: true, force: true }); }
  });

  test("start prepares scratch and sweeps nothing; /scratch clear requires its own confirmation and empties only the agent's folder", async () => {
    // The breaks this catches: the preparation hook not run at start, or a
    // start sweep added beside it; the clear command unconfirmed, or removing
    // more than the agent's folder (the project's own .scratch content,
    // .scratch itself, or the session).
    const home = tempDir(), root = projectRoot();
    const args = ["--model", "llama-swap/ByteShape", "--endpoint", "http://127.0.0.1:9/v1", "--root", root, "--headless"];
    const ignore = join(cartoDirOf(root), ".gitignore");
    try {
      // The agent's files from an earlier run, beside the project's own
      // .scratch content. The ignore file is missing: only a start writes it.
      mkdirSync(join(cartoDirOf(root), "spills", "gen-1"), { recursive: true });
      writeFileSync(join(cartoDirOf(root), "spills", "gen-1", "spill.log"), "long output");
      writeFileSync(join(cartoDirOf(root), "probe.txt"), "probe");
      writeFileSync(join(root, ".scratch", "own.txt"), "mine");
      const out = await runCli(args, { home, input: "/scratch confirm\n/scratch clear\n/quit\n" });
      // The unarmed confirm's error goes to stderr; what stdout proves is that
      // the confirm changed nothing and the next line cancels the clear.
      assert.match(out, /Clear .*\.scratch\/carto\?/, "the clear warning names the folder");
      assert.match(out, /scratch clear cancelled/, "the next line cancels the clear");
      assert.equal(readFileSync(ignore, "utf8"), "*\n", "the start prepared the folder");
      assert.equal(readFileSync(join(cartoDirOf(root), "probe.txt"), "utf8"), "probe", "neither a start nor a cancelled clear removes the agent's files");
      const done = await runCli(args, { home, input: "/scratch clear\n/scratch confirm\n/mode\n/quit\n" });
      assert.match(done, /cleared .*\.scratch\/carto; the folder is empty again/);
      assert.deepEqual(readdirSync(cartoDirOf(root)), [".gitignore"], "the agent's files and the spills are gone");
      assert.equal(readFileSync(ignore, "utf8"), "*\n", "the folder is recreated with its ignore file");
      assert.equal(readFileSync(join(root, ".scratch", "own.txt"), "utf8"), "mine", "the project's own .scratch content stays");
      assert.match(done, /mode: edit · file scope: strict/, "the session is unaffected");
    } finally { rmSync(home, { recursive: true, force: true }); rmSync(root, { recursive: true, force: true }); }
  });

  test("wipe refuses a symlinked .brain without touching its target", async () => {
    const root = tempDir(), elsewhere = tempDir();
    try {
      writeFileSync(join(elsewhere, "keep"), "safe");
      symlinkSync(elsewhere, join(root, ".brain"));
      await assert.rejects(wipeProjectBrain(root), /real directory/);
      assert.equal(readFileSync(join(elsewhere, "keep"), "utf8"), "safe");
    } finally { rmSync(root, { recursive: true, force: true }); rmSync(elsewhere, { recursive: true, force: true }); }
  });
});
});
