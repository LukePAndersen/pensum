import { test } from "node:test";
import assert from "node:assert/strict";
import { computeStatus, expandAssignment, isAutoZero, mapCheckpoints, summarizeAssignment } from "../dist/assignments.js";
import { ORIGIN } from "./helpers.mjs";

const DUE = "2026-03-10T03:59:00Z";
const NOW = Date.parse("2026-03-12T12:00:00Z");
const ctx = { tz: "America/New_York", absoluteUrl: (u) => (u?.startsWith("/") ? ORIGIN + u : (u ?? null)), now: NOW };

test("auto-zero: tool-written 0 at the deadline", () => {
  const sub = { submitted_at: "2026-03-10T03:59:30Z", score: 0, grader_id: -42, workflow_state: "graded" };
  assert.equal(isAutoZero(sub, DUE), true);
  // window edges: due-1min .. due+60min
  assert.equal(isAutoZero({ ...sub, submitted_at: "2026-03-10T03:58:00Z" }, DUE), true);
  assert.equal(isAutoZero({ ...sub, submitted_at: "2026-03-10T03:57:59Z" }, DUE), false);
  assert.equal(isAutoZero({ ...sub, submitted_at: "2026-03-10T04:59:00Z" }, DUE), true);
  assert.equal(isAutoZero({ ...sub, submitted_at: "2026-03-10T04:59:01Z" }, DUE), false);
  // a person graded it, or a real score, or no due date
  assert.equal(isAutoZero({ ...sub, grader_id: 7 }, DUE), false);
  assert.equal(isAutoZero({ ...sub, grader_id: null }, DUE), false);
  assert.equal(isAutoZero({ ...sub, score: 0.5 }, DUE), false);
  assert.equal(isAutoZero({ ...sub, score: null }, DUE), false);
  assert.equal(isAutoZero(sub, null), false);
});

test("auto_zeroed vs auto_zeroed_closed; both not done", () => {
  const sub = { submitted_at: "2026-03-10T03:59:00Z", score: 0, grader_id: -1, workflow_state: "graded" };
  const open = computeStatus(sub, DUE, null, NOW);
  assert.equal(open.status, "auto_zeroed");
  assert.equal(open.done, false);
  assert.equal(computeStatus(sub, DUE, "2026-03-20T00:00:00Z", NOW).status, "auto_zeroed");
  const closed = computeStatus(sub, DUE, "2026-03-11T00:00:00Z", NOW);
  assert.equal(closed.status, "auto_zeroed_closed");
  assert.equal(closed.done, false);
  assert.equal(open.flags.submitted, true);
  assert.equal(open.flags.graded, true);
  assert.equal(open.flags.grader_id, -1);
  assert.equal(open.flags.score, 0);
});

test("other statuses and raw flags", () => {
  assert.equal(computeStatus({ excused: true }, DUE, null, NOW).status, "excused");
  assert.equal(computeStatus({ missing: true }, DUE, null, NOW).status, "missing");
  assert.equal(computeStatus({ missing: true, workflow_state: "graded", score: 0, grader_id: 3 }, DUE, null, NOW).status, "missing");
  assert.equal(computeStatus({ workflow_state: "graded", score: 9, submitted_at: "2026-03-09T00:00:00Z" }, DUE, null, NOW).status, "graded");
  assert.equal(computeStatus({ workflow_state: "submitted", submitted_at: "2026-03-09T00:00:00Z" }, DUE, null, NOW).status, "submitted");
  assert.equal(computeStatus({ workflow_state: "unsubmitted" }, DUE, null, NOW).status, "overdue");
  assert.equal(computeStatus({ workflow_state: "unsubmitted" }, "2026-04-01T00:00:00Z", null, NOW).status, "open");
  const unknown = computeStatus(null, DUE, null, NOW);
  assert.equal(unknown.flags.submitted, null);
  const f = computeStatus({ workflow_state: "submitted", submitted_at: "x", late: true }, DUE, null, NOW).flags;
  assert.deepEqual(
    { submitted: f.submitted, graded: f.graded, missing: f.missing, excused: f.excused, late: f.late },
    { submitted: true, graded: false, missing: false, excused: false, late: true },
  );
});

const discussion = {
  id: 500,
  name: "Week 3 discussion",
  due_at: null,
  points_possible: 10,
  html_url: `${ORIGIN}/courses/9/discussion_topics/77`,
  submission_types: ["discussion_topic"],
  has_sub_assignments: true,
  checkpoints: [
    { tag: "reply_to_topic", name: "Initial post", due_at: "2026-03-12T04:59:00Z", points_possible: 6, lock_at: null },
    { tag: "reply_to_entry", name: "Replies", due_at: "2026-03-15T03:59:00Z", points_possible: 4, lock_at: null },
  ],
  submission: {
    workflow_state: "submitted",
    submitted_at: "2026-03-11T20:00:00Z",
    sub_assignment_submissions: [
      { sub_assignment_tag: "reply_to_topic", submitted_at: "2026-03-11T20:00:00Z", workflow_state: "submitted" },
      { sub_assignment_tag: "reply_to_entry", submitted_at: null, workflow_state: "unsubmitted" },
    ],
  },
};

test("checkpoints mapping on the assignment row", () => {
  const cps = mapCheckpoints(discussion, ctx.tz);
  assert.deepEqual(cps, [
    { tag: "reply_to_topic", name: "Initial post", due_at: "2026-03-12T04:59:00Z", due_local: "2026-03-12 00:59", lock_at: null, points_possible: 6 },
    { tag: "reply_to_entry", name: "Replies", due_at: "2026-03-15T03:59:00Z", due_local: "2026-03-14 23:59", lock_at: null, points_possible: 4 },
  ]);
  const row = summarizeAssignment(discussion, 9, ctx);
  assert.equal(row.checkpoint_tag, null);
  assert.equal(row.checkpoints.length, 2);
  assert.equal(mapCheckpoints({ id: 1 }, ctx.tz), undefined);
  assert.equal(summarizeAssignment({ id: 1 }, 9, ctx).checkpoints, undefined);
});

test("expanded checkpoints: one row each, parent without due_at still appears", () => {
  const rows = expandAssignment(discussion, 9, ctx);
  assert.equal(rows.length, 2);
  const [a, b] = rows;
  assert.equal(a.checkpoint_tag, "reply_to_topic");
  assert.equal(a.assignment_id, 500);
  assert.equal(a.status, "submitted");
  assert.equal(a.points_possible, 6);
  assert.equal(b.checkpoint_tag, "reply_to_entry");
  assert.equal(b.status, "open");
  assert.equal(b.due_date_local, "2026-03-14");
  assert.equal(b.title, "Week 3 discussion (Replies)");
  // without sub-submission data the checkpoint state is unknown, not "done"
  const bare = expandAssignment({ ...discussion, submission: { workflow_state: "submitted", submitted_at: "x" } }, 9, ctx);
  assert.equal(bare[1].submitted, null);
  assert.equal(bare[1].done, false);
});

test("shared summary row has every A7 field", () => {
  const row = summarizeAssignment(
    { id: 3, name: "HW", due_at: DUE, lock_at: null, points_possible: 0, html_url: "/courses/9/assignments/3", submission: { workflow_state: "unsubmitted" } },
    9,
    ctx,
  );
  for (const k of ["course_id", "assignment_id", "checkpoint_tag", "title", "url", "due_at", "due_local", "due_date_local", "points_possible", "status", "lock_at"]) {
    assert.ok(k in row, `missing ${k}`);
  }
  assert.equal(row.url, `${ORIGIN}/courses/9/assignments/3`);
  assert.equal(row.due_local, "2026-03-09 23:59");
  assert.equal(row.due_date_local, "2026-03-09");
  assert.equal(row.points_possible, 0);
});
