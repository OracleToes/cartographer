# Parser pilot: observed results

The person chose the Python reference parser as the preferred direction, subject
to the remaining safety and feasibility checks; direct mode must not depend on
Python and orchestration must fail closed if the parser is unavailable. This is
not unconditional adoption or a specification transition.

This is a bounded, non-authoritative feasibility probe. The draft does not
replace `SPEC.md`, and no generated code, parser integration, new product
behavior or format transition is implied. The matrix below does **not** cover
the entire feasibility gate in the orchestration plan.

## Setup

- Reference: published `plain-parser==0.2.0` from PyPI, Python 3.11.2; CLI
  `check` and `parse`. The package requires Python 3.11+ and four direct Python
  dependencies. This is a published artifact, not a claim that it is identical
  to the separately reviewed upstream Git commit.
- Turri: published `@turri-dev/cli@0.4.2` from npm, Node 22.22.3. We called its
  exported `checkPlainFile`, `plainFileParser` and `plainGraph` host APIs, not
  its agent or renderer. Its host package brings a much larger dependency graph:
  the disposable npm installation added 210 packages and includes Pi 1.4.0
  packages and LangGraph. Carto currently uses Pi 1.5.2. This is a footprint and
  integration risk, not proof of a runtime conflict.
- Disposable environments and mutated fixture copies were kept under `/tmp`,
  not installed into Carto. Both parsers were pointed at the same copied module
  and scenario files; the copied module's `../../SPEC.md` link was replaced
  with a local textual `reference.md`, except in the link-boundary cases. The
  original draft was separately checked against the real `SPEC.md` link.
- Reference `check` read the fixture's `config.yaml`, which names `tests` and a
  conformance script; no script was run. Turri `plainFileParser` was given the
  module directory and `testDir` explicitly with `requireTestPlainFiles: true`;
  `checkPlainFile` and `plainGraph` also used their own defaults. These settings
  are not identical, so their distinct results must not be presented as an
  identical configuration test.

## Observations

| Case | Reference CLI `check` | Turri host |
| --- | --- | --- |
| Committed 0.4-style draft: three conformance scenarios and an empty acceptance section | Pass; `parse` emits format version 2 and binds the scenarios | Parse and check reject the empty acceptance section. Graph still returns partial module items and a test-file error. |
| Both sections populated | Pass, 3 conformance and 1 acceptance scenario bound | Explicit parse passes with the same counts. Check passes with a warning that Turri conformance execution is off. |
| Acceptance section absent | Reject: required section missing | Explicit parse and check pass. |
| Both sections present but empty | Pass | Rejects the first empty section. |
| Test file absent, with binding required | Reject | Explicit parse with `requireTestPlainFiles` rejects; default check passes and graph has no test file. |
| Config absent, test file present | Check passes; `parse` reports no bound test files or scenarios because no tests folder was supplied | With an explicit test directory, parse binds the scenarios; default check passes with a conformance-off warning. |
| Valid-shaped scenario file bound to a nonexistent functionality | Reject | Parse and check reject; graph reports a test-file error. |
| Duplicate function ID, duplicate scenario ID, invalid scenario ID, or old bullet-style functionality | Reject in the corresponding case | Parse and check reject in the corresponding case. |
| Missing linked resource | Reject | Parse and check reject. |
| Missing import or a two-module circular import | Reject | Parse and check reject; graph still returns partial nodes. |
| A simple `requires` chain with one scenario file for each module | Pass; parse lists the base before the entry module and binds both files | Explicit parse and check pass; graph lists both modules and both test files. |
| Two configured test folders with one file for the same functionality in each | Pass; parse binds both files, with 4 conformance and 2 acceptance scenarios total | The explicitly supplied single `testDir` binds only the first file, 3 conformance and 1 acceptance. Default check passes with its conformance-off warning; graph sees the default folder only. This compares different available configurations, not identical options. |
| Linked resource via `../` outside the module directory, or a symlink to `/etc/hostname` | Pass | Parse and check pass. |

The two parsers disagree about the empty-section form used by the reference
examples. Populating both sections worked for this one fixture, but that is not
a general compatibility proof, and inventing acceptance scenarios merely to
satisfy a parser would be misleading. Config defaults matter: the reference
can return success with zero bound scenarios, and Turri's default check does not
require a missing test file. A graph with some nodes is not evidence that the
whole module and every scenario were valid. Both parsers accepted links outside
the module directory and a symlink to an outside file in this disposable probe;
Carto needs its own project/path policy before reading linked resources. A path
check after a parser has already read a resource would be too late.

Review of the installed reference artifact confirms this is not confined by the
CLI: `check` opens linked resources; module and test parsing loads Liquid
includes; `config.yaml` can select absolute test and template directories; and
resource resolution follows filesystem paths. `parse` avoids reading linked
resource contents but still loads modules, templates and test files and probes
linked-file existence. `NodeExecutionEnv` is a local execution environment, not
a subprocess filesystem sandbox. A temporary working directory or a post-parse
path check alone does not prevent `../` or symlink escapes. Carto's existing
file-scope checks and `observeEvidenceFiles` are useful inputs, but their own
comments explicitly disclaim an atomic or hostile-filesystem snapshot. Until a
safe pre-read boundary is designed and verified, do not run the parser directly
on an untrusted project as product behavior or expose its output to a model.

A disposable Linux feasibility probe used an unprivileged user, mount, PID and
network namespace, a private mount namespace and `chroot`, read-only bind mounts
for Python and its dependencies, and `setpriv` to drop the capability bounding
set and set `no_new_privs`. In this environment the reference parser checked a
copied fixture inside that root, and `/etc/hostname` outside it was not visible.
This is not a reusable sandbox or a safety proof. The prototype mounted broad
system library directories, has not checked every inherited descriptor, mount,
capability, adversarial path or concurrent writer, and has no portable fallback.
Linux Landlock alone is also not enough here: the installed kernel interface
notes that `stat` is not restricted, and the parser probes resource existence.
Do not adopt this exploratory namespace recipe without a complete design and
platform-specific tests; unsupported or failed isolation must not silently run
the parser unconfined.

## Published dependency metadata

PyPI's metadata for [`plain-parser` 0.2.0](https://pypi.org/pypi/plain-parser/0.2.0/json)
reports `Requires-Python: >=3.11`, an MIT license expression and four runtime
requirements: `mistletoe>=1.6.0,<2`, `python-frontmatter>=1.3.0,<2`,
`python-liquid2>=0.4.0,<0.5` and `pyyaml>=6,<7`. The published wheel's SHA-256
is `5f84ab8fab65d43bc1188a22dfbddbc8d83900631c24b766159cd603b5efa0f1`.
These ranges are not a lock: pinning only the parser leaves transitive versions
free to change. This metadata inspection is not a new parser execution and does
not establish what the earlier disposable environment actually installed.

As of this metadata inspection, the latest published releases of those four
requirements are 1.6.0, 1.3.0, 0.4.0 and 6.0.4 respectively, and their PyPI
metadata reports MIT licensing. The `python-liquid2` metadata adds Babel,
MarkupSafe, python-dateutil, pytz and typing-extensions. Current latest metadata
reports BSD-3-Clause for Babel 2.19.0, MarkupSafe 3.0.4 and python-dateutil
4.0.0; MIT for pytz 2026.6; and PSF-2.0 for typing-extensions 4.16.0.
python-dateutil 4.0.0 declares tzdata, whose 2026.6 PyPI metadata says Apache-2.0.
This is a review of registry declarations, not an exhaustive license audit,
legal conclusion, resolved lockfile, compatibility test or claim about any
other artifact/version. A future integration needs a verified, reproducible
per-platform dependency set, license texts/attribution as applicable, and a
safe installation/deployment process; it must not download packages silently as
a substitute for the isolation gate.

## Comparison with Carto

The draft is intentionally narrower than the authoritative archive, pin and mark
rules. `src/domain/archive.ts` describes one-period grace and pins; the existing
`test/03-collapse.test.mjs` cases beginning `an unpinned item swept`, `items
archived between collapses`, `a pinned archive item`, and `restoring an ephemeral`
cover related behavior. They are evidence to inspect, not a demonstrated complete
scenario-to-test mapping or a conformance claim. Explicit deletion, marked
restores, concurrent edits, cross-store recovery and protected child dispositions
remain outside this tiny draft. No Carto behavior or tests were changed for it.

## Outstanding before a choice

The agreed gate still needs broader tests of import and requires graphs and
cycles, multiple test folders and config resolution beyond the cases above,
version migrations, Liquid template expansion, source-path containment and race
handling, error locations, malformed files, graph completeness, and the actual
runtime/deployment policy. Complete the artifact and dependency license review
and compatibility checks before adoption; the metadata inspection above does
not close that gate. The parser cannot decide whether a captured behavior was dictated,
accepted or merely observed; those statuses and the authority transition remain
product decisions. The full orchestration host, safe final acknowledgement and
source-cleanup lifecycle are also not implemented. Do not enable orchestration
or claim that this pilot establishes safe source deletion.
