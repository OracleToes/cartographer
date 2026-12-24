// -> SPEC.md -- §11.1: a failed llama-swap model is unloaded, and pi's retry reaches a new process
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";

import { isLocalProvider } from "./config.js";

/** How long an unload may take before the next request goes on without it. */
export const UNLOAD_TIMEOUT_MS = 15_000;

// -> ADR-0008 -- §8: an unload would only start the load again
/** Answers that say "wait", not "broken". */
const BUSY_PATTERN = /(?<![a-z0-9])429(?![a-z0-9])|rate.?limit|too many requests|is starting|try again (?:shortly|in a moment)|in use by another program/i;

// -> ADR-0008 -- §8: inside a stream these words are the only sign
/** What a server says when its engine is gone. */
const ENGINE_DOWN_PATTERN = /\bengine\b[^.;]*\b(?:stopped|ended|exited|restarted|unavailable|not running|did not answer|could not be started|not started again)|GPU reported a fatal error|non-finite|server failed while answering/i;

// -> ADR-0008 -- §8: an overflow is the request's fault, and a collapse answers it
/** True for an error pi would retry, or an engine that is gone; false for an overflow or a "wait" answer. */
export function backendFailed(message: Pick<AssistantMessage, "stopReason" | "errorMessage">): boolean {
  if (message.stopReason !== "error" || message.errorMessage === undefined) return false;
  if (isContextOverflow(message as AssistantMessage)) return false;
  if (BUSY_PATTERN.test(message.errorMessage)) return false;
  return isRetryableAssistantError(message as AssistantMessage) || ENGINE_DOWN_PATTERN.test(message.errorMessage);
}

/** What `markServerFailure` puts before an error text pi would not retry by itself. */
export const SERVER_FAILURE_PREFIX = "llama-swap server error: ";

// -> SPEC.md -- §11.1: pi decides from the text, and an error sent inside a stream names no status
/** Changes the message in place; must run in `afterResponse`, before pi classifies it. */
export function markServerFailure(message: Pick<AssistantMessage, "provider" | "stopReason" | "errorMessage">): void {
  if (!isLocalProvider(message.provider) || !backendFailed(message)) return;
  if (isRetryableAssistantError(message as AssistantMessage)) return;
  message.errorMessage = `${SERVER_FAILURE_PREFIX}${message.errorMessage ?? ""}`;
}

/** llama-swap's unload address for one model, from the model's `/v1` endpoint. */
export function unloadUrl(baseUrl: string, modelId: string): string {
  const root = baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
  return `${root}/api/models/unload/${modelId.split("/").map(encodeURIComponent).join("/")}`;
}

export interface BackendRecoveryDeps {
  /** The `fetch` the unload is sent with; the process's own when absent. */
  fetchImpl?: typeof fetch;
  /** Told once per unload asked for, with the model and the error that caused it. */
  onUnload?: (modelId: string, error: string) => void;
  timeoutMs?: number;
}

// -> ADR-0008 -- §8: which requests wait for an unload
/** The registry, but a local model whose server failed is unloaded, and this copy's later requests there wait. */
export function withBackendRecovery(models: Models, deps: BackendRecoveryDeps = {}): Models {
  const send = deps.fetchImpl ?? globalThis.fetch;
  const timeoutMs = deps.timeoutMs ?? UNLOAD_TIMEOUT_MS;
  const unloading = new Map<string, Promise<void>>();

  const unload = (baseUrl: string, modelId: string, error: string): void => {
    deps.onUnload?.(modelId, error);
    const sent = (async () => {
      try {
        const response = await send(unloadUrl(baseUrl, modelId), { method: "POST", signal: AbortSignal.timeout(timeoutMs) });
        await response.body?.cancel();
      } catch {
        // -> ADR-0008 -- §8: a failed unload is ignored, and the retry is still pi's
      }
    })();
    unloading.set(baseUrl, (unloading.get(baseUrl) ?? Promise.resolve()).then(() => sent));
  };

  const recovered = Object.create(models) as Models;
  for (const name of ["stream", "streamSimple"] as const) {
    const inner = models[name].bind(models);
    Object.defineProperty(recovered, name, {
      value: (model: { provider?: string; id?: string; baseUrl?: string }, context: unknown, options: { fetch?: typeof fetch } = {}) => {
        if (model.provider === undefined || !isLocalProvider(model.provider) || model.id === undefined || model.baseUrl === undefined) {
          return inner(model as never, context as never, options as never);
        }
        const { id, baseUrl } = model;
        const next = options.fetch ?? globalThis.fetch;
        const stream = inner(model as never, context as never, {
          ...options,
          fetch: (async (url, init) => {
            await unloading.get(baseUrl);
            return next(url, init);
          }) as typeof fetch,
        } as never);
        void stream.result().then((message) => {
          if (backendFailed(message)) unload(baseUrl, id, message.errorMessage ?? "");
        }, () => undefined);
        return stream;
      },
    });
  }
  return recovered;
}
