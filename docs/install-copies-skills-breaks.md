# Install copies skills — ways it could break (unfixed list)

Fix branch: `fix/install-copies-skills` (2026-12-21). Bug: `./install.sh` copied `src`, `dist` and `bin` to `~/.carto`, but not `skills`. Only `npm run install:home` copied the skills. Fix: both `install.sh` files now call `scripts/install-home.mjs`, which holds the only list of what is copied.

Items are listed for the breaking phase, which runs only when Momo asks. Likelihoods are the reporter's estimates.

| # | Way it could break | Likelihood | Source |
|---|---|---|---|
| 1 | The person edits a shipped skill in `~/.carto/skills/`; the next install replaces it without a warning. The README says so | medium | builder |
| 2 | The person has a skill of their own with the same folder name as a shipped one; the install deletes it | low | builder |
| 3 | A skill that is renamed or removed in the repository stays in `~/.carto/skills/` and is still listed | medium, when it happens | builder |
| 4 | An install while Carto is open replaces the program files and `node_modules` under it (as before the fix) | medium | builder |
| 5 | The install stops part way (for example `npm ci` with no network): new code, but old or missing packages (as before the fix) | low | builder |
| 6 | The test replaces `npm` with a stub, so it does not check the build or `npm ci` | — | builder |
| 7 | A relative `CARTO_HOME` is resolved against the checkout, not the folder the command runs from, so Carto is installed inside the checkout (as before the fix) | low | verifier |
| 8 | A failure during the skill copy (permissions, full disk) stops the install before `npm ci`: new code, old packages | low | verifier |
| 9 | The person's skill in another folder has the same `name:` as a shipped one; one hides the other, by folder order | low | verifier |
| 10 | `skills` in `CARTO_HOME` links to another clone or worktree; the install replaces the shipped skills there, with any uncommitted edits | low | verifier |
| 11 | `skills` in `CARTO_HOME` is a link to nothing; the install stops with a raw error before `npm ci` | very low | verifier |
| 12 | `node_modules` in `CARTO_HOME` links to the checkout's; `npm ci --omit=dev` could remove its development packages | very low | verifier |
| 13 | No test catches a wrong refusal: a home whose `src` is only a link to the checkout must still install (it does today) | — | verifier |
| 14 | The checkout's own `skills` is a link and `skills` in `CARTO_HOME` links to the same place; the shipped skills could be deleted | very low | verifier |

Fixed after the checks: the install deleted its own source when `CARTO_HOME` was the checkout, when the checkout was in a folder the install replaces (such as `~/.carto/src`), or when `skills` in `CARTO_HOME` linked to the checkout's.
