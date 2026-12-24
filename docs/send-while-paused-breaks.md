# A message sent during a pause: how it could still break

What the builder and the verifier expect to break when a message ends a pause (ADR 0006 §5, ADR 0008 §9). None of it is fixed.

| # | What could break | How likely | Who |
| --- | --- | --- | --- |
| 1 | `^x` during a held reply does nothing while the message of a skill waits for its page | low | verifier |
| 2 | A break in the order for a skill's page shows as a test that hangs until the time limit, not as a failed assertion | low | verifier |
| 3 | A held reply that is let go of without a stop of its run stays open for up to 2 s (`ABORT_WAIT_MS`), and then counts as a failure of the server | very low | builder |
| 4 | Not tried: a line during an automatic collapse or a timed rest, `now` during a half-written `chat` call, and a pause so long that the server closes the connection | unknown | verifier |
