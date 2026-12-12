# Chat kept in the archive — ways it could break (unfixed list)

Feature branch: `feature/person-words-kept` (started 2026-12-12). Why: in tally run 8 the agent archived the person's first message, and with long sessions the agent should be able to clean up Chat without the person losing it. Owner decision: archived Chat records, the person's and the agent's, stay in the archive until the person deletes or restores them; every other archived item keeps one collapse of grace. A Ledger "instruction" record written when the person's message is archived was built, then dropped by the owner and reverted.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the reporter's estimates.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | Archived Chat piles up without limit over a long session; nothing prunes it but the person, and each archive read loads every row | medium | builder, verifier |
| 2 | A person's message swept as a live item (`personMessage`), not archived as a Chat record, still expires after one collapse; the person may expect it to stay | medium | builder, verifier |
| 3 | When the agent archives the person's message, their words leave its context entirely; nothing in the context keeps what they asked for | medium | orchestrator |
| 4 | An image-only message from the person never becomes a Chat record (`live-session.ts:428`), so the image is kept nowhere once it leaves the context (older than this change) | medium | builder (reverted change) |
| 5 | System Chat records (forced-collapse notices) never expire either | low | builder |
| 6 | The agent's archive-mark path could place a `delete` on an archived Chat record; the agent cannot see the archive, so this is unlikely | low | builder |
| 7 | Chat records that expired under the old rule are gone; legacy rows still in the archive now stay forever | low | builder, verifier |
| 8 | The archive view's per-row display does not show that a Chat row is exempt; "expires next collapse" in the header sits above Chat rows | low | builder, verifier |
| 9 | `archive-view.ts:43` says "A pin suspends grace"; a pin on a Chat record does nothing | low (comment) | verifier |
| 10 | No test covers restore or pin of an archived Chat record, or `dropExpired` directly | low | verifier |
| 11 | The exemption keys on `layer === "record"` and kind `"chat"`; a Chat record archived another way would not be exempt | low | builder |
