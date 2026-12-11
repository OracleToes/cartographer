# Plan: transcript turn cards (final design — scratch, read-only session)

## Goal
The transcript folds each completed model round into a compact card, giving a
small hierarchy: person lines and agent Chat stay at full weight, completed
rounds of work fold, the round in flight renders as today.

## Definitions
- **Turn / round card**: one model round — the generation's tool calls plus the
  results that come back, plus the round's reasoning/plain text. Bounded by the
  assistant message boundary in the transcript data (no heuristics).
- **Bun and burger**: the turn card is the container (bun); agent Chat inside
  the round is the burger — always visible at full weight, exempt from auto-fold.

## Rendering
- **Active round**: exactly today's behavior — streaming tail window, live cards
  open.
- **Completed round without chat**: folds to a **3-row card** (momo's layout):
  1. row 1 — the tool calls: `▸ turn · bash, read, atlas` (+ count, handles, marks)
  2. row 2 — **spacer** (momo: "the middle row can just be a spacer")
  3. row 3 — the responses: `n results · n lines`, no preview (momo's call)
  The spacer keeps the rhythm: the responses row always lands on row 3, and a
  round with chat simply fills the burger slot.
- **Completed round with chat**: the chat block is the burger in the middle —
  row 1 tool calls, then the chat content, then the responses row. The chat
  block is **foldable by clicking its header exactly like a card today, but
  expanded by default** (cards land folded; chat lands open). The card's height
  follows the chat — that is the exception to 3 rows.
- **Person lines**: never folded, unchanged.
- **Frozen head chat**: renders first as today, above the turn structure.

## Interaction (align transcript with the rest of the app)
- `j`/`k`/arrows walk top-level rows: folded turn headers, visible chat blocks,
  active-round cards. Opening a turn makes its children walkable.
- `enter`/`space`: open/fold the selected turn card (or fold an open card) —
  matching Tree, Context, Atlas, Ledger, Archive, Skills. **Today enter ==
  escape in transcript selection; that is the flagged smell.**
- `escape`: leave selection (unchanged). Add `ctrl+c` as an alias, like other views.
- `y`: copies the selected block in full, folded turn included.
- `ctrl+e`: unfolds turns and cards together; again folds all.
- Manual opens persist across drains (the `views` map already works this way);
  auto-fold applies only to rounds the person has not touched.
- Mouse: click on a turn header folds/opens, same as cards today.

## Files touched (estimate)
- `src/ui/transcript.ts` — turn grouping in the entry list, turn card render,
  selection walk, enter/space handling.
- `src/ui/app.ts` — selection-mode key routing if enter is currently swallowed
  by the host (`enterBlockSelection` / `leaveBlockSelection` around line 1015).
- `SPEC.md` §8 — the sentence "`escape` or `enter` returns to the prompt" must
  change to "escape returns to the prompt; enter opens or folds the selection",
  or the code will keep matching a spec that encodes the smell.
- `docs/` — move `.scratch/carto/ui-consistency-audit.md` in and resolve its
  other findings (archive `q`/`ctrl+t`/missing ctrl+c, context `/` filter vs
  spec, jobs `d` collision, skills missing `G`).

## Scope decision (momo)
Only the enter key changes in this work. The consistency audit's other findings
(archive `q`/`ctrl+t`/missing ctrl+c, context `/` filter vs spec, jobs `d`
collision, skills missing `G`) are recorded in the audit doc for later, not
fixed here. Note: the audit's `ctrl+c` alias for transcript selection and the
SPEC.md §8 sentence about enter are part of the enter change itself, since
they are the same smell; everything else in the audit is deferred.

## Out of scope
- Changing what Chat is or how it is recorded (spec §2.3 untouched).
- Collapsing person lines or frozen-head chat.