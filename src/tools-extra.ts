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
  mapCheckpoints,
  perCourse,
  summarizeAssignment,
} from "./assignments.js";
import type { ToolContext } from "./context.js";
import { localDateTime, tzFields } from "./time.js";
import { READ_ONLY, guard, ok } from "./util.js";

interface AssignmentGroup {
  id: number;
  name?: string;
  group_weight?: number;
  assignments?: Array<{
    id: number;
    name?: string;
    points_possible?: number | null;
    due_at?: string | null;
    omit_from_final_grade?: boolean;
    submission?: {
      score?: number | null;
      workflow_state?: string;
      excused?: boolean;
      submitted_at?: string | null;
      missing?: boolean;
    };
  }>;
  rules?: { drop_lowest?: number; drop_highest?: number };
}

export function registerExtraTools(server: McpServer, ctx: ToolContext): void {
  const { client } = ctx;
  server.registerTool(
    "canvas_get_grade_breakdown",
    {
      title: "Grade breakdown by assignment group",
      description: `Break a course grade down by assignment group, respecting whether the course actually uses weighted grading.

Unlike a naive weight-based projection, this checks \`apply_assignment_group_weights\` first. Courses graded on raw points report weights as null rather than a misleading 0%.

Args:
  - course_id (number): Numeric Canvas course id.

Returns: {
  course_id, course_code, weighted: boolean,
  groups: [{ id, name, weight, earned, possible, percent, graded_count, drop_rules }],
  overall_percent
}`,
      inputSchema: { course_id: z.number().int().positive().describe("Numeric Canvas course id") },
      annotations: READ_ONLY,
    },
    async ({ course_id }) =>
      guard(async () => {
        const course = await client.get<CanvasCourse>(`courses/${course_id}`, {});
        const weighted = course.apply_assignment_group_weights === true;
        const groups = await client.list<AssignmentGroup>(
          `courses/${course_id}/assignment_groups`,
          { "include[]": ["assignments", "submission"] },
          50,
        );

        let totalEarned = 0;
        let totalPossible = 0;
        let weightedSum = 0;
        let weightUsed = 0;

        const out = groups.map((g) => {
          let earned = 0;
          let possible = 0;
          let graded = 0;
          for (const a of g.assignments ?? []) {
            const s = a.submission;
            if (a.omit_from_final_grade) continue;
            if (s?.excused) continue;
            if (s?.workflow_state !== "graded" || s.score === null || s.score === undefined) continue;
            earned += s.score;
            possible += a.points_possible ?? 0;
            graded++;
          }
          const percent = possible > 0 ? Math.round((earned / possible) * 1000) / 10 : null;
          totalEarned += earned;
          totalPossible += possible;
          if (weighted && percent !== null && (g.group_weight ?? 0) > 0) {
            weightedSum += (percent * (g.group_weight ?? 0)) / 100;
            weightUsed += g.group_weight ?? 0;
          }
          return {
            id: g.id,
            name: g.name ?? null,
            weight: weighted ? (g.group_weight ?? 0) : null,
            earned,
            possible,
            percent,
            graded_count: graded,
            drop_rules: g.rules ?? null,
          };
        });

        const overall = weighted
          ? weightUsed > 0
            ? Math.round((weightedSum / weightUsed) * 1000) / 10
            : null
          : totalPossible > 0
            ? Math.round((totalEarned / totalPossible) * 1000) / 10
            : null;

        return ok({
          course_id,
          course_code: course.course_code ?? null,
          weighted,
          groups: out,
          overall_percent: overall,
        });
      }),
  );

  server.registerTool(
    "canvas_priority_dashboard",
    {
      title: "Ranked priority dashboard",
      description: `Rank all pending work across courses by urgency, so the highest-leverage task is first. Discussion checkpoints are expanded (one row per checkpoint).

Score combines days remaining, point value, and overdue status. Dates are bucketed by your local time (the server's TIMEZONE), so an 11:59 PM local deadline stays on its own day instead of sliding to the next.

Pending means not done: open, overdue, missing, auto_zeroed and auto_zeroed_closed are kept (an auto-zeroed item has submitted_at set but is NOT done); submitted, graded and excused are dropped.

Args:
  - days_ahead (number): Look-ahead window, 1-60. Default 21.

Returns: {
  generated_at, timezone, timezone_source, today_local, overdue_count, upcoming_count,
  by_day: { "YYYY-MM-DD": [items] },
  ranked: [{ rank, course_id, course_code, assignment_id, checkpoint_tag, title, name, url, due_at, due_local, due_date_local, lock_at, points_possible, status, days_left, overdue, score }],
  excluded_courses, errors: [{ course_id, message }]
}

"score" here is the priority score, not a grade.`,
      inputSchema: {
        days_ahead: z.number().int().min(1).max(60).default(21).describe("Look-ahead window in days"),
      },
      annotations: READ_ONLY,
    },
    async ({ days_ahead }) =>
      guard(async () => {
        const tz = await ctx.tz.resolve();
        const { courses, excluded_courses } = await listCourses(client, ctx.excludeTerms);
        const now = Date.now();
        const horizon = now + days_ahead * 86_400_000;
        const sctx = { tz: tz.timezone, absoluteUrl: (u: string | null | undefined) => client.absoluteUrl(u), now };

        interface Item {
          course_id: number;
          course_code: string | null;
          assignment_id: number;
          checkpoint_tag: string | null;
          title: string | null;
          name: string | null;
          url: string | null;
          due_at: string;
          due_local: string | null;
          due_date_local: string;
          lock_at: string | null;
          points_possible: number;
          status: string;
          days_left: number;
          overdue: boolean;
          score: number;
        }
        const items: Item[] = [];

        // one bad course must not kill the dashboard: failures land in `errors`
        const { results, errors } = await perCourse(courses, (id) => courseAssignments(client, id));
        for (const c of courses) {
          for (const a of results.get(c.id) ?? []) {
            for (const s of expandAssignment(a, c.id, sctx)) {
              if (!s.due_at || s.done) continue;
              const due = Date.parse(s.due_at);
              const overdue = due < now;
              if (!overdue && due > horizon) continue;

              const pts = s.points_possible ?? 0;
              const daysLeft = Math.round(((due - now) / 86_400_000) * 10) / 10;
              const urgency = overdue ? 100 : Math.max(0, 40 - daysLeft * 2);
              const score = Math.round((urgency + Math.min(pts, 100) * 0.6) * 10) / 10;

              items.push({
                course_id: c.id,
                course_code: c.course_code ?? null,
                assignment_id: s.assignment_id,
                checkpoint_tag: s.checkpoint_tag,
                title: s.title,
                name: s.name,
                url: s.url,
                due_at: s.due_at,
                due_local: s.due_local,
                due_date_local: s.due_date_local ?? "",
                lock_at: s.lock_at,
                points_possible: pts,
                status: s.status,
                days_left: daysLeft,
                overdue,
                score,
              });
            }
          }
        }

        items.sort((a, b) => b.score - a.score || a.due_at.localeCompare(b.due_at));
        const ranked = items.map((it, i) => ({ rank: i + 1, ...it }));

        const byDay: Record<string, Item[]> = {};
        for (const it of [...items].sort((a, b) => a.due_at.localeCompare(b.due_at))) (byDay[it.due_date_local] ??= []).push(it);

        return ok({
          generated_at: new Date(now).toISOString(),
          ...tzFields(tz, now),
          overdue_count: items.filter((i) => i.overdue).length,
          upcoming_count: items.filter((i) => !i.overdue).length,
          by_day: byDay,
          ranked,
          excluded_courses,
          errors,
        });
      }),
  );

  server.registerTool(
    "canvas_list_modules",
    {
      title: "Course modules and completion",
      description: `List a course's modules with items and completion state.

Args:
  - course_id (number)
  - include_items (boolean): Include each module's items. Default true.

Returns: { course_id, count, timezone, timezone_source, today_local, modules: [{ id, name, position, state, completed_at, items: [{ id, title, type, url, completed, locked }] }] }`,
      inputSchema: {
        course_id: z.number().int().positive().describe("Numeric Canvas course id"),
        include_items: z.boolean().default(true).describe("Include module items"),
      },
      annotations: READ_ONLY,
    },
    async ({ course_id, include_items }) =>
      guard(async () => {
        const tz = await ctx.tz.resolve();
        const params: Record<string, string | string[]> = {};
        if (include_items) params["include[]"] = ["items", "content_details"];
        const mods = await client.list<{
          id: number;
          name?: string;
          position?: number;
          state?: string;
          completed_at?: string | null;
          items?: Array<{
            id: number;
            title?: string;
            type?: string;
            html_url?: string;
            completion_requirement?: { completed?: boolean };
            content_details?: { locked_for_user?: boolean };
          }>;
        }>(`courses/${course_id}/modules`, params, 100);

        return ok({
          course_id,
          count: mods.length,
          ...tzFields(tz),
          modules: mods.map((m) => ({
            id: m.id,
            name: m.name ?? null,
            position: m.position ?? null,
            state: m.state ?? null,
            completed_at: m.completed_at ?? null,
            items: (m.items ?? []).map((i) => ({
              id: i.id,
              title: i.title ?? null,
              type: i.type ?? null,
              url: client.absoluteUrl(i.html_url),
              completed: i.completion_requirement?.completed ?? null,
              locked: i.content_details?.locked_for_user ?? false,
            })),
          })),
        });
      }),
  );

  server.registerTool(
    "canvas_get_instructor_info",
    {
      title: "Instructor and TA contacts",
      description: `Get teacher and TA contact details for a course — useful for drafting emails or office-hours outreach.

Args:
  - course_id (number)

Returns: { course_id, count, people: [{ id, name, email, role, bio }] }`,
      inputSchema: { course_id: z.number().int().positive().describe("Numeric Canvas course id") },
      annotations: READ_ONLY,
    },
    async ({ course_id }) =>
      guard(async () => {
        const people = await client.list<{
          id: number;
          name?: string;
          email?: string;
          bio?: string | null;
          enrollments?: Array<{ type?: string }>;
        }>(
          `courses/${course_id}/users`,
          { "enrollment_type[]": ["teacher", "ta"], "include[]": ["email", "bio", "enrollments"] },
          50,
        );
        return ok({
          course_id,
          count: people.length,
          people: people.map((p) => ({
            id: p.id,
            name: p.name ?? null,
            email: p.email ?? null,
            role: p.enrollments?.[0]?.type ?? null,
            bio: p.bio ? truncate(htmlToText(p.bio), 600) : null,
          })),
        });
      }),
  );

  server.registerTool(
    "canvas_get_assignment",
    {
      title: "Full assignment detail",
      description: `Get one assignment's full description, rubric, checkpoints, and submission state — use when the student asks what an assignment actually requires.

Args:
  - course_id (number)
  - assignment_id (number)

Returns: { course_id, assignment_id, checkpoint_tag (null), title, name, url, due_at, due_local, due_date_local, lock_at, points_possible, status, done, submitted, graded, missing, excused, late, score, grader_id, submission_types[], checkpoints?, description_text, rubric[], submission{}, timezone, timezone_source, today_local }

"checkpoints" (checkpointed discussions only): [{ tag, name, due_at, due_local, lock_at, points_possible }].`,
      inputSchema: {
        course_id: z.number().int().positive().describe("Numeric Canvas course id"),
        assignment_id: z.number().int().positive().describe("Numeric Canvas assignment id"),
      },
      annotations: READ_ONLY,
    },
    async ({ course_id, assignment_id }) =>
      guard(async () => {
        const tz = await ctx.tz.resolve();
        const a = await client.get<
          CanvasAssignment & {
            rubric?: Array<{ description?: string; points?: number; long_description?: string }>;
          }
        >(`courses/${course_id}/assignments/${assignment_id}`, { "include[]": ASSIGNMENT_INCLUDES });

        const row = summarizeAssignment(a, course_id, { tz: tz.timezone, absoluteUrl: (u) => client.absoluteUrl(u) });
        return ok({
          ...row,
          course_id,
          assignment_id,
          checkpoints: mapCheckpoints(a, tz.timezone),
          description_text: truncate(htmlToText(a.description), 12_000),
          rubric: (a.rubric ?? []).map((r) => ({
            criterion: r.description ?? null,
            points: r.points ?? null,
            detail: r.long_description ? htmlToText(r.long_description) : null,
          })),
          submission: a.submission ?? null,
          ...tzFields(tz),
        });
      }),
  );

  server.registerTool(
    "canvas_list_files",
    {
      title: "Course files",
      description: `List files posted in a course, optionally filtered by name.

Args:
  - course_id (number)
  - search (string, optional): Substring match on filename.
  - limit (number): 1-100. Default 50.

Returns: { course_id, count, timezone, timezone_source, today_local, files: [{ id, filename, display_name, content_type, size, updated_at, updated_local, url }] }

The returned url is a Canvas download link and may require an active session.`,
      inputSchema: {
        course_id: z.number().int().positive().describe("Numeric Canvas course id"),
        search: z.string().max(120).optional().describe("Filename substring filter"),
        limit: z.number().int().min(1).max(100).default(50).describe("Max files"),
      },
      annotations: READ_ONLY,
    },
    async ({ course_id, search, limit }) =>
      guard(async () => {
        const tz = await ctx.tz.resolve();
        const params: Record<string, string | string[]> = {};
        if (search) params.search_term = search;
        const files = await client.list<{
          id: number;
          filename?: string;
          display_name?: string;
          "content-type"?: string;
          size?: number;
          updated_at?: string;
          url?: string;
        }>(`courses/${course_id}/files`, params, limit);
        return ok({
          course_id,
          count: files.length,
          ...tzFields(tz),
          files: files.map((f) => ({
            id: f.id,
            filename: f.filename ?? null,
            display_name: f.display_name ?? null,
            content_type: f["content-type"] ?? null,
            size: f.size ?? null,
            updated_at: f.updated_at ?? null,
            updated_local: localDateTime(f.updated_at, tz.timezone),
            url: f.url ?? null,
          })),
        });
      }),
  );
}
