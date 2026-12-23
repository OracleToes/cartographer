---
name: running-apps
description: Use before you start or restart (after a rebuild) a game, server or app that the person will test or you will look at. Keeps one instance running; reads its output, takes screenshots, stops it.
---

# running-apps

Run one instance of an app at a time.

## Before you start it

1. Read the `jobs:` lines in the state. A running job with the app's command,
   such as `J4 "cargo run" · running · idle`, is an instance.
2. Check the system too: `pgrep -af <the app's binary or script name>`, such
   as `pgrep -af target/release/mygame`. Never search for a generic name such
   as `node`, `python`, `java` or `cargo`. A line for an editor, a shell,
   `carto` or a file you edit is not an instance. No output and `exited (1)`
   means none runs.
3. If an instance runs, stop it first:
   - Your job: `bash` with `job` `J4` and `command` `^C`. The `^C` result
     ends with the job's status. If it is not `exited`, send `^C` again: the
     second sends SIGTERM, the third SIGKILL.
   - Not a job: do not kill it. Tell the person in `chat` the pid and the line
     from `pgrep`, ask whether to stop it, and wait for the answer. Do not
     start a second instance meanwhile.
4. Start only when no instance runs. This holds after a rebuild too.

## Start it

1. Build first, in a call of its own: `cargo build`, then `cargo run`. Otherwise
   the output is the compiler's, and a failed build looks like a crash.
2. Start it with `bash` and `wait` 5, without `&` or `nohup`. A server that says
   when it is ready: give `until` that text, such as `until: "listening on"`.
3. `still running as J<n>` is not an error: the app runs as job J<n>.
4. Read new output with `bash`, `job` J<n> and an empty `command`. Use
   `wait` 1 to read a silent app.
5. A game, GUI or server often prints nothing. Ignore the "may be waiting for
   input" hint. Do not type into it or send `^D`.
6. `exited` means it stopped or crashed. The output shows the error.

## Look at it

- Take a screenshot only with a command the README or the project scripts
  name. Do not guess one. Write the image into the folder of the `scratch:`
  line in the state, not into the project. If the state says `scratch: off`,
  write it into the project and delete it after you looked.
- Then `read` the image. No such command, or `read` refuses it? Tell the
  person you could not look.

## While it runs

- Every few minutes the footer says `J<n> "<label>" running <m> min`
  (config `jobReminderMinutes`). It is a reminder, not an error.
- An exited job can show `N programs left`: programs it started still run.
  `^C` to the job stops them. Programs with a terminal are never stopped.
- When Carto ends, it stops its jobs and every program they started. A
  program that a separate daemon runs, such as a `docker` container, can
  stay. Check with `pgrep` and tell the person.

## Hand back to the person

1. Stop every job you no longer need.
2. Tell the person in `chat` which job runs the app. Example: "The game runs
   as J4."

## Stop

You are done when at most one instance runs, and the person knows its job
handle from `chat`.
