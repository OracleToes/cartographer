# A job's state line says it predates an edit — ways it could break (unfixed list)

Feature branch: `feature/stale-job-line` (2026-12-18). Why: in the VoidRoids run (Qwen4 35B, 5 days) the agent several times "proved" a fix against a process started before the fix: a server or a `sleep 300; cmd` job launched earlier was still running the old code, the agent read its output after the edit and reported the fix as checked. Nothing in the state said the job was older than the edit.

What is true now (SPEC §5.3, Persistent jobs):
- `noteFileEdit(table, path)` (`src/runtime/jobs.ts`) marks every job in the table with the path of the edit. `edit` and `create` (`src/runtime/tools.ts`) call it after a successful write only, with the path as the agent named the file.
- A marked job's state line ends with ` · started before your last edit to <path>` while the job runs or holds unread output (`jobPredatesEdit`, `formatJobSummary` in `src/domain/state-block.ts`). An exited job whose output is all read has no clause.
- The state delta says `started before your last edit` once per job, without the path (`src/domain/state-footer.ts`, snapshot flag `predatesEdit`), so a second edit to another file adds no line.
- A job started after the edit carries no clause.

What each test catches:
- `jobs.test.mjs` "an edit marks the jobs started before it, and no job started after it": a job started after the edit marked as older (also an edit made before any job existed); a job started before it left unmarked; a later edit not replacing the path of an earlier one; the `jobs` view not told of the mark.
- `jobs.test.mjs` "a job's state line names the edit it predates while it runs or holds unread output": the clause missing from a running job or from an exited job with unread output; the clause kept on an exited job whose output is read; the clause on a job with no edit after it.
- `jobs.test.mjs` "edit and create mark the running job with the file they wrote; a refused edit marks nothing": `edit` or `create` no longer reaching the job table (the tools built without it); a refused edit, or a `create` refused because the path is taken, marking the job as if the file had changed; the path given as something other than what the agent named.
- `state-footer.test.mjs` "a job that predates an edit says so once: a second edit to another file adds no line": the delta repeating the line at every edit; the path stored in the snapshot (which would bring that repeat back); the clause missing for an exited job with unread output, or kept once it is read.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the builder's estimates.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | A write made through `bash` (`sed -i`, `git checkout`, `git stash pop`, a formatter, a build that generates sources) marks nothing: only `edit` and `create` are seen | high | builder |
| 2 | Only jobs are marked, not what they made. A binary built by a command that exited within its wait, or by a job already read, before the edit is as stale as before and nothing says so. This is the most common form of the VoidRoids mistake | high | builder |
| 3 | Only the last edit is named. After an edit to `app.py` and then to `lib/b.py`, the job that runs `app.py` reads "started before your last edit to lib/b.py": true, but the file that matters to it is no longer named | medium | builder |
| 4 | An edit to a file the job does not use (a doc, a note in scratch) marks it all the same. The line states a fact and the agent may read it as "restart this job" and restart a long build for nothing | medium | builder |
| 5 | A command still inside its `bash` call (pending) is marked too, so in a parallel block of an edit and a `bash` call, a command that started just after the edit may be marked as older | low | builder |
| 6 | A job that reloads its files by itself (a watch-mode build, a dev server with hot reload) is marked as older although it runs the new code | medium | builder |
| 7 | The delta clause has no path; an agent that sees only the delta, far from the full state block, does not know which edit is meant | low | builder |
| 8 | A snapshot stored before this feature has no flag, so the first delta after an upgrade may print the line once for a job the agent already knew about | low | builder |
| 9 | A job the person started in the `jobs` view is marked like the agent's own; the agent may restart a process that is the person's | low | builder |
| 10 | The model reads the clause and still reports against the old process: the line informs, it refuses nothing | medium | builder |
