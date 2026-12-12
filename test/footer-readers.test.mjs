import "./agent-reminder.mjs";
import assert from "node:assert/strict";
import test from "node:test";

import { appendFooter, footerOfParts, stripFooterParts, withoutResultFooter } from "../dist/domain/state-footer.js";
import { flattenEntry } from "../dist/domain/dump.js";
import { collectCollapseBodyEntries } from "../dist/runtime/collapse-log.js";
import { ephemeralPartsOf } from "../dist/runtime/collapse.js";
import { orderToolResults } from "../node_modules/@earendil-works/pi-durable/dist/harness/context.js";
import { contextResultText, promptItemsOf, transcriptResultText, wireOrdered } from "../dist/ui/prompt-handles.js";

const footer = "<carto-state-delta>\ncontext fill: ~10%\n</carto-state-delta>";
const FOOTED = { cartoFooter: { version: 4 } };
const message = (content, details = FOOTED) => ({ role: "toolResult", toolCallId: "c1", toolName: "read", isError: false, timestamp: 1, content, ...(details === undefined ? {} : { details }) });

test("footer readers: stripping is per part, drops a footer-only part, and leaves other content alone", () => {
  const parts = [{ type: "text", text: "a" }, { type: "image", data: "x", mimeType: "image/png" }, { type: "text", text: `b\n${footer}` }];
  assert.deepEqual(stripFooterParts(parts, { details: FOOTED }), [{ type: "text", text: "a" }, parts[1], { type: "text", text: "b" }]);
  assert.deepEqual(stripFooterParts([{ type: "text", text: "a" }, { type: "text", text: footer }], { details: FOOTED }), [{ type: "text", text: "a" }]);
  const plain = [{ type: "text", text: "a" }];
  assert.equal(stripFooterParts(plain), plain);
  assert.equal(footerOfParts(parts), footer);
  assert.equal(appendFooter("b", footer), `b\n${footer}`);
  assert.equal(appendFooter("", footer), footer);
  const copy = withoutResultFooter(message([{ type: "text", text: `x\n${footer}` }], { cartoFooter: {}, other: 1 }));
  assert.deepEqual(copy.details, { other: 1 });
  assert.equal(copy.content[0].text, "x");
});

test("footer readers: a swept footer-carrying result has no footer in its text or restore payload", () => {
  const entry = { kind: "r", model: [message([{ type: "text", text: `file body\n${footer}` }], { cartoFooter: { version: 4 } })] };
  const [part] = ephemeralPartsOf(entry, "read");
  assert.equal(part.value.text, "file body");
  assert.equal(part.value.kind, "readResult");
  assert.deepEqual(ephemeralPartsOf({ kind: "r", model: [message([{ type: "text", text: footer }])] }, "bash"), [], "a footer alone is not content");
});

test("footer readers: pinning a result takes the content without the footer", () => {
  const entries = [
    { id: 1, kind: "a", model: [{ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: { path: "f" } }], stopReason: "toolUse", timestamp: 1 }], partKeys: ["c0"] },
    { id: 2, kind: "r", model: [message([{ type: "text", text: `body\n${footer}` }])] },
  ];
  const item = promptItemsOf(entries, "g").find((candidate) => candidate.kind === "result");
  assert.equal(item.item.text, "body");
});

test("footer readers: the session dump and the collapse log name the footer instead of repeating it", () => {
  const entry = { kind: "r", id: 2, model: [message([{ type: "text", text: `body\n${footer}` }])] };
  assert.equal(flattenEntry(entry).body, "body\n[state footer omitted]");
  const [logged] = collectCollapseBodyEntries([entry]);
  assert.ok(!logged.body.includes("carto-state-delta"));
});

test("footer readers: the Context view and transcript card show a result without its footer", () => {
  const image = { type: "image", data: "x", mimeType: "image/png" };
  const content = [{ type: "text", text: "a" }, image, { type: "text", text: `b\n${footer}` }];
  assert.equal(contextResultText(content, FOOTED), "a\nb\n[image]");
  assert.equal(transcriptResultText(content, FOOTED), "a\n[image]b");
  assert.equal(contextResultText([{ type: "text", text: `a\n${footer}` }], FOOTED), "a");
  assert.equal(transcriptResultText(`a\n${footer}`, FOOTED), "a");
  assert.equal(transcriptResultText([{ type: "text", text: footer }], FOOTED), "");
});

test("footer readers: a result without a footer snapshot keeps footer-shaped output (a cat of a fixture)", () => {
  const text = `fixture\n${footer}`;
  const plain = message([{ type: "text", text }], {});
  assert.equal(withoutResultFooter(plain), plain);
  assert.equal(ephemeralPartsOf({ kind: "r", model: [plain] }, "bash")[0].value.text, text);
  const asked = { id: 1, kind: "a", model: [{ role: "assistant", content: [{ type: "toolCall", id: "c1", name: "read", arguments: {} }], timestamp: 1 }] };
  assert.equal(promptItemsOf([asked, { id: 2, kind: "r", model: [plain] }], "g").find((i) => i.kind === "result").item.text, text);
  assert.equal(flattenEntry({ kind: "r", id: 2, model: [plain] }).body, text);
  assert.equal(contextResultText(plain.content, undefined), text);
  assert.equal(transcriptResultText(plain.content, undefined), text);
  assert.equal(footerOfParts(plain.content, { details: undefined }), undefined);
});

test("a round's results are numbered in call order, not in the order they were committed", () => {
  const assistant = { role: "assistant", content: ["a", "b", "c"].map((id) => ({ type: "toolCall", id, name: "bash", arguments: {} })) };
  const result = (id) => ({ role: "toolResult", toolCallId: id, content: [{ type: "text", text: `out ${id}` }] });
  const entries = [{ id: 1, model: [assistant] }, { id: 2, model: [result("b")] }, { id: 3, model: [result("c")] }, { id: 4, model: [result("a")] }];
  const items = promptItemsOf(entries, "g");
  assert.deepEqual(items.filter((i) => i.kind === "result").map((i) => i.item.text), ["out a", "out b", "out c"]);
});

// A differential test against pi-durable's own ordering (a deep import, test-only: the function is not exported).
test("wireOrdered sends the same messages as pi-durable's orderToolResults, over many commit orders with an omitted, a missing and a duplicate result", () => {
  const assistant = (ids, at) => ({ role: "assistant", content: ids.map((id) => ({ type: "toolCall", id, name: "bash", arguments: {} })), timestamp: at });
  const result = (id, tag = "") => ({ role: "toolResult", toolCallId: id, toolName: "bash", content: [{ type: "text", text: `out ${id}${tag}` }], isError: false, timestamp: 9 });
  const user = { role: "user", content: "hi", timestamp: 0 };
  const permutations = (list) => list.length < 2 ? [list] : list.flatMap((x, i) => permutations([...list.slice(0, i), ...list.slice(i + 1)]).map((rest) => [x, ...rest]));
  let cases = 0;
  for (const order of permutations(["a", "b", "c"])) {
    for (const variant of ["plain", "omitted", "missing", "duplicate", "unmatched", "interleaved"]) {
      let ids = order;
      if (variant === "missing") ids = order.slice(1);
      const results = ids.map((id) => ({ id, model: [result(id)] }));
      if (variant === "omitted") results[0] = { id: results[0].id, model: [] };
      const entries = [{ id: 1, model: [user] }, { id: 2, model: [assistant(["a", "b", "c"], 1)] }];
      let n = 3;
      for (const r of results) entries.push({ id: n++, model: r.model });
      if (variant === "duplicate") entries.push({ id: n++, model: [result(order[0], " again")] });
      if (variant === "unmatched") entries.push({ id: n++, model: [result("zz")] });
      if (variant === "interleaved") entries.splice(3, 0, { id: 99, model: [{ role: "user", content: "mid", timestamp: 2 }] });
      entries.push({ id: n++, model: [assistant(["d"], 3)] }, { id: n++, model: [result("d")] });
      const wire = orderToolResults(entries.flatMap((e) => e.model));
      const mine = wireOrdered(entries).flatMap((e) => e.model);
      assert.deepEqual(mine, wire, `${order.join("")} ${variant}`);
      cases += 1;
    }
  }
  assert.equal(cases, 36);
});

test("handles number a round's results in wire order even with an omitted one finishing first", () => {
  const assistant = { role: "assistant", content: ["a", "b", "c"].map((id) => ({ type: "toolCall", id, name: "bash", arguments: {} })), timestamp: 1 };
  const result = (id) => ({ role: "toolResult", toolCallId: id, content: [{ type: "text", text: `out ${id}` }] });
  const entries = [{ id: 1, model: [assistant] }, { id: 2, model: [] }, { id: 3, model: [result("b")] }, { id: 4, model: [result("a")] }];
  const texts = promptItemsOf(entries, "g").filter((i) => i.kind === "result").map((i) => i.item.text);
  assert.equal(texts[0], "out a");
  assert.equal(texts[1], "out b");
  assert.match(texts[2], /unavailable/);
});
