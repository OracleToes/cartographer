# A rest is refused once when the person's message got only plain text — ways it could break (unfixed list)

Feature branch: `feature/rest-unsent-answer` (2026-12-19). Why: in the Atlas index benchmark (docs/atlas-index-benchmark.md; Qwen4 35B, headless) the most frequent failure was an answer the person never saw. The agent wrote the right answer as plain text in a message that also carried a tool call (`sleep({})`, or a ledger update followed by a `sleep`), never called `chat`, and then believed it had answered. That was 4 of the 54 person messages of the counted runs, in both Atlas modes, and once more in a trial. The turn-end nudge (SPEC §5.7) fires only for text with no tool call beside it, and must stay so (docs/nudge-final-only-breaks.md). Momo asked for this fix after the benchmark report.

What is true now (SPEC §10 "A rest that would leave an answer unseen", §5.7, the §7 `sleep` row):
- `sleep` with no argument (the rest until the person writes) is refused when both hold: the newest Chat record written by the person or the agent is the person's, and since that message the agent wrote a plain-text part of 50 characters or more.
- The length is that of the longest single plain-text part since the person's message, trimmed, over every run since then: a timed rest and its wake do not clear it. Parts are not added up. The text of the message that carries the `sleep` counts, because the hook that counts runs before the round's tools.
- The result is `Not resting: <person>'s last message has no reply in chat, and <person> cannot see the plain text you wrote. Send what is for them with `chat`, then sleep. If none of it is for them, call sleep again.` It is a plain result, not an error. No rest is stored and the turn goes on.
- Once per message of the person: the next `sleep` rests. Only a message from the person sets the count to zero and gives the one refusal back; the end of a run does not.
- A system notice in Chat is neither a message nor a reply. An empty Chat is not a message waiting.
- A `chat` call does not clear the count. One that worked is a reply in Chat, which ends the first condition; one that failed sent nothing.
- `sleep` with `seconds`, with or without a job, is untouched. A generation without `sleep` has only the turn-end nudge.
- The turn-end nudge and the refusal are independent. An answer written as bare text gets the nudge; a bare `sleep` after it is still refused once.
- No tool description changed. The words exist only in the result, when it happens.

Where the code is:
- `src/runtime/tools.ts`: `ToolSession.unsentText`, `ToolSession.restRefused`; `REST_UNSENT_TEXT_MIN` (50); `restUnsentRefusal(them)` (the words); `personAwaitsReply(chat)`; the check in the `sleep` tool's branch for no `seconds`.
- `src/runtime/carto-extension.ts`: `afterResponse` raises `unsentText` to the longest text part of each assistant message. `afterRun` does not reset the two fields (it did in the first build; see "The hole the benchmark found").
- `src/runtime/live-session.ts`: both fields in the session state, and reset where a person's message is submitted.

Why the rule is "no chat reply", not a length (the first design was "200 characters of plain text since the last chat"). The rule was replayed over every session the benchmark kept, 49 sessions with 62 rests until the person writes (the request bodies as sent, the live generation, and the collapse log for the last message of a swept generation):
- 5 rests had no agent chat since the person's message. Their unsent texts were 2018, 1461, 1243, 1509 and about 1233 characters. They are exactly the 5 lost answers.
- 57 rests came after a chat answer. 30 had no plain text. 20 had a closing remark beside the `sleep` ("Task complete, both functions added, tests pass, momo informed. I'll rest until momo messages") of 35 to 596 characters; 7 more, read from the collapse log, are the same kind and reach about 700.
- Length alone, at 200 characters, refuses 13 rests: 4 lost answers and 9 closing remarks. At 400 it still refuses 2 closing remarks, and a real answer can be one sentence. Plain text beside tool calls is not short either (199 parts: median 116, 90th percentile 379, longest 2055).
- With "the person's last message has no chat reply" the rule refuses 5 of 5 and no other rest, at every least length from 50 to 800. So the least length is 50: it only skips a bare "Done.", so that the words "the plain text you wrote" are true.
A needless refusal is not free: the agent would likely tell the person "done" a second time, and Chat stays in the head.

What each test catches (`test/rest-unsent-answer.test.mjs`; whole sessions with a faux model, and the real `sleep` tool):
- "an answer written beside `sleep` is not lost: the rest is refused, the run goes on, and the chat that follows reaches the person": the lost answer itself; the count made after the tools ran, so the `sleep` of the same message sees nothing; a refusal that is an error; the answer in Chat twice.
- "an answer written beside a ledger call, with the bare `sleep` one message later, is refused all the same": a count that only looks at the message with the `sleep`.
- "it cannot loop: after one refusal, more plain text beside a second `sleep` rests": a second refusal in one run.
- "a `chat` call that failed is not a reply: the text beside it still stops the rest": a `chat` call clearing the count whether or not it sent anything. The first build did this.
- "an answer written beside a timed `sleep` is still unsent in the run the wake starts: the rest until the person writes is refused there": the count cleared when a run ends, which is the hole below. Its waits fail after 3 s, so a break fails the test and does not hang the suite.
- "an answer the turn-end reminder was given for and that still was not sent stops the rest too": the nudge's continuation taken for a new run, or the nudge spending the refusal.
- "the refusal is a stored tool result: every later request extends the one before, and no message is added for it": words added to one request and dropped from the next, which makes the server read the context again.
- "a closing word shorter than the least length beside `sleep` rests, and the least length itself does not": the least length off by one; the spaces around a text counted.
- "lines of narration before tool calls do not add up to an answer": parts added up.
- "the person has their chat reply: a long closing remark beside `sleep` is not taken for an answer": the reply condition dropped, which is the length-alone rule.
- (Removed on 2026-12-22: "text beside the `chat` call that answers, then `sleep`, rests"; the test that the person has their chat reply catches the same break.)
- "a timed rest is not the rest until the person writes: text beside `sleep` with seconds rests": a timed rest refused.
- "after the agent's own collapse its message is the newest in Chat: a closing remark beside `sleep` in the new context rests": a refusal in the context after a collapse, where "no chat in this run" is always true.
- "a new message starts clean: text of the run before is not an answer to it, and the one refusal is there again": a count or a spent refusal carried into the next message's run.
- "whose turn it is in Chat: the newest record of the person or the agent decides, and a system notice is neither": a system notice taken for a reply or for a message; an empty Chat taken for a message waiting.

Fifteen mutations of the built code (`.scratch/carto/mutate-rest.sh`, not in the repository): 14 are each caught, among them each of the two resets at the person's submit removed, and the count cleared again in `afterRun`. One is not: the refusal given back in `afterRun`. See item 4.

Also on this branch: `test/jobs.test.mjs` "bash: `until` on a job waits past quiet output…" gave a shell 0.05 s to print its first line and failed twice when the whole suite ran with one more test file. It now gives 0.2 s. The suite is 648 tests in about 15 s; the guard stops it at 20 s.

Checked with Qwen4 35B (Qwen4-35B-A3B-GSQ-IQ3_S, headless, 2026-12-19). The benchmark is the one of `docs/atlas-index-benchmark.md`; the tasks used are the four VoidRoids recall questions in both Atlas modes and the last30days task in index mode, 33 person messages per run of three rounds. The VoidRoids task `vr-go` was not used. The VoidRoids copies carry that Brain's pinned rule "no sleeping" and each question ends with "then sleep", so those sessions hold two instructions that differ.
- Before (main da29a15): 4 answers lost of 54 person messages over all tasks, 5 of 62 rests with the trials. On the 33 messages of the tasks used here: 4 lost (VoidRoids questions 1 of 24, last30days index 3 of 9).
- What Qwen does with the refusal, replayed: the two kept requests of lost answers were sent again with the refusal as the result of their `sleep`, four samples each. 8 of 8 call `chat` with the whole answer next. None sleeps again and none sends only "done". In 3 of 8 the thought first says "I already sent the chat message" and then corrects itself.
- After, first run (the first build, 1ebbea8), 33 messages: the refusal fired twice, and both times the next call was `chat` with the whole answer, then `sleep`. In one of the two Qwen had first written the answer as bare text, got the turn-end nudge, answered "I don't have a `chat` tool available in this session" and wrote plain text again; the refused `sleep` is what got the answer sent. 1 answer was lost: the hole below.
- After, second run (this build, c1db29b), 33 messages: 0 lost, every check of all 27 sessions passed. The refusal did not fire: Qwen answered by `chat` each time. So this run shows no harm and no loss; it does not show the fix at work. The proof of the refusal is the two natural cases and the 8 replays; the proof of the hole's fix is its test.
- By hand, one long question on a small project: answered by `chat`, no refusal needed.
Three rounds show large differences only. 4 of 33 against 1 and 0 of 33 is the direction, not a rate.

## The hole the benchmark found

In the first after-run one session (`vr-q2`, full mode, round 12) wrote its answer, 1,179 characters, as plain text beside `sleep({seconds: 1})`. A timed rest is not refused, and it ends the run. The first build cleared the count in `afterRun`, so the run the wake started began at zero, and its bare `sleep` rested. The answer was lost with no refusal.

The fix: `afterRun` no longer touches `unsentText` or `restRefused`. Only a message from the person sets the count to zero and gives the refusal back, and a refusal sets the count to zero. "Once per run" became "once per message of the person". That is also the truer rule: the question is whether the person's message got a reply, and a run is Carto's unit, not the person's.

The test is "an answer written beside a timed `sleep` is still unsent in the run the wake starts…". The case did not come up again in the second after-run, so the test is the only proof.

A fault of the benchmark runner showed in the same run, not of Carto: it took the result of a refused `sleep` for the end of the session and wrote an empty answer file, so one session's checks failed although its answer is in Chat. The runner now waits for a result that says the rest began.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the reporter's estimates.

| # | Way it could break | Likelihood |
|---|---|---|
| 1 | An interim chat ("looking into it"), then the real answer as plain text and a `sleep`. The person's message has a chat reply, so the rest is not refused and the answer is lost. Carto cannot know the answer was not in the chat. The same holds for a short `chat` ("done") after a long text. Not seen in the benchmark | medium |
| 2 | The agent collapses between the person's question and its answer, then answers as plain text beside a `sleep` in the new context. The collapse's message is an agent Chat record, so the question counts as answered. Not seen in the benchmark | low |
| 3 | A message that needs no reply ("thanks"), and the agent writes a closing remark of 50 characters or more beside its `sleep`. One needless refusal and one more request; the second `sleep` rests. The agent may also chat a reply nobody needed, and Chat stays in the head | medium |
| 4 | "Once per message" has no test across runs. A refusal, then a timed rest, then more plain text and a bare `sleep` must rest. A mutation that gives the refusal back in `afterRun` passes the suite; the cost would be a second refusal | low |
| 5 | A message sent while the agent works clears the count. An answer to the earlier message, written as plain text before the new one arrived, is not caught | low |
| 6 | The two fields live in the memory of the Carto process. A restart in the middle of a run forgets the text written before it and gives the one refusal back (as the nudge's flags, nudge-final-only #1) | low |
| 7 | A generation without `sleep` has no rest to refuse. There an answer written beside a tool call is still lost, and the agent works on. VoidRoids runs with sleep off | medium (by design) |
| 8 | Text beside a `sleep` with `seconds`, or a rest on a job, is not checked at that call. An agent that answers in plain text and then sleeps 600 seconds leaves the person without the answer for that time, and again after each wake that ends in another timed rest. It is caught only at the rest until the person writes | low |
| 9 | The check reads Chat as it is. When the person's last message was archived or deleted, the newest record left may be the agent's and nothing is refused. When the agent's reply was archived or deleted, the person's message is the newest again and a closing remark is refused once | low |
| 10 | An answer shorter than 50 characters ("Yes: 12 items.") written as plain text is not caught | low |
| 11 | The refusal says "If none of it is for them, call sleep again". A small model with a real answer may take that way out, or chat "done" without the answer. Qwen4 35B did neither in 8 replays and 2 natural refusals (the paragraph "Checked with Qwen4 35B"); ten cases, one model | medium |
| 12 | A model that has no reasoning channel and thinks in plain text has long text parts in every run. The reply condition still holds, so the cost is one refusal when the person's message has no chat reply, which is mostly right | low |
| 13 | The person sees nothing of a refusal. It is a tool result in the transcript; headless prints only `chat` | low |
| 14 | The rule was chosen on 62 rests of one model in one benchmark, and tested against the same rests. A different model or a long project run may show closing habits these sessions do not have | medium |
| 15 | The suite takes about 15 s of the guard's 20 s. A new test file adds a worker; tests with waits of 0.05 s can fail under that load without a fault, as the `until` test did | medium |
