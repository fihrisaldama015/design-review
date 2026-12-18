// Pure review rules. Copied verbatim into design-review/server/src/reviewLogic.mjs; change both.
// No imports, no I/O: every function takes the current document and an ISO time `at`, and returns
//   { ok: true, status: 200|201, doc } | { ok: false, status: 400|409, error, current? }
export const CHOICES = ["follow-figma", "keep-deprecated", "keep"];
// A "component-change" item (a developer changed a shared component in a component/<name> branch) has answers of its own:
// approve it and add it to Figma, approve it for the code only (Figma does not need it now), or ask for a change (the note says
// what; the developer fixes it in component/<name>-fix). It has no migrate-by date, only an optional needed-by date.
export const CHANGE_CHOICES = ["approve-figma", "approve-code", "needs-change"];
export const choicesFor = (i) => (i?.kind === "component-change" ? CHANGE_CHOICES : CHOICES);
export const slug = (s) => String(s).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

// The items that need a reviewer's answer: a removal (code has it, Figma does not) and a "draft-changed" item (the look of a
// component differs from its draft: from Figma, or from a request made by hand) and an "own-component" item (a shared component that has
// no Figma counterpart: approve it for Figma, keep it as our own, or replace it) and a "component-change" item (see CHANGE_CHOICES).
// Everything else is a note or a safe addition.
export const needsAnswer = (i) => String(i?.kind ?? "").startsWith("removed") || ["draft-changed", "own-component", "component-change"].includes(i?.kind);
const askable = (d) => d.items.filter(needsAnswer);
// "code-only": a prop only the code has and that is not about the look. No decision, listed in the designer notes.
const codeOnly = (d) => d.items.filter((i) => i.kind === "code-only");
const unanswered = (d) => askable(d).filter((i) => !d.answers?.[i.id]).map((i) => i.id);
export const statusOf = (d) => (d.status === "applied" ? "applied" : unanswered(d).length ? "pending" : "answered");
// The audit entries of the current Figma cycle: after the last "published..." or "Figma changed..." entry ("republished" is not a marker).
export function currentCycleAudit(audit) {
  const a = Array.isArray(audit) ? audit : [];
  let at = -1;
  a.forEach((e, n) => { if (/^(published|Figma changed)/.test(String(e?.action ?? ""))) at = n; });
  return a.slice(at + 1);
}
const decisions = (d) => currentCycleAudit(d.audit).filter((a) => a.action === "decided");
const answeredIds = (d) => askable(d).filter((i) => d.answers?.[i.id]).map((i) => i.id);
function lastDecision(d) {
  const a = decisions(d).at(-1);
  return a ? { by: a.by, at: a.at, ...(a.note ? { note: a.note } : {}) } : null;
}
function deadline(d) {
  const dates = askable(d).filter((i) => d.answers?.[i.id] === "keep-deprecated").map((i) => d.migrateBy?.[i.id]).filter((x) => typeof x === "string" && /^\d{4}-\d{2}-\d{2}$/.test(x)).sort();
  return dates[0] ?? null;
}
// The earliest needed-by date of the review's component changes (set by a reviewer, usually the product owner), else null.
function neededBy(d) {
  const dates = askable(d).map((i) => d.neededBy?.[i.id]).filter((x) => typeof x === "string" && DATE.test(x)).sort();
  return dates[0] ?? null;
}
function usageCount(d) {
  const by = d.usage?.byItem;
  return by && typeof by === "object" ? askable(d).reduce((n, i) => n + (Number(by[i.id]?.count) || 0), 0) : null;
}
export const summary = (d) => ({ slug: slug(d.component), component: d.component, status: d.status, removals: askable(d).length, unanswered: unanswered(d).length, additions: d.items.length - askable(d).length - codeOnly(d).length, codeOnly: codeOnly(d).length, figmaNode: d.figmaNode, readAt: d.readAt, updatedAt: d.updatedAt, version: d.version,
  jsxName: d.jsxName ?? null, answered: answeredIds(d).length, choices: [...new Set(answeredIds(d).map((id) => d.answers?.[id]))].sort(), lastDecision: lastDecision(d), deadline: deadline(d), neededBy: neededBy(d), usageCount: usageCount(d) });

const fail = (status, error, extra = {}) => ({ ok: false, status, error, ...extra });
const done = (doc, status = 200) => ({ ok: true, status, doc });
const HISTORY_MAX = 50;
export const PREVIEW = /^(https:\/\/\S|http:\/\/localhost(?:[:/?#]|$))/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const NOTE_MAX = 500;

export function publish(prev, body, at) {
  const b = body ?? {};
  if (!b.component) return fail(400, "component is required.");
  if (!Array.isArray(b.items) || !b.sourceHash) return fail(400, "items (array) and sourceHash are required.");
  if (b.previewUrl != null && !(typeof b.previewUrl === "string" && PREVIEW.test(b.previewUrl))) return fail(400, "previewUrl must start with https:// or http://localhost.");
  const base = { component: b.component, jsxName: b.jsxName ?? null, storybookUrl: b.storybookUrl ?? null, storyId: b.storyId ?? null, figmaFileKey: b.figmaFileKey ?? null, figmaNode: b.figmaNode ?? null, figmaPage: b.figmaPage ?? null, code: b.code ?? null, readAt: b.readAt ?? null, sourceHash: b.sourceHash, items: b.items, usage: b.usage ?? null, previewUrl: b.previewUrl ?? null };
  let usageHistory = prev?.usageHistory ?? [];
  if (b.usage?.byItem && typeof b.usage.byItem === "object") {
    const counts = Object.fromEntries(Object.entries(b.usage.byItem).map(([id, u]) => [id, Number(u?.count ?? 0)]));
    usageHistory = [...usageHistory, { at: b.usage.at ?? at, counts }].slice(-HISTORY_MAX);
  }
  let next;
  if (prev && prev.sourceHash === b.sourceHash && prev.status !== "applied" && !prev.deleted) {
    next = { ...prev, ...base, usageHistory, updatedAt: at, audit: [...prev.audit, { at, by: "tool", action: "republished (same Figma state, answers kept)" }] };
  } else {
    // A deleted review that is published again starts a new cycle (its old answers belong to the deleted one).
    const why = !prev ? "published" : prev.status === "applied" || prev.deleted ? "published (new cycle)" : "Figma changed: earlier answers dropped";
    next = { ...base, answers: {}, migrateBy: {}, neededBy: {}, deleted: null, status: "pending", version: (prev?.version ?? 0) + 1, createdAt: prev?.createdAt ?? at, updatedAt: at, usageHistory, audit: [...(prev?.audit ?? []), { at, by: "tool", action: why }] };
  }
  next.status = statusOf(next);
  return done(next, prev ? 200 : 201);
}

export function decide(doc, { answers, migrateBy = {}, neededBy: needed = {}, version, by, note } = {}, at) {
  if (typeof by !== "string" || !by.trim() || by.length > 80) return fail(400, "reviewer (a name, up to 80 characters) is required.");
  if (!answers || typeof answers !== "object") return fail(400, "answers must be an object { itemId: choice }.");
  if (needed == null || typeof needed !== "object") return fail(400, "neededBy must be an object { itemId: date }.");
  if (note != null && typeof note !== "string") return fail(400, "note must be text.");
  const text = (note ?? "").trim();
  if (text.length > NOTE_MAX) return fail(400, `note must be at most ${NOTE_MAX} characters.`);
  if (doc.status === "applied") return fail(409, "This review was already applied.", { current: doc });
  if (version !== doc.version) return fail(409, "Someone else changed this review. Reload and check before saving.", { current: doc });
  const valid = new Map(askable(doc).map((i) => [i.id, i]));
  for (const [id, choice] of Object.entries(answers)) {
    if (!valid.has(id)) return fail(400, `Unknown item "${id}": this item does not need an answer.`);
    const allowed = choicesFor(valid.get(id));
    if (choice !== null && !allowed.includes(choice)) return fail(400, `Choice for "${id}" must be one of ${allowed.join(", ")}.`);
    if (choice === "keep-deprecated" && !DATE.test(String(migrateBy?.[id] ?? ""))) return fail(400, `Choose a migrate-by date for "${id}".`);
    // A note only when the answer becomes needs-change: saving the same answers again (the page sends them all) needs none.
    if (choice === "needs-change" && doc.answers?.[id] !== "needs-change" && !text) return fail(400, `Write in the note what needs to change for "${id}".`);
  }
  for (const [id, date] of Object.entries(needed)) {
    if (valid.get(id)?.kind !== "component-change") return fail(400, `Only a component change has a needed-by date ("${id}").`);
    if (date !== null && !DATE.test(String(date))) return fail(400, `The needed-by date for "${id}" must be YYYY-MM-DD.`);
  }
  const merged = { ...doc.answers };
  const dates = { ...(doc.migrateBy ?? {}) };
  const changes = {};
  const changedDates = {};
  for (const [id, choice] of Object.entries(answers)) {
    if (choice === null) {
      if (merged[id]) { delete merged[id]; changes[id] = null; }
      delete dates[id];
    } else {
      if (merged[id] !== choice || (choice === "keep-deprecated" && dates[id] !== migrateBy[id])) { changes[id] = choice; if (choice === "keep-deprecated") changedDates[id] = migrateBy[id]; }
      merged[id] = choice;
      if (choice === "keep-deprecated") dates[id] = migrateBy[id]; else delete dates[id];
    }
  }
  const neededDates = { ...(doc.neededBy ?? {}) };
  const changedNeeded = {};
  for (const [id, date] of Object.entries(needed)) {
    if (date === null) {
      if (neededDates[id]) { delete neededDates[id]; changedNeeded[id] = null; }
    } else if (neededDates[id] !== date) {
      neededDates[id] = date;
      changedNeeded[id] = date;
    }
  }
  if (!Object.keys(changes).length && !Object.keys(changedNeeded).length) return done(doc);
  const next = { ...doc, answers: merged, migrateBy: dates, neededBy: neededDates, version: doc.version + 1, updatedAt: at, audit: [...doc.audit, { at, by: by.trim(), action: "decided", changes, ...(text ? { note: text } : {}), ...(Object.keys(changedDates).length ? { migrateBy: changedDates } : {}), ...(Object.keys(changedNeeded).length ? { neededBy: changedNeeded } : {}) }] };
  next.status = statusOf(next);
  return done(next);
}

export function markApplied(doc, at) {
  return done({ ...doc, status: "applied", version: doc.version + 1, updatedAt: at, audit: [...doc.audit, { at, by: "tool", action: "applied" }] });
}

/**
 * Deletes a review softly: it leaves the list and every route answers 404, but the document and its audit stay, so the
 * history still shows it and who deleted it. Publishing the same component again starts a new cycle.
 */
export function remove(doc, { by, note } = {}, at) {
  if (typeof by !== "string" || !by.trim() || by.length > 80) return fail(400, "who deletes it (a name, up to 80 characters) is required.");
  if (note != null && typeof note !== "string") return fail(400, "note must be text.");
  const text = (note ?? "").trim();
  if (text.length > NOTE_MAX) return fail(400, `note must be at most ${NOTE_MAX} characters.`);
  if (doc.deleted) return fail(404, "No such review.");
  return done({ ...doc, deleted: { at, by }, updatedAt: at, audit: [...doc.audit, { at, by, action: "deleted", ...(text ? { note: text } : {}) }] });
}
