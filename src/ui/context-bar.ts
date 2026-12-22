/**
 * The context bar (§8): a full-width track in a panel of its own, with its
 * figures set into the top edge, always visible.
 *
 * Its width is the server's own capacity — the total llama.cpp reports for its
 * `-c` setting — and filling it is a picture of the context, not a gauge against
 * a budget. It reports three quantities, each in its own colour:
 *
 * - **fill**, occupied context in one colour;
 * - **prefilled** and **to prefill**, during a prompt read, each in its own
 *   colour over only the uncached tail. The cached prefix keeps the fill colour.
 *
 * Occupancy uses reported usage when available and estimates otherwise. The
 * progress comes from llama.cpp, never from a provider's headers. When a server
 * that was reporting goes quiet the last values stay, greyed.
 */
import { visibleWidth, type Component } from "@earendil-works/pi-tui";

import { bottomEdge, edgeLine, sided, topEdge, type PanelText } from "./frame.js";
import { barTokens, canvasLine, tokens } from "./tokens.js";

/** What the bar knows. The app mutates it in place and rebinds `session` at collapse. */
export interface ContextBarState {
  session: {
    state: {
      /** The server's advertised capacity for `-c`; 0 = unknown. */
      contextWindow: number;
      /** The server's own input count from the last response, if one has arrived. */
      lastReportedInput?: number | undefined;
      lastReportedOutput?: number | undefined;
      /** Estimated tool-work tokens as of the last response; the bar adds only what came after. */
      toolWorkAtLastReport?: number | undefined;
      /** True while a model request is prefilling or generating. */
      requestActive?: boolean | undefined;
      /** A held stream is not making progress. */
      paused?: boolean | undefined;
      /** True while llama.cpp is reading the prompt. */
      prefillActive?: boolean | undefined;
      /** Tokens of the current prompt already read, when the server is reporting progress. */
      prefilledTokens?: number | undefined;
      prefillTotal?: number | undefined;
      prefillCached?: number | undefined;
      reportedCachedTokens?: number | undefined;
      prefillRate?: number | undefined;
      decodeRate?: number | undefined;
      prefillRateStale?: boolean | undefined;
      decodeRateStale?: boolean | undefined;
      /** True when a server that was reporting has stopped: the figures are the last known ones. */
      serverLost?: boolean | undefined;
    };
  };
  /** Estimated payload sizes, same arithmetic and same label (`~`) as the state block. */
  parts: {
    system: number;
    transcript: number;
    toolWork: number;
  };
}

const clamp01 = (value: number): number => (value <= 0 ? 0 : value >= 1 ? 1 : value);
const thousands = (value: number): string => Math.round(value).toLocaleString("en-US");

const formatEta = (seconds: number): string => {
  if (seconds < 1) return "now";
  if (seconds < 60) return `~${Math.ceil(seconds)}s`;
  const minutes = Math.floor(seconds / 60);
  const secs = Math.round(seconds % 60);
  return secs > 0 ? `~${minutes}m ${secs}s` : `~${minutes}m`;
};

const formatPrefill = (
  processed: number | undefined,
  total: number | undefined,
  cached: number | undefined,
  rate: number | undefined,
): { full: string; compact: string; eta: string } => {
  if (processed === undefined || total === undefined) {
    return { full: " · prefill ?", compact: " · prefill ?", eta: "" };
  }
  const compact = ` · prefill ${thousands(processed)}/${thousands(total)}`;
  if (cached === undefined) return { full: `${compact} · cache ?`, compact, eta: "" };
  const cache = Math.min(cached, total);
  const uncachedTotal = Math.max(0, total - cache);
  const computed = Math.max(0, processed - cache);
  const pct = uncachedTotal > 0 ? Math.round(clamp01(computed / uncachedTotal) * 100) : 100;
  const remaining = Math.max(0, total - processed);
  const eta = rate !== undefined && rate > 0 && remaining > 0 ? ` ${formatEta(remaining / rate)}` : "";
  return { full: `${compact} ${pct}%${eta}`, compact, eta };
};

/** btop's meter: a row of squares, lit up to the figure. An estimate is hollow, so it never passes for a measurement. */
const FULL = "■";
const ESTIMATE = "□";

/** Below this many screen rows the bar is two rows without its box: a short terminal needs its lines for the work. */
export const BAR_BOX_FROM = 26;
export const barRows = (screenRows: number): number => (screenRows >= BAR_BOX_FROM ? 3 : 2);

export class TokenBarView implements Component {
  private cacheWidth = -1;
  private cacheKey = "";
  private cacheLines: string[] = [];

  constructor(
    private readonly state: ContextBarState,
    /** The screen's height, which decides whether the bar has a box. */
    private readonly screenRows: () => number = () => BAR_BOX_FROM,
  ) {}

  invalidate(): void {
    this.cacheWidth = -1;
  }

  setParts(parts: ContextBarState["parts"]): void {
    this.state.parts = parts;
  }

  render(width: number): string[] {
    const { contextWindow, lastReportedInput, lastReportedOutput, toolWorkAtLastReport,
      prefillTotal, prefilledTokens, prefillCached, reportedCachedTokens, prefillRate, decodeRate,
      prefillRateStale, decodeRateStale } = this.state.session.state;
    const prefillActive = this.state.session.state.prefillActive === true;
    const requestActive = this.state.session.state.requestActive === true;
    const paused = this.state.session.state.paused === true;
    const serverLost = this.state.session.state.serverLost === true;
    const { system, transcript, toolWork } = this.state.parts;
    const unknown = contextWindow <= 0;
    const window = unknown ? 1 : contextWindow;
    const estimate = Math.max(0, system) + Math.max(0, transcript) + Math.max(0, toolWork);
    const toolWorkSince = Math.max(0, Math.max(0, toolWork) - (toolWorkAtLastReport ?? 0));
    const measured = lastReportedInput !== undefined && lastReportedInput > 0;
    const used = measured ? (lastReportedInput as number) + (lastReportedOutput ?? 0) + toolWorkSince : estimate;

    const box = barRows(this.screenRows()) === 3;
    const key = [
      width,
      box,
      window,
      unknown ? "unknown" : "known",
      Math.round(used),
      Math.round(system),
      Math.round(transcript),
      Math.round(toolWork),
      measured ? "measured" : "estimated",
      prefillActive ? "prefill" : "",
      requestActive ? "active" : "", paused ? "paused" : "",
      prefillTotal ?? "?", prefilledTokens ?? "?", prefillCached ?? "?", reportedCachedTokens ?? "?",
      prefillRate ?? "?", decodeRate ?? "?", prefillRateStale, decodeRateStale,
      serverLost ? "lost" : "",
    ].join("|");
    if (this.cacheWidth === width && this.cacheKey === key) return this.cacheLines;

    // Status has its own row; it never takes columns from the track.
    const shown = unknown ? `${thousands(used)} · window unknown` : `${thousands(used)} / ${thousands(contextWindow)}`;
    const qualifier = measured && toolWorkSince === 0 ? "" : "~";
    const rate = (value: number | undefined, stale?: boolean) => value === undefined ? "—" : `${value.toFixed(1)}${stale ? "*" : ""}`;
    const prefillText = prefillActive
      ? formatPrefill(prefilledTokens, prefillTotal, prefillCached, prefillRateStale ? undefined : prefillRate)
      : { full: "", compact: "", eta: "" };
    const rateValues = ` · P ${rate(prefillRate, prefillRateStale)} D ${rate(decodeRate, decodeRateStale)}`;
    const rates = `${rateValues} tok/s`;
    const cacheText = reportedCachedTokens === undefined ? "" : ` · cached ${thousands(reportedCachedTokens)}`;
    const base = `${qualifier}${shown}`;
    // Keep both speeds visible where possible, shortening progress and then
    // dropping the shared unit before dropping the rates altogether.
    const percent = `${Math.round(clamp01(used / window) * 100)}%`;
    const full = unknown ? "context" : `context ${percent}`;
    // The figures sit in the top edge, beside the title and the corners. On a
    // narrow screen the title gives way first: the time left and the two speeds are
    // what the person watches, and the meter below already shows the share.
    const roomBeside = (name: string): number => Math.max(0, width - (name === "" ? 6 : name.length + 9));
    const wanted = [...(prefillText.eta === "" ? [] : [base + prefillText.full + rateValues]), base + rateValues];
    const title = wanted.flatMap((label) => [full, ...(unknown ? [] : [percent]), ""].filter((name) => visibleWidth(label) <= roomBeside(name)))[0] ?? full;
    const labelWidth = roomBeside(title);
    const candidates = [base + prefillText.full + cacheText + rates,
      ...(prefillText.eta === "" ? [] : [base + prefillText.full + rates, base + prefillText.full + rateValues]),
      base + prefillText.compact + cacheText + rates, base + prefillText.compact + cacheText + rateValues,
      base + prefillText.full + rates, base + prefillText.compact + rates,
      base + prefillText.compact + rateValues, base + cacheText + rates, base + cacheText + rateValues,
      base + rates, base + rateValues, base + prefillText.full + cacheText,
      base + prefillText.full, base + prefillText.compact, base];
    const label = candidates.find((candidate) => visibleWidth(candidate) <= labelWidth) ?? base;
    const barWidth = Math.max(1, width - 4);
    const ratio = unknown ? 0 : clamp01(used / window);
    const filled = Math.round(ratio * barWidth);

    const track = barTokens.track(FULL);
    const cells: string[] = new Array(barWidth).fill(track);
    const occupied = serverLost ? tokens.faint(FULL) : measured ? barTokens.fill(FULL) : barTokens.estimate(ESTIMATE);
    // One colour for occupied context, regardless of its contents. A live
    // prompt overlays only its uncached tail; the rest stays as it was.
    for (let cell = 0; cell < filled; cell += 1) cells[cell] = occupied;
    if (prefillActive && prefillTotal !== undefined && prefillTotal > 0 && prefilledTokens !== undefined && prefillCached !== undefined) {
      // Without a window, show progress against the prompt's own length.
      const denom = unknown ? prefillTotal : window;
      const scale = (n: number) => Math.min(barWidth, Math.max(0, Math.round(n / denom * barWidth)));
      const cached = scale(Math.min(prefillCached, prefillTotal));
      const prefilled = Math.max(cached, scale(Math.min(prefilledTokens, prefillTotal)));
      const total = scale(prefillTotal);
      // The reported cached prefix is already occupied, even when the previous
      // usage is unavailable. It is never painted as prefill progress.
      for (let cell = 0; cell < cached; cell += 1) cells[cell] = (serverLost ? tokens.faint : barTokens.fill)(FULL);
      for (let cell = cached; cell < prefilled; cell += 1) cells[cell] = (serverLost ? tokens.faint : barTokens.prefilled)(FULL);
      for (let cell = prefilled; cell < total; cell += 1) cells[cell] = (serverLost ? tokens.faint : barTokens.pending)(FULL);
    }

    const tint = serverLost ? tokens.faint : unknown ? tokens.muted : measured ? tokens.muted : tokens.faint;
    // Only the current phase's figures are live. Keep stale figures and a lost
    // server quiet, and don't suggest progress while a stream is held paused.
    const active = requestActive && !paused && !serverLost;
    const prefillTint = active && prefillActive && prefillRate !== undefined && !prefillRateStale ? tokens.warn : tint;
    const decodeTint = active && !prefillActive && decodeRate !== undefined && !decodeRateStale ? tokens.accent : tint;
    const suffix = label.endsWith(rates) ? rates : label.endsWith(rateValues) ? rateValues : "";
    const middle = label.slice(base.length, suffix ? -suffix.length : undefined);
    const cache = cacheText && middle.endsWith(cacheText) ? cacheText : "";
    const progress = cache ? middle.slice(0, -cache.length) : middle;
    const eta = prefillText.eta && progress.endsWith(prefillText.eta) ? prefillText.eta : "";
    const right = tint(base)
      + tint(eta ? progress.slice(0, -eta.length) : progress)
      + (eta ? prefillTint(eta) : "") + tint(cache)
      + (suffix
        ? tint(" · ") + prefillTint(`P ${rate(prefillRate, prefillRateStale)}`) + tint(" ")
          + decodeTint(`D ${rate(decodeRate, decodeRateStale)}`) + (suffix === rates ? tint(" tok/s") : "")
        : "");
    const text: PanelText = { title: (serverLost ? tokens.faint : tokens.muted)(title), note: right };
    const meter = ` ${cells.join("")} `;
    this.cacheLines = box
      ? [topEdge(text, width, false), sided(meter, width, false), bottomEdge(text, width, false)]
      : [edgeLine("rule", width, text.title, right, false), canvasLine(` ${meter}`, width)];
    this.cacheWidth = width;
    this.cacheKey = key;
    return this.cacheLines;
  }
}
