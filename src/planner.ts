/**
 * canvas_planner_items: the Canvas planner (the student's To Do list), which is the only feed
 * that covers graded and ungraded discussions, checkpoint sub-assignments, pages with a to-do
 * date, calendar events and personal planner notes in one place.
 *
 * The planner's own `submissions` object has only excused/graded/late/missing/needs_grading/
 * with_feedback, so assignment-backed items are joined to the per-course assignment list
 * (submission + checkpoints, cached 60 s) to get submitted_at, score and grader_id.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { CanvasClient } from "./canvas.js";
import {
  type CanvasAssignment,
  type CanvasSubmission,
  type CourseError,
  DONE_STATUSES,
  checkpointSubmission,
  computeStatus,
  courseAssignments,
  perCourse,
} from "./assignments.js";
import type { ToolContext } from "./context.js";
import { addDays, daysBetween, isDay, localDateTime, localDay, localRangeToUtc, todayLocal, tzFields } from "./time.js";
import { READ_ONLY, guard, ok, fail } from "./util.js";

export interface RawPlannerItem {
  context_type?: string;
  course_id?: number | null;
  group_id?: number | null;
  context_name?: string | null;
  plannable_id?: number | string;
  plannable_type?: string;
  plannable_date?: string | null;
  html_url?: string | null;
  new_activity?: boolean;
  submissions?:
    | false
    | {
        submitted?: boolean;
        excused?: boolean;
        graded?: boolean;
        late?: boolean;
        missing?: boolean;
        needs_grading?: boolean;
        with_feedback?: boolean;
      };
  planner_override?: { marked_complete?: boolean; dismissed?: boolean } | null;
  plannable?: {
    id?: number | string;
    title?: string;
    name?: string;
    due_at?: string | null;
    todo_date?: string | null;
    start_at?: string | null;
    lock_at?: string | null;
    points_possible?: number | null;
    assignment_id?: number | string | null;
    parent_assignment_id?: number | string | null;
    discussion_topic_id?: number | string | null;
    discussion_topic?: { id?: number | string } | null;
    sub_assignment_tag?: string | null;
    tag?: string | null;
    workflow_state?: string;
  } | null;
}

/** Planner types this tool returns. Announcements are dropped; unknown future types pass through. */
export const PLANNER_TYPES = [
  "assignment",
  "quiz",
  "discussion_topic",
  "sub_assignment",
  "wiki_page",
  "planner_note",
  "calendar_event",
  "assessment_request",
  "peer_review_sub_assignment",
] as const;
const DROPPED_TYPES = new Set(["announcement"]);

export type PlannerStatus = "todo" | "submitted" | "graded" | "missing" | "excused" | "completed" | "auto_zeroed" | "auto_zeroed_closed";

export interface PlannerItemOut {
  course_id: number | null;
  group_id: number | null;
  course_name: string | null;
  plannable_type: string;
  plannable_id: number | string | null;
  assignment_id: number | null;
  checkpoint_tag: string | null;
  title: string | null;
  date: string | null;
  date_local: string | null;
  date_local_day: string | null;
  is_todo_date: boolean;
  due_at: string | null;
  due_local: string | null;
  due_date_local: string | null;
  lock_at: string | null;
  url: string | null;
  points_possible: number | null;
  submitted: boolean | null;
  graded: boolean | null;
  missing: boolean | null;
  excused: boolean | null;
  late: boolean | null;
  score: number | null;
  grader_id: number | null;
  marked_complete: boolean;
  status: PlannerStatus;
}

/** Per-course assignment lookup tables used for the join. */
export interface AssignmentIndex {
  byId: Map<number, CanvasAssignment>;
  byTopic: Map<number, CanvasAssignment>;
}

export function indexAssignments(list: CanvasAssignment[]): AssignmentIndex {
  const byId = new Map<number, CanvasAssignment>();
  const byTopic = new Map<number, CanvasAssignment>();
  for (const a of list) {
    byId.set(Number(a.id), a);
    const topic = a.discussion_topic?.id;
    if (topic !== undefined && topic !== null) byTopic.set(Number(topic), a);
  }
  return { byId, byTopic };
}

const num = (v: unknown): number | null => {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};

/** The parent assignment id an item belongs to, when it has one. */
export function plannerAssignmentId(raw: RawPlannerItem): number | null {
  const p = raw.plannable ?? {};
  switch (raw.plannable_type) {
    case "assignment":
      return num(raw.plannable_id) ?? num(p.id);
    case "sub_assignment":
    case "peer_review_sub_assignment":
      return num(p.parent_assignment_id) ?? num(p.assignment_id);
    case "quiz":
    case "discussion_topic":
      return num(p.assignment_id);
    default:
      return null;
  }
}

function topicIdOf(raw: RawPlannerItem): number | null {
  const p = raw.plannable ?? {};
  const fromUrl = raw.html_url?.match(/\/discussion_topics\/(\d+)/)?.[1];
  return num(p.discussion_topic_id) ?? num(p.discussion_topic?.id) ?? (raw.plannable_type === "discussion_topic" ? num(raw.plannable_id) : null) ?? num(fromUrl);
}

export interface NormalizeContext {
  tz: string;
  absoluteUrl: (u: string | null | undefined) => string | null;
  /** course_id → assignment index (from courseAssignments). Missing course → no join. */
  assignments: Map<number, AssignmentIndex>;
  courseNames?: Map<number, string>;
  now?: number;
}

/** Normalize one raw planner item. Returns null for dropped types (announcements). */
export function normalizePlannerItem(raw: RawPlannerItem, ctx: NormalizeContext): PlannerItemOut | null {
  const type = raw.plannable_type ?? "unknown";
  if (DROPPED_TYPES.has(type)) return null;
  const p = raw.plannable ?? {};
  const now = ctx.now ?? Date.now();

  const courseId = num(raw.course_id) ?? (raw.context_type === "Course" ? num((p as { course_id?: unknown }).course_id) : null);
  const groupId = num(raw.group_id);

  // ---- join to assignment data ------------------------------------------
  const index = courseId !== null ? ctx.assignments.get(courseId) : undefined;
  let assignmentId = plannerAssignmentId(raw);
  let assignment: CanvasAssignment | undefined = assignmentId !== null ? index?.byId.get(assignmentId) : undefined;
  if (!assignment && index && (type === "sub_assignment" || type === "discussion_topic")) {
    const topic = topicIdOf(raw);
    if (topic !== null) assignment = index.byTopic.get(topic);
  }
  if (assignment && assignmentId === null) assignmentId = Number(assignment.id);

  let checkpointTag: string | null = null;
  if (type === "sub_assignment") {
    checkpointTag = p.sub_assignment_tag ?? p.tag ?? null;
    if (!checkpointTag && assignment?.checkpoints?.length) {
      // match the checkpoint by its due date when the tag is missing
      const match = assignment.checkpoints.find((c) => c.due_at && raw.plannable_date && Date.parse(c.due_at) === Date.parse(raw.plannable_date));
      checkpointTag = match?.tag ?? null;
    }
  }
  const checkpoint = checkpointTag ? assignment?.checkpoints?.find((c) => c.tag === checkpointTag) : undefined;

  // ---- dates -------------------------------------------------------------
  const date = raw.plannable_date ?? p.due_at ?? p.todo_date ?? p.start_at ?? null;
  const dueAt = checkpoint?.due_at ?? p.due_at ?? (checkpointTag ? null : assignment?.due_at) ?? null;
  const isTodoDate = type === "planner_note" || (!dueAt && Boolean(p.todo_date));
  const lockAt = checkpoint?.lock_at ?? p.lock_at ?? assignment?.lock_at ?? null;

  // ---- submission state --------------------------------------------------
  const ps = raw.submissions && typeof raw.submissions === "object" ? raw.submissions : null;
  let sub: CanvasSubmission | null = null;
  let subKnown = false;
  if (assignment) {
    if (checkpointTag) {
      sub = checkpointSubmission(assignment, checkpointTag);
      subKnown = sub !== null;
    } else {
      sub = assignment.submission ?? null;
      subKnown = assignment.submission !== undefined;
    }
  }
  const joined = subKnown ? computeStatus(sub, dueAt, lockAt, now) : null;

  const pick = <T>(planner: T | undefined, fromJoin: T | null | undefined): T | null =>
    planner !== undefined ? planner : fromJoin !== undefined ? (fromJoin as T | null) : null;

  const submitted: boolean | null = joined
    ? joined.flags.submitted
    : ps?.submitted !== undefined
      ? Boolean(ps.submitted)
      : ps?.needs_grading
        ? true
        : null;
  const graded = pick(ps?.graded, joined?.flags.graded);
  const missing = pick(ps?.missing, joined?.flags.missing);
  const excused = pick(ps?.excused, joined?.flags.excused);
  const late = pick(ps?.late, joined?.flags.late);
  const markedComplete = raw.planner_override?.marked_complete === true;

  let status: PlannerStatus;
  if (excused) status = "excused";
  else if (joined && (joined.status === "auto_zeroed" || joined.status === "auto_zeroed_closed")) status = joined.status;
  else if (markedComplete) status = "completed";
  else if (missing && !submitted) status = "missing";
  else if (graded) status = "graded";
  else if (submitted) status = "submitted";
  else if (type === "planner_note" && p.workflow_state === "done") status = "completed";
  else status = "todo";

  const title = p.title ?? p.name ?? assignment?.name ?? null;
  const points = checkpoint?.points_possible ?? p.points_possible ?? (checkpointTag ? null : assignment?.points_possible) ?? null;

  return {
    course_id: courseId,
    group_id: groupId,
    course_name: raw.context_name ?? (courseId !== null ? (ctx.courseNames?.get(courseId) ?? null) : null),
    plannable_type: type,
    plannable_id: num(raw.plannable_id) ?? (raw.plannable_id as string | undefined) ?? null,
    assignment_id: assignmentId,
    checkpoint_tag: checkpointTag,
    title,
    date,
    date_local: localDateTime(date, ctx.tz),
    date_local_day: localDay(date, ctx.tz),
    is_todo_date: isTodoDate,
    due_at: dueAt,
    due_local: localDateTime(dueAt, ctx.tz),
    due_date_local: localDay(dueAt, ctx.tz),
    lock_at: lockAt,
    url: type === "planner_note" ? null : ctx.absoluteUrl(raw.html_url ?? assignment?.html_url ?? null),
    points_possible: points,
    submitted,
    graded,
    missing,
    excused,
    late,
    score: joined?.flags.score ?? null,
    grader_id: joined?.flags.grader_id ?? null,
    marked_complete: markedComplete,
    status,
  };
}

/** Completed = nothing left to do. missing / auto_zeroed* / todo are kept. */
export function isCompleted(item: PlannerItemOut): boolean {
  return DONE_STATUSES.has(item.status);
}

export interface PlannerQuery {
  start_date: string;
  end_date: string;
  course_id?: number;
  include_completed: boolean;
}

/** Fetch, join, normalize, filter and sort planner items for local days start..end inclusive. */
export async function fetchPlannerItems(
  client: CanvasClient,
  tz: string,
  q: PlannerQuery,
  now: number = Date.now(),
): Promise<{ items: PlannerItemOut[]; errors: CourseError[]; query: { start: string; end: string } }> {
  const { start, end } = localRangeToUtc(q.start_date, q.end_date, tz);
  const params: Record<string, string | string[]> = { start_date: start.toISOString(), end_date: end.toISOString() };
  if (q.course_id) params["context_codes[]"] = [`course_${q.course_id}`];
  const raw = await client.list<RawPlannerItem>("planner/items", params, 1000);

  // join: every course that has an assignment-backed item
  const joinTypes = new Set(["assignment", "quiz", "discussion_topic", "sub_assignment", "peer_review_sub_assignment"]);
  const courseIds = [...new Set(raw.filter((r) => joinTypes.has(r.plannable_type ?? "") && num(r.course_id) !== null).map((r) => Number(r.course_id)))];
  const { results, errors } = await perCourse(
    courseIds.map((id) => ({ id })),
    async (id) => indexAssignments(await courseAssignments(client, id)),
  );

  const ctx: NormalizeContext = { tz, absoluteUrl: (u) => client.absoluteUrl(u), assignments: results, now };
  const items = raw
    .map((r) => normalizePlannerItem(r, ctx))
    .filter((i): i is PlannerItemOut => i !== null)
    .filter((i) => i.date_local_day !== null && i.date_local_day >= q.start_date && i.date_local_day <= q.end_date)
    .filter((i) => q.include_completed || !isCompleted(i))
    .sort((a, b) => String(a.date).localeCompare(String(b.date)) || String(a.title).localeCompare(String(b.title)));

  return { items, errors, query: { start: params.start_date as string, end: params.end_date as string } };
}

const MAX_RANGE_DAYS = 62;

export function registerPlannerTools(server: McpServer, ctx: ToolContext): void {
  server.registerTool(
    "canvas_planner_items",
    {
      title: "Planner items (To Do) for a date range",
      description: `Everything on the student's Canvas planner for a range of local days: assignments, quizzes, graded and ungraded discussions, discussion checkpoints (initial post / replies as separate items), pages with a to-do date, calendar events, peer reviews and personal planner notes. Announcements are left out.

This is the primary source for "what is due on <day>". Day bounds are computed in the server timezone (TIMEZONE) and converted to UTC, so an 11:59 PM local deadline stays on its own day.

Args:
  - start_date (YYYY-MM-DD, optional): first local day. Default: today_local.
  - end_date (YYYY-MM-DD, optional): last local day, inclusive. Default: start_date + 7. Max range ${MAX_RANGE_DAYS} days.
  - course_id (number, optional): only this course.
  - include_completed (boolean): also return submitted / graded / excused / marked-complete items. Default false.

Returns: { timezone, timezone_source, today_local, start_date, end_date, count, items: [{ course_id, group_id, course_name, plannable_type, plannable_id, assignment_id, checkpoint_tag, title, date, date_local ("YYYY-MM-DD HH:mm"), date_local_day, is_todo_date, due_at, due_local, due_date_local, lock_at, url, points_possible, submitted, graded, missing, excused, late, score, grader_id, marked_complete, status }], errors: [{ course_id, message }] }

"status": todo | submitted | graded | missing | excused | completed | auto_zeroed | auto_zeroed_closed. auto_zeroed means an external tool wrote a 0 at the deadline: NOT done. "is_todo_date" is true when the date is a to-do date (ungraded page/discussion or planner note) rather than a due date. "submitted" is null when unknown. "url" is absolute (null for planner notes). Group items have course_id null and group_id set. Dedupe with other tools on (course_id, assignment_id, checkpoint_tag), or (course_id, url) when assignment_id is null.`,
      inputSchema: {
        start_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("First local day, YYYY-MM-DD (default today)"),
        end_date: z.string().regex(/^\d{4}-\d{2}-\d{2}$/).optional().describe("Last local day inclusive, YYYY-MM-DD (default start + 7)"),
        course_id: z.number().int().positive().optional().describe("Only this course"),
        include_completed: z.boolean().default(false).describe("Include submitted/graded/excused/completed items"),
      },
      annotations: READ_ONLY,
    },
    async ({ start_date, end_date, course_id, include_completed }) =>
      guard(async () => {
        const tz = await ctx.tz.resolve();
        const now = Date.now();
        const start = start_date ?? todayLocal(tz.timezone, now);
        const end = end_date ?? addDays(start, 7);
        if (!isDay(start)) return fail(`start_date "${start}" is not a real date (YYYY-MM-DD).`);
        if (!isDay(end)) return fail(`end_date "${end}" is not a real date (YYYY-MM-DD).`);
        const span = daysBetween(start, end);
        if (span < 0) return fail("end_date is before start_date.");
        if (span > MAX_RANGE_DAYS) return fail(`Range is ${span} days; the maximum is ${MAX_RANGE_DAYS}. Split the request.`);

        const { items, errors } = await fetchPlannerItems(ctx.client, tz.timezone, { start_date: start, end_date: end, course_id, include_completed }, now);
        return ok({ ...tzFields(tz, now), start_date: start, end_date: end, count: items.length, items, errors });
      }),
  );
}
