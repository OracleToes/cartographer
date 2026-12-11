// Ratchet lint: no new comments in the scratch section (ADR 0001).
// Counts comment-start lines per banned file and fails if any file exceeds
// its recorded baseline (scripts/lint-comments.baseline.json).
// Line-based by design: it counts lines starting //, /*, or * (JSDoc body).
// False positives inside template literals are accepted; the ratchet only
// ever catches additions.
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const baselinePath = join(root, "scripts", "lint-comments.baseline.json");

const BANNED = [
  "src/runtime/scratch.ts",
  "src/runtime/spill.ts",
  "src/runtime/paths.ts",
  "src/runtime/tools.ts",
  "src/runtime/carto-extension.ts",
  "src/runtime/live-session.ts",
  "src/runtime/jobs.ts",
  "src/runtime/project-tree.ts",
  "src/runtime/headless.ts",
  "src/domain/state-block.ts",
  "src/cli.ts",
  "src/ui/palette.ts",
  "src/ui/app.ts",
];

function countComments(file) {
  const text = readFileSync(join(root, file), "utf8");
  let count = 0;
  for (const line of text.split("\n")) {
    if (/^\s*(\/\/|\/\*|\*)/.test(line)) count += 1;
  }
  return count;
}

const counts = Object.fromEntries(BANNED.map((file) => [file, countComments(file)]));

if (process.argv.includes("--bless")) {
  writeFileSync(baselinePath, JSON.stringify(counts, null, 2) + "\n");
  console.log("baseline written:", JSON.stringify(counts));
  process.exit(0);
}

let baseline;
try {
  baseline = JSON.parse(readFileSync(baselinePath, "utf8"));
} catch {
  console.error("lint:comments: no baseline found; run with --bless to create one.");
  process.exit(1);
}

const violations = [];
for (const file of BANNED) {
  const allowed = baseline[file] ?? 0;
  if (counts[file] > allowed) {
    violations.push(`${file}: ${counts[file]} comment lines, baseline allows ${allowed}`);
  }
}

if (violations.length > 0) {
  console.error("lint:comments: new comments in the scratch section (banned, see docs/adr/0001-scratch.md):");
  for (const violation of violations) console.error("  " + violation);
  process.exit(1);
}

const total = Object.values(counts).reduce((sum, n) => sum + n, 0);
console.log(`lint:comments: ok (${total} comment lines across ${BANNED.length} files, all within baseline).`);