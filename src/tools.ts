import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CanvasClient, CanvasError, htmlToText, truncate } from "./canvas.js";

const CHARACTER_LIMIT = 25_000;

interface CanvasCourse {
  id: number;
  name?: string;
  course_code?: string;
  start_at?: string | null;
  end_at?: string | null;
  time_zone?: string;
  syllabus_body?: string | null;
  term?: { id: number; name?: string };
  teachers?: Array<{ id: number; display_name?: string }>;
  enrollments?: Array<{
    type?: string;
    computed_current_score?: number | null;
    computed_current_grade?: string | null;
  }>;
}

interface CanvasAssignment {
  id: number;
  name?: string;
  due_at?: string | null;
  points_possible?: number | null;
  html_url?: string;
  course_id?: number;
  submission_types?: string[];
  description?: string | null;
  has_submitted_submissions?: boolean;
  submission?: {
    submitted_at?: string | null;
    score?: number | null;
    grade?: string | null;
    workflow_state?: string;
    missing?: boolean;
    late?: boolean;
  };
}

interface CanvasAnnouncement {
  id: number;
  title?: string;
  message?: string | null;
  posted_at?: string | null;
  html_url?: string;
  context_code?: string;
}

const ok = (payload: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  structuredContent: payload as Record<string, unknown>,
});

const fail = (message: string) => ({
  content: [{ type: "text" as const, text: `Error: ${message}` }],
  isError: true,
});

/** Wrap a handler so CanvasError becomes a clean tool error instead of a stack trace. */
async function guard<T>(fn: () => Promise<T>): Promise<T | ReturnType<typeof fail>> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof CanvasError) return fail(err.message);
    return fail(err instanceof Error ? err.message : String(err));
  }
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

function assignmentSummary(a: CanvasAssignment) {
  const s = a.submission;
  let status: string;
  if (s?.workflow_state === "graded") status = "graded";
  else if (s?.submitted_at) status = "submitted";
  else if (s?.missing) status = "missing";
  else if (a.due_at && new Date(a.due_at) < new Date()) status = "overdue";
  else status = "open";

  return {
    id: a.id,
    course_id: a.course_id ?? null,
    name: a.name ?? null,
    due_at: a.due_at ?? null,
    points_possible: a.points_possible ?? null,
    status,
    late: s?.late ?? false,
    score: s?.score ?? null,
    grade: s?.grade ?? null,
    submission_types: a.submission_types ?? [],
    url: a.html_url ?? null,
  };
}

export function registerTools(server: McpServer, client: CanvasClient): void {
  server.registerTool(
    "canvas_whoami",
    {
      title: "Verify Canvas connection",
      description: `Confirm the Canvas token works and report which account it belongs to.

Use this first when any other tool returns an auth error — it distinguishes a bad token from a bad course id.

Returns: { id: number, name: string, primary_email: string }`,
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async () =>
      guard(async () => {
        const me = await client.whoami();
        return ok({ id: me.id, name: me.name, primary_email: me.primary_email ?? null });
      }),
  );

  server.registerTool(
    "canvas_list_courses",
    {
      title: "List Canvas courses",
      description: `List the student's courses, optionally filtered to a term.

Args:
  - term (string, optional): Match against term name, case-insensitive substring (e.g. "Fall 2026").
  - active_only (boolean): Exclude concluded/non-academic shells. Default true.

Returns: { count: number, courses: [{ id, code, name, term, start_at, end_at, teachers[], current_score, current_grade }] }

Use the returned numeric "id" for every other course-scoped tool.`,
      inputSchema: {
        term: z.string().max(60).optional().describe('Term name filter, e.g. "Fall 2026"'),
        active_only: z.boolean().default(true).describe("Exclude concluded and non-academic courses"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ term, active_only }) =>
      guard(async () => {
        const params: Record<string, string | string[]> = {
          "include[]": ["term", "teachers", "total_scores"],
        };
        if (active_only) params.enrollment_state = "active";

        const courses = await client.list<CanvasCourse>("courses", params, 100);
        let out = courses.map(courseSummary);
        if (term) {
          const needle = term.toLowerCase();
          out = out.filter((c) => (c.term ?? "").toLowerCase().includes(needle));
        }
        if (active_only) {
          out = out.filter((c) => c.term !== "Non-Academic" && c.term !== "Default Term");
        }
        return ok({ count: out.length, courses: out });
      }),
  );

  server.registerTool(
    "canvas_list_assignments",
    {
      title: "List assignments for a course",
      description: `List assignments for one course, including the student's own submission status.

Args:
  - course_id (number): Numeric Canvas course id from canvas_list_courses.
  - bucket ('upcoming'|'past'|'overdue'|'unsubmitted'|'all'): Server-side filter. Default 'all'.
  - limit (number): Max results, 1-200. Default 100.

Returns: { course_id, count, assignments: [{ id, name, due_at, points_possible, status, late, score, grade, submission_types[], url }] }

"status" is one of: graded, submitted, missing, overdue, open.`,
      inputSchema: {
        course_id: z.number().int().positive().describe("Numeric Canvas course id"),
        bucket: z
          .enum(["upcoming", "past", "overdue", "unsubmitted", "all"])
          .default("all")
          .describe("Canvas-side filter bucket"),
        limit: z.number().int().min(1).max(200).default(100).describe("Max assignments to return"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ course_id, bucket, limit }) =>
      guard(async () => {
        const params: Record<string, string | string[]> = { "include[]": ["submission"] };
        if (bucket !== "all") params.bucket = bucket;
        const items = await client.list<CanvasAssignment>(
          `courses/${course_id}/assignments`,
          params,
          limit,
        );
        const assignments = items.map((a) => assignmentSummary({ ...a, course_id }));
        return ok({ course_id, count: assignments.length, assignments });
      }),
  );

  server.registerTool(
    "canvas_upcoming_work",
    {
      title: "What is due soon across all courses",
      description: `Aggregate every assignment due within the next N days across all active courses, sorted earliest first.

This is the main daily-briefing tool. Prefer it over calling canvas_list_assignments per course.

Args:
  - days (number): Look-ahead window, 1-60. Default 7.
  - include_overdue (boolean): Also include past-due unsubmitted work. Default true.

Returns: { window_days, generated_at, count, items: [{ course_code, course_name, ...assignment fields }] }`,
      inputSchema: {
        days: z.number().int().min(1).max(60).default(7).describe("Days to look ahead"),
        include_overdue: z.boolean().default(true).describe("Include past-due unsubmitted work"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ days, include_overdue }) =>
      guard(async () => {
        const courses = await client.list<CanvasCourse>(
          "courses",
          { enrollment_state: "active", "include[]": ["term"] },
          100,
        );
        const real = courses.filter(
          (c) => c.term?.name && c.term.name !== "Non-Academic" && c.term.name !== "Default Term",
        );

        const now = Date.now();
        const horizon = now + days * 86_400_000;
        const items: Array<Record<string, unknown>> = [];

        for (const c of real) {
          let list: CanvasAssignment[] = [];
          try {
            list = await client.list<CanvasAssignment>(
              `courses/${c.id}/assignments`,
              { "include[]": ["submission"] },
              200,
            );
          } catch {
            continue; // an unpublished or restricted course shouldn't kill the whole brief
          }
          for (const a of list) {
            if (!a.due_at) continue;
            const due = new Date(a.due_at).getTime();
            const s = assignmentSummary({ ...a, course_id: c.id });
            const upcoming = due >= now && due <= horizon;
            const overdue = include_overdue && due < now && (s.status === "overdue" || s.status === "missing");
            if (upcoming || overdue) {
              items.push({ course_code: c.course_code ?? null, course_name: c.name ?? null, ...s });
            }
          }
        }

        items.sort((a, b) => String(a.due_at).localeCompare(String(b.due_at)));
        return ok({
          window_days: days,
          generated_at: new Date().toISOString(),
          count: items.length,
          items,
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

Returns: { count, courses: [{ id, code, name, term, current_score, current_grade }] }

Note: current_score reflects only graded work, so it moves as the term progresses.`,
      inputSchema: {
        term: z.string().max(60).optional().describe('Term name filter, e.g. "Fall 2026"'),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ term }) =>
      guard(async () => {
        const courses = await client.list<CanvasCourse>(
          "courses",
          { enrollment_state: "active", "include[]": ["term", "total_scores"] },
          100,
        );
        let out = courses
          .filter((c) => c.term?.name && c.term.name !== "Non-Academic" && c.term.name !== "Default Term")
          .map(courseSummary)
          .map(({ id, code, name, term: t, current_score, current_grade }) => ({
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
        return ok({ count: out.length, courses: out });
      }),
  );

  server.registerTool(
    "canvas_get_syllabus",
    {
      title: "Get a course syllabus as plain text",
      description: `Fetch one course's syllabus body, converted from HTML to readable text.

Args:
  - course_id (number): Numeric Canvas course id.

Returns: { course_id, code, name, start_at, end_at, time_zone, syllabus_text, characters }

Returns an empty syllabus_text when the instructor has not published one. Long syllabi are truncated with an explicit marker.`,
      inputSchema: {
        course_id: z.number().int().positive().describe("Numeric Canvas course id"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ course_id }) =>
      guard(async () => {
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

Returns: { count, announcements: [{ id, course_id, title, posted_at, text, url }] }`,
      inputSchema: {
        course_ids: z
          .array(z.number().int().positive())
          .min(1)
          .max(12)
          .describe("Numeric Canvas course ids"),
        days: z.number().int().min(1).max(90).default(14).describe("Days of history"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ course_ids, days }) =>
      guard(async () => {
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
          text: truncate(htmlToText(a.message), 2_000),
          url: a.html_url ?? null,
        }));
        announcements.sort((a, b) => String(b.posted_at).localeCompare(String(a.posted_at)));
        return ok({ count: announcements.length, announcements });
      }),
  );
}
