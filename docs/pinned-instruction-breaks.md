# A message sent as a rule is pinned as it is written — ways it could break (unfixed list)

Feature branch: `feature/pinned-instruction` (2026-12-18). Why: in the VoidRoids run (Qwen4 35B, 5 days) the person gave the same standing instruction three to five times ("no headless", "one instance", "the Brain is too full"). Each time the agent later archived the Chat record that held it, and the instruction left the head. It held only after the person found the record and pinned it by hand (`feature/chat-person-pin`).

What is true now (SPEC §3.2):
- `/rule <message>` in the workspace's input and in headless sends `<message>` as the person's message, and its Chat record is written with `pinned: "user"` in the same Brain write (`submitInput(session, text, whenBusy, { rule: true })`, `src/runtime/live-session.ts`). The record's text has no command word.
- The person reads `sent as a rule: C<n> is pinned — the agent cannot archive or delete it` (`ruleSentLine`). `/rule` alone sends nothing and prints its usage (`ruleMessageOf` returns the empty string).
- Nothing else is new. The head does not show the pin (owner principle, `chat-person-pin-breaks.md`); the state the message arrives with lists `P C<n> · placed by <person> · you cannot archive or delete it`; `mark` and `collapse`'s `archive` refuse the record; the person unpins with `p`.
- Both `/help` lists name `/rule`.

What each test catches (`test/02-r4-config.test.mjs`):
- "/rule sends the message as a Chat record the person pinned; a bare /rule sends nothing; a plain line is not pinned": `/rule` sent as an ordinary message (the agent archives it later and the person repeats it); the command word kept in the rule's text or shown to the agent; a bare `/rule` reaching the agent as a message or starting a run; a plain line pinned too; the person not told the handle; the agent's state not listing the pin.
- "a rule holds against the agent's mark and is still pinned Chat after a collapse": the pin placed in a second write or not at all, so the agent's `mark` is accepted; a collapse dropping the pin or the record.

Checked with Qwen4 35B (headless, one session on a small git project, 2026-12-18): `/rule Every git commit message in this project must end with the tag [momo-ok].`, then two tasks. Five collapses. Both commits carried the tag; the agent archived four of its own Chat records and never named `C1`; `C1` was still pinned live Chat at the end. See item 1 for what this does not show.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the reporter's estimates.

| # | Way it could break | Likelihood |
|---|---|---|
| 1 | The Qwen check cannot tell what kept the rule: Qwen also copied it into a Ledger `instruction` record of its own, which was alive at both commits. Whether a pinned Chat record alone is read as standing many collapses later is not measured | medium |
| 2 | Nothing says "standing rule" to the agent. It sees an ordinary `[person]` Chat record in the head and one `pins:` line saying it cannot archive it. A small model may read an old pinned message as a finished request | medium |
| 3 | A rule always starts a run, like any message. Sent first in a fresh project, Qwen explored the project, wrote an Atlas node and replied (about ten requests). There is no way to add a rule without the agent acting on it | medium (cost only) |
| 4 | Rules only add up: the agent cannot archive them, so many rules, or a long one, fill the head until the person unpins. The head-limit refusal names them as fixed, but nothing warns the person at send time | low–medium |
| 5 | The workspace path (`/rule` in the input → `submitMessage` → `runSubmission(…, rule)` in `src/ui/app.ts`, and the status line) has no test; only the shared `ruleMessageOf`, `ruleSentLine` and `submitInput` are exercised, through headless | low–medium |
| 6 | `/rule` cannot be combined with `/use <skill>`, and in the workspace a skill armed for the next message stays armed after a `/rule` (the rule is sent without it) | low |
| 7 | A rule sent in the workspace while a collapse is in progress waits and is then submitted with its pin; that ordering is not tested | low |
| 8 | `ruleSentLine` finds the record by its text. A message with no text to record (blank after trimming, or one that reads as a state block) has no Chat record, and the line then says "its Chat record is pinned" though nothing is | low |
| 9 | A line that begins with `/rule` followed by a space is always a rule: a person who wants to send the literal text `/rule …` to the agent cannot | low |
| 10 | In headless a rule is always a follow-up (it waits for the running step to end); in the workspace it follows the send mode. A rule sent with "now" interrupts the run like any message | low (by design) |
| 11 | Seen once in the Qwen check, not caused by this change and not traced: after its first `chat` reply Qwen called `chat` again, answering its own message as if the person had written it ("That summary matches what I see here…") | low |
