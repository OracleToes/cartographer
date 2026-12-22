# The Tree view as a file browser: plan

Status: agreed with Momo on 2026-12-22 and built on `feature/tree-browser`. SPEC §6.3 and
§8 say what it does now; `docs/tree-browser-breaks.md` lists how it could break. Ideas come from canop/broot (MIT), read at commit `6b2e509`; no code is copied.

## What Momo asked for

Find a file quickly, read files, and act on them. Browse at any depth, so that every file
of a project can be reached. Read, delete, open in the editor, pin and unpin.

Agreed:

1. Delete moves to the trash and takes a second press, a moment after the first (SPEC §6.3). Where there is no trash, it says that
   the delete is permanent before the second press.
2. `e` opens the editor at once in the Tree, without typing `EDIT`.
3. Browsing gives no handle. A file gets its `F` number when it is pinned or the agent uses
   it, and the Tree shows a number only on a file that has one.

Left for later: search inside files; create, move and rename.

## What the person sees

- **First screen.** Every entry of the project's root. The folders are then opened a little,
  in turn, until the pane is full; a folder cut short ends in a row `N more`.
- **Folders.** `enter` or `l` opens a folder whole, in place, at any depth, and also opens
  the folder of an `N more` row. `h` closes it; on a file, `h` closes the folder the file is
  in and the cursor goes to that folder.
- **Search.** `/` matches paths in the whole project. The folders above a match stay, in tree
  order, and the cursor goes to the best match. `enter` keeps the search, `esc` clears it and
  does nothing else.
- **Reading.** The detail shows the file's facts (pin, notes, git, size, date) and then its
  text. `enter` or `l` on a file moves the keys into the text; `h` or `esc` returns. In a
  narrow terminal the text takes the whole pane while it has the keys.
- **Actions.** `e` editor, `p` pin or unpin, `d` twice delete, `i` git-ignored files shown
  or hidden, `y` copies the path, `f` pinned files only, `t` the note on a file.
- **Gone.** Pages (`[`, `]`, `treePageSize`), depth (`+`, `-`), and the 2,000-entry limit. A
  config file that still has `treePageSize` must not stop Carto from starting.
- `>` and `<` start the tree at a folder and go up one; the cursor stays on the folder it
  came from.

## How it is built

- `src/runtime/project-files.ts` (new): reads one folder, and walks the whole project in the
  background in short slices, breadth first, with a signal that stops it. It uses the ignore
  rules of `gitignore.ts` and never enters `.brain`, `.git` or a linked folder.
- The view keeps its selection by path, never by row number.
- The walk is what search and folder sizes use. Until it has finished the border says so.
- Git status runs in the background, not with `spawnSync`.
- The Tree reads known handles and assigns none. Pinning assigns one.
- A folder listed whole still retires the handles of files that are gone (SPEC §5.4). A
  search result or a cut folder is not a whole listing.
- Text is read in the background, up to a limit; a binary file says that it is one.
- The trash is `gio trash` where it exists. If it fails, nothing is deleted, and the person is
  asked again for a permanent delete.
- Delete refuses the project's root, `.brain`, `.git` and anything outside the project. A link
  is removed, not what it points to.
- The `back` command leaves `esc` to the Tree while it searches, reads, or waits for the
  second `d`. The Atlas and the Ledger have the same fault with `esc` while they filter.

## What must be tested

Through the app's command list where a key is involved, because the fault with `esc` passed a
test that called the view directly:

- every file of a deep project with more than 2,000 entries can be reached and pinned;
- `esc` clears a search and stays in the Tree;
- browsing and searching write no handle; pinning writes one;
- one `d` deletes nothing; moving the cursor cancels it; the walls hold;
- a missing or failing trash never leads to a permanent delete without a new press;
- the screen is never blocked by the walk of a large project (measured, 40,000 files);
- every row is exactly the pane's width from 24 columns up.

Spec passages to change with the code: §5.4 (what discovers a file), §6.3, §8 (`ctrl+g`, the
Tree's keys), and the line in §5.4 that calls the tree a tool result.
