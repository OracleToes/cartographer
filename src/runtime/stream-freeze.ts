// -> ADR-0008 -- §9: a pause holds the response body, and the same response goes on after it
import type { Models } from "@earendil-works/pi-ai/models";
import type { ModelRef } from "@earendil-works/pi-durable";

import { isLocalProvider } from "./config.js";
import type { createModelTelemetry } from "./model-telemetry.js";

export interface StreamFreeze {
  // -> ADR-0008 -- §9: with nothing to hold, the pause lands on the round of tool calls
  /** Closes the gate. False, and the gate is left as it was, when no response body is in flight. */
  freeze(): boolean;
  /** Opens the gate, and held bodies go on. False when it was open. */
  resume(): boolean;
  // -> ADR-0008 -- §9: a stream that breaks before the run is stopped is a failure of the server for pi
  /** Lets go of every body, each once its request is aborted. It does not stop the run: do that too. */
  abandon(): void;
  /** Whether the gate is closed. */
  frozen(): boolean;
  /** Whether any response body is in flight, held or not. */
  live(): boolean;
  /** The registry for the harness, with every response body behind the gate. Call once, before opening. */
  gate(models: Models, telemetry?: ReturnType<typeof createModelTelemetry>, selected?: () => ModelRef): Models;
}

/** One upstream body in flight; `dying` once it is let go of. */
interface BodyState {
  dying: boolean;
}

/** How long a body that is let go of waits for the abort of its request. */
const ABORT_WAIT_MS = 2_000;

/** Resolves when the request is aborted, or after `ABORT_WAIT_MS`. */
const aborted = (signal: AbortSignal | null | undefined): Promise<void> =>
  new Promise((resolve) => {
    if (signal === null || signal === undefined || signal.aborted) return resolve();
    const late = setTimeout(resolve, ABORT_WAIT_MS);
    signal.addEventListener("abort", () => { clearTimeout(late); resolve(); }, { once: true });
  });

/** The error a body throws when the freeze lets go of it: an abort, not a crash. */
const ABORT = (): Error => Object.assign(new Error("The pause let go of the stream."), { name: "AbortError" });

export function createStreamFreeze(): StreamFreeze {
  let frozen = false;
  /** Every response body in flight, held or not. */
  const bodies = new Set<BodyState>();
  /** Resolvers waiting for the gate to open or the bodies to be let go. */
  let waiters: Array<() => void> = [];
  const settle = () => {
    const list = waiters;
    waiters = [];
    for (const resolve of list) resolve();
  };
  // -> ADR-0008 -- §9: register first, then check again, or a waiter could sleep forever
  const wait = () =>
    new Promise<void>((resolve) => {
      waiters.push(resolve);
      if (!frozen) resolve();
    });

  /** A body that reads upstream only while the gate is open. */
  const gatedBody = (upstream: ReadableStream<Uint8Array>, signal: AbortSignal | null | undefined): ReadableStream<Uint8Array> => {
    const reader = upstream.getReader();
    const state: BodyState = { dying: false };
    bodies.add(state);
    const done = () => bodies.delete(state);
    // -> ADR-0008 -- §9: a read in flight when the pause lands must wait too
    /** A chunk that has been read but not yet handed on. */
    let held: Uint8Array | undefined;
    return new ReadableStream<Uint8Array>({
      async pull(controller) {
        for (;;) {
          if (state.dying) {
            await aborted(signal);
            try {
              await reader.cancel();
            } catch {
              // -> ADR-0008 -- §9: the server is already gone
            }
            controller.error(ABORT());
            done();
            return;
          }
          // -> ADR-0008 -- §9: this, and only this, is the pause
          if (frozen) {
            await wait();
            continue;
          }
          if (held !== undefined) {
            controller.enqueue(held);
            held = undefined;
            // -> ADR-0008 -- §9: to loop here instead would go on reading upstream
            return;
          }
          let reading: { done: boolean; value?: Uint8Array | undefined };
          try {
            reading = await reader.read();
          } catch (error) {
            controller.error(error);
            done();
            return;
          }
          if (reading.done) {
            controller.close();
            done();
            return;
          }
          if (reading.value !== undefined) held = reading.value;
        }
      },
      async cancel(reason) {
        state.dying = true;
        try {
          await reader.cancel(reason);
        } catch {
          // -> ADR-0008 -- §9: the server is already gone
        }
        done();
      },
    });
  };

  /** A `fetch` whose response bodies go through the gate; the request is untouched. */
  const gatedFetch =
    (inner: typeof fetch): typeof fetch =>
    async (url, init) => {
      const upstream = await inner(url, init);
      const body = upstream.body;
      if (body === null || typeof body.getReader !== "function") return upstream;
      return new Response(gatedBody(body, init?.signal), {
        status: upstream.status,
        statusText: upstream.statusText,
        headers: upstream.headers,
      });
    };

  return {
    // -> ADR-0008 -- §9: on the registry, because the provider outlives the session
    gate(models: Models, telemetry?: ReturnType<typeof createModelTelemetry>, selected?: () => ModelRef): Models {
      const gated = Object.create(models) as Models;
      // -> ADR-0008 -- §10: a reopened request still names the old model
      Object.defineProperty(gated, "getModel", {
        value: (provider: string, id: string) => {
          const current = selected?.();
          if (current?.provider === provider) {
            return models.getModel(current.provider, current.modelId);
          }
          return models.getModel(provider, id);
        },
      });
      for (const name of ["stream", "streamSimple"] as const) {
        const inner = models[name].bind(models);
        Object.defineProperty(gated, name, {
          value: (model: { provider?: string; id?: string; baseUrl?: string }, context: unknown, options: {
            fetch?: typeof fetch;
            onPayload?: (payload: unknown, payloadModel: unknown) => unknown | Promise<unknown>;
            onResponse?: (response: unknown, responseModel: unknown) => void | Promise<void>;
            onProviderStreamEvent?: (event: unknown, model: unknown) => void | Promise<void>;
          } = {}) => {
            const observer = model.provider !== undefined && isLocalProvider(model.provider) ? telemetry : undefined;
            const id = observer?.start(JSON.stringify([model.provider, model.id, model.baseUrl]));
            const stream = inner(model as never, context as never, {
              ...options,
              fetch: gatedFetch(options.fetch ?? globalThis.fetch),
              ...(observer !== undefined && id !== undefined ? {
                onPayload: async (payload: unknown, payloadModel: unknown) => {
                  const next = (await options.onPayload?.(payload, payloadModel)) ?? payload;
                  if (next !== null && typeof next === "object" && !Array.isArray(next) && (next as Record<string, unknown>).stream !== false) {
                    return { ...(next as Record<string, unknown>), cache_prompt: true, return_progress: true, timings_per_token: true };
                  }
                  return next;
                },
                onResponse: async (response: unknown, responseModel: unknown) => {
                  observer.response(id);
                  await options.onResponse?.(response, responseModel);
                },
                onProviderStreamEvent: async (event: unknown, eventModel: unknown) => {
                  observer.event(id, event);
                  await options.onProviderStreamEvent?.(event, eventModel);
                },
              } : {}),
            } as never);
            if (observer !== undefined && id !== undefined) {
              void stream.result().then((message) => observer.end(id, message.stopReason === "error"), () => observer.end(id, true));
            }
            return stream;
          },
        });
      }
      return gated;
    },
    freeze() {
      if (bodies.size === 0) return false;
      frozen = true;
      return true;
    },
    resume() {
      if (!frozen) return false;
      frozen = false;
      settle();
      return true;
    },
    abandon() {
      for (const state of bodies) state.dying = true;
      frozen = false;
      settle();
    },
    frozen: () => frozen,
    live: () => bodies.size > 0,
  };
}
