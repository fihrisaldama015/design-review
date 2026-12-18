import { test } from "node:test";
import assert from "node:assert/strict";
import { publish, remove } from "../src/reviewLogic.mjs";
import { eventKind, eventLabel } from "../src/eventLabels.mjs";

const at = "2026-12-18T00:00:00.000Z";
const body = { component: "Button tone", sourceHash: "h1", items: [{ id: "own-component", kind: "own-component" }] };
const first = () => publish(null, body, at).doc;

test("remove marks the review deleted and adds one audit entry with who and why", () => {
  const r = remove(first(), { by: "tool", note: "Republished as a component change" }, at);
  assert.equal(r.ok, true);
  assert.deepEqual(r.doc.deleted, { at, by: "tool" });
  assert.deepEqual(r.doc.audit.at(-1), { at, by: "tool", action: "deleted", note: "Republished as a component change" });
});

test("remove needs a name, and a deleted review cannot be deleted again", () => {
  assert.equal(remove(first(), { by: "" }, at).status, 400);
  const gone = remove(first(), { by: "tool" }, at).doc;
  assert.equal(remove(gone, { by: "tool" }, at).status, 404);
});

test("publishing a deleted review again starts a new cycle, even with the same source", () => {
  const gone = remove(first(), { by: "tool" }, at).doc;
  const again = publish(gone, body, at).doc;
  assert.equal(again.deleted, null);
  assert.equal(again.audit.at(-1).action, "published (new cycle)");
  assert.equal(again.version, gone.version + 1);
});

test("the history labels a deleted entry", () => {
  assert.equal(eventLabel("deleted"), "Review deleted");
  assert.equal(eventKind("deleted"), "deleted");
});
