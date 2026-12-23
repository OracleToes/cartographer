import assert from "node:assert/strict";
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { applyWrite } from "../dist/domain/brain.js";
import { staleAtlasNodeIds } from "../dist/domain/freshness.js";
import { emptyBrain } from "../dist/domain/records.js";
import { openBrain } from "../dist/runtime/brain-store.js";
import { refreshFreshness } from "../dist/runtime/collapse.js";

const at = (n) => 1_700_000_000_000 + n * 1_000;

test("a node is stale when a file it names is newer than the node, or missing; a link to a record says nothing", () => {
  const node = (id, attachments) => ({ id, title: "t", text: "c", links: [], attachments, createdAt: at(1), updatedAt: at(1) });
  let brain = emptyBrain();
  for (const each of [node("a1", [{ kind: "file", path: "cited.md" }]), node("a2", [{ kind: "record", id: "l1" }])]) brain = applyWrite(brain, { kind: "atlas.upsert", node: each }, at(1));
  assert.deepEqual(staleAtlasNodeIds(brain, () => at(1) - 10_000), []);
  assert.deepEqual(staleAtlasNodeIds(brain, (path) => (path === "cited.md" ? at(1) + 10_000 : at(1))), ["a1"]);
  assert.deepEqual(staleAtlasNodeIds(brain, () => null), ["a1"]);
});

test("a refresh at rebuild marks drifted nodes stale and clears fresh ones; handles survive", async () => {
  const directory = mkdtempSync(join(tmpdir(), "carto-brain-"));
  try {
    const cited = join(directory, "cited.md");
    writeFileSync(cited, "content");
    utimesSync(cited, new Date(at(1) - 10_000), new Date(at(1) - 10_000));
    const store = await openBrain(join(directory, "brain.sqlite"));
    await store.apply(
      {
        kind: "atlas.upsert",
        node: { id: "a1", title: "t", text: "c", links: [], attachments: [{ kind: "file", path: cited }], createdAt: at(1), updatedAt: at(1) },
      },
      at(1),
    );
    const handleBefore = (await store.read()).handles.entries.find((entry) => entry.id === "a1")?.handle;

    // The file drifts after the entry was written.
    writeFileSync(cited, "newer content");
    utimesSync(cited, new Date(at(2)), new Date(at(2)));

    const refreshed = await refreshFreshness(directory, await store.read(), store.apply.bind(store), at(2));
    assert.equal(refreshed.atlas[0].stale, true);
    assert.equal(refreshed.handles.entries.find((entry) => entry.id === "a1")?.handle, handleBefore);

    // The next refresh clears the persisted mark when the attachment is fresh again.
    utimesSync(cited, new Date(at(1) - 10_000), new Date(at(1) - 10_000));
    const fresh = await refreshFreshness(directory, await store.read(), store.apply.bind(store), at(3));
    assert.equal(fresh.atlas[0].stale, undefined);
    assert.equal(fresh.handles.entries.find((entry) => entry.id === "a1")?.handle, handleBefore);
    await store.close();
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
