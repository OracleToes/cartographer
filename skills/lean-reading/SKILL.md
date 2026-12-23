---
name: lean-reading
description: Use before you read or keep a large file (more than ~300 lines), and when the state says [COLLAPSE WOULD NOT HELP] or `collapse` refuses. Teaches how to find and read only the lines you need, so the context stays small.
---

# lean-reading

A whole large file costs many tokens. A pinned file is read again at every
collapse, whole. So is a pinned read result (R). If you keep large files, the
new context starts nearly full, and you cannot work.

## Procedure

1. Check the size: `wc -l src/app.ts`. Over ~300 lines is large.
2. Find the code with `rg -n` in `bash`. Always give a path, or the command
   waits for input. Example: `rg -n "drawWorld" src/`
3. When you print a file or search results in `bash`, limit it: `sed -n '1820,1900p' src/app.ts`, or
   `| head -80`. Never `cat` a large file: it costs as much as reading it whole.
   A list that `head` cut can miss the match you need: do not conclude "there is
   no other use" from it. Never cut a build or a test run this way.
4. No output and `exited (1)` means no match. Try another name. The result may
   be flagged as an error. Ignore that.
5. Read only the part you need: `read` with `offset` and `limit`, or `sed -n` as above. Example:
   match at line 1840, read `offset` 1820, `limit` 80. Need more? Read the next slice.
6. Before you `edit`, read the range again if you edited the file, or ran a
   command that changes it, since you last read it. Your `oldText` must match the file exactly.

## `keep`

`keep` in `collapse` is how you pin.

- Keep a file only if it is small (under ~300 lines), or the work needs most of it.
- Keeping the R of a small `read` slice keeps only that slice. Carto reads the same
  lines again at each collapse, so their content can shift if the file changed.
- In `collapse` `keep`, list only what the next step needs, not the last list.
- Instead of keeping a large file, write in its Atlas node or in `next` the file,
  the symbols and their line ranges. Example:
  `F12 src/app.ts: drawWorld ~1840-1920, handleKey ~2310-2400.`
  After the collapse, read those ranges again.

## When the state says [COLLAPSE WOULD NOT HELP], or `collapse` refuses

1. Read the list of what takes the space, in the state or in the refusal.
2. Leave each of your own large pinned files out of `keep`. Items marked as
   pinned by the person stay.
3. In `next`, write those files' symbols and line ranges, so you can read them again.
4. List finished or stale records (A, L, C) in `archive`.
5. Call `collapse` again. Stop when it succeeds.
