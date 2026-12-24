# Handles on cards in progress: how they could still break

What the builder and the verifier expect to break in the handles of streaming cards and running tools (ADR 0012 §2). None of it is fixed.

| # | What could break | How likely | Who |
| --- | --- | --- | --- |
| 1 | No test runs `startLiveWatch`, which feeds the numbering from the log. A wrong base or an entry left out there passes the suite | low | verifier |
| 2 | The log is read after the watch gave its value. When the reply lands in between, the cards show numbers that are too high for one frame | very low | verifier |
