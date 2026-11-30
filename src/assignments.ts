/**
 * Shared assignment logic: Canvas types, the one status function every tool uses
 * (including auto-zero detection), checkpoint expansion, and the shared course listing.
 */
import type { CanvasClient } from "./canvas.js";
import { localDateTime, localDay } from "./time.js";
import { errorText } from "./util.js";

/* ------------------------------------------------------------------------- */
/* Canvas shapes (only the fields we read)                                   */
/* ------------------------------------------------------------------------- */

export interface CanvasSubmission {
  submitted_at?: string | null;
  score?: number | null;
  grade?: string | null;
  grader_id?: number | null;
  workflow_state?: string;
  missing?: boolean;
  late?: boolean;
  excused?: boolean | null;
  /** Present on checkpointed (multi-part) assignments. */
  sub_assignment_submissions?: Array<CanvasSubmission & { sub_assignment_tag?: string | null }>;
}

export interface CanvasCheckpoint {
  tag?: string;
  name?: string;
  points_possible?: number | null;
  due_at?: string | null;
  lock_at?: string | null;
  unlock_at?: string | null;
}

export interface CanvasAssignment {
  id: number;
  name?: string;
  due_at?: string | null;
  lock_at?: string | null;
  unlock_at?: string | null;
  points_possible?: number | null;
  html_url?: string;
  course_id?: number;
  assignment_group_id?: number;
  submission_types?: string[];
  description?: string | null;
  has_submitted_submissions?: boolean;
  has_sub_assignments?: boolean;
  checkpoints?: CanvasCheckpoint[];
  discussion_topic?: { id?: number } | null;
  quiz_id?: number;
  submission?: CanvasSubmission;
}

export interface CanvasCourse {
  id: number;
  name?: string;
  course_code?: string;
  start_at?: string | null;
  end_at?: string | null;
  time_zone?: string;
  syllabus_body?: string | null;
  apply_assignment_group_weights?: boolean;
  term?: { id?: number; name?: string } | null;
  teachers?: Array<{ id: number; display_name?: string }>;
  enrollments?: Array<{
    type?: string;
    computed_current_score?: number | null;
    computed_current_grade?: string | null;
  }>;
}

/* ------------------------------------------------------------------------- */
/* Status                                                                    */
/* ------------------------------------------------------------------------- */

export type AssignmentStatus =
  | "excused"
  | "auto_zeroed"
  | "auto_zeroed_closed"
  | "missing"
  | "graded"
  | "submitted"
  | "overdue"
  | "open";

/** Statuses that mean the work is finished. auto_zeroed* and missing are NOT done. */
export const DONE_STATUSES: ReadonlySet<string> = new Set(["graded", "submitted", "excused", "completed"]);

const AUTO_ZERO_BEFORE_MS = 60_000;
const AUTO_ZERO_AFTER_MS = 60 * 60_000;

/**
 * An external tool (publisher homework, adaptive reading, proctoring…) that writes a 0 at the
 * deadline looks "submitted and graded" to Canvas. Signature: submitted_at within
 * [due − 1 min, due + 60 min], score exactly 0, and a negative grader_id (a tool, not a person).
 */
export function isAutoZero(sub: CanvasSubmission | null | undefined, dueAt: string | null | undefined): boolean {
  if (!sub || !dueAt || !sub.submitted_at) return false;
  if (sub.score !== 0) return false;
  if (typeof sub.grader_id !== "number" || !(sub.grader_id < 0)) return false;
  const due = Date.parse(dueAt);
  const at = Date.parse(sub.submitted_at);
  if (!Number.isFinite(due) || !Number.isFinite(at)) return false;
  return at >= due - AUTO_ZERO_BEFORE_MS && at <= due + AUTO_ZERO_AFTER_MS;
}

/** True when the item can still be worked on (no lock date, or lock date in the future). */
export function isStillOpen(lockAt: string | null | undefined, now: number = Date.now()): boolean {
  if (!lockAt) return true;
  const t = Date.parse(lockAt);
  return !Number.isFinite(t) || t > now;
}

export interface StatusFlags {
  /** null when the submission is unknown (e.g. a checkpoint whose sub-submission Canvas did not return). */
  submitted: boolean | null;
  graded: boolean | null;
  missing: boolean | null;
  excused: boolean | null;
  late: boolean | null;
  score: number | null;
  grade: string | null;
  grader_id: number | null;
  submitted_at: string | null;
}

/** The one status function. Used by every tool that reports assignment state. */
export function computeStatus(
  sub: CanvasSubmission | null | undefined,
  dueAt: string | null | undefined,
  lockAt: string | null | undefined,
  now: number = Date.now(),
): { status: AssignmentStatus; done: boolean; flags: StatusFlags } {
  const known = sub !== null && sub !== undefined;
  const flags: StatusFlags = {
    submitted: known ? Boolean(sub!.submitted_at) : null,
    graded: known ? sub!.workflow_state === "graded" : null,
    missing: known ? Boolean(sub!.missing) : null,
    excused: known ? Boolean(sub!.excused) : null,
    late: known ? Boolean(sub!.late) : null,
    score: known ? (sub!.score ?? null) : null,
    grade: known ? (sub!.grade ?? null) : null,
    grader_id: known ? (sub!.grader_id ?? null) : null,
    submitted_at: known ? (sub!.submitted_at ?? null) : null,
  };

  let status: AssignmentStatus;
  if (sub?.excused) status = "excused";
  else if (isAutoZero(sub, dueAt)) status = isStillOpen(lockAt, now) ? "auto_zeroed" : "auto_zeroed_closed";
  else if (sub?.missing && !sub.submitted_at) status = "missing";
  else if (sub?.workflow_state === "graded") status = "graded";
  else if (sub?.submitted_at) status = "submitted";
  else if (dueAt && Date.parse(dueAt) < now) status = "overdue";
  else status = "open";

  return { status, done: DONE_STATUSES.has(status), flags };
}

/* ------------------------------------------------------------------------- */
/* Summary rows                                                              */
/* ------------------------------------------------------------------------- */

export interface SummaryContext {
  tz: string;
  absoluteUrl: (u: string | null | undefined) => string | null;
  now?: number;
}

export interface CheckpointOut {
  tag: string | null;
  name: string | null;
  due_at: string | null;
  due_local: string | null;
  lock_at: string | null;
  points_possible: number | null;
}

export interface SummaryRow extends StatusFlags {
  /** Same as assignment_id (kept for compatibility). */
  id: number;
  course_id: number | null;
  assignment_id: number;
  checkpoint_tag: string | null;
  title: string | null;
  /** Same as title (kept for compatibility). */
  name: string | null;
  url: string | null;
  due_at: string | null;
  due_local: string | null;
  due_date_local: string | null;
  lock_at: string | null;
  points_possible: number | null;
  status: AssignmentStatus;
  done: boolean;
  submission_types: string[];
  assignment_group_id: number | null;
  checkpoints?: CheckpointOut[];
}

export function mapCheckpoints(a: CanvasAssignment, tz: string): CheckpointOut[] | undefined {
  if (!Array.isArray(a.checkpoints) || a.checkpoints.length === 0) return undefined;
  return a.checkpoints.map((c) => ({
    tag: c.tag ?? null,
    name: c.name ?? null,
    due_at: c.due_at ?? null,
    due_local: localDateTime(c.due_at, tz),
    lock_at: c.lock_at ?? null,
    points_possible: c.points_possible ?? null,
  }));
}

/** The sub-submission for one checkpoint, or null when Canvas did not return one. */
export function checkpointSubmission(a: CanvasAssignment, tag: string | undefined | null): CanvasSubmission | null {
  const list = a.submission?.sub_assignment_submissions;
  if (!Array.isArray(list) || !tag) return null;
  return list.find((s) => s.sub_assignment_tag === tag) ?? null;
}

function baseRow(
  a: CanvasAssignment,
  courseId: number | null,
  ctx: SummaryContext,
  part: { tag: string | null; name: string | null; due_at: string | null; lock_at: string | null; points: number | null; sub: CanvasSubmission | null | undefined },
): SummaryRow {
  const { status, done, flags } = computeStatus(part.sub, part.due_at, part.lock_at, ctx.now ?? Date.now());
  return {
    id: a.id,
    course_id: courseId,
    assignment_id: a.id,
    checkpoint_tag: part.tag,
    title: part.name,
    name: part.name,
    url: ctx.absoluteUrl(a.html_url),
    due_at: part.due_at,
    due_local: localDateTime(part.due_at, ctx.tz),
    due_date_local: localDay(part.due_at, ctx.tz),
    lock_at: part.lock_at,
    points_possible: part.points,
    status,
    done,
    ...flags,
    submission_types: a.submission_types ?? [],
    assignment_group_id: a.assignment_group_id ?? null,
  };
}

/** One row per assignment; a checkpointed assignment also carries `checkpoints`. */
export function summarizeAssignment(a: CanvasAssignment, courseId: number | null, ctx: SummaryContext): SummaryRow {
  const row = baseRow(a, courseId ?? a.course_id ?? null, ctx, {
    tag: null,
    name: a.name ?? null,
    due_at: a.due_at ?? null,
    lock_at: a.lock_at ?? null,
    points: a.points_possible ?? null,
    sub: a.submission,
  });
  const cps = mapCheckpoints(a, ctx.tz);
  if (cps) row.checkpoints = cps;
  return row;
}

/**
 * Rows with checkpoints expanded: a checkpointed assignment becomes one row per checkpoint
 * (checkpoint_tag set, the checkpoint's own due date), so a checkpointed discussion whose
 * parent has no due_at still appears. Other assignments are one row.
 */
export function expandAssignment(a: CanvasAssignment, courseId: number | null, ctx: SummaryContext): SummaryRow[] {
  if (!Array.isArray(a.checkpoints) || a.checkpoints.length === 0) return [summarizeAssignment(a, courseId, ctx)];
  return a.checkpoints.map((c) => {
    const tag = c.tag ?? null;
    const label = c.name ?? (tag ? tag.replace(/_/g, " ") : null);
    return baseRow(a, courseId ?? a.course_id ?? null, ctx, {
      tag,
      name: a.name ? (label ? `${a.name} (${label})` : a.name) : label,
      due_at: c.due_at ?? null,
      lock_at: c.lock_at ?? a.lock_at ?? null,
      points: c.points_possible ?? null,
      sub: checkpointSubmission(a, tag),
    });
  });
}

/* ------------------------------------------------------------------------- */
/* Fetching                                                                  */
/* ------------------------------------------------------------------------- */

/** Includes for every per-course assignment fetch, so all tools share one cached response. */
export const ASSIGNMENT_INCLUDES = ["submission", "checkpoints", "sub_assignment_submissions"];
const ASSIGNMENT_LIMIT = 1000;

/** All assignments for one course with submission + checkpoints. Cached 60 s by the client. */
export function courseAssignments(client: CanvasClient, courseId: number): Promise<CanvasAssignment[]> {
  return client.list<CanvasAssignment>(`courses/${courseId}/assignments`, { "include[]": ASSIGNMENT_INCLUDES }, ASSIGNMENT_LIMIT);
}

export interface ExcludedCourse {
  id: number;
  name: string | null;
  term: string | null;
}

export interface CourseError {
  course_id: number | null;
  message: string;
}

/**
 * The one course-listing helper. Active enrollments; drops only courses whose term name is in
 * EXCLUDE_TERMS (case-insensitive). A missing term never drops a course.
 */
export async function listCourses(
  client: CanvasClient,
  excludeTerms: string[],
  include: string[] = ["term"],
  opts: { activeOnly?: boolean } = {},
): Promise<{ courses: CanvasCourse[]; excluded_courses: ExcludedCourse[] }> {
  const params: Record<string, string | string[]> = { "include[]": [...new Set(["term", ...include])] };
  if (opts.activeOnly !== false) params.enrollment_state = "active";
  const all = await client.list<CanvasCourse>("courses", params, 200);
  const drop = new Set(excludeTerms.map((t) => t.toLowerCase()));
  const courses: CanvasCourse[] = [];
  const excluded_courses: ExcludedCourse[] = [];
  for (const c of all) {
    const term = c.term?.name ?? null;
    if (term && drop.has(term.toLowerCase())) excluded_courses.push({ id: c.id, name: c.name ?? null, term });
    else courses.push(c);
  }
  return { courses, excluded_courses };
}

/** Run `fn` per course in small parallel batches; failures become `errors` entries, never thrown. */
export async function perCourse<T>(
  courses: Array<{ id: number }>,
  fn: (courseId: number) => Promise<T>,
  concurrency = 4,
): Promise<{ results: Map<number, T>; errors: CourseError[] }> {
  const results = new Map<number, T>();
  const errors: CourseError[] = [];
  const queue = [...courses];
  const workers = Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
    for (let c = queue.shift(); c; c = queue.shift()) {
      try {
        results.set(c.id, await fn(c.id));
      } catch (err) {
        errors.push({ course_id: c.id, message: errorText(err) });
      }
    }
  });
  await Promise.all(workers);
  return { results, errors };
}
