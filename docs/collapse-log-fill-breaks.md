# The collapse log's fill is the state block's figure — ways it could break (unfixed list)

Fix branch: `fix/collapse-log-fill` (2026-12-18). Why: in the VoidRoids run (Qwen4 35B, window 131,072) the collapse log recorded fills of 108%, 109% and 133% for contexts the agent and the context bar saw near 70–80%. Anyone reading the log to judge how full the agent lets a context get was misled, and so was the session dump (`/copy-session`).

The cause: `toolWorkAtLastReport` is a baseline. It is the tool work (tool calls and results) that the provider's last reported input already contains; its one use is `toolWorkSince = tool work now − toolWorkAtLastReport`. The log computed `(lastReportedInput + toolWorkAtLastReport) / window`: it added the baseline to an input that already held it, and left the report's output out. 104,782 + 69,177 = 173,959 of 131,072 = 133%, where the reported input alone was 80%.

What is true now:
- `reportedFillPercent(input, output, toolWorkSince, window)` (`src/runtime/live-session.ts`) is `input + output + toolWorkSince` over the window: the same sum as the state block's `estimatedContextTokens` (`src/domain/state-block.ts`). `toolWorkSinceReport` reads the committed context before the sweep and subtracts the baseline.
- A collapse entry and a stop entry carry `lastReportedInput`, `lastReportedOutput`, `toolWorkSince` and `fillPercent`. `toolWorkAtLastReport` stays in the entry as the named baseline and is never added.
- `formatCollapseHistory` (`src/runtime/collapse-log.ts`, `fmtFill`) computes the percentage from the entry's parts, not from the stored `fillPercent`, and names the parts: `80% (104,782 input +0 output +0 tool work since / 131,072)`. An entry written before the fix has no output and no later tool work, so it prints the reported input over the window.
- The session dump's header line (`src/ui/app.ts`) says `last provider report: N input, M output · of the input, tool work K` instead of calling the baseline "tool work since".
- The SPEC does not define the log's figure; no SPEC change.

What each test catches (`test/04-auto-collapse.test.mjs`):
- "the collapse log's fill is the state block's figure: tool work the report already holds is not added again": the baseline added to the reported input again (the 133% bug); the output left out; the log's sum drifting from `contextFillPercent` over the same report; the dump printing a different figure from the entry. It first checks that the baseline is over 5% of the window, so a double count would move the percentage.
- "the session dump recomputes the fill of an entry logged before the fix, from the reported input": the dump repeating the wrong stored figure (133%) or printing the baseline as if it were added, for a log written before the fix.

Checked in use (2026-12-18): a headless Qwen run on a throwaway project, one collapse: the entry held input 6,383, output 219, tool work since 98, baseline 1,422, `fillPercent` 5 (6,700 of 131,072); the old sum gave 6. The VoidRoids log, read with the new formatter: 69%, 71%, 80% where it stored 108%, 109%, 133%.

## Unfixed

| # | Way it could break | Likelihood |
|---|---|---|
| 1 | The stored `fillPercent` of entries written before the fix stays wrong in `collapse-log.jsonl`. Only the formatter corrects it; a script that reads the JSON field gets the old figure for old entries. The log keeps 20 entries, so they age out | certain for old logs, low cost |
| 2 | An old entry's corrected figure is the reported input alone. Its output and later tool work were not logged, so it reads a little low (a few points at most) | certain, low |
| 3 | `toolWorkSince` in the log is counted from the committed context; the baseline was counted from the request as sent (after Carto's transforms). A difference between the two shows as a few tokens of "since" that are not new work | low |
| 4 | If the committed context cannot be read at the collapse, `toolWorkSince` is logged as 0 without saying so | low |
| 5 | The stop entry's figure (a rebuild that got nowhere) uses the same function but has no test of its own | low |
| 6 | The workspace dump's header line (`app.ts`) has no test | low |
