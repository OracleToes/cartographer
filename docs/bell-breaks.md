# The terminal bell: ways it could break (unfixed list)

Feature branch: `feature/bell` (2026-12-24). What it does is in SPEC §8, and how in ADR 0010 §18.

Items are listed for the breaking phase, which runs only when Momo asks. None of it is fixed. Likelihoods are the
builder's estimates.

| # | Way it could break | Likelihood | Why |
|---|---|---|---|
| 1 | tmux does not mark the window: `monitor-bell` is off, or the window is the one in use, or `bell-action` is `none` | certain with those settings | Carto only writes BEL; what is done with it is tmux's and the terminal's |
| 2 | The bell rings although the person sits at Carto and reads the answer: every answer to a message that ends in a rest rings | certain; it is the rule | Carto does not know whether the person looks at the window. The focus report (SPEC §8) could tell, and is not used |
| 3 | A small model that answers in plain text and never calls `sleep` is continued (§5.7): no bell until it stops | medium with small models | The run has not ended |
| 4 | The agent rests with seconds again and again and never for good: the window is never marked, though the agent may have nothing left to do | medium | A rest with a time ends by itself, so it rings nothing |
| 5 | The agent rests on a job with a long `seconds`, and the job hangs: no bell until the seconds have passed and the agent rests for good | medium | Same rule |
| 6 | The agent writes to the person in Chat and goes on working: no bell | certain; not asked for | Carto is not waiting |
| 7 | A pause that holds a reply, never let go: no bell, and the window looks busy for ever | low | The person's own act |
| 8 | The person pauses while the agent rests with seconds; the rest ends and nothing starts: no bell | low | Not tried: what a wake does during a pause was not looked at |
| 9 | The person presses pause at the moment a run ends by itself: the bell rings at once, under their hands | low | The pause cut nothing, so the run counts as ended by itself |
| 10 | A pause rings, because Carto asked whether it waits before the pause had recorded that it cut the run (`cutByPause`) | very low | Carto asks after three reads of the store, and the record follows the end of the run at once; nothing enforces that order |
| 11 | A stop or a collapse by hand, pressed when nothing runs while the agent rests with seconds, disarms the bell. A session that fails later in that rest rings nothing | very low | The bell is armed again only when work begins |
| 12 | A run that begins and ends while the watch is busy with an earlier change is never seen. When no message of the person started it, its end rings nothing | very low | pi folds the changes that come while the watch's listener runs. A run that a wake starts was seen in the probe, and a failing request is tried again for seconds |
| 13 | A message that was queued in an earlier Carto, behind a run that fails after the restart: one bell for the failed run and one for the answer | very low | The queue in the store is not looked at; only the messages sent in this Carto count as queued |
| 14 | An automatic collapse that stops after a lean rebuild was judged, or a collapse that fails and is recovered: the bell rests on a check that no test reaches | low | Read in the code only. The test reaches a collapse that is stopped at once |
| 15 | A session that fails while the agent rests with seconds rings; one that fails while Carto already waits rings nothing more. Neither is tested | low | Read in the code only |
| 16 | An older session with a rest that no `RestDoc` names (made before that document): the bell rings although that rest will still wake the agent | very low | Only the tracked rest is read |
| 17 | The bell rings while an external editor (`ctrl+g`, `e`) has the terminal. If the editor is in the middle of writing a title or a link, the BEL ends that sequence early and its rest shows as text | very low | Another program writes to the same terminal then; a write of one byte lands between its writes, and an editor writes a sequence whole |
| 18 | A terminal answers a bell with something that disturbs: a flash of the whole screen, a sound on a phone at night | certain where it is set so | There is no setting in Carto, on purpose |
| 19 | Over a slow SSH line the bell arrives before the frame that says `○ idle` | low | The bell is written when the state is known; the frame follows at the next draw |
| 20 | Two Cartos in two panes of one window ring one mark: tmux does not say which pane | certain | tmux marks windows |
| 21 | The test runs the real program in three terminals at once and needs about 5 seconds of the suite's 25, on a machine under load more | medium | A PTY is the only place where the byte can be seen outside every sequence. They wait for text on the screen, not for a time, except three short waits in which no bell may come |
| 22 | The tests count a bell by the number of requests the model had received. A bell that comes late, after the next request, is counted wrong and the test fails without a fault | low | The reader takes the byte within milliseconds; a request follows a key that is pressed only after the reader has waited |
| 23 | `python3` is missing: the terminal test is skipped, and only the headless test runs | certain there | As in the failed-session test |
