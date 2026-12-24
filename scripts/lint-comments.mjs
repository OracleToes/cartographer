// The comment check. The rules are in skills/delete-comments/SKILL.md.
//
// lint-comments.baseline.json lists the files it covers, each with the number of
// full-line comments it may hold. More fails; fewer lowers the number.
// Pointers (`// -> target -- reason`) are not counted. They are checked instead,
// in every code file: a pointer to something that is gone fails.
// Contracts (one `/** line */` above a declaration) are not counted either.
// `--bless` stores the numbers as they are now, the higher ones too.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const baselinePath = join(root, "scripts", "lint-comments.baseline.json");
const adrFolder = join(root, "docs", "adr");

const POINTER = /^\/\/ -> (\S+(?: [\w$#.:]+)?)(?: -- (?!.* -- )\S.*)?$/;
const FOR_A_TOOL = /^(?:#!|\/\/\/\s*<reference|\/\/# source|(?:\/\/|\/\*+!?)[\s*]*(?:@ts-|biome-ignore|prettier-ignore|eslint-|SAFETY:|@license|SPDX-|Copyright |(?:c8|v8|istanbul) ignore))/;
/** A target with no folder in it that is a file all the same: it must exist, and is not looked up as a name. */
const FILE_NAME = /\.(?:[cm]?[jt]s|jsonc?|md|sh)$/;

const CONTRACT = /^\/\*\* \S.* \*\/$/;
const CONTRACT_WIDTH = 120;
/** A line that starts a step of a function, imports, or closes something: no declaration. */
const NO_DECLARATION = new RegExp(`^(?:${[
  "$", "[)}\\]?&+.]", "\\|\\|",
  "(?:return|if|else|for|while|do|switch|case|try|catch|throw|await|void|break|continue|import)\\b", "export\\s*(?:type\\s*)?[{*]",
  "[\\w$]+\\([^:]*\\);$", "[\\w$]+[?!]?\\.", "[\\w$]+\\((?:async )?\\(", "new [\\w$]+(?:<.*>)?\\(.*;$", "new Promise\\(",
].join("|")})`);

/** The full-line comments of a file, one item for each `//` line and each block, and the lines that are code. */
function split(text) {
  const comments = [];
  const code = [];
  const lines = text.split("\n");
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index].trim();
    // What follows the code on its line is a comment too, and names nothing.
    if (!/^(?:\/\/|\/\*|#!)/.test(line)) { code.push(line.replace(/\s\/\*.*?\*\/|\s\/\/ .*$/g, "")); continue; }
    const start = index;
    if (line.startsWith("/*")) while (!lines[index].includes("*/") && index < lines.length - 1) index += 1;
    if (line.startsWith("/*")) code.push(lines[index].replace(/^.*?\*\//, ""));
    comments.push({ line: start + 1, length: index - start + 1, text: lines.slice(start, index + 1).join("\n").trim(), next: (lines[index + 1] ?? "").trim() });
  }
  return { comments, code: code.join("\n") };
}

const listed = execFileSync("git", ["ls-files", "-z", "--cached", "--others", "--exclude-standard"], { cwd: root, encoding: "utf8" });
const files = new Map(listed.split("\0")
  .filter((file) => /\.(?:ts|mjs)$/.test(file) && existsSync(join(root, file)))
  .map((file) => [file, split(readFileSync(join(root, file), "utf8"))]));

const isPointer = (comment) => comment.text.startsWith("// ->");
const isContract = ({ length, text, next }) => length === 1 && text.length <= CONTRACT_WIDTH && CONTRACT.test(text) && !NO_DECLARATION.test(next) && !/^\/[/*]/.test(next);
const countOf = ({ comments }) => comments
  .filter((comment) => !isPointer(comment) && !isContract(comment) && !FOR_A_TOOL.test(comment.text))
  .reduce((sum, comment) => sum + comment.length, 0);

/** Whether code names this. A name that only tests still use does not count, unless a test points at it. */
function named(target, from) {
  const name = target.split(/::|[.#]/).at(-1);
  const word = new RegExp(`(?<![\\w$])${name.replace(/\$/g, "\\$")}(?![\\w$])`);
  return /^[\w$]+$/.test(name) && [...files].some(([file, { code }]) => from(file) && word.test(code));
}

/** What is wrong with a pointer, or undefined. */
function pointerProblem(file, text) {
  const target = POINTER.exec(text)?.[1];
  if (target === undefined) return "a pointer is `// -> target` or `// -> target -- one short reason`";
  if (target.startsWith("ADR-")) {
    const number = /^ADR-(\d{4})$/.exec(target)?.[1];
    const found = number !== undefined && existsSync(adrFolder) && readdirSync(adrFolder).some((name) => name.startsWith(`${number}-`) && name.endsWith(".md"));
    return found ? undefined : `there is no ${target} in docs/adr`;
  }
  const [given, name] = target.split(" ");
  const path = normalize(given);
  if (path.includes("/") || FILE_NAME.test(path) || existsSync(join(root, path))) {
    if (!existsSync(join(root, path))) return `there is no ${path}`;
    if (name === undefined) return undefined;
    if (!files.has(path)) return `a name can be checked in a .ts or .mjs file only; point at ${path} alone`;
    return named(name, (other) => other === path) ? undefined : `${path} has no ${name} in its code`;
  }
  if (name !== undefined) return `there is no ${path}`;
  return named(path, (other) => file.startsWith("test/") || !other.startsWith("test/")) ? undefined : `no code has ${path}`;
}

if (!existsSync(baselinePath)) {
  console.error("lint:comments: scripts/lint-comments.baseline.json is missing. It lists the files to check: take it back from git.");
  process.exit(1);
}
const baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
const problems = [];
const kept = {};
for (const [file, allowed] of Object.entries(baseline)) {
  if (!existsSync(join(root, file))) {
    problems.push(`${file} is gone: take it out of scripts/lint-comments.baseline.json, or put its new path there`);
    kept[file] = allowed;
    continue;
  }
  const count = countOf(files.get(file) ?? split(readFileSync(join(root, file), "utf8")));
  kept[file] = process.argv.includes("--bless") ? count : Math.min(count, allowed);
  if (count > kept[file]) problems.push(`${file}: ${count} comment lines, and ${allowed} are allowed`);
}
for (const [file, { comments }] of files) {
  for (const comment of comments.filter(isPointer)) {
    const problem = pointerProblem(file, comment.text);
    if (problem !== undefined) problems.push(`${file}:${comment.line}: ${problem}`);
  }
}

const lowered = Object.keys(kept).filter((file) => kept[file] < baseline[file]);
if (JSON.stringify(kept) !== JSON.stringify(baseline)) writeFileSync(baselinePath, `${JSON.stringify(kept, null, 2)}\n`);
for (const file of lowered) console.log(`lint:comments: ${file} may now hold ${kept[file]} comment lines, not ${baseline[file]}. Commit the baseline.`);

if (problems.length > 0) {
  console.error("lint:comments: failed. Delete the comment, move a decision to docs/adr and leave a pointer, or make it a one-line Contract (skills/delete-comments/SKILL.md).");
  for (const problem of problems) console.error(`  ${problem}`);
  process.exit(1);
}
const total = Object.values(kept).reduce((sum, count) => sum + count, 0);
console.log(`lint:comments: ok (${total} comment lines in ${Object.keys(kept).length} files, none over its number).`);
