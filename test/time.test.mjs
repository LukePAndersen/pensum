import { test } from "node:test";
import assert from "node:assert/strict";
import {
  addDays,
  daysBetween,
  isDay,
  isValidTimeZone,
  localDateTime,
  localDay,
  localRangeToUtc,
  startOfLocalDay,
  todayLocal,
  TimezoneResolver,
  tzFields,
} from "../dist/time.js";

const NY = "America/New_York";

test("an 11:59 PM local deadline stays on its own local day", () => {
  // 23:59 EST on 2026-01-15 is 04:59Z on the 16th
  assert.equal(localDay("2026-01-16T04:59:00Z", NY), "2026-01-15");
  assert.equal(localDateTime("2026-01-16T04:59:00Z", NY), "2026-01-15 23:59");
  assert.equal(localDay("2026-01-16T04:59:00Z", "UTC"), "2026-01-16");
});

test("DST spring-forward day is 23 hours and bucketing stays right", () => {
  const { start, end } = localRangeToUtc("2026-03-08", "2026-03-08", NY);
  assert.equal(start.toISOString(), "2026-03-08T05:00:00.000Z"); // EST midnight
  assert.equal(end.toISOString(), "2026-03-09T04:00:00.000Z"); // EDT midnight
  assert.equal(end - start, 23 * 3_600_000);
  // 23:59 EDT on the 8th
  assert.equal(localDay("2026-03-09T03:59:00Z", NY), "2026-03-08");
  assert.equal(localDay("2026-03-09T04:00:00Z", NY), "2026-03-09");
  // 01:59 EST then 03:00 EDT
  assert.equal(localDateTime("2026-03-08T06:59:00Z", NY), "2026-03-08 01:59");
  assert.equal(localDateTime("2026-03-08T07:00:00Z", NY), "2026-03-08 03:00");
});

test("DST fall-back day is 25 hours", () => {
  const { start, end } = localRangeToUtc("2026-11-01", "2026-11-01", NY);
  assert.equal(start.toISOString(), "2026-11-01T04:00:00.000Z");
  assert.equal(end.toISOString(), "2026-11-02T05:00:00.000Z");
  assert.equal(end - start, 25 * 3_600_000);
});

test("startOfLocalDay handles zones east of UTC and a midnight DST gap", () => {
  assert.equal(startOfLocalDay("2026-06-01", "Asia/Tokyo").toISOString(), "2026-05-31T15:00:00.000Z");
  assert.equal(startOfLocalDay("2026-06-01", "UTC").toISOString(), "2026-06-01T00:00:00.000Z");
  // Chile springs forward at local midnight (00:00 -> 01:00) in early September 2026
  const s = startOfLocalDay("2026-09-06", "America/Santiago");
  assert.equal(localDay(s, "America/Santiago"), "2026-09-06");
  assert.equal(localDay(s.getTime() - 60_000, "America/Santiago"), "2026-09-05");
});

test("calendar helpers", () => {
  assert.equal(addDays("2026-02-28", 1), "2026-03-01");
  assert.equal(addDays("2028-02-28", 1), "2028-02-29");
  assert.equal(addDays("2026-12-31", 1), "2027-01-01");
  assert.equal(addDays("2026-03-01", -1), "2026-02-28");
  assert.equal(daysBetween("2026-03-01", "2026-03-08"), 7);
  assert.equal(isDay("2026-02-30"), false);
  assert.equal(isDay("2026-02-28"), true);
  assert.equal(localDay(null, NY), null);
  assert.equal(localDay("garbage", NY), null);
  assert.equal(todayLocal(NY, Date.parse("2026-01-16T03:00:00Z")), "2026-01-15");
  assert.equal(isValidTimeZone("Not/AZone"), false);
  assert.equal(isValidTimeZone("Europe/London"), true);
});

test("TimezoneResolver: env wins, no lookup", async () => {
  let calls = 0;
  const r = new TimezoneResolver("Europe/London", async () => {
    calls++;
    return "Asia/Tokyo";
  });
  assert.deepEqual(await r.resolve(), { timezone: "Europe/London", timezone_source: "env" });
  assert.equal(calls, 0);
});

test("TimezoneResolver: canvas zone, memoized, lazy", async () => {
  let calls = 0;
  const r = new TimezoneResolver(undefined, async () => {
    calls++;
    return "Asia/Tokyo";
  });
  assert.equal(calls, 0, "nothing resolved at construction");
  const [a, b] = await Promise.all([r.resolve(), r.resolve()]);
  assert.deepEqual(a, { timezone: "Asia/Tokyo", timezone_source: "canvas" });
  assert.deepEqual(b, a);
  await r.resolve();
  assert.equal(calls, 1);
});

test("TimezoneResolver: absent zone -> UTC fallback; failure -> UTC and retry after 10 min", async () => {
  const absent = new TimezoneResolver(undefined, async () => null);
  assert.deepEqual(await absent.resolve(), { timezone: "UTC", timezone_source: "fallback" });

  let now = 1_000_000;
  let calls = 0;
  let failing = true;
  const r = new TimezoneResolver(
    undefined,
    async () => {
      calls++;
      if (failing) throw new Error("network down");
      return "America/Chicago";
    },
    () => now,
  );
  assert.deepEqual(await r.resolve(), { timezone: "UTC", timezone_source: "fallback" });
  now += 5 * 60_000;
  await r.resolve();
  assert.equal(calls, 1, "no retry before 10 minutes");
  failing = false;
  now += 6 * 60_000;
  assert.deepEqual(await r.resolve(), { timezone: "America/Chicago", timezone_source: "canvas" });
  assert.equal(calls, 2);
});

test("tzFields", () => {
  const f = tzFields({ timezone: NY, timezone_source: "env" }, Date.parse("2026-07-04T12:00:00Z"));
  assert.deepEqual(f, { timezone: NY, timezone_source: "env", today_local: "2026-07-04" });
});
