// -> ADR-0008 -- §5: pi-ai ships the whole provider, and Carto adds only the window pin
import type { Model, Api } from "@earendil-works/pi-ai";
import type { Provider } from "@earendil-works/pi-ai/models";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";

import type { GlobalConfig } from "./config.js";

export const ANTHROPIC_PROVIDER_ID = "anthropic";

/** The pin for Anthropic models: `anthropicContextWindow`, or `contextWindow` when that is unset. */
export function anthropicPin(config: GlobalConfig): number | undefined {
  return config.anthropicContextWindow ?? config.contextWindow;
}

// -> ADR-0008 -- §5: the names pi-ai's resolver reads, and one that it does not
/** True when the environment holds a key, a token, or the three workload-identity values. */
export function anthropicCredentialInEnvironment(environment: NodeJS.ProcessEnv = process.env): boolean {
  const set = (name: string): boolean => (environment[name] ?? "") !== "";
  if (set("ANTHROPIC_API_KEY") || set("ANTHROPIC_AUTH_TOKEN") || set("ANTHROPIC_OAUTH_TOKEN")) return true;
  return (
    set("ANTHROPIC_FEDERATION_RULE_ID") &&
    set("ANTHROPIC_ORGANIZATION_ID") &&
    (set("ANTHROPIC_IDENTITY_TOKEN_FILE") || set("ANTHROPIC_IDENTITY_TOKEN"))
  );
}

/** The catalog window, lowered to a smaller pin. A pin of 0 is none; an unknown window (0) becomes the pin. */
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

/** pi-ai's Anthropic provider, with the configured window pin applied to every model that has a window. */
export function anthropicProviderForConfig(config: GlobalConfig): Provider {
  const base = anthropicProvider() as unknown as Provider;
  const pin = anthropicPin(config);
  if (pin === undefined || pin <= 0) return base;
  // -> ADR-0008 -- §5: a shallow copy keeps auth, streaming and refresh pi-ai's own
  const getAllModels = base.getAllModels;
  return {
    ...base,
    getModels: () => base.getModels().map((model: Model<Api>) => applyPin(model, pin)),
    ...(typeof getAllModels === "function"
      ? { getAllModels: () => getAllModels().map((model) => applyPin(model as { contextWindow?: number; maxTokens?: number }, pin) as typeof model) }
      : {}),
  };
}
