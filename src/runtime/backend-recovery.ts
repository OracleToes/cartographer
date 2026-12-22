/**
 * A failed llama-swap model is unloaded, so the retry gets a new process (§11.1).
 *
 * pi retries a failed request (pi-durable's retry policy). The retry helps only
 * when the server behind llama-swap is a new one. A llama.cpp server that
 * crashes ends its process, and llama-swap starts another on the next request.
 * A server that stays up while its engine is gone (a Strata server restarts its
 * engine itself and answers 503 meanwhile, or refuses after a few deaths) is
 * never replaced: llama-swap sees a healthy process. Its cache and its state
 * are also the ones the fault left behind.
 *
 * So Carto asks llama-swap to unload the model after such a failure. The next
 * request waits for that unload, and llama-swap then loads the model again and
 * holds the request until the server is ready. Nothing here retries: that
 * stays pi's.
 */
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { Models } from "@earendil-works/pi-ai/models";
import { isContextOverflow } from "@earendil-works/pi-ai/utils/overflow";
import { isRetryableAssistantError } from "@earendil-works/pi-ai/utils/retry";

import { isLocalProvider } from "./config.js";

/** How long an unload may take before the next request goes on without it. */
export const UNLOAD_TIMEOUT_MS = 15_000;

/**
 * Answers that say "wait", not "broken": a full queue, a rate limit, a server
 * that is starting or a card another program holds. Unloading would only start
 * the load again.
 */
const BUSY_PATTERN = /(?<![a-z0-9])429(?![a-z0-9])|rate.?limit|too many requests|is starting|try again (?:shortly|in a moment)|in use by another program/i;

/**
 * A server that says its engine is gone. A Strata server whose engine dies
 * while it answers writes an error object into the stream it already began.
 * pi reports that object's text alone, with no status, so nothing in it reads
 * as a server error to pi: the words are the only sign.
 */
const ENGINE_DOWN_PATTERN = /\bengine\b[^.;]*\b(?:stopped|ended|exited|restarted|unavailable|not running|did not answer|could not be started|not started again)|GPU reported a fatal error|non-finite|server failed while answering/i;

/**
 * True when a terminal message is a failure of the server behind llama-swap:
 * one pi would retry (a 5xx, a dropped connection, a stream cut short) or one
 * that says the engine is gone, and that is neither a context overflow nor a
 * "wait" answer. An overflow is the request's fault, and a collapse answers it.
 */
export function backendFailed(message: Pick<AssistantMessage, "stopReason" | "errorMessage">): boolean {
  if (message.stopReason !== "error" || message.errorMessage === undefined) return false;
  if (isContextOverflow(message as AssistantMessage)) return false;
  if (BUSY_PATTERN.test(message.errorMessage)) return false;
  return isRetryableAssistantError(message as AssistantMessage) || ENGINE_DOWN_PATTERN.test(message.errorMessage);
}

/** What `markServerFailure` puts before an error text pi would not retry by itself. */
export const SERVER_FAILURE_PREFIX = "llama-swap server error: ";

/**
 * Makes pi retry a llama-swap server failure it would otherwise end the run
 * on. pi decides from the error text, and the text of an error sent inside a
 * stream names no status. The message is changed in place, in the hook pi runs
 * before it classifies the message (`afterResponse`); the stored error keeps
 * the server's own words after the prefix. Any other message is left alone.
 */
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

/**
 * A shallow copy of the registry whose two streaming calls watch llama-swap
 * models, on every local server. After a backend failure the model is unloaded;
 * every later request of this copy to the same server waits for an unload still
 * under way before it is sent. A request to another server does not wait. A failed
 * unload (llama-swap gone, a bare llama-server with no such route) is ignored:
 * the request goes on as it would have.
 */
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
        // Nothing to unload from, or it took too long: the retry is still pi's.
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
