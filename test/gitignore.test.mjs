import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { ProjectFiles } from "../dist/runtime/project-files.js";
import { listing } from "./tree-help.mjs";

const write = (root, rel, bytes) => {
  const full = join(root, rel);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, Buffer.alloc(bytes));
};

/** A project that `build` fills, and its files as the Tree lists them. */
const project = (t, build) => {
  const root = mkdtempSync(join(tmpdir(), "carto-ignore-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  build(root);
  return { root, rendered: listing(root).lines };
};

test("anchored and basename patterns respect depth and later negations", (t) => {
  const { rendered } = project(t, (root) => {
    write(root, "dist/a.bin", 100);
    write(root, "src/dist/b.bin", 200);
    write(root, "drop.log", 10);
    write(root, "src/deep/b.log", 20);
    write(root, "keep.log", 10);
    write(root, "src/keep.ts", 512);
    writeFileSync(join(root, ".gitignore"), "/dist/\n*.log\n!keep.log\n");
  });
  assert.ok(!rendered.some((line) => /^ {2}dist\//.test(line)), "the anchored root directory is pruned");
  assert.ok(rendered.some((line) => /^ {4}dist\//.test(line)), "src/dist survives an anchor at the root");
  assert.ok(!rendered.some((line) => /drop\.log|b\.log/.test(line)), "basename patterns apply at every depth");
  assert.ok(rendered.some((line) => line.includes("keep.log")), "the later negation re-includes the file");
  assert.ok(rendered.some((line) => line.includes("keep.ts")));
});

test("a nested .gitignore governs only its own subtree", (t) => {
  const { rendered } = project(t, (root) => {
    write(root, "gen/top.bin", 100);
    write(root, "src/gen/nested.bin", 200);
    write(root, "src/keep.ts", 512);
    write(root, "drop.bak", 10);
    write(root, "src/keep.bak", 10);
    writeFileSync(join(root, ".gitignore"), "*.bak\n");
    writeFileSync(join(root, "src", ".gitignore"), "gen/\n!keep.bak\n");
  });
  assert.ok(rendered.some((line) => line.trim().startsWith("gen/  100B")), "the root gen is outside the src/.gitignore");
  assert.ok(!rendered.some((line) => line.includes("nested.bin")), "src/gen is pruned by src/.gitignore");
  assert.ok(!rendered.some((line) => line.includes("drop.bak")));
  assert.ok(rendered.some((line) => line.includes("keep.bak")), "a nested negation overrides the root rule");
});

test(".git/info/exclude is honored", (t) => {
  const { rendered } = project(t, (root) => {
    write(root, "secret/bin", 512);
    write(root, "shown/bin", 512);
    mkdirSync(join(root, ".git/info"), { recursive: true });
    writeFileSync(join(root, ".git", "info", "exclude"), "secret/\n");
  });
  assert.ok(!rendered.some((line) => line.includes("secret")));
  assert.ok(rendered.some((line) => line.includes("shown")));
});

test("a re-include cannot reach inside a pruned directory (git parity)", (t) => {
  const { rendered } = project(t, (root) => {
    write(root, "build/out.bin", 100);
    write(root, "build/keep.log", 100);
    writeFileSync(join(root, ".gitignore"), "build/\n!build/keep.log\n");
  });
  assert.ok(!rendered.some((line) => line.includes("build")), "the pruned directory takes its contents with it");
});

test("a directory-only rule does not match a same-named file", (t) => {
  const { rendered } = project(t, (root) => {
    write(root, "sub/deps/bin.bin", 100);
    write(root, "deps", 123); // a FILE named deps at the root
    writeFileSync(join(root, ".gitignore"), "deps/\n");
  });
  assert.ok(!rendered.some((line) => line.includes("deps/")), "the directory named deps is ignored");
  assert.ok(rendered.some((line) => line.trim().startsWith("deps  123B")), "the file named deps survives");
});

test("a leading double-star matches at any depth, root included", (t) => {
  const { rendered } = project(t, (root) => {
    write(root, "cache/bin.bin", 100);
    write(root, "src/cache/bin.bin", 200);
    write(root, "src/keep.ts", 512);
    writeFileSync(join(root, ".gitignore"), "**/cache/\n");
  });
  assert.ok(!rendered.some((line) => line.includes("cache")), "both cache directories are gone");
  assert.ok(rendered.some((line) => line.includes("keep.ts")));
});

test("a folder read by itself is under the rules of the folders above it, and what they ignore counts nothing", (t) => {
  const { root } = project(t, (root) => {
    write(root, "src/generated/api.bin", 400);
    write(root, "src/node_modules/pkg/bin.bin", 8192);
    write(root, "src/lib/generated/own.bin", 100);
    write(root, "src/keep.ts", 512);
    writeFileSync(join(root, ".gitignore"), "src/generated/\nnode_modules/\n");
  });
  const files = new ProjectFiles(root);
  files.readNow([join(root, "src"), join(root, "src/lib"), join(root, "src/generated")]);
  const names = (folder) => files.folder(join(root, folder)).entries.map((entry) => entry.name);
  assert.deepEqual(names("src"), ["lib", "keep.ts"]);
  assert.deepEqual(names("src/lib"), ["generated"], "a pattern with a slash in it starts at its own file");
  assert.deepEqual(names("src/generated"), [], "all of an ignored folder is ignored");
  assert.equal(listing(root).files.total(join(root, "src")).bytes, 612);
});
