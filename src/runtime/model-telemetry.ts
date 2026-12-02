/** Per-session observations from llama.cpp's OpenAI-compatible stream. */
export interface ModelTelemetry {
  /** A model request is in progress, including both prefill and decoding. */
  requestActive?: boolean | undefined;
  prefillActive?: boolean | undefined;
  prefillTotal?: number | undefined;
  prefilledTokens?: number | undefined;
  prefillCached?: number | undefined;
  /** Cached tokens explicitly reported for the current or last request. */
  reportedCachedTokens?: number | undefined;
  prefillRate?: number | undefined;
  decodeRate?: number | undefined;
  /** The displayed rate came from an earlier request, not this one. */
  prefillRateStale?: boolean | undefined;
  decodeRateStale?: boolean | undefined;
  serverLost?: boolean | undefined;
  onTelemetry?: (() => void) | undefined;
  /** Fired once per request when the server responds (model loaded / streaming). */
  onResponse?: (() => void) | undefined;
}

const nonnegative = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : undefined;

function isGenerationStart(event: Record<string, unknown>): boolean {
  const choices = event.choices;
  if (!Array.isArray(choices)) return false;
  for (const choice of choices) {
    if (typeof choice !== "object" || choice === null) continue;
    const c = choice as Record<string, unknown>;
    if (c.finish_reason != null) return true;
    const delta = c.delta;
    if (typeof delta !== "object" || delta === null) continue;
    const d = delta as Record<string, unknown>;
    if (
      (typeof d.content === "string" && d.content.length > 0) ||
      Array.isArray(d.content) ||
      (typeof d.reasoning_content === "string" && d.reasoning_content.length > 0) ||
      (typeof d.reasoning === "string" && d.reasoning.length > 0) ||
      (Array.isArray(d.tool_calls) && d.tool_calls.length > 0)
    ) {
      return true;
    }
  }
  return false;
}

/** A stream observer; no invented progress when a server omits its extensions. */
export function createModelTelemetry(state: ModelTelemetry) {
  let current = 0;
  let responded = 0;
  let prevComputed = 0;
  let prevTimeMs = 0;
  let lastModel: string | undefined;
  const markResponded = (id: number) => {
    if (id !== current || responded === id) return;
    responded = id;
    state.onResponse?.();
  };
  return {
    start(model?: string) {
      const id = ++current;
      if (model !== lastModel) {
        state.prefillRate = undefined;
        state.decodeRate = undefined;
        lastModel = model;
      }
      prevComputed = 0;
      prevTimeMs = 0;
      state.requestActive = true;
      state.prefillActive = true;
      state.prefillTotal = undefined;
      state.prefilledTokens = undefined;
      state.prefillCached = undefined;
      state.reportedCachedTokens = undefined;
      state.prefillRateStale = state.prefillRate !== undefined;
      state.decodeRateStale = state.decodeRate !== undefined;
      state.serverLost = false;
      state.onTelemetry?.();
      return id;
    },
    response(id: number) {
      markResponded(id);
    },
    event(id: number, value: unknown) {
      if (id !== current || typeof value !== "object" || value === null) return;
      markResponded(id);
      const event = value as Record<string, unknown>;
      const progress = event.prompt_progress;
      if (typeof progress === "object" && progress !== null) {
        const p = progress as Record<string, unknown>;
        const total = nonnegative(p.total);
        if (total !== undefined) {
          const reportedProcessed = nonnegative(p.processed);
          const reportedCache = nonnegative(p.cache);
          const ms = nonnegative(p.time_ms) ?? 0;
          state.prefillTotal = total;
          if (reportedProcessed !== undefined) state.prefilledTokens = Math.min(reportedProcessed, total);
          if (reportedCache !== undefined) {
            state.prefillCached = Math.min(reportedCache, total);
            state.reportedCachedTokens = state.prefillCached;
          }
          // Without a reported cache count we cannot distinguish cached tokens
          // from freshly computed tokens, so neither paint nor time that split.
          if (state.prefilledTokens !== undefined && state.prefillCached !== undefined) {
            const computed = Math.max(0, state.prefilledTokens - state.prefillCached);
            const dComputed = computed - prevComputed;
            const dTimeMs = ms - prevTimeMs;
            if (dComputed > 0 && dTimeMs > 0) {
              state.prefillRate = (dComputed * 1000) / dTimeMs;
              state.prefillRateStale = false;
              prevComputed = computed;
              prevTimeMs = ms;
            }
          }
        }
      }
      const usage = event.usage;
      if (typeof usage === "object" && usage !== null) {
        const details = (usage as Record<string, unknown>).prompt_tokens_details;
        if (typeof details === "object" && details !== null) {
          const cached = nonnegative((details as Record<string, unknown>).cached_tokens);
          if (cached !== undefined) state.reportedCachedTokens = cached;
        }
      }
      const timings = event.timings;
      if (typeof timings === "object" && timings !== null) {
        const t = timings as Record<string, unknown>;
        const cached = nonnegative(t.cache_n);
        if (cached !== undefined) state.reportedCachedTokens = cached;
        const prompt = nonnegative(t.prompt_per_second);
        const decode = nonnegative(t.predicted_per_second);
        if (prompt !== undefined && prompt > 0) {
          state.prefillRate = prompt;
          state.prefillRateStale = false;
        }
        if (decode !== undefined && decode > 0) {
          state.decodeRate = decode;
          state.decodeRateStale = false;
        }
        if ((nonnegative(t.predicted_n) ?? 0) > 0) state.prefillActive = false;
      }
      if (isGenerationStart(event)) state.prefillActive = false;
      state.onTelemetry?.();
    },
    end(id: number, failed: boolean) {
      if (id !== current) return;
      state.requestActive = false;
      state.prefillActive = false;
      state.serverLost = failed;
      state.onTelemetry?.();
    },
  };
}
