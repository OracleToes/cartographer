---
name: cli-tools
description: Use before you search a project, change the same thing in several files, read JSON, YAML or CSV, time a command, or run Rust tests. Names the fast command-line tools to use in `bash` instead of grep, find and sed, with examples.
---

# cli-tools

These programs may be installed. If one gives `command not found`, use the
plain tool in the last column. Do not install anything yourself: tell the person.

| Job | Use | Instead of |
|---|---|---|
| Find text in files | `rg -n 'drawWorld' src/` | `grep -rn` |
| Find files by name | `fd -e rs . src` | `find` |
| List the project's files | `rg --files` | `ls -R` |
| Replace text in files | `sd -F 'old' 'new' src/a.rs` | `sed -i` |
| Change a code pattern | `ast-grep run -p '<pattern>' -r '<new>' -l rust src/` | many `edit` calls |
| Read JSON | `jq -r '.items[].name' data.json` | `python3` |
| Read YAML | `yq '.server.port' config.yaml` | `python3` |
| Query CSV, JSON or Parquet | `duckdb -c "SELECT name, sum(n) FROM 't.csv' GROUP BY name"` | `python3` |
| Size of a project | `scc src` | `wc -l` |
| Time a command | `hyperfine --warmup 2 '<command>'` | `time` |
| Check a shell script | `shellcheck run.sh` | `bash -n` |
| Run Rust tests | `cargo nextest run`, then `cargo test --doc` | `cargo test` |

## Rules

- Always give `rg` a path. With no path it can wait for input.
- `rg` and `fd` skip hidden files and files in `.gitignore`. To see them too,
  add `--hidden --no-ignore`.
- Put patterns in single quotes, so the shell does not change `$` or `\`.
- `cargo nextest run` does not run doctests. A library with doctests also needs
  `cargo test --doc`.

## Change several files at once

1. List the files first: `rg -l 'oldName' src/`. Read the matches.
2. Change them: `rg -l 'oldName' src/ | xargs sd -F 'oldName' 'newName'`.
   `-F` takes the text as it is. Without it the pattern is a regex, and `$1`
   is the first group.
3. For code, `ast-grep` is safer: `$X` stands for any expression.
   See the matches: `ast-grep run -p '$X.unwrap()' -l rust src/`.
   Show the change: add `-r '$X?'`. Write it: add `-U` too.
4. Check: `git diff --stat`, then `git diff` on a few files. `sd` with no match
   changes nothing and still says `exited (0)`.
5. Run the build or the tests.

For one exact change in one file, use `edit`: it refuses when the text does not match.
