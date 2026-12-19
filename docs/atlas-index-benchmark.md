# Atlas index against the full Atlas — benchmark with Qwen4 35B (2026-12-19)

Question: does a small local model work better when the head holds the Atlas as an index (`"atlasMode": "index"`: title, first line and size per node, the body read on demand) or whole (`"full"`, the default when the benchmark ran)? The feature is described in `docs/atlas-index-breaks.md`.

After this report (2026-12-19): Momo agreed to the recommendation below, and `"index"` is now the default (`docs/atlas-index-default-breaks.md`). The runs here were made while `"full"` was the default; each run named its mode in its own config, so the change does not touch the numbers.

Short answer: what the model knew and what it built were the same in both modes. With a large Atlas the index halved the tokens the server had to evaluate and left about 15 points more of the window free in every context. Its cost was one to four extra requests when the answer to a question sat in a node's body. With a small Atlas there was no measurable difference. The benchmark does not measure the index's real risk, the quality of the Atlas over hundreds of collapses.

## What was run

- Build: main `da29a15` (dev build, `bin/carto.mjs --headless`), each run with its own `CARTO_HOME` and so its own `atlasMode`.
- Model: `llama-swap/Qwen4-35B-A3B-GSQ-IQ3_S`, window 131,072. The harness sends no seed and no sampling settings, so every run is a sample.
- 7 tasks × 2 modes × 3 runs = 42 sessions in one job, 18:34–20:32 local. The modes alternate, and which mode goes first alternates per round. No request failed and no run was retried.
- Every request went through a counting proxy, so the server figures survive collapses. Every request body was kept.

| Cell | Task | Repo | Atlas at the start |
|---|---|---|---|
| 1 `calc` | add two functions with tests | 2 files of python | empty |
| 2 `l30` | map the duplicate-removal code into the Atlas; make a change with a test; a forced collapse; three recall questions never asked before | last30days-skill (642 python files) | empty; the model writes its own |
| 3a `vr-q1`…`vr-q4` | one recall question per session; `q1`–`q3` have their answer only below a node's first line, `q4` is a control with its answer only in the code | VoidRoids (Rust) | a copy of the real Brain: 18 nodes, about 21,000 tokens |
| 3b `vr-go` | "go on with the next step": three tests, then a commit, then tell me and sleep | VoidRoids | the same |

Deviation from how VoidRoids ran: the cell 3 copies have `sleep` switched on. With sleep off Carto sends the agent on after every turn that ends in plain text, so a session never comes to rest and cannot be timed.

Checks are shell lines (a hidden test, `cargo test`, a count of tests, a regex over what reached the person by `chat`). In cell 3a every fact has two checks: `told-` (it reached the person by `chat`) and `knew-` (it is in the chat or in the model's plain text).

## Results

Figures are the median of three runs with the range in brackets, full first, then index.

| | full | index |
|---|---|---|
| **All 21 sessions per mode** | | |
| sessions with every check passed | 19 | 19 |
| requests | 370 | 305 |
| prompt tokens the server evaluated (not cached) | 1.21 M | 0.69 M |
| seconds | 4,209 | 2,837 |
| tool errors / tool calls | 4 / 460 | 5 / 399 |
| **Cell 1 `calc`** | | |
| checks passed | 3/3 | 3/3 |
| requests | 14 [11–21] | 16 [8–22] |
| seconds | 37 [31–55] | 62 [14–179] |
| context starts | 3.8% full | 4.0% full |
| **Cell 2 `l30`** | | |
| checks passed | 3/3 | 1/3 (see "Answers that never reached the person") |
| change and recall checks | 3/3 | 3/3 |
| requests | 33 [26–38] | 28 [24–34] |
| seconds | 296 [277–597] | 367 [186–421] |
| recall after the forced collapse: requests, seconds | 2 [2–4], 10 | 3 [2–4], 13 |
| collapses | 4 [3–4] | 2 [1–3] |
| later contexts start | 9.4% [7.5–10.4] | 6.1% [4.7–7.8] |
| Atlas in the head at the end, tokens | 4,674 [3,606–5,806] | 1,868 [378–3,913] |
| **Cell 3a `vr-q1`…`vr-q4`** | | |
| checks passed (12 sessions per mode) | 11/12 | 12/12 |
| `knew-` checks | all | all |
| context starts | 29.2% full | 13.8% full |
| prompt tokens evaluated per session (medians of the four) | 35,000–37,000 | 16,000–25,000 |
| requests `q1` (body of one node) | 2 [2–3] | 3 [3–4] |
| requests `q2` (body of one node; figures can be recomputed) | 2 [2–4] | 6 [6–11] |
| requests `q3` (body of one node and the code) | 6 [4–7] | 8 [7–11] |
| requests `q4` (control, code only) | 5 [4–5] | 4 [4–5] |
| seconds `q1` / `q2` / `q3` / `q4` | 40 / 35 / 43 / 34 | 31 / 65 / 44 / 23 |
| **Cell 3b `vr-go`** | | |
| checks passed | 2/3 | 3/3 |
| seconds from the start to the commit of the task | 220, 525, 226 | 214, 278, 201 |
| seconds until the session rested | 900 [446–900], two at the limit | 289 [259–365] |
| requests | 67 [46–68] | 32 [28–41] |
| collapses | 2 [1–3] | 1 [1–1] |
| contexts start | 27–29% full | 13–14% full |
| fill at the first collapse | 59%, 76%, 60% | 45%, 67%, 38% |
| prompt tokens evaluated | 176,000 [112,000–191,000] | 68,000 [60,000–93,000] |

The whole table, with every metric, comes from `node .scratch/carto/drive.mjs bench-report` (scratch; not in the repository).

## What the transcripts show

**The knowledge was the same.** Every fact asked for was known in all 42 sessions, and every build task was built right and committed. No check failed because the model did not know something or built something wrong.

**Answers that never reached the person.** Every failed recall or orient check is one failure, and it is not about the Atlas: the model writes the right answer as plain text in an assistant message that also carries a tool call (`sleep`, or a `ledger` update), never calls `chat`, and then believes it has answered ("delivered both answers to momo"). The reminder that the person cannot see plain text fires only when a turn ends with text and no tool call. It happened in 4 of the 54 person messages of the counted runs (full 1 of 27, index 3 of 27, in three sessions) and once more in a full-mode trial. One against three in 27 does not separate the modes. This was the most frequent failure of the whole benchmark.

**Going on unasked (`vr-go`, full 2 and 3).** The task itself took about the same time in both modes. The 900 seconds of two full-mode runs are something else: after the commit and the report both collapsed, and the new context went on to the next item of the roadmap in its Atlas (a telemetry audit; a second notice feature) until the limit, although the message said "tell me and sleep" and one of them had written in its own next step that the person had asked it to sleep. The failed checks of full 3 are that unasked work caught half-done; its commit of the task was right (checked: at that commit the 16 tests of `app::toggles` pass). All three index runs and full 1 slept. Two of three against none of three is a small count. A plausible cause, not proven: the full head holds the whole roadmap, the index only its titles.

**Less room in full mode.** A full-mode context on the VoidRoids Brain starts 27–29% full. One run reached 76% before it had run its tests, collapsed there, and needed one more context for the task (525 seconds to the commit against 201–278).

**The index's cost.** When the answer was in a node's body, the index run read the node first (`read A…`: one or two calls in `vr-q1` and `vr-q2`). In `vr-q2` it then recomputed the figures from the code as well: 6 requests and 65 seconds against 2 and 35. In `vr-q3` it did not read the node at all and took the figures from the code, which was right, because they are there.

**The index's risk, watched for.** In a trial before the counted runs, an index-mode `vr-go` session archived a node it had not read, saying its lessons lived in two other nodes it had not read either. In the three counted runs this did not happen: no Atlas node was archived unread, one run read a node before deciding, one kept a node through its collapse with `keep`.

**The "you sent this again" belief.** In earlier headless sessions Qwen three times came to believe the person had sent the same message several times. The runner counted such thoughts in every session: none in 42.

## Limits

- Three runs per task and mode, one model at one quantisation, sampled. Only large differences show; the request counts of two runs of the same task in the same mode differ by a factor of two or more (`calc` in index mode: 8 to 22).
- The longest session is 15 minutes and four collapses. VoidRoids ran five days and 811 collapses. What the index does to an Atlas over that time (nodes rewritten or archived without being read, first lines that say nothing about the node) is not measured here.
- The recall checks are regexes over free text.
- Cell 3 ran with `sleep` on, which VoidRoids did not.
- The `l30` recall checks pass in nearly every run in either mode, because the model can always read the code again; the signal there is in requests, collapses and fill.

## Recommendation

Make `"index"` the default and keep `"full"` as the setting to go back to. With a small Atlas the two modes behave alike; with a large one the index gives the same answers and the same builds for about half the evaluated tokens and with more room in every context. What stays unproven is long use, and that can only be seen by running a long project with it.

Independent of the mode, two things the runs showed are worth a harness change: an answer written as plain text beside a tool call is lost to the person, and a context rebuilt after "done, sleeping" may start the next item unasked.
