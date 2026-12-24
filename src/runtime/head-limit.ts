// -> ADR-0005 -- §11: one listing for the refusal, the state and the stop
import { handleOf } from "../domain/handles.js";
import { NEXT_LEDGER_ID } from "../domain/projection.js";
import { estimateTokens } from "../domain/estimate.js";
import { COLLAPSE_WARNING_PERCENT } from "../domain/state-block.js";
import type { CollapseForecast } from "./collapse.js";

/** Points from the collapse warning down to the head limit; fewer, or none, where the floor is higher. */
export const HEAD_LIMIT_GAP_POINTS = 10;

// -> ADR-0005 -- §11: a lower limit would refuse nearly every collapse
/** The lowest head limit, in percent of the window. */
export const HEAD_LIMIT_FLOOR_PERCENT = 20;

/** In percent of the window: the gap under the warning, never below the floor. */
export function headLimitPercent(warningPercent: number = COLLAPSE_WARNING_PERCENT): number {
  return Math.max(HEAD_LIMIT_FLOOR_PERCENT, warningPercent - HEAD_LIMIT_GAP_POINTS);
}

export function headLimitSentence(warningPercent: number = COLLAPSE_WARNING_PERCENT): string {
  const limit = headLimitPercent(warningPercent);
  return limit === warningPercent - HEAD_LIMIT_GAP_POINTS
    ? `The limit is ${limit}%: ${HEAD_LIMIT_GAP_POINTS} points under the ${warningPercent}% collapse warning, so you have room to work after the collapse.`
    : `The limit is ${limit}%: the lowest limit Carto uses. The collapse warning is ${warningPercent}%.`;
}

/** One unit of the forecast head, as the agent can name it. */
export interface HeadCost {
  /** The handle (and path, for a file) the agent acts on. */
  name: string;
  /** What it is: `Atlas`, `pinned file`, … */
  kind: string;
  tokens: number;
  /** Why the agent cannot remove it; absent when it can. */
  fixed?: string;
  /** A pinned file or pinned item: the agent removes it by leaving it out of `keep`. */
  pin?: true;
}

/** The units of a forecast head, in its order. `messageId`: the Chat record of the collapse itself, if any. */
export async function headCosts(
  forecast: CollapseForecast,
  them: string,
  fileHandle: (path: string) => Promise<string | undefined>,
  messageId?: string,
): Promise<HeadCost[]> {
  const next = forecast.brain;
  const costs: HeadCost[] = [];
  for (const unit of forecast.projection.units) {
    const tokens = estimateTokens(unit.text);
    if (unit.part === "atlas") {
      costs.push({ name: handleOf(next.handles, "atlas", unit.key) ?? "an Atlas note", kind: "Atlas", tokens });
    } else if (unit.part === "ledger") {
      const isNext = unit.key === NEXT_LEDGER_ID;
      costs.push({ name: handleOf(next.handles, "ledger", unit.key) ?? "a Ledger record", kind: `Ledger${isNext ? " (next)" : ""}`, tokens, ...(isNext ? { fixed: "every collapse writes it" } : {}) });
    } else if (unit.part === "chat") {
      const record = next.chat.find((candidate) => candidate.id === unit.key);
      const own = messageId !== undefined && unit.key === messageId;
      const fixed = record?.pinned !== undefined ? `pinned by ${them}: you cannot archive it` : own ? "this collapse's message" : undefined;
      costs.push({ name: handleOf(next.handles, "chat", unit.key) ?? "your message", kind: "Chat", tokens, ...(fixed === undefined ? {} : { fixed }) });
    } else if (unit.part === "files") {
      const file = next.files.find((candidate) => candidate.path === unit.key);
      const path = unit.key === "" ? "." : unit.key;
      const handle = await fileHandle(unit.key).catch(() => undefined);
      costs.push({ name: handle === undefined ? path : `${handle} ${path}`, kind: "pinned file", tokens, pin: true, ...(file?.pinned === "user" ? { fixed: `pinned by ${them}: you cannot unpin it` } : {}) });
    } else {
      const item = next.ephemera.find((candidate) => candidate.id === unit.key);
      costs.push({ name: handleOf(next.handles, "ephemera", unit.key) ?? "an item", kind: "pinned item", tokens, pin: true, ...(item?.pinned === "user" ? { fixed: `pinned by ${them}: you cannot unpin it` } : {}) });
    }
  }
  return costs;
}

/** Largest first. */
export function largestCosts(costs: readonly HeadCost[], count: number): HeadCost[] {
  return [...costs].sort((left, right) => right.tokens - left.tokens).slice(0, count);
}

// -> ADR-0005 -- §11: when this alone is above the limit, the limit is not applied
/** Tokens that no change by the agent can remove: `beside` the head, plus each fixed unit. */
export function unremovableTokens(beside: number, costs: readonly HeadCost[]): number {
  return beside + costs.reduce((sum, cost) => sum + (cost.fixed === undefined ? 0 : cost.tokens), 0);
}
