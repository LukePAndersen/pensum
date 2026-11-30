import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { CanvasClient } from "../dist/canvas.js";
import { fetchPlannerItems, indexAssignments, normalizePlannerItem } from "../dist/planner.js";
import { DOMAIN, ORIGIN, mockFetch } from "./helpers.mjs";

const TZ = "America/New_York";
const NOW = Date.parse("2026-03-08T20:00:00Z");
let mock;
afterEach(() => mock?.restore());

const assignments1 = [
  { id: 11, name: "Problem set 4", due_at: "2026-03-09T03:59:00Z", points_possible: 20, html_url: `${ORIGIN}/courses/1/assignments/11`, submission: { workflow_state: "unsubmitted", submitted_at: null } },
  {
    id: 12,
    name: "Adaptive reading 7",
    due_at: "2026-03-08T17:00:00Z",
    points_possible: 5,
    lock_at: null,
    html_url: `${ORIGIN}/courses/1/assignments/12`,
    submission: { workflow_state: "graded", submitted_at: "2026-03-08T17:00:30Z", score: 0, grader_id: -9 },
  },
  { id: 13, name: "Lab 2", due_at: "2026-03-08T22:00:00Z", points_possible: 10, submission: { workflow_state: "submitted", submitted_at: "2026-03-08T18:00:00Z" } },
  {
    id: 14,
    name: "Week 9 discussion",
    due_at: null,
    points_possible: 10,
    discussion_topic: { id: 77 },
    checkpoints: [
      { tag: "reply_to_topic", due_at: "2026-03-06T04:59:00Z", points_possible: 5 },
      { tag: "reply_to_entry", due_at: "2026-03-09T03:59:00Z", points_possible: 5 },
    ],
    submission: {
      workflow_state: "submitted",
      submitted_at: "2026-03-05T12:00:00Z",
      sub_assignment_submissions: [
        { sub_assignment_tag: "reply_to_topic", submitted_at: "2026-03-05T12:00:00Z", workflow_state: "submitted" },
        { sub_assignment_tag: "reply_to_entry", submitted_at: null, workflow_state: "unsubmitted" },
      ],
    },
  },
];

const planner = [
  { course_id: 1, context_type: "Course", context_name: "Statistics", plannable_type: "assignment", plannable_id: 11, plannable_date: "2026-03-09T03:59:00Z", html_url: "/courses/1/assignments/11", submissions: { excused: false, graded: false, late: false, missing: false, needs_grading: false, with_feedback: false }, plannable: { id: 11, title: "Problem set 4", due_at: "2026-03-09T03:59:00Z", points_possible: 20 } },
  { course_id: 1, context_type: "Course", context_name: "Statistics", plannable_type: "assignment", plannable_id: 12, plannable_date: "2026-03-08T17:00:00Z", html_url: "/courses/1/assignments/12", submissions: { excused: false, graded: true, late: false, missing: false, needs_grading: false, with_feedback: false }, plannable: { id: 12, title: "Adaptive reading 7", due_at: "2026-03-08T17:00:00Z", points_possible: 5 } },
  { course_id: 1, context_type: "Course", context_name: "Statistics", plannable_type: "assignment", plannable_id: 13, plannable_date: "2026-03-08T22:00:00Z", html_url: "/courses/1/assignments/13", submissions: { excused: false, graded: false, late: false, missing: false, needs_grading: true, with_feedback: false }, plannable: { id: 13, title: "Lab 2", due_at: "2026-03-08T22:00:00Z" } },
  { course_id: 1, context_type: "Course", context_name: "Statistics", plannable_type: "wiki_page", plannable_id: 300, plannable_date: "2026-03-08T15:00:00Z", html_url: "/courses/1/pages/reading-week-9", submissions: false, plannable: { title: "Read chapter 9", todo_date: "2026-03-08T15:00:00Z" } },
  { course_id: 1, context_type: "Course", context_name: "Statistics", plannable_type: "announcement", plannable_id: 400, plannable_date: "2026-03-08T14:00:00Z", html_url: "/courses/1/discussion_topics/400", plannable: { title: "Welcome" } },
  { course_id: null, context_type: "User", plannable_type: "planner_note", plannable_id: 500, plannable_date: "2026-03-08T16:00:00Z", html_url: "/api/v1/planner_notes/500", submissions: false, plannable: { title: "Buy lab goggles", todo_date: "2026-03-08T16:00:00Z", workflow_state: "active" } },
  { course_id: 1, context_type: "Course", context_name: "Statistics", plannable_type: "sub_assignment", plannable_id: 9001, plannable_date: "2026-03-09T03:59:00Z", html_url: "/courses/1/discussion_topics/77", submissions: { excused: false, graded: false, late: false, missing: false, needs_grading: false, with_feedback: false }, plannable: { title: "Week 9 discussion", sub_assignment_tag: "reply_to_entry", due_at: "2026-03-09T03:59:00Z", points_possible: 5 } },
  { course_id: 1, context_type: "Course", context_name: "Statistics", plannable_type: "assignment", plannable_id: 15, plannable_date: "2026-03-09T05:30:00Z", html_url: "/courses/1/assignments/15", submissions: { graded: false }, plannable: { title: "Next day item", due_at: "2026-03-09T05:30:00Z" } },
  { group_id: 5, context_type: "Group", context_name: "Project group", plannable_type: "discussion_topic", plannable_id: 600, plannable_date: "2026-03-08T19:00:00Z", html_url: "/groups/5/discussion_topics/600", submissions: false, plannable: { title: "Group check-in", todo_date: "2026-03-08T19:00:00Z" } },
];

function canvasMock() {
  return mockFetch((url) => {
    if (url.pathname === "/api/v1/planner/items") return { body: planner };
    if (url.pathname === "/api/v1/courses/1/assignments") return { body: assignments1 };
    return undefined;
  });
}

test("planner: local-day bounds converted to UTC (DST day) and joined/normalized", async () => {
  mock = canvasMock();
  const client = new CanvasClient({ domain: DOMAIN, token: "x" });
  const { items, errors } = await fetchPlannerItems(client, TZ, { start_date: "2026-03-08", end_date: "2026-03-08", include_completed: false }, NOW);
  assert.deepEqual(errors, []);

  const pl = mock.calls.find((c) => c.url.pathname === "/api/v1/planner/items");
  assert.equal(pl.url.searchParams.get("start_date"), "2026-03-08T05:00:00.000Z");
  assert.equal(pl.url.searchParams.get("end_date"), "2026-03-09T04:00:00.000Z");
  assert.equal(pl.url.searchParams.get("per_page"), "100");
  const asg = mock.calls.find((c) => c.url.pathname === "/api/v1/courses/1/assignments");
  assert.deepEqual(asg.url.searchParams.getAll("include[]").sort(), ["checkpoints", "sub_assignment_submissions", "submission"]);

  const byTitle = Object.fromEntries(items.map((i) => [i.title, i]));
  // announcement dropped; next-day item filtered; submitted Lab 2 dropped by default
  assert.equal(byTitle["Welcome"], undefined);
  assert.equal(byTitle["Next day item"], undefined);
  assert.equal(byTitle["Lab 2"], undefined);

  const ps4 = byTitle["Problem set 4"];
  assert.equal(ps4.status, "todo");
  assert.equal(ps4.date_local, "2026-03-08 23:59");
  assert.equal(ps4.date_local_day, "2026-03-08");
  assert.equal(ps4.is_todo_date, false);
  assert.equal(ps4.url, `${ORIGIN}/courses/1/assignments/11`);
  assert.equal(ps4.assignment_id, 11);
  assert.equal(ps4.submitted, false);
  assert.equal(ps4.points_possible, 20);
  assert.equal(ps4.course_name, "Statistics");

  const az = byTitle["Adaptive reading 7"];
  assert.equal(az.status, "auto_zeroed", "planner says graded, join shows a tool-written zero");
  assert.equal(az.grader_id, -9);
  assert.equal(az.score, 0);

  const page = byTitle["Read chapter 9"];
  assert.equal(page.is_todo_date, true);
  assert.equal(page.url, `${ORIGIN}/courses/1/pages/reading-week-9`);
  assert.equal(page.submitted, null);
  assert.equal(page.assignment_id, null);

  const note = byTitle["Buy lab goggles"];
  assert.equal(note.url, null);
  assert.equal(note.is_todo_date, true);
  assert.equal(note.course_id, null);

  const cp = byTitle["Week 9 discussion"];
  assert.equal(cp.plannable_type, "sub_assignment");
  assert.equal(cp.assignment_id, 14, "joined through the discussion topic id");
  assert.equal(cp.checkpoint_tag, "reply_to_entry");
  assert.equal(cp.submitted, false);
  assert.equal(cp.status, "todo");
  assert.equal(cp.points_possible, 5);

  const grp = byTitle["Group check-in"];
  assert.equal(grp.course_id, null);
  assert.equal(grp.group_id, 5);
  assert.equal(grp.url, `${ORIGIN}/groups/5/discussion_topics/600`);

  // sorted by date
  const dates = items.map((i) => i.date);
  assert.deepEqual(dates, [...dates].sort());
});

test("planner: include_completed keeps submitted items", async () => {
  mock = canvasMock();
  const client = new CanvasClient({ domain: DOMAIN, token: "x" });
  const { items } = await fetchPlannerItems(client, TZ, { start_date: "2026-03-08", end_date: "2026-03-08", include_completed: true }, NOW);
  const lab = items.find((i) => i.title === "Lab 2");
  assert.equal(lab.status, "submitted");
  assert.equal(lab.submitted, true);
});

test("planner: assignment join failure becomes an error entry, items still returned", async () => {
  mock = mockFetch((url) => {
    if (url.pathname === "/api/v1/planner/items") return { body: planner };
    if (url.pathname === "/api/v1/courses/1/assignments") return { status: 500, body: { message: "boom" } };
  });
  const client = new CanvasClient({ domain: DOMAIN, token: "x" });
  const { items, errors } = await fetchPlannerItems(client, TZ, { start_date: "2026-03-08", end_date: "2026-03-08", include_completed: false }, NOW);
  assert.equal(errors.length, 1);
  assert.equal(errors[0].course_id, 1);
  const ps4 = items.find((i) => i.title === "Problem set 4");
  assert.equal(ps4.submitted, null, "unknown without the join");
  assert.equal(ps4.status, "todo");
  // needs_grading implies submitted even without the join → dropped as completed
  assert.equal(items.find((i) => i.title === "Lab 2"), undefined);
});

test("planner: course filter uses context_codes[]", async () => {
  mock = canvasMock();
  const client = new CanvasClient({ domain: DOMAIN, token: "x" });
  await fetchPlannerItems(client, TZ, { start_date: "2026-03-08", end_date: "2026-03-10", course_id: 1, include_completed: false }, NOW);
  const pl = mock.calls.find((c) => c.url.pathname === "/api/v1/planner/items");
  assert.deepEqual(pl.url.searchParams.getAll("context_codes[]"), ["course_1"]);
  assert.equal(pl.url.searchParams.get("end_date"), "2026-03-11T04:00:00.000Z");
});

test("normalize: marked complete, excused, missing, planner-only flags", () => {
  const ctx = { tz: TZ, absoluteUrl: (u) => (u ? ORIGIN + u : null), assignments: new Map(), now: NOW };
  const base = { course_id: 2, plannable_type: "assignment", plannable_id: 1, plannable_date: "2026-03-08T12:00:00Z", html_url: "/courses/2/assignments/1", plannable: { title: "A", due_at: "2026-03-08T12:00:00Z" } };
  assert.equal(normalizePlannerItem({ ...base, planner_override: { marked_complete: true } }, ctx).status, "completed");
  assert.equal(normalizePlannerItem({ ...base, submissions: { excused: true } }, ctx).status, "excused");
  assert.equal(normalizePlannerItem({ ...base, submissions: { missing: true } }, ctx).status, "missing");
  assert.equal(normalizePlannerItem({ ...base, submissions: { graded: true } }, ctx).status, "graded");
  assert.equal(normalizePlannerItem({ ...base, plannable_type: "announcement" }, ctx), null);
  const ev = normalizePlannerItem({ course_id: 2, plannable_type: "calendar_event", plannable_id: 8, plannable_date: "2026-03-08T12:00:00Z", html_url: "/calendar?event_id=8", plannable: { title: "Review session", start_at: "2026-03-08T12:00:00Z" } }, ctx);
  assert.equal(ev.status, "todo");
  assert.equal(ev.is_todo_date, false);
  // auto-zero wins over marked complete
  const withJoin = {
    ...ctx,
    assignments: new Map([[2, indexAssignments([{ id: 1, due_at: "2026-03-08T12:00:00Z", submission: { submitted_at: "2026-03-08T12:00:00Z", score: 0, grader_id: -1, workflow_state: "graded" } }])]]),
  };
  assert.equal(normalizePlannerItem({ ...base, planner_override: { marked_complete: true } }, withJoin).status, "auto_zeroed");
});
