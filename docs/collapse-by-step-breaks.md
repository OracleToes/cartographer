# Collapse by step — ways it could break (unfixed list)

Feature branch: `feature/collapse-by-step` (started 2026-12-12). Why: in a dice-roller run under the lean prompt the model never collapsed and reasoned "the context is small". Owner decisions: no size cap on `create` or `edit`; the prompt's steps 2, 3 and 6 ask for a plan with several steps and say "Then call `collapse`"; below the collapse warning percent the model sees no `context:`, `context fill:` or `after collapse:` line in the block or the footer, and at the warning they return with `[COLLAPSE NEEDED]`; the `space:` line stays.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the reporter's estimates.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | The `space:` line still shows token counts by area in every full block, which can feed the same "the context is small" reasoning | medium | verifier |
| 2 | The model gets no fill signal until the warning (75%), so one oversized step goes from nothing straight to `[COLLAPSE NEEDED]`, or past the window before the next footer | medium | builder |
| 3 | With an unknown window the model never sees a size or a warning; overflow and `length` stops are the only trigger | medium | builder |
| 4 | A quiet round, a sleep wake or a person turn with nothing new sends only an empty `<carto-state-delta>` pair; a small model may treat the bare tags as noise, copy them or ask about them | low–medium | builder, verifier |
| 5 | SPEC.md ~380 and ~394-395 say the fill line stays "from then on" / "until the context is rebuilt"; in the code it disappears when fill drops below the warning without a collapse | low (wording) | verifier |
| 6 | When the warning disappears because fill dropped (the person's omit), nothing tells the model it cleared | low | verifier |
| 7 | `person.test.mjs` only counts "Then call `collapse`" three times; the exact text of steps 2, 3 and 6 is not pinned, so wording drift passes | low | verifier |
| 8 | The empty footer is tested only through `splitFooter` and `stripFooter`; `stripFooterParts`, `footerOfParts`, the dump and a live round are read as correct but untested, and reader fixtures still use a footer with `context fill: ~10%` | low | verifier |
| 9 | The unknown-window `context:` text and "no provider count yet" can no longer reach the model below the warning; the first is dead code in practice, and `04-auto-collapse.test.mjs:142` now asserts only an absence | low | verifier |
| 10 | Debug dumps of `lastStateBlock` (`app.ts:2156`, `collapse-log.ts:158`) no longer show fill below the warning; the log's `fillPercent` field still records it | low | verifier |
| 11 | `collapseWarningPercent: 100` means the lines show only at 100%, so in practice never | low | builder |
| 12 | The after-collapse estimate includes the block's own size, which is now a few tokens smaller below the warning | low | builder |
| 13 | `npm run lint:comments` (not part of `npm test`) already flagged `state-block.ts` over its comment baseline; this change adds ten more lines. Settled on 2026-12-24: the comments of `src/` are sorted, and there is no baseline any more | low | builder |
