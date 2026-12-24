// -> ADR-0008 -- §3: one kind of provider for `llama-swap` and every server in `localProviders`
import { createModels, createProvider, type Models, type Provider } from "@earendil-works/pi-ai/models";
import type { Model } from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";

import { ANTHROPIC_PROVIDER_ID, anthropicCredentialInEnvironment, anthropicProviderForConfig } from "./anthropic-model.js";
import { ConfigError, unknownProvider, type GlobalConfig, type LocalProviderConfig, type ModelRef } from "./config.js";

export const LLAMA_SWAP_PROVIDER_ID = "llama-swap";

// -> ADR-0008 -- §4: a computer that is asleep drops the connection attempt in silence
/** How long a server may take to list its models. */
export const LIST_TIMEOUT_MS = 5_000;

// -> ADR-0008 -- §2: as many tokens as the server's real context allows
/** pi's `maxTokens` when the window is unknown. */
export const UNKNOWN_MAX_TOKENS = 2_147_483_647;

// -> ADR-0008 -- §2: the person's number wins, also over a smaller advertised one
/** The configured window, else the advertised one, else 0: unknown. */
function resolveContextWindow(configured?: number, advertised?: number): number {
  if (configured !== undefined && configured > 0) return configured;
  if (advertised !== undefined && advertised > 0) return advertised;
  return 0;
}

/** pi's maxTokens for a window; the sentinel when the window is unknown. */
function maxTokensFor(window: number): number {
  return window > 0 ? window : UNKNOWN_MAX_TOKENS;
}

// -> ADR-0008 -- §3: what llama.cpp's server accepts, and what it does not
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
  // -> ADR-0008 -- §4: whose name a bare llama-server's capacity is given
  /** The active model's id when that model is on `provider`, else undefined. */
  activeModelId?: (provider: string) => string | undefined;
  /** How long a server may take to list its models; `LIST_TIMEOUT_MS` by default. */
  listTimeoutMs?: number;
  /** Where an Anthropic credential is looked for; the process environment by default. */
  environment?: NodeJS.ProcessEnv;
}

// -> ADR-0008 -- §4: the order of the fields
/** The capacity one listing entry advertises, and the field it came from. */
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

// -> SPEC.md -- §6: a top-level `input_modalities` also counts
/** Whether one listing entry advertises image input; false when it says nothing. */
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

/** The capacity in llama.cpp's `/props`; undefined when there is none or the request fails. */
async function fetchPropsCapacity(fetchImpl: FetchLike, base: string, modelId: string, signal?: AbortSignal): Promise<number | undefined> {
  try {
    const root = base.replace(/\/v1$/, "");
    // -> ADR-0008 -- §4: capacity discovery must never swap models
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

// -> SPEC.md -- §6: the listing or `visionModels` alone is enough for image input
/** One listing entry as a Model, or undefined when it names no usable id. */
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

// -> ADR-0008 -- §4: the starting model is in the catalog before the server has listed anything
/** `baselineId` is the model the run starts on; undefined when that is on another provider. */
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
    // -> ADR-0008 -- §2: pi clamps this to the room left, and Carto adds no cap of its own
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
    // -> ADR-0008 -- §3: pi's client needs a value, and the null header keeps it from being sent
    auth: {
      apiKey: {
        name: "Keyless llama-swap server",
        resolve: async () => ({ auth: { apiKey: "unused", headers: { authorization: null } } }),
      },
    },
    // -> ADR-0008 -- §4: `createProvider` does not pass on `refreshModelsAuth`, and its default is enough
    models: baseline === undefined ? [] : [baseline],
    fetchModels: async (context) => {
      if (!context.allowNetwork) return [];
      const base = (context.baseUrl ?? endpoint).replace(/\/+$/, "");
      // -> ADR-0008 -- §4: an error goes to pi, and the previous catalog stands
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
      // -> ADR-0008 -- §4: a bare llama-server lists its file name, not the name it is asked for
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
      // -> ADR-0008 -- §4: `/props` is asked last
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

// -> ADR-0008 -- §5: when Anthropic is one of them
/** A registry with every provider this configuration can use, so a run can switch between them. */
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
