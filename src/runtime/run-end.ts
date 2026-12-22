/**
 * The words for a run that ended without an answer, the same in the
 * transcript, the status line and the line driver.
 */
import { drawable } from "../ui/tokens.js";

/** The longest error text the line about a failed run repeats: some servers answer with a whole page. */
const RUN_ERROR_MAX = 300;

/** What to tell the person about a run that ended without an answer: the reason, when one was given. */
export function runEndText(settled: { status: string; reason?: string; detail?: unknown }): string {
  // A server's own words, which can hold anything: a control code in them would clear the screen they are drawn on.
  const detail = drawable(typeof settled.detail === "string" ? settled.detail : "").replace(/\s+/g, " ").trim();
  const why = detail.length > RUN_ERROR_MAX ? `${detail.slice(0, RUN_ERROR_MAX)}…` : detail;
  switch (settled.reason) {
    case undefined: return `the run ended with status "${settled.status}"`;
    case "aborted": return "the run was stopped";
    case "nothing_to_answer": return "nothing was left to do";
    case "no_model": return `the run ended: ${why === "" ? "its model is not available" : why}`;
    case "model_error": return `the model did not answer: ${why === "" ? "no reason was given" : why}`;
    default: return `the run ended without an answer: ${settled.reason.replaceAll("_", " ")}${why === "" ? "" : ` (${why})`}`;
  }
}
