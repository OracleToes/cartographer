# Reload only on change: ways it could break

What the builder expects could go wrong with the shared session read
(`src/runtime/session-view.ts`) and the quiet timer (`src/ui/app.ts`), branch
`feature/reload-only-on-change`. Nothing here is fixed; each line says how likely it is.

| # | What could break | How likely | Why |
| --- | --- | --- | --- |
| 1 | A view starts to draw from something the timer's list does not name, so a change to it shows only at the next event | Medium, when someone adds a source to a view | The list in `app.ts` is written by hand, and no test guards it |
| 2 | Someone puts the unconditional rebuild back on the timer, and an idle Carto loads the session every 1.5 s again | Low | The tests guard the comparison and the shared read, not the timer's wiring |
| 3 | Code that changes an entry it got from `sessionTranscript` throws, because the shared view is frozen | Low; loud when it happens | Copy the entry before changing it |
| 4 | Carto holds the parsed session in memory for as long as the session is open (about 11 MB with five screenshots) | Certain | The view is kept; before, each load was dropped after use |
| 5 | Each new entry still loads the whole session once, so a session with many screenshots reads much during a run | Certain; about 22 ms and 11 MB per entry on the measured session | pi-durable does not export its incremental read |
| 6 | pi-durable starts to change a committed entry in place, and the kept view goes stale | Low, at a pi-durable update | The newest entry's id is the whole check |
