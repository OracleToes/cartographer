---
name: cli-tools
description: Use before you search a project, change the same thing in several files, read JSON, YAML or CSV, time a command, or run Rust tests. Names the fast command-line tools to use in `bash` instead of grep, find and sed, with examples.
---

# cli-tools

These programs may be missing. The message is then `command not found`,
`No such file or directory` for the program's name, or `no such command`. Use
the plain tool in the last column. Do not install anything: tell the person.

| Job | Use | Plain tool |
|---|---|---|
| Find text in files | `rg -nF -- 'drawWorld(' src/` | `grep -rnF` |
| Find files by name | `fd 'config' src` | `find` |
| List the project's files | `rg --files` | `git ls-files` |
| Replace text in files | `sd`, see below | `edit` |
| Change a code pattern | `ast-grep`, see below | `edit` |
| Read JSON | `jq -r '.items[].name' data.json` | `python3` |
| Read YAML | `yq -r '.server.port' config.yaml` | `python3` |
| Query CSV or JSON | `duckdb -c "SELECT name, sum(n) FROM 't.csv' GROUP BY name"` | `python3` |
| Time a command | `hyperfine --runs 5 '<command>'` | `time` |
| Check a shell script | `shellcheck run.sh` | `bash -n` |
| Run Rust tests | `cargo nextest run` | `cargo test` |

## Rules

- Always give `rg`, `sd`, `jq` and `yq` a path, or they can wait for input.
- `-F` means plain text. Without it the text is a regex.
- Put patterns in single quotes, so the shell does not change `$` or `\`.
- `rg` and `fd` skip hidden files and files in `.gitignore`. To search hidden
  files: `rg -nF --hidden -g '!.git' -- 'old(' .` (options go before `--`), or
  `fd --hidden -E .git 'config' .`. Add `--no-ignore` only to search, never to
  change files.
- `hyperfine` runs the command many times. Never time a command that writes,
  deletes or sends something. For a command with a pipe, add `-S`.
- `cargo nextest run` does not run doctests. For a library, run
  `cargo test --doc` too. `no tests to run` is not a failed test.

## Change several files at once

1. Look at the matches: `rg -nw 'oldName' src/`. `-w` finds whole words only, so
   `oldNameLonger` is not a match. For plain text: `rg -nF -- 'old(' src/`.
2. Rename a whole word:
   `rg -l0w 'oldName' src/ | xargs -0r sd '\boldName\b' 'newName'`
   Here, write a `$` in the new name as `$$`.
   Replace any plain text (this also changes longer names that contain it):
   `rg -l0F -- 'old(' src/ | xargs -0r sd -F -- 'old(' 'new('`
3. For code, use `ast-grep`. `$X` is one expression, `$$$A` is any number of arguments.
   Show the change: `ast-grep run -p 'foo($$$A)' -r 'bar($$$A)' -l rust src/`.
   Write it: add `-U`, once. Then search again with `-p` only: a match inside
   another match can be left. Run `-U` again only if the new code does not match
   the pattern itself.
4. Check with `git diff`. No match changes nothing and can still say `exited (0)`.
5. Run the build or the tests.

For one exact change in one file, use `edit`: it refuses when the text does not match.
