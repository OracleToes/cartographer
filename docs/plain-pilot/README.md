# Non-authoritative ***plain parser pilot

These files are an isolated, incomplete draft used to evaluate parsers. They do
not transfer authority from `SPEC.md`, adopt a syntax or parser, change Carto's
behavior, or authorize regeneration. `SPEC.md` sections 3.2, 3.3 and 4.1 remain
authoritative. The draft picks only ordinary archive grace, pinning and restoration;
marks, immediate actions, child dispositions, UI details and other requirements
are intentionally omitted. The linked specification is an input to inspect,
not a blanket claim that this pilot captures it.

The module and test file follow the 0.4-style headings and two test sections in
the [reference examples](https://github.com/plainlang/plainlang-examples/tree/c2ddfd790b3abd878ea4d75d5a036fee5b2605d0/hello-world/python).
The config requests binding the test file. The initial, bounded versioned parser
probe and its limitations are documented in [`results.md`](results.md). No
scenario was executed as a Carto conformance test. A parser pass shows only
structural acceptance, not semantic equivalence, correctness, implementation
conformance or approval.

Candidate sources and the broader compatibility matrix are recorded in
[`../regenerative-orchestration-plan.md`](../regenerative-orchestration-plan.md),
sections 2 and 4. The pilot needs the remaining compatibility cases before
recommending adoption.
