---
name: lean-reading
description: Use before you read, pin or keep a large file (more than ~300 lines), and when the state says [COLLAPSE WOULD NOT HELP] or `collapse` refuses. Teaches how to find and read only the lines you need, so the context stays small.
---

# lean-reading

A whole large file in your context costs many tokens. A pinned file is read
again at every collapse, whole. So is a pinned read result (R). If you keep
large files, the new context starts nearly full, and you cannot work.

## Procedure

1. Check the size: `wc -l src/app.rs`. Over ~300 lines is large.
2. Find the code first. Run `rg -n` with `bash`. Always give a path, or the
   command waits for input.
   - `rg -n "fn draw_world" src/`
   - `rg -n "TRACTOR_RANGE" src/ --type rust`
3. Note the line numbers in the result.
4. Read only that part. Call `read` with `offset` and `limit`.
   - Example: the symbol is at line 1840. Read `offset` 1820, `limit` 80.
5. Need more? Read the next slice. Do not read the whole file.
6. Before you `edit`, read the range again. The file can change. Your
   `oldText` must match the file exactly.
7. After the edit, read the changed lines again to check them.

## Pins and `keep`

- Pin a file only if it is small (under ~300 lines), or the work needs most of it.
- Do not pin a large file to "have it ready". Read the slice again when you need it.
- Do not pin or keep the R of a slice of a large file. At a collapse, Carto
  reads that file again whole, not only the slice.
- In `collapse`, list in `keep` only what the next step needs. Do not repeat the
  last `keep` list out of habit.
- Instead of keeping a large file, write what matters in the Ledger or in
  `next`: the file, the symbols, and their line ranges. Example:
  `F12 src/app.rs: draw_world ~1840-1920, handle_key ~2310-2400.`
  After the collapse, read those ranges again.

## When the state says [COLLAPSE WOULD NOT HELP], or `collapse` refuses

1. Read the list of largest pins in the state or in the refusal.
2. Leave each large pinned file out of `keep`.
3. In `next`, write that file's symbols and line ranges, so you can read them again.
4. List finished or stale records (A, L, C) in `archive`.
5. Call `collapse` again.

Stop when the collapse succeeds. A pin the person placed stays; you cannot
remove it. If their pins alone fill the context, tell them in `chat`.
