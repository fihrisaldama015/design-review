// component-change items: the pure rules only (no database), so this file runs on its own with `node --test`.
import { test } from "node:test";
import assert from "node:assert/strict";
import { decide, publish, summary, needsAnswer, choicesFor } from "../src/reviewLogic.mjs";
import { changeLines, choiceLabel } from "../src/eventLabels.mjs";

const AT = "2026-12-18T10:00:00.000Z";
const id = "component-change:modal-fullscreen";
const item = { id, kind: "component-change", prop: "component", branch: "component/modal-fullscreen" };
const published = () => publish(null, { component: "Modal", sourceHash: "c1", items: [item] }, AT).doc;
const ask = (doc, body) => decide(doc, { version: doc.version, by: "Dina", ...body }, AT);

test("a component-change item needs an answer and starts pending", () => {
  assert.equal(needsAnswer(item), true);
  const doc = published();
  assert.equal(doc.status, "pending");
  assert.deepEqual(doc.neededBy, {});
  assert.equal(summary(doc).unanswered, 1);
});

test("it takes its own three answers, not the removal ones", () => {
  assert.deepEqual(choicesFor(item), ["approve-figma", "approve-code", "needs-change"]);
  const doc = published();
  const bad = ask(doc, { answers: { [id]: "follow-figma" } });
  assert.equal(bad.status, 400);
  assert.match(bad.error, /approve-figma, approve-code, needs-change/);
  const ok = ask(doc, { answers: { [id]: "approve-code" } });
  assert.equal(ok.status, 200);
  assert.equal(ok.doc.status, "answered");
  assert.equal(ok.doc.answers[id], "approve-code");
});

test("a removal item still refuses the component-change answers", () => {
  const removal = { id: "removed-prop:size", kind: "removed-prop", prop: "size" };
  const doc = publish(null, { component: "Select", sourceHash: "r1", items: [removal] }, AT).doc;
  assert.equal(ask(doc, { answers: { [removal.id]: "approve-figma" } }).status, 400);
});

test("needs-change needs a note, but saving the same answer again does not", () => {
  const doc = published();
  const noNote = ask(doc, { answers: { [id]: "needs-change" } });
  assert.equal(noNote.status, 400);
  assert.match(noNote.error, /note/);
  const withNote = ask(doc, { answers: { [id]: "needs-change" }, note: "Keep the navbar visible in full screen." });
  assert.equal(withNote.status, 200);
  assert.equal(withNote.doc.audit.at(-1).note, "Keep the navbar visible in full screen.");
  const again = ask(withNote.doc, { answers: { [id]: "needs-change" } });
  assert.equal(again.status, 200);
  assert.equal(again.doc, withNote.doc); // nothing changed
});

test("a needed-by date is optional, can change on its own, and shows in the summary and the history", () => {
  const doc = published();
  assert.equal(summary(doc).neededBy, null);
  const answered = ask(doc, { answers: { [id]: "approve-figma" } }).doc;
  const dated = ask(answered, { answers: {}, neededBy: { [id]: "2027-01-15" } });
  assert.equal(dated.status, 200);
  assert.equal(dated.doc.neededBy[id], "2027-01-15");
  assert.equal(summary(dated.doc).neededBy, "2027-01-15");
  const entry = dated.doc.audit.at(-1);
  assert.deepEqual(entry.changes, {});
  assert.deepEqual(entry.neededBy, { [id]: "2027-01-15" });
  assert.deepEqual(changeLines(entry.changes, entry.migrateBy, entry.neededBy), ["modal-fullscreen: needed by 2027-01-15"]);
  const cleared = ask(dated.doc, { answers: {}, neededBy: { [id]: null } });
  assert.equal(cleared.doc.neededBy[id], undefined);
  assert.equal(summary(cleared.doc).neededBy, null);
});

test("a needed-by date is refused when malformed or on another kind of item", () => {
  const doc = published();
  assert.equal(ask(doc, { answers: {}, neededBy: { [id]: "15/01/2027" } }).status, 400);
  assert.equal(ask(doc, { answers: {}, neededBy: "2027-01-15" }).status, 400);
  const removal = { id: "removed-prop:size", kind: "removed-prop", prop: "size" };
  const other = publish(null, { component: "Select", sourceHash: "r1", items: [removal] }, AT).doc;
  assert.equal(ask(other, { answers: {}, neededBy: { [removal.id]: "2027-01-15" } }).status, 400);
});

test("a new cycle (the branch changed) drops the answers and the needed-by dates", () => {
  const doc = published();
  const dated = ask(doc, { answers: { [id]: "approve-figma" }, neededBy: { [id]: "2027-01-15" } }).doc;
  const next = publish(dated, { component: "Modal", sourceHash: "c2", items: [item] }, AT).doc;
  assert.equal(next.status, "pending");
  assert.deepEqual(next.answers, {});
  assert.deepEqual(next.neededBy, {});
});

test("the new answers have plain labels", () => {
  assert.equal(choiceLabel("approve-figma"), "Approved, add it to Figma");
  assert.equal(choiceLabel("needs-change"), "Needs a change first");
});
