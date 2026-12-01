import "./agent-reminder.mjs";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { emptyBrain } from "../dist/domain/records.js";
import { projectTreeBlock, scanTree } from "../dist/runtime/project-tree.js";

const makeProject = (build) => {
  const root = mkdtempSync(join(tmpdir(), "carto-ignore-"));
  try {
    build(root);
    return root;
  } catch (error) {
    rmSync(root, { recursive: true, force: true });
    throw error;
  }
};

const withProject = (build, fn) => {
  const root = makeProject(build);
  try {
    fn(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
};

const write = (root, rel, bytes) => {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, Buffer.alloc(bytes));
};

const lines = (root, anchor, depth = 8) => projectTreeBlock(root, anchor, depth, emptyBrain()).lines;

test("a gitignored directory is skipped entirely — no line, no bytes in the aggregate", () => {
  withProject((root) => {
    write(root, "MINI.md", 2048);
    write(root, "src/keep.ts", 512);
    write(root, "node_modules/pkg/big.bin", 8192);
    writeFileSync(join(root, ".gitignore"), "node_modules/\n");
  }, (root) => {
    const tree = scanTree(root, root);
    const ignoreBytes = Buffer.byteLength("node_modules/\n");
    assert.equal(tree.size, 2048 + 512 + ignoreBytes, "the ignored subtree contributes no bytes; the .gitignore itself counts");
    const rendered = lines(root, root);
    assert.ok(!rendered.some((line) => line.includes("node_modules")), "the ignored directory renders nothing");
    assert.ok(rendered.some((line) => line.includes("src/  512B")));
  });
});

test("anchored and basename patterns respect depth and later negations", () => {
  withProject((root) => {
    write(root, "dist/a.bin", 100);
    write(root, "src/dist/b.bin", 200);
    write(root, "drop.log", 10);
    write(root, "src/deep/b.log", 20);
    write(root, "keep.log", 10);
    write(root, "src/keep.ts", 512);
    writeFileSync(join(root, ".gitignore"), "/dist/\n*.log\n!keep.log\n");
  }, (root) => {
    const rendered = lines(root, root);
    assert.ok(!rendered.some((line) => /^  dist\//.test(line)), "the anchored root directory is pruned");
    assert.ok(rendered.some((line) => /^    dist\//.test(line)), "src/dist survives an anchor at the root");
    assert.ok(!rendered.some((line) => /drop\.log|b\.log/.test(line)), "basename patterns apply at every depth");
    assert.ok(rendered.some((line) => line.includes("keep.log")), "the later negation re-includes the file");
    assert.ok(rendered.some((line) => line.includes("keep.ts")));
  });
});

test("a nested .gitignore governs only its own subtree", () => {
  withProject((root) => {
    write(root, "gen/top.bin", 100);
    write(root, "src/gen/nested.bin", 200);
    write(root, "src/keep.ts", 512);
    write(root, "drop.bak", 10);
    write(root, "src/keep.bak", 10);
    writeFileSync(join(root, ".gitignore"), "*.bak\n");
    writeFileSync(join(root, "src", ".gitignore"), "gen/\n!keep.bak\n");
  }, (root) => {
    const rendered = lines(root, root);
    assert.ok(rendered.some((line) => line.trim().startsWith("gen/  100B")), "the root gen is outside the src/.gitignore");
    assert.ok(!rendered.some((line) => line.includes("nested.bin")), "src/gen is pruned by src/.gitignore");
    assert.ok(!rendered.some((line) => line.includes("drop.bak")));
    assert.ok(rendered.some((line) => line.includes("keep.bak")), "a nested negation overrides the root rule");
  });
});

test(".git/info/exclude is honored", () => {
  withProject((root) => {
    write(root, "secret/bin", 512);
    write(root, "shown/bin", 512);
    mkdirSync(join(root, ".git/info"), { recursive: true });
    writeFileSync(join(root, ".git", "info", "exclude"), "secret/\n");
  }, (root) => {
    const rendered = lines(root, root);
    assert.ok(!rendered.some((line) => line.includes("secret")));
    assert.ok(rendered.some((line) => line.includes("shown")));
  });
});

test("a re-include cannot reach inside a pruned directory (git parity)", () => {
  withProject((root) => {
    write(root, "build/out.bin", 100);
    write(root, "build/keep.log", 100);
    writeFileSync(join(root, ".gitignore"), "build/\n!build/keep.log\n");
  }, (root) => {
    const rendered = lines(root, root);
    assert.ok(!rendered.some((line) => line.includes("build")), "the pruned directory takes its contents with it");
  });
});

test("a directory-only rule does not match a same-named file", () => {
  withProject((root) => {
    write(root, "sub/deps/bin.bin", 100);
    write(root, "deps", 123); // a FILE named deps at the root
    writeFileSync(join(root, ".gitignore"), "deps/\n");
  }, (root) => {
    const rendered = lines(root, root);
    assert.ok(!rendered.some((line) => line.includes("deps/")), "the directory named deps is ignored");
    assert.ok(rendered.some((line) => line.trim().startsWith("deps  123B")), "the file named deps survives");
  });
});

test("a leading double-star matches at any depth, root included", () => {
  withProject((root) => {
    write(root, "cache/bin.bin", 100);
    write(root, "src/cache/bin.bin", 200);
    write(root, "src/keep.ts", 512);
    writeFileSync(join(root, ".gitignore"), "**/cache/\n");
  }, (root) => {
    const rendered = lines(root, root);
    assert.ok(!rendered.some((line) => line.includes("cache")), "both cache directories are gone");
    assert.ok(rendered.some((line) => line.includes("keep.ts")));
  });
});

test("a .gitignore above the anchor still governs the anchor's contents", () => {
  withProject((root) => {
    write(root, "src/generated/api.bin", 400);
    write(root, "src/node_modules/pkg/bin.bin", 8192);
    write(root, "src/keep.ts", 512);
    writeFileSync(join(root, ".gitignore"), "src/generated/\nnode_modules/\n");
  }, (root) => {
    const rendered = lines(root, join(root, "src"));
    assert.ok(!rendered.some((line) => /generated|node_modules/.test(line)), "root rules still prune under the anchor");
    assert.ok(rendered.some((line) => line.includes("keep.ts")));
    assert.equal(scanTree(root, join(root, "src")).size, 512, "neither ignored subtree contributes to the aggregate");
  });
});
