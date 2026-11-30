import { test, afterEach } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileProfileStore, PROFILE_MAX_BYTES, SupabaseProfileStore, diffProfiles, validateProfile } from "../dist/profile.js";
import { SupabaseClient } from "../dist/supabase.js";
import { mockFetch } from "./helpers.mjs";

let mock;
afterEach(() => mock?.restore());

const sample = () => ({
  version: 1,
  term: { name: "Spring 2026", start: "2026-01-05", end: "2026-04-20" },
  timezone: "America/New_York",
  global: { never_filter_by_points: true, surface_morning_deadlines_night_before: true, show_past_due_only_if_still_open: true },
  courses: [
    {
      course_id: 101,
      code: "STAT-1",
      name: "Intro Statistics",
      include: true,
      grading: { weighted: true, groups: [{ name: "Homework", weight: 40 }] },
      external_tools: ["publisher homework"],
      auto_zero_expected: true,
      rhythms: [{ what: "reading quiz", when: "Mon 09:00", source: "pattern", confirmed: false }],
      discussions: { uses_checkpoints: true, initial_post: "Thu", replies: "Sat", reply_count: 2, source: "syllabus", confirmed: true },
      undated_deadlines: [{ name: "Project draft", assignment_id: 55, signal: "module item name", rule: "due with week 6", source: "module", confirmed: false }],
      early_warnings: [{ match: "adaptive reading", rule: "warn the night before", source: "user", confirmed: true }],
      ignore: [{ match: "Practice quiz", reason: "user said optional" }],
      optional_markers: ["(optional)"],
      zero_point_items_required: true,
      textbooks: [{ title: "Intro Stats Demo", book_id: "intro-stats", aliases: ["stats"] }],
      notes: "free text",
      extra: { anything: { nested: [1, 2, 3] } },
    },
  ],
  open_questions: ["Are replies due Saturday or Sunday?"],
  extra: { client: "skill" },
});

test("profile schema: valid profile, defaults applied", () => {
  const r = validateProfile(sample());
  assert.equal(r.ok, true, JSON.stringify(r.errors));
  const min = validateProfile({ courses: [{ course_id: 1 }] });
  assert.equal(min.ok, true, JSON.stringify(min.errors));
  assert.equal(min.profile.version, 1);
  assert.equal(min.profile.global.never_filter_by_points, true);
  assert.deepEqual(min.profile.courses[0].ignore, []);
  assert.deepEqual(min.profile.courses[0].extra, {});
  assert.equal(min.profile.courses[0].zero_point_items_required, true);
});

test("profile schema: bad types and unknown keys rejected (except in extra)", () => {
  const bad = sample();
  bad.courses[0].course_id = "101";
  bad.courses[0].rhythms[0].source = "guess";
  bad.global.never_filter_by_points = false;
  const r = validateProfile(bad);
  assert.equal(r.ok, false);
  const text = r.errors.join("\n");
  assert.match(text, /courses\.0\.course_id/);
  assert.match(text, /courses\.0\.rhythms\.0\.source/);
  assert.match(text, /global\.never_filter_by_points/);

  const unknownTop = { ...sample(), surprise: 1 };
  assert.equal(validateProfile(unknownTop).ok, false);
  const unknownCourse = sample();
  unknownCourse.courses[0].surprise = 1;
  assert.equal(validateProfile(unknownCourse).ok, false);
  const notesObj = sample();
  notesObj.courses[0].notes = { a: 1 };
  assert.equal(validateProfile(notesObj).ok, false, "notes stays a string");
  assert.equal(validateProfile({ term: { start: "March 1" } }).ok, false);
  assert.equal(validateProfile(null).ok, false);
});

test("profile schema: oversized profile rejected", () => {
  const big = sample();
  big.extra = { blob: "x".repeat(PROFILE_MAX_BYTES) };
  const r = validateProfile(big);
  assert.equal(r.ok, false);
  assert.match(r.errors[0], /64 KB/);
});

test("diff reports added/removed rules per course", () => {
  const before = validateProfile(sample()).profile;
  const after = structuredClone(before);
  after.courses[0].ignore = [{ match: "Bonus survey", reason: "user" }];
  after.courses[0].optional_markers.push("[extra credit]");
  const d = diffProfiles(before, after);
  assert.deepEqual(d.ignore.added, [{ course_id: 101, match: "Bonus survey", reason: "user" }]);
  assert.deepEqual(d.ignore.removed, [{ course_id: 101, match: "Practice quiz", reason: "user said optional" }]);
  assert.deepEqual(d.optional_markers.added, [{ course_id: 101, marker: "[extra credit]" }]);
  assert.deepEqual(d.early_warnings, { added: [], removed: [] });
  const fromNothing = diffProfiles(null, before);
  assert.equal(fromNothing.undated_deadlines.added.length, 1);
});

test("file storage round trip with atomic write and 5-version history", async () => {
  const dir = await mkdtemp(join(tmpdir(), "cm-profile-"));
  try {
    const path = join(dir, "nested", "profile.json");
    const store = new FileProfileStore(path);
    assert.equal(await store.get(), null);
    const p = validateProfile(sample()).profile;
    for (let i = 0; i < 8; i++) {
      const res = await store.save({ ...p, open_questions: [`q${i}`] }, `2026-01-0${i + 1}T00:00:00.000Z`);
      if (i === 0) assert.equal(res.previous, null);
      else assert.deepEqual(res.previous.profile.open_questions, [`q${i - 1}`]);
    }
    const got = await store.get();
    assert.deepEqual(got.profile.open_questions, ["q7"]);
    assert.equal(got.updated_at, "2026-01-08T00:00:00.000Z");
    const file = JSON.parse(await readFile(path, "utf8"));
    assert.equal(file.history.length, 5);
    assert.deepEqual(file.history.map((h) => h.profile.open_questions[0]), ["q6", "q5", "q4", "q3", "q2"]);
    assert.deepEqual(await readdir(join(dir, "nested")), ["profile.json"], "no temp files left behind");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("supabase storage: upsert contract, version insert, prune to 5", async () => {
  const stored = { profile: { version: 1, courses: [] }, updated_at: "2026-01-01T00:00:00Z" };
  mock = mockFetch((url, init) => {
    const m = (init.method ?? "GET").toUpperCase();
    if (url.pathname === "/rest/v1/cm_profiles" && m === "GET") return { body: [stored] };
    if (url.pathname === "/rest/v1/cm_profiles" && m === "POST") return { status: 201, body: JSON.parse(init.body) };
    if (url.pathname === "/rest/v1/cm_profile_versions" && m === "POST") return { status: 201, body: JSON.parse(init.body) };
    if (url.pathname === "/rest/v1/cm_profile_versions" && m === "GET") return { body: [{ id: 50 }, { id: 49 }, { id: 48 }, { id: 47 }, { id: 46 }] };
    if (url.pathname === "/rest/v1/cm_profile_versions" && m === "DELETE") return { status: 204 };
  });
  const sb = new SupabaseClient({ url: "https://YOUR-PROJECT-REF.supabase.co", serviceKey: "sb_secret_abcdefghijklmnopqrstuvwxyz" });
  const store = new SupabaseProfileStore(sb);
  const p = validateProfile(sample()).profile;
  const { previous } = await store.save(p, "2026-02-01T00:00:00.000Z");
  assert.deepEqual(previous, stored);

  const posts = mock.calls.filter((c) => c.method === "POST");
  const version = posts.find((c) => c.url.pathname === "/rest/v1/cm_profile_versions");
  assert.deepEqual(JSON.parse(version.body), [{ profile_id: "default", profile: stored.profile }]);
  const upsert = posts.find((c) => c.url.pathname === "/rest/v1/cm_profiles");
  assert.equal(upsert.url.searchParams.get("on_conflict"), "id");
  assert.equal(upsert.headers.Prefer, "resolution=merge-duplicates,return=representation");
  const row = JSON.parse(upsert.body)[0];
  assert.equal(row.id, "default");
  assert.equal(row.updated_at, "2026-02-01T00:00:00.000Z");
  const del = mock.calls.find((c) => c.method === "DELETE");
  assert.equal(del.url.searchParams.get("id"), "lt.46");
  assert.equal(del.url.searchParams.get("profile_id"), "eq.default");
  for (const c of mock.calls) {
    assert.equal(c.headers.apikey, "sb_secret_abcdefghijklmnopqrstuvwxyz");
    assert.equal(c.headers.Authorization, undefined, "sb_secret keys are not sent as Bearer");
  }
});
