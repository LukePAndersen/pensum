import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { CanvasClient, CanvasError, htmlToText, truncate } from "./canvas.js";

const TZ_ZONE = process.env.TIMEZONE ?? "UTC";

interface Course {
  id: number;
  name?: string;
  course_code?: string;
  term?: { name?: string };
  apply_assignment_group_weights?: boolean;
}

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

const ok = (payload: unknown) => ({
  content: [{ type: "text" as const, text: JSON.stringify(payload, null, 2) }],
  structuredContent: payload as Record<string, unknown>,
});

const fail = (message: string) => ({
  content: [{ type: "text" as const, text: `Error: ${message}` }],
  isError: true,
});

async function guard<T>(fn: () => Promise<T>): Promise<T | ReturnType<typeof fail>> {
  try {
    return await fn();
  } catch (err) {
    if (err instanceof CanvasError) return fail(err.message);
    return fail(err instanceof Error ? err.message : String(err));
  }
}

/** Group a UTC instant by its local calendar date, not its UTC date. */
export function localDate(iso: string): string {
  return new Intl.DateTimeFormat("en-CA", {
    timeZone: TZ_ZONE,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  }).format(new Date(iso));
}

/** Active, real academic courses only — filters out department and non-academic shells. */
async function academicCourses(client: CanvasClient): Promise<Course[]> {
  const all = await client.list<Course>(
    "courses",
    { enrollment_state: "active", "include[]": ["term"] },
    100,
  );
  return all.filter(
    (c) => c.term?.name && c.term.name !== "Non-Academic" && c.term.name !== "Default Term",
  );
}

export function registerExtraTools(server: McpServer, client: CanvasClient): void {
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
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ course_id }) =>
      guard(async () => {
        const course = await client.get<Course>(`courses/${course_id}`, {});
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
      description: `Rank all pending work across courses by urgency, so the highest-leverage task is first.

Score combines days remaining, point value, and overdue status. Dates are bucketed by **local time (TIMEZONE)**, so an 11:59 PM local deadline stays on its own day instead of sliding to the next.

Args:
  - days_ahead (number): Look-ahead window, 1-60. Default 21.

Returns: {
  generated_at, timezone, overdue_count, upcoming_count,
  by_day: { "YYYY-MM-DD": [items] },
  ranked: [{ rank, course_code, name, due_at, due_date_local, points_possible, days_left, overdue, score, url }]
}`,
      inputSchema: {
        days_ahead: z.number().int().min(1).max(60).default(21).describe("Look-ahead window in days"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ days_ahead }) =>
      guard(async () => {
        const courses = await academicCourses(client);
        const now = Date.now();
        const horizon = now + days_ahead * 86_400_000;

        interface Item {
          course_code: string | null;
          name: string | null;
          due_at: string;
          due_date_local: string;
          points_possible: number;
          days_left: number;
          overdue: boolean;
          score: number;
          url: string | null;
        }
        const items: Item[] = [];

        for (const c of courses) {
          let list: Array<{
            id: number;
            name?: string;
            due_at?: string | null;
            points_possible?: number | null;
            html_url?: string;
            submission?: { submitted_at?: string | null; workflow_state?: string; excused?: boolean };
          }> = [];
          try {
            list = await client.list(
              `courses/${c.id}/assignments`,
              { "include[]": ["submission"] },
              200,
            );
          } catch {
            continue; // one bad course must not kill the dashboard
          }

          for (const a of list) {
            if (!a.due_at) continue;
            const s = a.submission;
            if (s?.excused) continue;
            if (s?.submitted_at || s?.workflow_state === "graded") continue;

            const due = new Date(a.due_at).getTime();
            const overdue = due < now;
            if (!overdue && due > horizon) continue;

            const pts = a.points_possible ?? 0;
            const daysLeft = Math.round(((due - now) / 86_400_000) * 10) / 10;
            const urgency = overdue ? 100 : Math.max(0, 40 - daysLeft * 2);
            const score = Math.round((urgency + Math.min(pts, 100) * 0.6) * 10) / 10;

            items.push({
              course_code: c.course_code ?? null,
              name: a.name ?? null,
              due_at: a.due_at,
              due_date_local: localDate(a.due_at),
              points_possible: pts,
              days_left: daysLeft,
              overdue,
              score,
              url: a.html_url ?? null,
            });
          }
        }

        items.sort((a, b) => b.score - a.score || a.due_at.localeCompare(b.due_at));
        const ranked = items.map((it, i) => ({ rank: i + 1, ...it }));

        const byDay: Record<string, Item[]> = {};
        for (const it of items) (byDay[it.due_date_local] ??= []).push(it);

        return ok({
          generated_at: new Date().toISOString(),
          timezone: TZ_ZONE,
          overdue_count: items.filter((i) => i.overdue).length,
          upcoming_count: items.filter((i) => !i.overdue).length,
          by_day: byDay,
          ranked,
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

Returns: { course_id, count, modules: [{ id, name, position, state, completed_at, items: [{ id, title, type, completed, locked }] }] }`,
      inputSchema: {
        course_id: z.number().int().positive().describe("Numeric Canvas course id"),
        include_items: z.boolean().default(true).describe("Include module items"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ course_id, include_items }) =>
      guard(async () => {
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
            completion_requirement?: { completed?: boolean };
            content_details?: { locked_for_user?: boolean };
          }>;
        }>(`courses/${course_id}/modules`, params, 100);

        return ok({
          course_id,
          count: mods.length,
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
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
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
      description: `Get one assignment's full description, rubric, and submission state — use when the student asks what an assignment actually requires.

Args:
  - course_id (number)
  - assignment_id (number)

Returns: { course_id, assignment_id, name, due_at, points_possible, submission_types[], description_text, rubric[], submission{} , url }`,
      inputSchema: {
        course_id: z.number().int().positive().describe("Numeric Canvas course id"),
        assignment_id: z.number().int().positive().describe("Numeric Canvas assignment id"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ course_id, assignment_id }) =>
      guard(async () => {
        const a = await client.get<{
          id: number;
          name?: string;
          description?: string | null;
          due_at?: string | null;
          points_possible?: number | null;
          submission_types?: string[];
          html_url?: string;
          rubric?: Array<{ description?: string; points?: number; long_description?: string }>;
          submission?: Record<string, unknown>;
        }>(`courses/${course_id}/assignments/${assignment_id}`, { "include[]": ["submission"] });

        return ok({
          course_id,
          assignment_id,
          name: a.name ?? null,
          due_at: a.due_at ?? null,
          points_possible: a.points_possible ?? null,
          submission_types: a.submission_types ?? [],
          description_text: truncate(htmlToText(a.description), 12_000),
          rubric: (a.rubric ?? []).map((r) => ({
            criterion: r.description ?? null,
            points: r.points ?? null,
            detail: r.long_description ? htmlToText(r.long_description) : null,
          })),
          submission: a.submission ?? null,
          url: a.html_url ?? null,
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

Returns: { course_id, count, files: [{ id, filename, display_name, content_type, size, updated_at, url }] }

The returned url is a Canvas download link and may require an active session.`,
      inputSchema: {
        course_id: z.number().int().positive().describe("Numeric Canvas course id"),
        search: z.string().max(120).optional().describe("Filename substring filter"),
        limit: z.number().int().min(1).max(100).default(50).describe("Max files"),
      },
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
    },
    async ({ course_id, search, limit }) =>
      guard(async () => {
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
          files: files.map((f) => ({
            id: f.id,
            filename: f.filename ?? null,
            display_name: f.display_name ?? null,
            content_type: f["content-type"] ?? null,
            size: f.size ?? null,
            updated_at: f.updated_at ?? null,
            url: f.url ?? null,
          })),
        });
      }),
  );
}
