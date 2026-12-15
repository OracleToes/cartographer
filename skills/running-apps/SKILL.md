---
name: running-apps
description: Use before you start a game, server or app that the person will test or that you will look at, and when you restart one after a rebuild. Teaches how to keep exactly one instance running, read its output, take screenshots, and stop it.
---

# running-apps

Run one instance of an app at a time. Two copies confuse the person and hold
ports, windows and files.

## Before you start it

1. Read the `jobs:` lines in the state. Example: `J4 "cargo run" · running · idle`.
   A running job with the app's command is an instance.
2. Check the system too: `pgrep -af <name>`. Example: `pgrep -af mygame`.
   No output and `exited (1)` means none runs. Ignore the line of your own `pgrep`.
3. If an instance runs, stop it first:
   - Your job: `bash` with `job` `J4` and `command` `^C`. Read the job with an
     empty command. If it is not `exited`, send `^C` again: the second sends
     SIGTERM, the third SIGKILL.
   - Not a job: `kill <pid>` with the pid from `pgrep`, then run `pgrep` again.
     If the person may have started it, ask in `chat` first.
4. Start only when no instance runs. After a rebuild too: never start a new
   instance beside an old one.

## Start it

1. Start it with `bash`, without `&` or `nohup`. Example: `cargo run --release`
   with `wait` 5.
2. `still running as J<n>` is not an error. The app runs as job J<n> until
   you stop it.
3. Read new output with `bash`, `job` J<n> and an empty `command`.
4. A game, GUI or server often prints nothing. Ignore the "may be waiting for
   input" hint for it. Do not type into it and do not send `^D`.
5. `exited (<code>)` means it stopped or crashed. Read the output for the error.

## Look at it

- Take a screenshot only with a command the README or the project scripts
  name. Do not guess one.
- Then `read` the image file. If there is no such command, or `read` refuses
  the image, tell the person you could not look.

## While it runs

- The footer says `J<n> "<label>" running <m> min` every few minutes (config
  `jobReminderMinutes`, default 5). It is a reminder, not an error.
- When Carto ends, its jobs end too.

## Hand back to the person

1. Stop every job you no longer need.
2. Tell the person in `chat` which job runs the app. Example: "The game runs
   as J4 (`cargo run --release`). Nothing else runs."

## Stop

You are done when exactly one instance runs (or none, if the person does not
need it), and the person knows its job handle from `chat`.
