import "./agent-reminder.mjs";
import assert from "node:assert/strict";
import test from "node:test";

import { appendFooter, footerOfParts, stripFooterParts, withoutResultFooter } from "../dist/domain/state-footer.js";
import { flattenEntry } from "../dist/domain/dump.js";
import { collectCollapseBodyEntries } from "../dist/runtime/collapse-log.js";
import { ephemeralPartsOf } from "../dist/runtime/collapse.js";
import { contextResultText, promptItemsOf, transcriptResultText } from "../dist/ui/prompt-handles.js";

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
  assert.equal(promptItemsOf([{ id: 2, kind: "r", model: [plain] }], "g")[0].item.text, text);
  assert.equal(flattenEntry({ kind: "r", id: 2, model: [plain] }).body, text);
  assert.equal(contextResultText(plain.content, undefined), text);
  assert.equal(transcriptResultText(plain.content, undefined), text);
  assert.equal(footerOfParts(plain.content, { details: undefined }), undefined);
});
