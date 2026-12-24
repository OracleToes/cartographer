// -> ADR-0007 -- §16: the cause is all there is to find the fault by afterwards
/** The message, then each cause behind it, with its stack. */
export function errorWithCauses(error: unknown): string {
  const lines = [error instanceof Error ? error.message : String(error)];
  let last = error;
  const seen = new Set<unknown>([error]);
  while (last instanceof Error && last.cause !== undefined && !seen.has(last.cause)) {
    last = last.cause;
    seen.add(last);
    lines.push(`  cause: ${last instanceof Error ? last.stack ?? last.message : String(last)}`);
  }
  return lines.join("\n");
}

/** The message of the first error behind this one, on one line. */
export function firstCause(error: unknown): string {
  let first = error;
  const seen = new Set<unknown>();
  while (first instanceof Error && first.cause !== undefined && !seen.has(first)) {
    seen.add(first);
    first = first.cause;
  }
  return (first instanceof Error ? first.message : String(first)).replace(/\s+/g, " ").trim();
}
