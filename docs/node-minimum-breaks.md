# How the Node and SQLite minimum could still break

The startup check of 2026-12-21 (`src/runtime/versions.ts`). Not fixed; listed for the breaking phase.

| # | What could go wrong | How likely | Expected by |
| --- | --- | --- | --- |
| 1 | The installers do not check Node. An update of Carto on an older Node installs, and the new Carto then refuses to start until Node is updated | low: both devices are newer | verifier |
| 2 | A prerelease of exactly the minimum (`26.13.1-rc.1`) counts as the minimum | very low | verifier |
| 3 | The refusal of an older SQLite was tested with a version told to Carto, never with a really older library | low | builder, verifier |
| 4 | A Node too old to load Carto's first modules would fail with its own error before the check. Node 18.20.8 still gets the message | very low | builder |
