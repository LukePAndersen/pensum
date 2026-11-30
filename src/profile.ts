/**
 * The user's course profile: per-course rules the skills learn once per term (rhythms,
 * undated deadlines, early warnings, ignore rules…) so a daily "what's due" check is right.
 *
 * profile_save is the server's only write tool, and it writes only to the user's own storage
 * (a Supabase table or a local file). Nothing is ever written to Canvas.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import type { SupabaseClient } from "./supabase.js";
import { fail, guard, ok } from "./util.js";

export const PROFILE_MAX_BYTES = 64 * 1024;
export const PROFILE_HISTORY = 5;
export const PROFILE_ID = "default";

/* ------------------------------------------------------------------------- */
/* Schema                                                                    */
/* ------------------------------------------------------------------------- */

const str = (max = 500) => z.string().max(max);
const day = () => z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "expected YYYY-MM-DD");
/** Free-form object: the only place unknown keys are allowed. */
const extra = () => z.record(z.string(), z.unknown()).default({});

const Rhythm = z
  .object({
    what: str(),
    when: str(),
    source: z.enum(["syllabus", "pattern", "user", "announcement"]),
    confirmed: z.boolean().default(false),
  })
  .strict();

const Discussions = z
  .object({
    uses_checkpoints: z.boolean().default(false),
    initial_post: str().nullable().default(null),
    replies: str().nullable().default(null),
    reply_count: z.number().int().min(0).max(100).default(0),
    source: str().default(""),
    confirmed: z.boolean().default(false),
  })
  .strict();

const UndatedDeadline = z
  .object({
    name: str(),
    assignment_id: z.number().int().nonnegative().nullable().default(null),
    signal: str(1000),
    rule: str(1000),
    source: str().default(""),
    confirmed: z.boolean().default(false),
  })
  .strict();

const EarlyWarning = z
  .object({
    match: str(),
    rule: str(1000),
    source: str().default(""),
    confirmed: z.boolean().default(false),
  })
  .strict();

const IgnoreRule = z.object({ match: str(), reason: str(1000) }).strict();

const Textbook = z
  .object({
    title: str(),
    book_id: str(120).nullable().default(null),
    aliases: z.array(str(120)).max(50).default([]),
  })
  .strict();

const Course = z
  .object({
    course_id: z.number().int().nonnegative(),
    code: str(120).default(""),
    name: str(300).default(""),
    include: z.boolean().default(true),
    grading: z
      .object({
        weighted: z.boolean().default(false),
        groups: z.array(z.object({ name: str(200), weight: z.number().min(0).max(1000) }).strict()).max(100).default([]),
      })
      .strict()
      .prefault({}),
    external_tools: z.array(str(200)).max(50).default([]),
    auto_zero_expected: z.boolean().default(false),
    rhythms: z.array(Rhythm).max(100).default([]),
    discussions: Discussions.optional(),
    undated_deadlines: z.array(UndatedDeadline).max(200).default([]),
    early_warnings: z.array(EarlyWarning).max(200).default([]),
    ignore: z.array(IgnoreRule).max(200).default([]),
    optional_markers: z.array(str(200)).max(100).default([]),
    zero_point_items_required: z.boolean().default(true),
    textbooks: z.array(Textbook).max(20).default([]),
    notes: str(10_000).default(""),
    extra: extra(),
  })
  .strict();

export const ProfileSchema = z
  .object({
    version: z.literal(1).default(1),
    /** Ignored on input; the server sets it. */
    updated_at: z.string().max(40).optional(),
    term: z
      .object({ name: str(120).default(""), start: day().nullable().default(null), end: day().nullable().default(null) })
      .strict()
      .prefault({}),
    timezone: str(64).default(""),
    global: z
      .object({
        never_filter_by_points: z.literal(true).default(true),
        surface_morning_deadlines_night_before: z.boolean().default(true),
        show_past_due_only_if_still_open: z.boolean().default(true),
      })
      .strict()
      .prefault({}),
    courses: z.array(Course).max(40).default([]),
    open_questions: z.array(str(1000)).max(100).default([]),
    extra: extra(),
  })
  .strict();

export type Profile = z.infer<typeof ProfileSchema>;

export type ValidationResult = { ok: true; profile: Profile; bytes: number } | { ok: false; errors: string[] };

/** Validate a profile: size cap first (serialized), then the schema. */
export function validateProfile(input: unknown): ValidationResult {
  let serialized: string;
  try {
    serialized = JSON.stringify(input ?? null);
  } catch {
    return { ok: false, errors: ["profile is not JSON-serializable"] };
  }
  const bytes = Buffer.byteLength(serialized ?? "", "utf8");
  if (bytes > PROFILE_MAX_BYTES) {
    return { ok: false, errors: [`profile is ${bytes} bytes; the limit is ${PROFILE_MAX_BYTES} bytes (64 KB). Shorten notes or drop resolved open_questions.`] };
  }
  const parsed = ProfileSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      errors: parsed.error.issues.slice(0, 20).map((i) => `${i.path.length ? i.path.join(".") : "(root)"}: ${i.message}`),
    };
  }
  return { ok: true, profile: parsed.data, bytes };
}

/* ------------------------------------------------------------------------- */
/* Diff                                                                      */
/* ------------------------------------------------------------------------- */

const DIFF_KEYS = ["ignore", "optional_markers", "early_warnings", "undated_deadlines"] as const;
type DiffKey = (typeof DIFF_KEYS)[number];
export type ProfileDiff = Record<DiffKey, { added: unknown[]; removed: unknown[] }>;

function stable(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(stable).join(",")}]`;
  if (v && typeof v === "object") {
    return `{${Object.keys(v as object)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable((v as Record<string, unknown>)[k])}`)
      .join(",")}}`;
  }
  return JSON.stringify(v);
}

function entries(p: Partial<Profile> | null | undefined, key: DiffKey): Map<string, unknown> {
  const out = new Map<string, unknown>();
  for (const c of p?.courses ?? []) {
    for (const e of (c[key] as unknown[] | undefined) ?? []) {
      const item = typeof e === "string" ? { course_id: c.course_id, marker: e } : { course_id: c.course_id, ...(e as object) };
      out.set(stable(item), item);
    }
  }
  return out;
}

/** What changed in the rules a user most needs to review. */
export function diffProfiles(before: Partial<Profile> | null | undefined, after: Partial<Profile>): ProfileDiff {
  const diff = {} as ProfileDiff;
  for (const key of DIFF_KEYS) {
    const a = entries(before, key);
    const b = entries(after, key);
    diff[key] = {
      added: [...b.entries()].filter(([k]) => !a.has(k)).map(([, v]) => v),
      removed: [...a.entries()].filter(([k]) => !b.has(k)).map(([, v]) => v),
    };
  }
  return diff;
}

/* ------------------------------------------------------------------------- */
/* Storage                                                                   */
/* ------------------------------------------------------------------------- */

export interface StoredProfile {
  profile: Profile;
  updated_at: string;
}

export interface ProfileStore {
  readonly kind: "supabase" | "file";
  get(): Promise<StoredProfile | null>;
  /** Saves, keeps the previous version in history (newest 5), returns the previous profile. */
  save(profile: Profile, updatedAt: string): Promise<{ previous: StoredProfile | null }>;
}

interface ProfileFile {
  current: StoredProfile | null;
  history: StoredProfile[];
}

/** Local JSON file: { current, history: [up to 5] }. Written atomically (temp file + rename). */
export class FileProfileStore implements ProfileStore {
  readonly kind = "file" as const;
  constructor(private readonly path: string) {}

  private async read(): Promise<ProfileFile> {
    let text: string;
    try {
      text = await readFile(this.path, "utf8");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return { current: null, history: [] };
      throw err;
    }
    const data = JSON.parse(text) as Partial<ProfileFile>;
    return { current: data.current ?? null, history: Array.isArray(data.history) ? data.history : [] };
  }

  async get(): Promise<StoredProfile | null> {
    return (await this.read()).current;
  }

  async save(profile: Profile, updatedAt: string): Promise<{ previous: StoredProfile | null }> {
    const data = await this.read();
    const previous = data.current;
    const next: ProfileFile = {
      current: { profile, updated_at: updatedAt },
      history: (previous ? [previous, ...data.history] : data.history).slice(0, PROFILE_HISTORY),
    };
    await mkdir(dirname(this.path), { recursive: true });
    const tmp = `${this.path}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
    try {
      await writeFile(tmp, JSON.stringify(next, null, 2), { encoding: "utf8", mode: 0o600 });
      await rename(tmp, this.path);
    } catch (err) {
      await unlink(tmp).catch(() => undefined);
      throw err;
    }
    return { previous };
  }
}

/** Supabase tables cm_profiles (current) and cm_profile_versions (history, newest 5 kept). */
export class SupabaseProfileStore implements ProfileStore {
  readonly kind = "supabase" as const;
  constructor(
    private readonly sb: SupabaseClient,
    private readonly id: string = PROFILE_ID,
  ) {}

  async get(): Promise<StoredProfile | null> {
    const rows = await this.sb.select<{ profile: Profile; updated_at: string }>(
      "cm_profiles",
      { select: "profile,updated_at", id: `eq.${this.id}` },
      { limit: 1 },
    );
    return rows[0] ? { profile: rows[0].profile, updated_at: rows[0].updated_at } : null;
  }

  async save(profile: Profile, updatedAt: string): Promise<{ previous: StoredProfile | null }> {
    const previous = await this.get();
    if (previous) {
      await this.sb.insert("cm_profile_versions", [{ profile_id: this.id, profile: previous.profile }]);
    }
    await this.sb.insert("cm_profiles", [{ id: this.id, profile, updated_at: updatedAt }], { onConflict: "id" });
    if (previous) {
      // keep only the newest PROFILE_HISTORY versions
      const newest = await this.sb.select<{ id: number }>(
        "cm_profile_versions",
        { select: "id", profile_id: `eq.${this.id}` },
        { order: "id.desc", limit: PROFILE_HISTORY },
      );
      if (newest.length === PROFILE_HISTORY) {
        const oldestKept = Math.min(...newest.map((r) => Number(r.id)));
        await this.sb.delete("cm_profile_versions", { profile_id: `eq.${this.id}`, id: `lt.${oldestKept}` });
      }
    }
    return { previous };
  }
}

/* ------------------------------------------------------------------------- */
/* Tools                                                                     */
/* ------------------------------------------------------------------------- */

export const NO_STORAGE_MESSAGE =
  "No profile storage is configured on this server (set SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY, or PROFILE_PATH). " +
  "Keep the profile JSON in a Claude Project file instead and paste it when needed.";

export function registerProfileTools(server: McpServer, store: ProfileStore | null): void {
  server.registerTool(
    "profile_get",
    {
      title: "Read the saved course profile",
      description: `Read the user's saved course profile (per-course rules learned by the setup skill: rhythms, undated deadlines, early warnings, ignore rules, optional markers, textbooks).

Returns: { storage: "supabase" | "file" | "none", profile: object | null, updated_at: string | null }

storage "none" means the server has nowhere to keep a profile; the user keeps it in a Claude Project file instead.`,
      inputSchema: {},
      annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async () =>
      guard(async () => {
        if (!store) return ok({ storage: "none", profile: null, updated_at: null });
        const cur = await store.get();
        return ok({ storage: store.kind, profile: cur?.profile ?? null, updated_at: cur?.updated_at ?? null });
      }),
  );

  server.registerTool(
    "profile_save",
    {
      title: "Save the course profile",
      description: `Save (replace) the user's course profile in the server's own storage. This is the server's only write tool; it never writes to Canvas.

Args:
  - profile (object): the whole profile, schema version 1: { version, term: { name, start, end }, timezone, global: { never_filter_by_points: true, surface_morning_deadlines_night_before, show_past_due_only_if_still_open }, courses: [{ course_id, code, name, include, grading: { weighted, groups[{ name, weight }] }, external_tools[], auto_zero_expected, rhythms[{ what, when, source, confirmed }], discussions{ uses_checkpoints, initial_post, replies, reply_count, source, confirmed }, undated_deadlines[{ name, assignment_id, signal, rule, source, confirmed }], early_warnings[{ match, rule, source, confirmed }], ignore[{ match, reason }], optional_markers[], zero_point_items_required, textbooks[{ title, book_id, aliases[] }], notes, extra{} }], open_questions[], extra{} }.
    Unknown keys are rejected except inside "extra" (top level and per course). Max 64 KB serialized. updated_at is set by the server.

Returns: { saved: true, storage, updated_at, diff: { ignore, optional_markers, early_warnings, undated_deadlines: { added[], removed[] } } }

The previous version is kept (newest 5). Show the user the diff after saving.`,
      inputSchema: {
        profile: ProfileSchema.describe("The complete profile object (schema version 1)"),
      },
      annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    },
    async ({ profile }) =>
      guard(async () => {
        if (!store) return fail(NO_STORAGE_MESSAGE);
        const v = validateProfile(profile);
        if (!v.ok) return fail(`Profile rejected:\n- ${v.errors.join("\n- ")}`);
        const updated_at = new Date().toISOString();
        const toSave: Profile = { ...v.profile, updated_at };
        const { previous } = await store.save(toSave, updated_at);
        return ok({ saved: true, storage: store.kind, updated_at, diff: diffProfiles(previous?.profile ?? null, toSave) });
      }),
  );
}
