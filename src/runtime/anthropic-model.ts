/**
 * The Anthropic provider.
 *
 * pi-ai already ships the whole provider — the Messages API, the model
 * catalog (ids, windows, output limits, image input, pricing) and API-key
 * auth — so Carto uses `anthropicProvider()` as-is rather than building one
 * (AGENTS.md §2). Auth is read from the environment by pi-ai's own resolver:
 * `ANTHROPIC_API_KEY` (or `ANTHROPIC_AUTH_TOKEN`). No key is ever written to
 * Carto's config.
 *
 * The one thing Carto adds is the context-window pin. For llama-swap the pin
 * is a hard override; here it can only lower the window, never raise it past
 * what the model accepts. A pin is how a person keeps a 1M-token model from
 * filling (and billing) to 1M before Carto asks for a collapse.
 */
import type { Model, Api } from "@earendil-works/pi-ai";
import type { Provider } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";

import type { GlobalConfig } from "./config.js";

export const ANTHROPIC_PROVIDER_ID = "anthropic";

/** The catalog window, lowered to the pin when one is set and smaller. */
export function pinnedWindow(catalog: number, pin: number | undefined): number {
  if (pin === undefined || pin <= 0) return catalog;
  return catalog > 0 ? Math.min(catalog, pin) : pin;
}

function applyPin<T extends { contextWindow?: number; maxTokens?: number }>(model: T, pin: number | undefined): T {
  if (typeof model.contextWindow !== "number") return model;
  const contextWindow = pinnedWindow(model.contextWindow, pin);
  if (contextWindow === model.contextWindow) return model;
  const maxTokens = typeof model.maxTokens === "number" ? Math.min(model.maxTokens, contextWindow) : model.maxTokens;
  return { ...model, contextWindow, maxTokens };
}

/** pi-ai's Anthropic provider, with the configured window pin applied to every chat model. */
export function anthropicProviderForConfig(config: GlobalConfig): Provider {
  const base = anthropicProvider() as unknown as Provider;
  const pin = config.contextWindow;
  if (pin === undefined || pin <= 0) return base;
  // pi-ai's provider is a plain object of closures, so a shallow copy keeps
  // auth, streaming and refresh exactly pi-ai's own; only the catalog reads change.
  const getAllModels = base.getAllModels;
  return {
    ...base,
    getModels: () => base.getModels().map((model: Model<Api>) => applyPin(model, pin)),
    ...(typeof getAllModels === "function"
      ? { getAllModels: () => getAllModels().map((model) => applyPin(model as { contextWindow?: number; maxTokens?: number }, pin) as typeof model) }
      : {}),
  };
}
