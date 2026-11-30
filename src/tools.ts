import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { htmlToText, truncate } from "./canvas.js";
import {
  type CanvasAssignment,
  type CanvasCourse,
  ASSIGNMENT_INCLUDES,
  courseAssignments,
  expandAssignment,
  listCourses,
  perCourse,
  summarizeAssignment,
} from "./assignments.js";
import type { ToolContext } from "./context.js";
import { addDays, localDateTime, startOfLocalDay, tzFields } from "./time.js";
import { READ_ONLY, guard, ok } from "./util.js";

const CHARACTER_LIMIT = 25_000;

interface CanvasAnnouncement {
  id: number;
  title?: string;
  message?: string | null;
  posted_at?: string | null;
  html_url?: string;
  context_code?: string;
}

function courseSummary(c: CanvasCourse) {
  const enr = c.enrollments?.find((e) => e.type === "student");
  return {
    id: c.id,
    code: c.course_code ?? null,
    name: c.name ?? null,
    term: c.term?.name ?? null,
    start_at: c.start_at ?? null,
    end_at: c.end_at ?? null,
    teachers: (c.teachers ?? []).map((t) => t.display_name).filter(Boolean),
    current_score: enr?.computed_current_score ?? null,
    current_grade: enr?.computed_current_grade ?? null,
  };
}

const STATUS_DOC = `"status" is one of: open, overdue, missing, submitted, graded, excused, auto_zeroed, auto_zeroed_closed.
"auto_zeroed" means an external tool wrote a 0 at the deadline (submitted_at at the due time, score 0, negative grader_id) and the item is still open: it is NOT done. "auto_zeroed_closed" is the same but the item is locked. "done" is true only for submitted, graded or excused.`;

export function registerTools(server: McpServer, ctx: ToolContext): void {
  const { client } = ctx;

  server.registerTool(
    "canvas_whoami",
    {
      title: "Verify Canvas connection",
      description: `Confirm the Canvas token works, report which account it belongs to, and the timezone the server uses for every date.

Use this first when any other tool returns an auth error — it distinguishes a bad token from a bad course id.

Returns: { id, name, primary_email, canvas_time_zone, timezone, timezone_source ("env"|"canvas"|"fallback"), today_local }

"today_local" is today's date in the server timezone; use it instead of a client clock.`,
      inputSchema: {},
      annotations: READ_ONLY,
    },
    async () =>
      guard(async () => {
        const me = await client.whoami();
        const tz = await ctx.tz.resolve();
        return ok({
          id: me.id,
          name: me.name,
          primary_email: me.primary_email ?? null,
          canvas_time_zone: me.time_zone ?? null,
          ...tzFields(tz),
        });
      }),
  );

  server.registerTool(
    "canvas_list_courses",
    {
      title: "List Canvas courses",
      description: `List the student's courses, optionally filtered to a term.

Args:
  - term (string, optional): Match against term name, case-insensitive substring (e.g. "Fall 2026").
  - active_only (boolean): Only active enrollments. Default true.

Courses whose term name is listed in the server's EXCLUDE_TERMS setting are left out and reported in "excluded_courses". A course with no term is never dropped.

Returns: { count, timezone, timezone_source, today_local, courses: [{ id, code, name, term, start_at, end_at, teachers[], current_score, current_grade }], excluded_courses: [{ id, name, term }] }

Use the returned numeric "id" for every other course-scoped tool.`,
      inputSchema: {
        term: z.string().max(60).optional().describe('Term name filter, e.g. "Fall 2026"'),
        active_only: z.boolean().default(true).describe("Only active enrollments"),
      },
      annotations: READ_ONLY,
    },
    async ({ term, active_only }) =>
      guard(async () => {
        const tz = await ctx.tz.resolve();
        const { courses, excluded_courses } = await listCourses(client, ctx.excludeTerms, ["term", "teachers", "total_scores"], {
          activeOnly: active_only,
        });
        let out = courses.map(courseSummary);
        if (term) {
          const needle = term.toLowerCase();
          out = out.filter((c) => (c.term ?? "").toLowerCase().includes(needle));
        }
        return ok({ count: out.length, ...tzFields(tz), courses: out, excluded_courses });
      }),
  );

  server.registerTool(
    "canvas_list_assignments",
    {
      title: "List assignments for a course",
      description: `List assignments for one course, including the student's own submission status and discussion checkpoints.

Args:
  - course_id (number): Numeric Canvas course id from canvas_list_courses.
  - bucket ('upcoming'|'past'|'overdue'|'unsubmitted'|'all'): Server-side filter. Default 'all'.
  - limit (number): Max results, 1-200. Default 100.
  - expand_checkpoints (boolean): Return one row per checkpoint (e.g. initial post and replies of a graded discussion) instead of one row per assignment. Default false.

Returns: { course_id, count, timezone, timezone_source, today_local, assignments: [{ id, course_id, assignment_id, checkpoint_tag, title, name, url, due_at, due_local, due_date_local, lock_at, points_possible, status, done, submitted, graded, missing, excused, late, score, grade, grader_id, submitted_at, submission_types[], assignment_group_id, checkpoints? }] }

"checkpoints" (only on checkpointed assignments): [{ tag, name, due_at, due_local, lock_at, points_possible }]; tag is e.g. "reply_to_topic" (initial post) or "reply_to_entry" (replies).
due_local is "YYYY-MM-DD HH:mm" and due_date_local "YYYY-MM-DD", both in the server timezone (TIMEZONE).
${STATUS_DOC}`,
      inputSchema: {
        course_id: z.number().int().positive().describe("Numeric Canvas course id"),
        bucket: z
          .enum(["upcoming", "past", "overdue", "unsubmitted", "all"])
          .default("all")
          .describe("Canvas-side filter bucket"),
        limit: z.number().int().min(1).max(200).default(100).describe("Max assignments to return"),
        expand_checkpoints: z.boolean().default(false).describe("One row per discussion checkpoint"),
      },
      annotations: READ_ONLY,
    },
    async ({ course_id, bucket, limit, expand_checkpoints }) =>
      guard(async () => {
        const tz = await ctx.tz.resolve();
        const params: Record<string, string | string[]> = { "include[]": ASSIGNMENT_INCLUDES };
        if (bucket !== "all") params.bucket = bucket;
        const items = await client.list<CanvasAssignment>(`courses/${course_id}/assignments`, params, limit);
        const sctx = { tz: tz.timezone, absoluteUrl: (u: string | null | undefined) => client.absoluteUrl(u) };
        const assignments = expand_checkpoints
          ? items.flatMap((a) => expandAssignment(a, course_id, sctx))
          : items.map((a) => summarizeAssignment(a, course_id, sctx));
        return ok({ course_id, count: assignments.length, ...tzFields(tz), assignments });
      }),
  );

  server.registerTool(
    "canvas_upcoming_work",
    {
      title: "What is due soon across all courses",
      description: `Aggregate every assignment due from now through the end of the local day N days ahead, across all active courses, sorted earliest first. Discussion checkpoints are expanded (one row per checkpoint, checkpoint_tag set).

Prefer it over calling canvas_list_assignments per course. For discussions, ungraded to-do pages and calendar items use canvas_planner_items.

Args:
  - days (number): Look-ahead window, 1-60. Default 7.
  - include_overdue (boolean): Also include past-due work that is not done (overdue, missing, auto_zeroed, auto_zeroed_closed). Default true.

Returns: { window_days, generated_at, timezone, timezone_source, today_local, count, items: [{ course_code, course_name, course_id, assignment_id, checkpoint_tag, title, url, due_at, due_local, due_date_local, lock_at, points_possible, status, done, submitted, graded, missing, excused, late, score, grader_id, ... }], excluded_courses, errors: [{ course_id, message }] }

${STATUS_DOC}
A course that fails to load is listed in "errors"; the rest still return.`,
      inputSchema: {
        days: z.number().int().min(1).max(60).default(7).describe("Days to look ahead"),
        include_overdue: z.boolean().default(true).describe("Include past-due work that is not done"),
      },
      annotations: READ_ONLY,
    },
    async ({ days, include_overdue }) =>
      guard(async () => {
        const tz = await ctx.tz.resolve();
        const { courses, excluded_courses } = await listCourses(client, ctx.excludeTerms);
        const now = Date.now();
        const fields = tzFields(tz, now);
        const horizon = startOfLocalDay(addDays(fields.today_local, days + 1), tz.timezone).getTime();
        const sctx = { tz: tz.timezone, absoluteUrl: (u: string | null | undefined) => client.absoluteUrl(u), now };

        const { results, errors } = await perCourse(courses, (id) => courseAssignments(client, id));
        const items: Array<Record<string, unknown>> = [];
        for (const c of courses) {
          for (const a of results.get(c.id) ?? []) {
            for (const s of expandAssignment(a, c.id, sctx)) {
              if (!s.due_at) continue;
              const due = Date.parse(s.due_at);
              const upcoming = due >= now && due < horizon;
              const overdue = include_overdue && due < now && !s.done;
              if (upcoming || overdue) items.push({ course_code: c.course_code ?? null, course_name: c.name ?? null, ...s });
            }
          }
        }

        items.sort((a, b) => String(a.due_at).localeCompare(String(b.due_at)));
        return ok({
          window_days: days,
          generated_at: new Date(now).toISOString(),
          ...fields,
          count: items.length,
          items,
          excluded_courses,
          errors,
        });
      }),
  );

  server.registerTool(
    "canvas_get_grades",
    {
      title: "Current grades across courses",
      description: `Report the student's current score and letter grade in each active course.

Args:
  - term (string, optional): Term name filter, e.g. "Fall 2026".

Returns: { count, courses: [{ id, code, name, term, current_score, current_grade }], excluded_courses }

Note: current_score reflects only graded work, so it moves as the term progresses.`,
      inputSchema: {
        term: z.string().max(60).optional().describe('Term name filter, e.g. "Fall 2026"'),
      },
      annotations: READ_ONLY,
    },
    async ({ term }) =>
      guard(async () => {
        const { courses, excluded_courses } = await listCourses(client, ctx.excludeTerms, ["term", "total_scores"]);
        let out = courses.map(courseSummary).map(({ id, code, name, term: t, current_score, current_grade }) => ({
          id,
          code,
          name,
          term: t,
          current_score,
          current_grade,
        }));
        if (term) {
          const needle = term.toLowerCase();
          out = out.filter((c) => (c.term ?? "").toLowerCase().includes(needle));
        }
        return ok({ count: out.length, courses: out, excluded_courses });
      }),
  );

  server.registerTool(
    "canvas_get_syllabus",
    {
      title: "Get a course syllabus as plain text",
      description: `Fetch one course's syllabus body, converted from HTML to readable text.

Args:
  - course_id (number): Numeric Canvas course id.

Returns: { course_id, code, name, start_at, end_at, time_zone, syllabus_text, characters, timezone, timezone_source, today_local }

"time_zone" is the course's own Canvas setting; "timezone" is the zone this server uses for every date.

Returns an empty syllabus_text when the instructor has not published one. Long syllabi are truncated with an explicit marker.`,
      inputSchema: {
        course_id: z.number().int().positive().describe("Numeric Canvas course id"),
      },
      annotations: READ_ONLY,
    },
    async ({ course_id }) =>
      guard(async () => {
        const tz = await ctx.tz.resolve();
        const c = await client.get<CanvasCourse>(`courses/${course_id}`, {
          "include[]": ["syllabus_body", "term"],
        });
        const text = htmlToText(c.syllabus_body);
        return ok({
          course_id,
          code: c.course_code ?? null,
          name: c.name ?? null,
          start_at: c.start_at ?? null,
          end_at: c.end_at ?? null,
          time_zone: c.time_zone ?? null,
          syllabus_text: truncate(text, CHARACTER_LIMIT),
          characters: text.length,
          ...tzFields(tz),
        });
      }),
  );

  server.registerTool(
    "canvas_list_announcements",
    {
      title: "Recent announcements",
      description: `List recent instructor announcements across the given courses.

Args:
  - course_ids (number[]): Course ids to check, 1-12 entries.
  - days (number): How far back to look, 1-90. Default 14.

Returns: { count, timezone, timezone_source, today_local, announcements: [{ id, course_id, title, posted_at, posted_local, text, url }] }`,
      inputSchema: {
        course_ids: z
          .array(z.number().int().positive())
          .min(1)
          .max(12)
          .describe("Numeric Canvas course ids"),
        days: z.number().int().min(1).max(90).default(14).describe("Days of history"),
      },
      annotations: READ_ONLY,
    },
    async ({ course_ids, days }) =>
      guard(async () => {
        const tz = await ctx.tz.resolve();
        const start = new Date(Date.now() - days * 86_400_000).toISOString();
        const items = await client.list<CanvasAnnouncement>(
          "announcements",
          {
            "context_codes[]": course_ids.map((id) => `course_${id}`),
            start_date: start,
            end_date: new Date().toISOString(),
          },
          100,
        );
        const announcements = items.map((a) => ({
          id: a.id,
          course_id: a.context_code ? Number(a.context_code.replace("course_", "")) : null,
          title: a.title ?? null,
          posted_at: a.posted_at ?? null,
          posted_local: localDateTime(a.posted_at, tz.timezone),
          text: truncate(htmlToText(a.message), 2_000),
          url: client.absoluteUrl(a.html_url),
        }));
        announcements.sort((a, b) => String(b.posted_at).localeCompare(String(a.posted_at)));
        return ok({ count: announcements.length, ...tzFields(tz), announcements });
      }),
  );
}
