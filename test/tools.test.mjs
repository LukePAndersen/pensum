import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildServer, createDeps } from "../dist/server.js";
import { DAY, HOUR, ORIGIN, baseConfig, iso, mockFetch } from "./helpers.mjs";

let mock;
afterEach(() => mock?.restore());

async function connect(config) {
  const server = buildServer(createDeps(config));
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const call = async (client, name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return { ...r, data: r.structuredContent ?? null };
};

function fixtures() {
  const now = Date.now();
  const courses = [
    { id: 1, name: "Statistics", course_code: "STAT-1", term: { name: "Spring" } },
    { id: 2, name: "No-term course", course_code: "X-2", term: null },
    { id: 3, name: "Sandbox", course_code: "SBX", term: { name: "Sandbox Term" } },
  ];
  const a1 = [
    { id: 10, name: "Auto zeroed reading", due_at: iso(now - DAY), lock_at: null, points_possible: 5, html_url: "/courses/1/assignments/10", submission: { workflow_state: "graded", submitted_at: iso(now - DAY + 20_000), score: 0, grader_id: -3 } },
    { id: 11, name: "Turned in", due_at: iso(now + 2 * DAY), points_possible: 10, html_url: `${ORIGIN}/courses/1/assignments/11`, submission: { workflow_state: "submitted", submitted_at: iso(now - HOUR) } },
    { id: 12, name: "Zero point check-in", due_at: iso(now + DAY), points_possible: 0, html_url: `${ORIGIN}/courses/1/assignments/12`, submission: { workflow_state: "unsubmitted" } },
    {
      id: 13,
      name: "Discussion",
      due_at: null,
      points_possible: 10,
      html_url: `${ORIGIN}/courses/1/discussion_topics/5`,
      checkpoints: [
        { tag: "reply_to_topic", due_at: iso(now + 2 * DAY), points_possible: 5 },
        { tag: "reply_to_entry", due_at: iso(now + 4 * DAY), points_possible: 5 },
      ],
      submission: { workflow_state: "unsubmitted", sub_assignment_submissions: [] },
    },
  ];
  return mockFetch((url) => {
    const p = url.pathname;
    if (p === "/api/v1/courses") return { body: courses };
    if (p === "/api/v1/courses/1/assignments") return { body: a1 };
    if (p === "/api/v1/courses/2/assignments") return { status: 500, body: { errors: [{ message: "internal" }] } };
    if (p === "/api/v1/courses/3/assignments") return { body: [] };
    if (p === "/api/v1/users/self/profile") return { body: { id: 7, name: "Test User", primary_email: "user@example.com", time_zone: "America/Chicago" } };
    if (p === "/api/v1/planner/items") return { body: [] };
  });
}

test("tools/list includes every tool and no book tools, with or without Supabase", async () => {
  mock = fixtures();
  const client = await connect(baseConfig());
  const names = (await client.listTools()).tools.map((t) => t.name);
  for (const n of [
    "canvas_whoami", "canvas_list_courses", "canvas_list_assignments", "canvas_upcoming_work", "canvas_get_grades",
    "canvas_get_syllabus", "canvas_list_announcements", "canvas_get_grade_breakdown", "canvas_priority_dashboard",
    "canvas_list_modules", "canvas_get_instructor_info", "canvas_get_assignment", "canvas_list_files",
    "canvas_planner_items", "profile_get", "profile_save",
  ]) assert.ok(names.includes(n), `missing ${n}`);
  assert.ok(!names.some((n) => /^(textbook|book)_/.test(n)));
  const tools = (await client.listTools()).tools;
  const save = tools.find((t) => t.name === "profile_save");
  assert.equal(save.annotations.readOnlyHint, false);
  assert.equal(save.annotations.destructiveHint, false);
  assert.equal(save.annotations.idempotentHint, true);
  for (const t of tools.filter((t) => t.name !== "profile_save")) assert.equal(t.annotations.readOnlyHint, true, t.name);

  const withSb = await connect(baseConfig({ supabase: { url: "https://YOUR-PROJECT-REF.supabase.co", key: "sb_secret_abcdefghijklmnopqrst" } }));
  const sbNames = (await withSb.listTools()).tools.map((t) => t.name).sort();
  assert.deepEqual(sbNames, [...names].sort());
});

test("whoami reports timezone resolved from the Canvas profile when TIMEZONE is unset", async () => {
  mock = fixtures();
  const client = await connect(baseConfig({ timezone: undefined }));
  const { data } = await call(client, "canvas_whoami");
  assert.equal(data.timezone, "America/Chicago");
  assert.equal(data.timezone_source, "canvas");
  assert.match(data.today_local, /^\d{4}-\d{2}-\d{2}$/);
});

test("list_courses: EXCLUDE_TERMS drops by term, a missing term never drops", async () => {
  mock = fixtures();
  const client = await connect(baseConfig({ excludeTerms: ["sandbox term"] }));
  const { data } = await call(client, "canvas_list_courses");
  assert.deepEqual(data.courses.map((c) => c.id), [1, 2]);
  assert.deepEqual(data.excluded_courses, [{ id: 3, name: "Sandbox", term: "Sandbox Term" }]);
  assert.equal(data.timezone, "America/New_York");
  assert.equal(data.timezone_source, "env");
  assert.match(data.today_local, /^\d{4}-\d{2}-\d{2}$/);
  const none = await connect(baseConfig());
  assert.equal((await call(none, "canvas_list_courses")).data.courses.length, 3);
});

test("upcoming_work: checkpoints expanded, auto-zero kept as overdue, errors reported", async () => {
  mock = fixtures();
  const client = await connect(baseConfig({ excludeTerms: ["Sandbox Term"] }));
  const { data } = await call(client, "canvas_upcoming_work", { days: 7 });
  assert.equal(data.timezone, "America/New_York");
  assert.equal(data.timezone_source, "env");
  assert.deepEqual(data.errors.map((e) => e.course_id), [2]);
  assert.equal(data.excluded_courses.length, 1);
  const keys = data.items.map((i) => `${i.assignment_id}:${i.checkpoint_tag}`);
  assert.ok(keys.includes("10:null"));
  assert.ok(keys.includes("12:null"), "0-point item is not filtered");
  assert.ok(keys.includes("13:reply_to_topic"));
  assert.ok(keys.includes("13:reply_to_entry"));
  const az = data.items.find((i) => i.assignment_id === 10);
  assert.equal(az.status, "auto_zeroed");
  assert.equal(az.done, false);
  assert.equal(az.url, `${ORIGIN}/courses/1/assignments/10`);
  assert.ok(data.items.every((i) => "due_local" in i && "due_date_local" in i && "lock_at" in i));
});

test("priority_dashboard keeps auto-zeroed items even though submitted_at is set", async () => {
  mock = fixtures();
  const client = await connect(baseConfig());
  const { data } = await call(client, "canvas_priority_dashboard", { days_ahead: 21 });
  const ids = data.ranked.map((r) => `${r.assignment_id}:${r.checkpoint_tag}`);
  assert.ok(ids.includes("10:null"));
  assert.ok(!ids.includes("11:null"), "submitted work dropped");
  assert.ok(ids.includes("13:reply_to_entry"));
  const first = data.ranked.find((r) => r.assignment_id === 10);
  assert.equal(first.status, "auto_zeroed");
  assert.equal(first.overdue, true);
  assert.ok(first.due_date_local in data.by_day);
  assert.ok(!("due_date_mt" in first));
  assert.deepEqual(data.errors.map((e) => e.course_id), [2]);
});

test("list_assignments: checkpoints array, expand option, includes requested", async () => {
  mock = fixtures();
  const client = await connect(baseConfig());
  const { data } = await call(client, "canvas_list_assignments", { course_id: 1 });
  const d = data.assignments.find((a) => a.id === 13);
  assert.equal(d.checkpoints.length, 2);
  assert.equal(d.checkpoints[0].tag, "reply_to_topic");
  assert.ok("due_local" in d.checkpoints[0]);
  const req = mock.calls.find((c) => c.url.pathname === "/api/v1/courses/1/assignments");
  assert.ok(req.url.searchParams.getAll("include[]").includes("checkpoints"));
  const exp = await call(client, "canvas_list_assignments", { course_id: 1, expand_checkpoints: true });
  assert.equal(exp.data.assignments.filter((a) => a.assignment_id === 13).length, 2);
});

test("planner tool validates dates and returns timezone fields", async () => {
  mock = fixtures();
  const client = await connect(baseConfig());
  const bad = await call(client, "canvas_planner_items", { start_date: "2026-03-10", end_date: "2026-03-01" });
  assert.equal(bad.isError, true);
  const r = await call(client, "canvas_planner_items", { start_date: "2026-03-08" });
  assert.equal(r.data.end_date, "2026-03-15");
  assert.equal(r.data.timezone, "America/New_York");
  assert.equal(r.data.count, 0);
  assert.ok(Array.isArray(r.data.errors));
});

test("profile tools: none / file storage end to end", async () => {
  mock = fixtures();
  const none = await connect(baseConfig());
  assert.deepEqual((await call(none, "profile_get")).data, { storage: "none", profile: null, updated_at: null });
  const noStore = await call(none, "profile_save", { profile: { courses: [] } });
  assert.equal(noStore.isError, true);
  assert.match(noStore.content[0].text, /Claude Project/);

  const dir = await mkdtemp(join(tmpdir(), "cm-tools-"));
  try {
    const client = await connect(baseConfig({ profilePath: join(dir, "profile.json") }));
    const saved = await call(client, "profile_save", { profile: { courses: [{ course_id: 1, ignore: [{ match: "Survey", reason: "user" }] }] } });
    assert.equal(saved.isError, undefined, saved.content?.[0]?.text);
    assert.equal(saved.data.saved, true);
    assert.equal(saved.data.storage, "file");
    assert.deepEqual(saved.data.diff.ignore.added, [{ course_id: 1, match: "Survey", reason: "user" }]);
    const got = await call(client, "profile_get");
    assert.equal(got.data.storage, "file");
    assert.equal(got.data.updated_at, saved.data.updated_at);
    assert.equal(got.data.profile.courses[0].course_id, 1);
    const rejected = await call(client, "profile_save", { profile: { courses: [{ course_id: "one" }] } });
    assert.equal(rejected.isError, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
