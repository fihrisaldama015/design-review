import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import request from "supertest";
import { startDb, makeAdmin, makeProject, ORG } from "./helpers.mjs";
import { connect } from "../src/db.mjs";
import { ensureIndexes, User, Membership, Token } from "../src/models.mjs";
import { createApp } from "../src/app.mjs";
import { signSession, hashPassword, newProjectToken } from "../src/auth.mjs";

const env = { SESSION_SECRET: "test-secret", MONGO_URL: "mongodb://unused", ORG_ID: ORG };
let db, app;
before(async () => {
  db = await startDb();
  await connect(db.uri);
  await ensureIndexes();
  app = createApp({ env });
});
after(async () => { await db.stop(); });

let k = 0;
const bearer = (t) => ({ Authorization: `Bearer ${t}` });
const sess = (u) => bearer(signSession(u, env));
const makeMember = async (project, fields = {}) => {
  k += 1;
  const u = await User.create({ orgId: ORG, email: `rv${k}@x.io`, name: `Rev ${k}`, role: "member", passwordHash: await hashPassword("password-12345"), ...fields });
  if (project) await Membership.create({ orgId: ORG, userId: u._id, projectId: project._id });
  return u;
};
const makeTool = async (project) => {
  const { token, hash } = newProjectToken();
  const row = await Token.create({ orgId: ORG, projectId: project._id, label: "t", hash });
  return { token, row };
};
const items = [
  { id: "removed-prop:searchable", kind: "removed-prop", name: "searchable" },
  { id: "added-prop:size", kind: "added-prop", name: "size" },
];
const pub = (over = {}) => ({ component: "Select", sourceHash: "h1", items, ...over });
const url = (p, slug = "select", tail = "") => `/api/v1/projects/${p.key}/reviews/${slug}${tail}`;
const put = (p, t, b = pub(), slug = "select") => request(app).put(url(p, slug)).set(bearer(t)).send(b);

test("publish with token then reviewer reads it", async () => {
  const p = await makeProject();
  const { token } = await makeTool(p);
  const rev = await makeMember(p);
  const res = await put(p, token);
  assert.equal(res.status, 201);
  assert.equal(res.headers["cache-control"], "no-store");
  const get = await request(app).get(url(p)).set(sess(rev));
  assert.equal(get.status, 200);
  assert.equal(get.body.component, "Select");
  assert.equal(get.body.version, 1);
  for (const f of ["_id", "__v", "projectId", "orgId"]) assert.equal(f in get.body, false);
  const list = await request(app).get(`/api/v1/projects/${p.key}/reviews`).set(sess(rev));
  assert.equal(list.body.reviews.length, 1);
  assert.equal(list.body.reviews[0].unanswered, 1);
  assert.equal(list.body.counts.pending, 1);
});

test("token of project A cannot publish to B (403)", async () => {
  const a = await makeProject(), b = await makeProject();
  const { token } = await makeTool(a);
  const res = await put(b, token);
  assert.equal(res.status, 403);
  assert.equal(res.body.error, "No access to this project.");
  const rev = await makeMember(null);
  assert.equal((await request(app).get(url(b)).set(sess(await makeAdmin()))).status, 404);
  void rev;
});

test("revoked token is 401", async () => {
  const p = await makeProject();
  const { token, row } = await makeTool(p);
  row.revokedAt = new Date(); await row.save();
  assert.equal((await put(p, token)).status, 401);
});

test("member without membership is 403", async () => {
  const p = await makeProject();
  const stranger = await makeMember(null);
  const res = await request(app).get(`/api/v1/projects/${p.key}/reviews`).set(sess(stranger));
  assert.equal(res.status, 403);
  assert.equal(res.body.error, "No access to this project.");
});

test("PUT slug must match the component", async () => {
  const p = await makeProject();
  const { token } = await makeTool(p);
  const res = await put(p, token, pub(), "other");
  assert.equal(res.status, 400);
  assert.equal(res.body.error, "component must be set and its slug must equal the URL.");
});

test("reviewer cannot publish or apply, tool cannot decide", async () => {
  const p = await makeProject();
  const { token } = await makeTool(p);
  const rev = await makeMember(p);
  await put(p, token);
  const pu = await request(app).put(url(p)).set(sess(rev)).send(pub());
  assert.equal(pu.status, 403);
  assert.equal(pu.body.error, "Only the project token can publish a review.");
  const ap = await request(app).post(url(p, "select", "/applied")).set(sess(rev));
  assert.equal(ap.status, 403);
  assert.match(ap.body.error, /^Only the project token can/);
  const de = await request(app).post(url(p, "select", "/decision")).set(bearer(token)).send({ version: 1, answers: {} });
  assert.equal(de.status, 403);
});

test("decision records by from the session, ignores body.reviewer", async () => {
  const p = await makeProject();
  const { token } = await makeTool(p);
  const rev = await makeMember(p, { name: "Dina" });
  await put(p, token);
  const res = await request(app).post(url(p, "select", "/decision")).set(sess(rev))
    .send({ version: 1, reviewer: "Mallory", answers: { "removed-prop:searchable": "follow-figma" } });
  assert.equal(res.status, 200);
  assert.equal(res.body.status, "answered");
  assert.equal(res.body.version, 2);
  const last = res.body.audit.at(-1);
  assert.equal(last.by, "Dina");
  assert.equal(last.action, "decided");
});

test("decision edge cases: unknown slug 404, keep-deprecated needs date, applied refuses", async () => {
  const p = await makeProject();
  const { token } = await makeTool(p);
  const rev = await makeMember(p);
  const dec = (slug, b) => request(app).post(url(p, slug, "/decision")).set(sess(rev)).send(b);
  assert.equal((await dec("nope", { version: 1, answers: {} })).status, 404);
  await put(p, token);
  const kd = await dec("select", { version: 1, answers: { "removed-prop:searchable": "keep-deprecated" } });
  assert.equal(kd.status, 400);
  assert.match(kd.body.error, /migrate-by/);
  assert.equal((await dec("select", { version: 1, answers: { "removed-prop:searchable": "keep" } })).status, 200);
  const ap = await request(app).post(url(p, "select", "/applied")).set(bearer(token));
  assert.equal(ap.status, 200);
  assert.equal(ap.body.status, "applied");
  const after = await dec("select", { version: ap.body.version, answers: { "removed-prop:searchable": "follow-figma" } });
  assert.equal(after.status, 409);
  assert.equal(after.body.error, "This review was already applied.");
});

test("concurrent decisions: one 409", async () => {
  const p = await makeProject();
  const { token } = await makeTool(p);
  const dina = signSession(await makeMember(p), env), rudi = signSession(await makeMember(p), env);
  await put(p, token);
  const send = (t) => request(app).post(url(p, "select", "/decision")).set("Authorization", `Bearer ${t}`)
    .send({ version: 1, answers: { "removed-prop:searchable": "follow-figma" } });
  const rs = await Promise.all([send(dina), send(rudi)]);
  assert.deepEqual(rs.map((r) => r.status).sort(), [200, 409]);
  const lose = rs.find((r) => r.status === 409);
  assert.equal(lose.body.error, "Someone else changed this review. Reload and check before saving.");
  assert.equal(lose.body.current.version, 2);
});

test("history lists published and decided, newest first", async () => {
  const p = await makeProject();
  const { token } = await makeTool(p);
  const rev = await makeMember(p, { name: "Dina" });
  await put(p, token);
  await new Promise((r) => setTimeout(r, 5));
  await request(app).post(url(p, "select", "/decision")).set(sess(rev)).send({ version: 1, answers: { "removed-prop:searchable": "keep" } });
  const res = await request(app).get(`/api/v1/projects/${p.key}/history`).set(sess(rev));
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.map((e) => e.action), ["decided", "published"]);
  assert.equal(res.body[0].by, "Dina");
  assert.equal(res.body[0].component, "Select");
  assert.deepEqual(res.body[0].changes, { "removed-prop:searchable": "keep" });
  assert.equal(res.body[1].by, "tool");
});

test("applied needs an answered review and applies once", async () => {
  const p = await makeProject();
  const { token } = await makeTool(p);
  const rev = await makeMember(p);
  const apply = () => request(app).post(url(p, "select", "/applied")).set(bearer(token));
  await put(p, token);
  const early = await apply();
  assert.equal(early.status, 409);
  assert.equal(early.body.error, "The reviewers have not answered every removal yet.");
  await request(app).post(url(p, "select", "/decision")).set(sess(rev)).send({ version: 1, answers: { "removed-prop:searchable": "keep" } });
  assert.equal((await apply()).status, 200);
  const again = await apply();
  assert.equal(again.status, 409);
  assert.equal(again.body.error, "This review was already applied.");
});

test("PUT validates items: no 500 for malformed entries", async () => {
  const p = await makeProject();
  const { token } = await makeTool(p);
  for (const bad of [[1], [{ id: "a" }], [null], "x"]) {
    const res = await put(p, token, pub({ items: bad }));
    assert.equal(res.status, 400);
    assert.equal(res.body.error, "items must be an array of { id, kind, ... }.");
  }
});

test("long reviewer name is truncated, not rejected", async () => {
  const p = await makeProject();
  const { token } = await makeTool(p);
  const rev = await makeMember(p, { name: "N".repeat(120) });
  await put(p, token);
  const res = await request(app).post(url(p, "select", "/decision")).set(sess(rev)).send({ version: 1, answers: { "removed-prop:searchable": "keep" } });
  assert.equal(res.status, 200);
  assert.equal(res.body.audit.at(-1).by.length, 80);
});

// A same-hash republish keeps `version`; the audit length in the write filter must still stop lost updates.
// Racing is not deterministic, so assert the invariant over many rounds: every success left exactly one audit entry.
test("racing writes never lose an audit entry (same-hash republish vs decision, and two republishes)", async () => {
  const p = await makeProject();
  const { token } = await makeTool(p);
  const rev = await makeMember(p);
  let conflicts = 0;
  for (let i = 0; i < 12; i++) {
    const slug = `race-${i}`;
    const body = pub({ component: slug });
    await put(p, token, body, slug);
    const first = i % 2 === 0
      ? [put(p, token, body, slug), request(app).post(url(p, slug, "/decision")).set(sess(rev)).send({ version: 1, answers: { "removed-prop:searchable": "keep" } })]
      : [put(p, token, body, slug), put(p, token, body, slug)];
    const rs = await Promise.all(first);
    const ok = rs.filter((r) => r.status < 300).length;
    conflicts += rs.filter((r) => r.status === 409).length;
    assert.ok(rs.every((r) => r.status < 300 || r.status === 409), JSON.stringify(rs.map((r) => r.status)));
    const doc = (await request(app).get(url(p, slug)).set(sess(rev))).body;
    assert.equal(doc.audit.length, 1 + ok, `round ${i}: ${rs.map((r) => r.status)}`);
  }
  void conflicts;
});

test("a date-only change through the route creates a new audit entry and bumps the version; history shows the date", async () => {
  const p = await makeProject();
  const { token } = await makeTool(p);
  const rev = await makeMember(p, { name: "Dina" });
  await put(p, token);
  const id = "removed-prop:searchable";
  const dec = (v, date) => request(app).post(url(p, "select", "/decision")).set(sess(rev)).send({ version: v, answers: { [id]: "keep-deprecated" }, migrateBy: { [id]: date } });
  const first = await dec(1, "2026-12-01");
  assert.equal(first.status, 200);
  assert.deepEqual(first.body.audit.at(-1).migrateBy, { [id]: "2026-12-01" });
  const second = await dec(first.body.version, "2027-01-15");
  assert.equal(second.status, 200);
  assert.equal(second.body.version, first.body.version + 1);
  assert.equal(second.body.audit.length, first.body.audit.length + 1);
  assert.deepEqual(second.body.audit.at(-1).changes, { [id]: "keep-deprecated" });
  assert.equal(second.body.migrateBy[id], "2027-01-15");
  const same = await dec(second.body.version, "2027-01-15");
  assert.equal(same.body.version, second.body.version);
  const hist = await request(app).get(`/api/v1/projects/${p.key}/history`).set(sess(rev));
  assert.deepEqual(hist.body[0].migrateBy, { [id]: "2027-01-15" });
});

test("decision stores the note and history returns it", async () => {
  const p = await makeProject();
  const { token } = await makeTool(p);
  const rev = await makeMember(p, { name: "Dina" });
  await put(p, token);
  const res = await request(app).post(url(p, "select", "/decision")).set(sess(rev))
    .send({ version: 1, answers: { "removed-prop:searchable": "keep" }, note: "  <b>Figma first</b>  " });
  assert.equal(res.status, 200);
  assert.equal(res.body.audit.at(-1).note, "<b>Figma first</b>");
  const hist = await request(app).get(`/api/v1/projects/${p.key}/history`).set(sess(rev));
  assert.equal(hist.body[0].note, "<b>Figma first</b>");
  assert.deepEqual(hist.body[0].changes, { "removed-prop:searchable": "keep" });
  assert.equal(hist.body[1].note, undefined);
});

test("note too long is 400 through the route", async () => {
  const p = await makeProject();
  const { token } = await makeTool(p);
  const rev = await makeMember(p);
  await put(p, token);
  const res = await request(app).post(url(p, "select", "/decision")).set(sess(rev))
    .send({ version: 1, answers: { "removed-prop:searchable": "keep" }, note: "x".repeat(501) });
  assert.equal(res.status, 400);
  assert.equal(res.body.error, "note must be at most 500 characters.");
  const bad = await request(app).post(url(p, "select", "/decision")).set(sess(rev))
    .send({ version: 1, answers: { "removed-prop:searchable": "keep" }, note: 5 });
  assert.equal(bad.status, 400);
  assert.equal(bad.body.error, "note must be text.");
});

test("list returns the C2 summary fields", async () => {
  const p = await makeProject();
  const { token } = await makeTool(p);
  const rev = await makeMember(p, { name: "Dina" });
  const id = "removed-prop:searchable";
  await put(p, token, pub({ jsxName: "Select", usage: { at: "2026-10-01T00:00:00.000Z", byItem: { [id]: { count: 3, routes: [], uses: [] } } } }));
  const before = await request(app).get(`/api/v1/projects/${p.key}/reviews`).set(sess(rev));
  assert.equal(before.body.reviews[0].lastDecision, null);
  assert.equal(before.body.reviews[0].usageCount, 3);
  assert.equal(before.body.reviews[0].jsxName, "Select");
  await request(app).post(url(p, "select", "/decision")).set(sess(rev))
    .send({ version: 1, answers: { [id]: "keep-deprecated" }, migrateBy: { [id]: "2026-12-01" }, note: "Later" });
  const res = await request(app).get(`/api/v1/projects/${p.key}/reviews`).set(sess(rev));
  const s = res.body.reviews[0];
  assert.equal(s.answered, 1);
  assert.deepEqual(s.choices, ["keep-deprecated"]);
  assert.equal(s.deadline, "2026-12-01");
  assert.equal(s.lastDecision.by, "Dina");
  assert.equal(s.lastDecision.note, "Later");
  assert.equal(s.usageCount, 3);
});

test("history entries carry event and lines and keep the old fields", async () => {
  const p = await makeProject();
  const { token } = await makeTool(p);
  const rev = await makeMember(p, { name: "Dina" });
  await put(p, token);
  await request(app).post(url(p, "select", "/decision")).set(sess(rev)).send({ version: 1, answers: { "removed-prop:searchable": "keep" } });
  const res = await request(app).get(`/api/v1/projects/${p.key}/history`).set(sess(rev));
  const [decided, published] = res.body;
  assert.equal(decided.action, "decided");
  assert.equal(decided.event, "Decision saved");
  assert.equal(decided.kind, "decided");
  assert.deepEqual(decided.lines, ["searchable: Keep it"]);
  assert.deepEqual(decided.changes, { "removed-prop:searchable": "keep" });
  assert.equal(decided.by, "Dina");
  assert.equal(published.event, "Sent for review");
  assert.equal(published.kind, "published");
  assert.deepEqual(published.lines, []);
});

test("a draft-changed item needs an answer like a removal (follow-figma, keep, keep-deprecated with a date)", async () => {
  const p = await makeProject();
  const { token } = await makeTool(p);
  const rev = await makeMember(p);
  const id = "draft-changed:look";
  const body = pub({ component: "Drawer", sourceHash: "d1", figmaNode: null, items: [{ id, kind: "draft-changed", prop: "look", source: "manual" }] });
  const res = await put(p, token, body, "drawer");
  assert.equal(res.status, 201);
  assert.equal(res.body.status, "pending");
  const dec = (answers, migrateBy, version = 1) => request(app).post(url(p, "drawer", "/decision")).set(sess(rev)).send({ version, answers, migrateBy });
  assert.equal((await dec({ [id]: "keep-deprecated" })).status, 400); // needs a date
  const ok = await dec({ [id]: "follow-figma" });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.status, "answered");
  assert.equal(ok.body.answers[id], "follow-figma");
  const list = await request(app).get(`/api/v1/projects/${p.key}/reviews`).set(sess(rev));
  assert.equal(list.body.reviews[0].unanswered, 0);
});

test("an added-prop item still cannot be answered", async () => {
  const p = await makeProject();
  const { token } = await makeTool(p);
  const rev = await makeMember(p);
  await put(p, token);
  const res = await request(app).post(url(p, "select", "/decision")).set(sess(rev)).send({ version: 1, answers: { "added-prop:size": "keep" } });
  assert.equal(res.status, 400);
});

test("an own-component item (no Figma counterpart) needs an answer: approve, keep, or replace by a date", async () => {
  const p = await makeProject();
  const { token } = await makeTool(p);
  const rev = await makeMember(p);
  const id = "own-component:component";
  const res = await put(p, token, pub({ component: "Wizard Header", sourceHash: "o1", figmaNode: null, items: [{ id, kind: "own-component", prop: "component", source: "own" }] }), "wizard-header");
  assert.equal(res.status, 201);
  assert.equal(res.body.status, "pending");
  const dec = (answers, migrateBy) => request(app).post(url(p, "wizard-header", "/decision")).set(sess(rev)).send({ version: 1, answers, migrateBy });
  assert.equal((await dec({ [id]: "keep-deprecated" })).status, 400); // replacing it needs a date
  const ok = await dec({ [id]: "keep" });
  assert.equal(ok.status, 200);
  assert.equal(ok.body.status, "answered");
});
