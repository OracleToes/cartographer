# Ways the comment check could fail

`npm run lint:comments`, which `npm run lint` runs after Biome. The rules it follows
are in `skills/delete-comments/SKILL.md`. Nothing here is fixed. Numbers 1, 4, 5 and 13
were about the stored count of each file, which went on 2026-12-24, when `src/` held
only pointers and Contracts.

| # | How it could be broken | Likely | Expected by |
| --- | --- | --- | --- |
| 2 | A comment after code on the same line, `foo(); // why`, passes, and so does a block that starts after code and goes on over more lines. The check looks at full-line comments only | medium | builder |
| 3 | A comment that starts like one a tool reads, such as `// SAFETY: anything`, passes | low | builder |
| 6 | A pointer to a common name, such as `// -> run`, passes for as long as any code has that word, a string included | medium | builder |
| 7 | A line inside a template string that starts with `//` or `/*` is taken for a comment and refused. The string must then be written another way | low | builder |
| 8 | `npm run lint` stops at Biome's first error, so the comment check does not run until Biome passes | medium | builder |
| 9 | A string that holds ` // ` or ` /* … */ ` hides the names after it on that line. A pointer to a name found nowhere else then fails, though the name is there | low | builder |
| 10 | A name that only a comment still has counts as code in three rare forms: `code; //name` with no space, a comment after the end of a block comment on the same line, and a block that starts after code and goes on over more lines | low | verifier |
| 11 | A dotted name that ends like a file, `// -> Response.json`, is taken for a file and refused. `// -> Response::json` works | low | verifier |
| 12 | A pointer to a file that is gone passes when the file was in the top folder and its ending is not in `FILE_NAME`, such as `gone.txt` | low | verifier |
| 14 | A Contract is known by its form only. A line that repeats the name passes when it is written `/** … */` above a declaration | high | builder |
| 15 | A `const` or `let` inside a function, a plain `x = 1;` and a call that starts with `foo(` look like declarations, so a comment on a step can pass as a Contract there | medium | builder, verifier |
| 16 | A member named with a reserved word, such as `return: X`, or a method signature with no types, `close();`, is not taken for a declaration, so its Contract counts | low | verifier |
| 17 | Only `src/` is held to pointers and Contracts. A comment in `test/` or `scripts/` passes; only its pointers are checked | high, on purpose | builder |
| 18 | A code file in `src/` that is not `.ts` or `.mjs`, such as `.js`, `.tsx` or `.cts`, is not read at all. There is none today | low | builder |
| 19 | A pointer in another form is not checked: `/** -> name */` passes as a Contract, one after code on its line is not seen, and `//-> name` is not seen in `test/` and `scripts/` | low | verifier |
