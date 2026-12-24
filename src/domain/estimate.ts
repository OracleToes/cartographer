import type { Message } from "@earendil-works/pi-ai";
import {
  calculateContextTokens,
  estimateContextTokens,
  estimateMessageTokens,
  estimateTextTokens,
} from "@earendil-works/pi-ai/utils/estimate";

export { calculateContextTokens, estimateContextTokens, estimateMessageTokens, estimateTextTokens };

/** Estimated from the length of the text: pi-ai counts 3.5 characters for a token. */
export const estimateTokens = (text: string): number => estimateTextTokens(text);

const isPiMessage = (value: unknown): value is Message => {
  if (value === null || typeof value !== "object") return false;
  const candidate = value as { role?: unknown; content?: unknown };
  if (candidate.role === "system" || candidate.role === "user" || candidate.role === "toolResult") {
    return typeof candidate.content === "string" || Array.isArray(candidate.content);
  }
  if (candidate.role === "assistant") {
    return (
      Array.isArray(candidate.content) &&
      candidate.content.every((block) => block !== null && typeof block === "object" && typeof (block as { type?: unknown }).type === "string")
    );
  }
  return false;
};

/** Estimated tokens of a Pi message, or of a value as JSON; 0 for one JSON leaves out, such as undefined. */
export const estimateSerialized = (value: unknown): number => {
  if (isPiMessage(value)) return estimateMessageTokens(value);
  const json = JSON.stringify(value);
  return json === undefined ? 0 : estimateTextTokens(json);
};
