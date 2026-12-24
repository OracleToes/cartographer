/**
 * Provider-backed model indexing and lookup.
 *
 * Reads the models exposed by every registered provider in Pi's `Models`
 * catalog (for example `llama-swap`'s `/v1/models` listing), optionally
 * refreshing from the provider first without failing the caller when the
 * server is unreachable.
 */
import type { Models } from "@earendil-works/pi-ai/models";

import { isLocalProvider, type ModelRef } from "./config.js";

export interface IndexedModel {
  readonly provider: string;
  readonly modelId: string;
  readonly contextWindow: number;
  readonly active: boolean;
}

export interface ProviderIndexError {
  readonly provider: string;
  readonly message: string;
}

export interface IndexedModelsResult {
  readonly models: IndexedModel[];
  readonly errors: ProviderIndexError[];
}

/**
 * True for a provider whose server advertises a model's window at run time.
 * A local server does; Anthropic's catalog is fixed, so a refresh has nothing to learn.
 */
export function advertisesCapacity(provider: string): boolean {
  return isLocalProvider(provider);
}

export function formatModelRef(model: ModelRef): string {
  return `${model.provider}/${model.modelId}`;
}

/** Snapshot every chat model currently in the `Models` catalog, sorted cleanly. */
export function listIndexedModels(models: Models, active?: ModelRef): IndexedModel[] {
  const seen = new Set<string>();
  const indexed: IndexedModel[] = [];
  for (const model of models.getModels()) {
    const key = `${model.provider}/${model.id}`;
    if (seen.has(key)) continue;
    seen.add(key);
    indexed.push({
      provider: model.provider,
      modelId: model.id,
      contextWindow: model.contextWindow,
      active: active !== undefined && model.provider === active.provider && model.id === active.modelId,
    });
  }
  indexed.sort((a, b) => {
    const byProvider = a.provider.localeCompare(b.provider, "en", { sensitivity: "base" });
    if (byProvider !== 0) return byProvider;
    return a.modelId.localeCompare(b.modelId, "en", { sensitivity: "base" });
  });
  return indexed;
}

/**
 * Optionally refresh every registered provider in `models` (or only
 * `providers`), then return the indexed list along with any per-provider refresh errors.
 */
export async function indexModels(
  models: Models,
  options: { refresh?: boolean; force?: boolean; providers?: string[]; active?: ModelRef; signal?: AbortSignal } = {},
): Promise<IndexedModelsResult> {
  const errors: ProviderIndexError[] = [];
  if (options.refresh === true) {
    const providers = options.providers ?? models.getProviders().map((provider) => provider.id);
    if (providers.length > 0) {
      try {
        const result = await models.refresh({
          providers,
          force: options.force ?? true,
          ...(options.signal === undefined ? {} : { signal: options.signal }),
        });
        for (const [provider, error] of result.errors.entries()) {
          errors.push({
            provider,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      } catch (error) {
        errors.push({
          provider: providers.join(", "),
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }
  return {
    models: listIndexedModels(models, options.active),
    errors,
  };
}

/**
 * Resolve a typed model reference (`provider/modelId` or bare `modelId`)
 * against the currently indexed catalog. Returns `undefined` when nothing
 * matches or when a bare id is ambiguous across multiple providers.
 */
export function resolveIndexedModel(
  models: Models,
  spec: string,
  defaultProvider?: string,
): ModelRef | undefined {
  const trimmed = spec.trim();
  if (trimmed.length === 0) return undefined;

  // Exact `provider/modelId` match (model ids may themselves contain `/`).
  const slash = trimmed.indexOf("/");
  if (slash > 0 && slash < trimmed.length - 1) {
    const provider = trimmed.slice(0, slash);
    const modelId = trimmed.slice(slash + 1);
    const exact = models.getModel(provider, modelId);
    if (exact !== undefined) return { provider: exact.provider, modelId: exact.id };
  }

  // Exact bare `modelId` match (handles ids that themselves contain `/` like `org/model`).
  const all = models.getModels();
  const matches = all.filter((candidate) => candidate.id === trimmed);
  const [match] = matches;
  if (match !== undefined && matches.length === 1) return { provider: match.provider, modelId: match.id };
  if (matches.length > 1 && defaultProvider !== undefined) {
    const preferred = matches.find((candidate) => candidate.provider === defaultProvider);
    if (preferred !== undefined) return { provider: preferred.provider, modelId: preferred.id };
  }

  // Case-insensitive exact fallback on `provider/modelId` or bare `modelId`.
  const lower = trimmed.toLowerCase();
  const ciFull = all.filter((candidate) => `${candidate.provider}/${candidate.id}`.toLowerCase() === lower);
  const [full] = ciFull;
  if (full !== undefined && ciFull.length === 1) return { provider: full.provider, modelId: full.id };
  const ciId = all.filter((candidate) => candidate.id.toLowerCase() === lower);
  const [bare] = ciId;
  if (bare !== undefined && ciId.length === 1) return { provider: bare.provider, modelId: bare.id };
  if (ciId.length > 1 && defaultProvider !== undefined) {
    const preferred = ciId.find((candidate) => candidate.provider === defaultProvider);
    if (preferred !== undefined) return { provider: preferred.provider, modelId: preferred.id };
  }

  return undefined;
}

/** One line for the servers whose models could not be listed; undefined when all could. */
export function refreshErrorLine(errors: readonly ProviderIndexError[]): string | undefined {
  const [first] = errors;
  if (first === undefined) return undefined;
  if (errors.length === 1) return first.message.startsWith(`${first.provider} `) ? first.message : `${first.provider}: ${first.message}`;
  return `no model list from ${errors.map((error) => error.provider).join(", ")}`;
}

/**
 * The model a person typed. Only the server that matters is asked for its list:
 * the one the model is known to be on, or the one its name starts with. All are
 * asked only when neither is known, so a computer that is asleep does not hold
 * up a switch to another one. A known model is returned without asking, unless
 * `refreshKnown`. With no match, `problem` says why.
 */
export async function findModel(
  models: Models,
  spec: string,
  active: ModelRef,
  options: { refreshKnown?: boolean } = {},
): Promise<{ model: ModelRef; problem?: undefined } | { model?: undefined; problem: string }> {
  const known = resolveIndexedModel(models, spec, active.provider);
  if (known !== undefined && options.refreshKnown !== true) return { model: known };
  const prefix = spec.trim().split("/", 1)[0]?.toLowerCase();
  const target = known?.provider ?? models.getProviders().find((provider) => provider.id === prefix)?.id;
  const { errors } = await indexModels(models, { refresh: true, active, ...(target === undefined ? {} : { providers: [target] }) });
  const model = resolveIndexedModel(models, spec, active.provider);
  if (model !== undefined) return { model };
  const same = models.getModels().filter((candidate) => candidate.id.toLowerCase() === spec.trim().toLowerCase());
  if (same.length > 1) {
    return { problem: `"${spec}" is on more than one server: ${same.map((candidate) => `${candidate.provider}/${candidate.id}`).join(", ")}` };
  }
  const unlisted = refreshErrorLine(errors);
  return { problem: `unknown model "${spec}"${unlisted === undefined ? "" : ` (${unlisted})`}` };
}
