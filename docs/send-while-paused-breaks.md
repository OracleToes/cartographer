# A message sent during a pause: how it could still break

What the builder and the verifier expect to break when a message ends a pause (ADR 0006 §5, ADR 0008 §9). None of it is fixed.

| # | What could break | How likely | Who |
| --- | --- | --- | --- |
| 1 | A message waits, a pause stops a tool call, and then a skill's message is sent. Its page starts the run for the waiting message, so that one gets its own reply first, although the status line says "the agent reads your line now" | low | verifier |
| 2 | A message whose run failed is carried over an automatic collapse without the page of its skill, because that page was placed already and is archived | low | builder |
| 3 | A held reply that is let go of without a stop of its run stays open for up to 2 s (`ABORT_WAIT_MS`), and then counts as a failure of the server | very low | builder |
| 4 | Not tried: a line during an automatic collapse or a timed rest, `now` during a half-written `chat` call, and a pause so long that the server closes the connection | unknown | verifier |
| 5 | A request fails with a context overflow while a skill's message is queued behind it. After the automatic collapse the agent reads the page, the failed message, and only after a whole reply the skill's message. The page says it is "for the message that follows", so the agent can use it for the wrong one | low | verifier |
| 6 | Two skill messages in a row, in `steer` or `after run`: the agent reads both pages and then both messages. Before 2026-12-24 the second page stood before the first message too | low | verifier |
