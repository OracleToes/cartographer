/**
 * The llama-swap provider (§8).
 * Rewritten fresh for the rebuild, informed by main's documented approach:
 *
 * - keyless: llama-swap serves keyless llama.cpp locally; Pi's OpenAI client
 *   needs a non-empty internal value, and the `authorization: null` header
 *   removes the resulting Authorization header before the request leaves;
 * - OpenAI-compatible `/v1` endpoint, openAI-completions API;
 * - llama.cpp's OpenAI-compatible server accepts streamed usage: it honours
 *   `stream_options.include_usage` and finishes the stream with a `usage`
 *   chunk (prompt/completion tokens) — verified against ggml-org/llama.cpp's
 *   own server test suite (tools/server/tests) on 2026-11-20. llama-swap
 *   proxies that chunk through; pi-ai parses it, and the state block anchors
 *   its fullness line on the last reported input.
 * - llama.cpp accepts system messages but not the developer role,
 *   reasoning_effort, or store; max_tokens field, not max_completion_tokens;
 * - the window: the person's configured `contextWindow` always wins — it is
 *   a hard override, not a ceiling, and may raise the server's number. With
 *   no config, the server's advertised capacity is the truth. With neither,
 *   the window is 0 — unknown; pi treats contextWindow <= 0 as unclamped,
 *   and the UI renders "window unknown", never a made-up number.
 *
 * Catalog dynamics go through Pi's own machinery, not a hand-rolled probe:
 * `refreshModelsAuth: "configured"` (a keyless server is configured when its
 * endpoint is) and `fetchModels` maps the server's `/v1/models` listing onto
 * Model objects, reading capacity from top-level `context_length`, then
 * `context_window`, then legacy `meta.n_ctx`. Pi restores the last persisted
 * catalog before the network phase, runs the refresh through
 * `Models.refresh()`, and publishes transactionally; on a fetch error the
 * error lands in the refresh result's error map and the previous catalog
 * stands (retain-on-failure by design). The driver calls `refresh()` once
 * before opening the session and after every settled run — once llama.cpp
 * has loaded a model, its true capacity rides the next request.
 *
 * A server from `localProviders` is the same provider under its own name, with
 * its own endpoint, window pin and vision list.
 */
import { createModels, createProvider, type Models, type Provider } from "@earendil-works/pi-ai/models";
import type { Model } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";

import { ANTHROPIC_PROVIDER_ID, anthropicCredentialInEnvironment, anthropicProviderForConfig } from "./anthropic-model.js";
import { ConfigError, unknownProvider, type GlobalConfig, type LocalProviderConfig, type ModelRef } from "./config.js";

export const LLAMA_SWAP_PROVIDER_ID = "llama-swap";

/**
 * How long a server may take to list its models. A computer that is asleep or
 * off the network drops the connection attempt in silence, and without a limit
 * the start of a run and the model picker would wait on it for minutes.
 */
export const LIST_TIMEOUT_MS = 5_000;

/**
 * pi's Model requires maxTokens and always sends max_tokens; with an unknown
 * window (contextWindow <= 0) pi skips its clamp, so this sentinel — int32
 * max — means "as many tokens as the server's real context allows", which
 * llama.cpp honours by generating until done or context exhausted.
 */
export const UNKNOWN_MAX_TOKENS = 2_147_483_647;

/**
 * The active context window. The person's configured number always wins —
 * it may raise the server's advertised capacity (a hard override, the
 * reverse of a ceiling). With no config, the server's advertised capacity is
 * the truth. With neither, 0 — unknown.
 */
function resolveContextWindow(configured?: number, advertised?: number): number {
  if (configured !== undefined && configured > 0) return configured;
  if (advertised !== undefined && advertised > 0) return advertised;
  return 0;
}

/** pi's maxTokens for a window; the sentinel when the window is unknown. */
function maxTokensFor(window: number): number {
  return window > 0 ? window : UNKNOWN_MAX_TOKENS;
}

export const LLAMA_SWAP_COMPAT = {
  supportsDeveloperRole: false,
  supportsReasoningEffort: false,
  supportsStore: false,
  supportsUsageInStreaming: true,
  maxTokensField: "max_tokens",
} as const;

type FetchLike = (url: string, init?: { signal?: AbortSignal }) => Promise<{ ok: boolean; status?: number; json(): Promise<unknown> }>;
export interface LlamaSwapDeps {
  fetchImpl?: FetchLike;
  /**
   * Returns the active model id when the active model belongs to `provider`
   * (for bare llama-server mirroring and `/props` fallback after mid-session
   * switches), or undefined when it belongs to another provider.
   */
  activeModelId?: (provider: string) => string | undefined;
  /** How long a server may take to list its models; `LIST_TIMEOUT_MS` by default. */
  listTimeoutMs?: number;
  /** Where an Anthropic credential is looked for; the process environment by default. */
  environment?: NodeJS.ProcessEnv;
}

/** Capacity advertised by one listing entry; field order per llama-swap and legacy llama.cpp. */
export function advertisedCapacityOf(entry: unknown): { capacity: number; source: "context_length" | "context_window" | "meta.n_ctx" | "n_ctx" } | undefined {
  if (typeof entry !== "object" || entry === null) return undefined;
  const record = entry as Record<string, unknown>;
  const pick = (value: unknown): number | undefined =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
  const direct = pick(record.context_length);
  if (direct !== undefined) return { capacity: direct, source: "context_length" };
  const mirror = pick(record.context_window);
  if (mirror !== undefined) return { capacity: mirror, source: "context_window" };
  const meta = record.meta;
  if (typeof meta === "object" && meta !== null) {
    const legacy = pick((meta as Record<string, unknown>).n_ctx);
    if (legacy !== undefined) return { capacity: legacy, source: "meta.n_ctx" };
  }
  const topCtx = pick(record.n_ctx);
  if (topCtx !== undefined) return { capacity: topCtx, source: "n_ctx" };
  return undefined;
}

/**
 * Vision as advertised by one listing entry. The OpenAI-compatible field is
 * `architecture.input_modalities`; a few servers also put `input_modalities`
 * at the top level. "image" in either array means the model accepts image
 * input; absent or text-only means text-only.
 */
export function advertisedVisionOf(entry: unknown): boolean {
  if (typeof entry !== "object" || entry === null) return false;
  const record = entry as Record<string, unknown>;
  const hasImage = (value: unknown): boolean =>
    Array.isArray(value) && value.some((modality) => modality === "image");
  const architecture = record.architecture;
  if (
    typeof architecture === "object" &&
    architecture !== null &&
    hasImage((architecture as Record<string, unknown>).input_modalities)
  ) {
    return true;
  }
  return hasImage(record.input_modalities);
}

/** Best-effort read of llama.cpp's `/props` (`default_generation_settings.n_ctx`) when `/models` omits capacity. */
async function fetchPropsCapacity(fetchImpl: FetchLike, base: string, modelId: string, signal?: AbortSignal): Promise<number | undefined> {
  try {
    const root = base.replace(/\/v1$/, "");
    // A proxy can route /props to a model and may load it as a side effect.
    // Name the selected model and forbid autoload: capacity discovery must
    // never swap models, especially while another request is streaming.
    const query = new URLSearchParams({ model: modelId, autoload: "false" });
    const response = await fetchImpl(`${root}/props?${query}`, signal === undefined ? undefined : { signal });
    if (!response.ok) return undefined;
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null) return undefined;
    const record = body as Record<string, unknown>;
    const pick = (value: unknown): number | undefined =>
      typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.floor(value) : undefined;
    const dgs = record.default_generation_settings;
    if (typeof dgs === "object" && dgs !== null) {
      const nCtx = pick((dgs as Record<string, unknown>).n_ctx);
      if (nCtx !== undefined) return nCtx;
    }
    return pick(record.n_ctx);
  } catch {
    return undefined;
  }
}

/**
 * One server-listing entry as a Model, or undefined when it names no usable
 * id. The window is the configured pin when the person set one, else the
 * advertised capacity, else 0 (unknown). Image input is enabled when the
 * entry advertises `architecture.input_modalities` with "image", or when the
 * id is in the explicit `visionModels` allowlist — either signal alone is
 * enough.
 */
export function catalogModel(entry: unknown, configured: number | undefined, endpoint: string, visionModels: readonly string[] = [], provider = LLAMA_SWAP_PROVIDER_ID): Model<"openai-completions"> | undefined {
  if (typeof entry !== "object" || entry === null) return undefined;
  const record = entry as Record<string, unknown>;
  if (typeof record.id !== "string" || record.id.trim() === "") return undefined;
  const advertised = advertisedCapacityOf(record);
  const contextWindow = resolveContextWindow(configured, advertised?.capacity);
  return {
    id: record.id,
    name: record.id,
    api: "openai-completions",
    provider,
    baseUrl: endpoint,
    contextWindow,
    maxTokens: maxTokensFor(contextWindow),
    input: advertisedVisionOf(record) || visionModels.includes(record.id) ? ["text", "image"] : ["text"],
    reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: { ...LLAMA_SWAP_COMPAT },
  };
}

interface LocalServer extends LocalProviderConfig {
  readonly id: string;
}

/** Every local server this configuration names: `llama-swap` when it has an endpoint, then `localProviders`. */
export function localServers(config: GlobalConfig): LocalServer[] {
  const servers: LocalServer[] = Object.entries(config.localProviders ?? {}).map(([id, server]) => ({ id, ...server }));
  if (config.llamaSwapEndpoint === undefined) return servers;
  return [
    {
      id: LLAMA_SWAP_PROVIDER_ID,
      endpoint: config.llamaSwapEndpoint,
      ...(config.contextWindow === undefined ? {} : { contextWindow: config.contextWindow }),
      ...(config.visionModels === undefined ? {} : { visionModels: config.visionModels }),
    },
    ...servers,
  ];
}

export function modelsForConfig(config: GlobalConfig, model: ModelRef, deps: LlamaSwapDeps = {}): Provider {
  const server = localServers(config).find((candidate) => candidate.id === model.provider);
  if (server !== undefined) return localProvider(server, model.modelId, deps);
  if (model.provider === LLAMA_SWAP_PROVIDER_ID) {
    throw new ConfigError(
      "A llama-swap model needs llamaSwapEndpoint in the global config. " +
        "Add it, or recreate the file with --endpoint (see --help).",
    );
  }
  throw unknownProvider(model.provider, config);
}

/**
 * The provider for one local server. `baselineId` is the model the run
 * starts on; it is in the catalog before the server has listed anything. A run
 * that starts on another provider has no baseline: the catalog is then the
 * server's own listing.
 */
function localProvider(server: LocalServer, baselineId: string | undefined, deps: LlamaSwapDeps): Provider {
  const { id: provider, endpoint, contextWindow: configured, visionModels } = server;
  const listTimeoutMs = deps.listTimeoutMs ?? LIST_TIMEOUT_MS;
  const baselineWindow = resolveContextWindow(configured, undefined);
  const fetchImpl: FetchLike = deps.fetchImpl ?? (fetch as unknown as FetchLike);
  const baseline = baselineId === undefined ? undefined : {
    id: baselineId,
    name: baselineId,
    api: "openai-completions" as const,
    provider,
    baseUrl: endpoint,
    contextWindow: baselineWindow,
    // pi clamps this to the room left in the window on every request (when
    // the window is unknown, pi sends this as-is — the sentinel). No
    // artificial cap of Carto's.
    maxTokens: maxTokensFor(baselineWindow),
    input: visionModels?.includes(baselineId) ? ["text" as const, "image" as const] : ["text" as const],
    reasoning: false,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    compat: { ...LLAMA_SWAP_COMPAT },
  };

  return createProvider({
    id: provider,
    name: provider,
    baseUrl: endpoint,
    auth: {
      apiKey: {
        name: "Keyless llama-swap server",
        resolve: async () => ({ auth: { apiKey: "unused", headers: { authorization: null } } }),
      },
    },
    // `refreshModelsAuth` ("configured") exists on pi's Provider type but
    // createProvider does not forward it; the default "credential" path is
    // sufficient here regardless — the keyless apiKey resolve always yields a
    // credential, so the network phase runs. OAuth is absent, so no token can
    // ever be refreshed. Revisit if pi exposes the declaration on the input.
    models: baseline === undefined ? [] : [baseline],
    fetchModels: async (context) => {
      if (!context.allowNetwork) return [];
      const base = (context.baseUrl ?? endpoint).replace(/\/+$/, "");
      // Errors propagate into the refresh result's error map; the previous
      // catalog stands (pi's retain-on-failure design, not a swallow).
      const deadline = AbortSignal.timeout(listTimeoutMs);
      const signal = context.signal === undefined ? deadline : AbortSignal.any([context.signal, deadline]);
      const failed = (error: unknown): never => {
        if (context.signal?.aborted === true) throw error;
        if (deadline.aborted) throw new Error(`${provider} did not answer within ${listTimeoutMs / 1000} s at ${base}/models`);
        const cause = error instanceof Error ? (error.cause as { code?: unknown } | undefined)?.code ?? error.message : String(error);
        throw new Error(`${provider} gave no model list at ${base}/models (${String(cause)})`, { cause: error });
      };
      const response = await fetchImpl(`${base}/models`, { signal }).catch(failed);
      if (!response.ok) {
        throw new Error(`${provider} answered ${response.status ?? "an error"} at ${base}/models`);
      }
      const body: unknown = await response.json().catch(failed);
      const data = typeof body === "object" && body !== null ? (body as Record<string, unknown>).data : undefined;
      if (!Array.isArray(data)) {
        throw new Error(`${provider} /models did not return a data array`);
      }
      const models = data
        .map((entry) => catalogModel(entry, configured, endpoint, visionModels, provider))
        .filter((candidate): candidate is Model<"openai-completions"> => candidate !== undefined);
      // A bare llama-server reports its GGUF filename in /v1/models while
      // answering requests for the configured route name; mirror its advertised
      // capacity onto the active model id when no exact id match exists.
      // No active llama-swap model (the run is on another provider): the
      // listing stands as the server gave it.
      const activeId = deps.activeModelId === undefined ? baselineId : deps.activeModelId(provider);
      if (activeId === undefined) return models;
      let target = models.find((candidate) => candidate.id === activeId);
      if (target === undefined && data.length === 1) {
        const lone = data[0];
        if (typeof lone === "object" && lone !== null && (lone as Record<string, unknown>).owned_by === "llamacpp") {
          const mirrored = catalogModel({ ...(lone as Record<string, unknown>), id: activeId }, configured, endpoint, visionModels, provider);
          if (mirrored !== undefined) {
            models.push(mirrored);
            target = mirrored;
          }
        }
      }
      // When no pin is set and /v1/models omits capacity for the active model,
      // check llama.cpp's passive /props endpoint as a best-effort fallback.
      if (baselineWindow === 0 && (target === undefined || target.contextWindow === 0)) {
        const propsCapacity = await fetchPropsCapacity(fetchImpl, base, activeId, signal);
        if (propsCapacity !== undefined) {
          const entry = catalogModel({ id: activeId, context_length: propsCapacity }, configured, endpoint, visionModels, provider);
          if (entry !== undefined) {
            if (target !== undefined) {
              models[models.indexOf(target)] = entry;
            } else {
              models.push(entry);
            }
          }
        }
      }
      return models;
    },
    api: openAICompletionsApi(),
  });
}

/**
 * A pi-ai registry with every provider this configuration can use, so a run
 * can switch between them. The provider of the starting model is always set.
 * Every local server in the config is also set; Anthropic is also set when the
 * environment holds a credential for it.
 */
export function configuredModels(config: GlobalConfig, model: ModelRef, deps: LlamaSwapDeps = {}): Models {
  const models = createModels();
  const onAnthropic = model.provider === ANTHROPIC_PROVIDER_ID;
  if (!onAnthropic) models.setProvider(modelsForConfig(config, model, deps));
  if (onAnthropic || anthropicCredentialInEnvironment(deps.environment)) {
    models.setProvider(anthropicProviderForConfig(config));
  }
  for (const server of localServers(config)) {
    if (server.id !== model.provider) models.setProvider(localProvider(server, undefined, deps));
  }
  return models;
}
