/**
 * Timezone handling. Every date the server buckets ("which day is this due?") is computed in
 * one resolved IANA zone: TIMEZONE if set, else the Canvas user's profile time_zone, else UTC.
 * An 11:59 PM local deadline is stored by Canvas as the next day in UTC; bucketing by the
 * local calendar date keeps it on its own day.
 */

export type TimezoneSource = "env" | "canvas" | "fallback";

export interface ResolvedTimezone {
  timezone: string;
  timezone_source: TimezoneSource;
}

/** True when `tz` is an IANA zone this runtime understands. */
export function isValidTimeZone(tz: string): boolean {
  if (!tz || typeof tz !== "string") return false;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}

const fmtCache = new Map<string, Intl.DateTimeFormat>();
function formatter(tz: string): Intl.DateTimeFormat {
  let f = fmtCache.get(tz);
  if (!f) {
    f = new Intl.DateTimeFormat("en-CA", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hourCycle: "h23",
    });
    fmtCache.set(tz, f);
  }
  return f;
}

interface Parts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second: number;
}

function partsOf(instant: number, tz: string): Parts {
  const out: Record<string, number> = {};
  for (const p of formatter(tz).formatToParts(new Date(instant))) {
    if (p.type !== "literal") out[p.type] = Number(p.value);
  }
  return {
    year: out.year,
    month: out.month,
    day: out.day,
    hour: out.hour === 24 ? 0 : out.hour,
    minute: out.minute,
    second: out.second,
  };
}

const pad = (n: number, w = 2) => String(n).padStart(w, "0");

function toInstant(value: string | Date | number): number | null {
  const t = value instanceof Date ? value.getTime() : typeof value === "number" ? value : Date.parse(value);
  return Number.isFinite(t) ? t : null;
}

/** "YYYY-MM-DD" local calendar date of an instant. null for missing/invalid input. */
export function localDay(value: string | Date | number | null | undefined, tz: string): string | null {
  if (value === null || value === undefined || value === "") return null;
  const t = toInstant(value);
  if (t === null) return null;
  const p = partsOf(t, tz);
  return `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)}`;
}

/** "YYYY-MM-DD HH:mm" local wall-clock time of an instant. null for missing/invalid input. */
export function localDateTime(value: string | Date | number | null | undefined, tz: string): string | null {
  if (value === null || value === undefined || value === "") return null;
  const t = toInstant(value);
  if (t === null) return null;
  const p = partsOf(t, tz);
  return `${pad(p.year, 4)}-${pad(p.month)}-${pad(p.day)} ${pad(p.hour)}:${pad(p.minute)}`;
}

/** Today's local date in `tz`. */
export function todayLocal(tz: string, now: Date | number = Date.now()): string {
  return localDay(now, tz)!;
}

const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function isDay(s: string): boolean {
  const m = s.match(DAY_RE);
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]);
}

/** Pure calendar arithmetic on "YYYY-MM-DD". */
export function addDays(day: string, n: number): string {
  const m = day.match(DAY_RE);
  if (!m) throw new RangeError(`Not a YYYY-MM-DD date: ${day}`);
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + n));
  return `${pad(d.getUTCFullYear(), 4)}-${pad(d.getUTCMonth() + 1)}-${pad(d.getUTCDate())}`;
}

/** Whole days from a to b ("YYYY-MM-DD"). */
export function daysBetween(a: string, b: string): number {
  const pa = a.match(DAY_RE)!;
  const pb = b.match(DAY_RE)!;
  const ta = Date.UTC(Number(pa[1]), Number(pa[2]) - 1, Number(pa[3]));
  const tb = Date.UTC(Number(pb[1]), Number(pb[2]) - 1, Number(pb[3]));
  return Math.round((tb - ta) / 86_400_000);
}

/**
 * The UTC instant at which local day `day` begins in `tz` (local 00:00, or the first
 * existing local minute if a DST jump skips midnight). Found by binary search on the
 * monotonic local date, so it is exact across DST changes in any zone.
 */
export function startOfLocalDay(day: string, tz: string): Date {
  const m = day.match(DAY_RE);
  if (!m) throw new RangeError(`Not a YYYY-MM-DD date: ${day}`);
  const wall = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  // Real offsets are within ±18h, so the boundary lies in [wall-18h, wall+18h].
  let lo = Math.floor((wall - 18 * 3_600_000) / 60_000);
  let hi = Math.ceil((wall + 18 * 3_600_000) / 60_000);
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if ((localDay(mid * 60_000, tz) as string) >= day) hi = mid;
    else lo = mid + 1;
  }
  return new Date(lo * 60_000);
}

/** [start, end) UTC bounds covering local days start..end inclusive. */
export function localRangeToUtc(startDay: string, endDayInclusive: string, tz: string): { start: Date; end: Date } {
  return { start: startOfLocalDay(startDay, tz), end: startOfLocalDay(addDays(endDayInclusive, 1), tz) };
}

const RETRY_AFTER_FAILURE_MS = 10 * 60_000;

/**
 * Lazily resolves the server timezone once and memoizes it.
 * env (TIMEZONE) wins; else the Canvas profile's time_zone; else UTC.
 * A failed Canvas lookup falls back to UTC and is retried after 10 minutes.
 */
export class TimezoneResolver {
  private cached: ResolvedTimezone | null = null;
  private retryAt = 0;
  private inflight: Promise<ResolvedTimezone> | null = null;

  constructor(
    private readonly envTimezone: string | undefined,
    private readonly lookup: () => Promise<string | null | undefined>,
    private readonly now: () => number = Date.now,
  ) {}

  async resolve(): Promise<ResolvedTimezone> {
    if (this.envTimezone) return { timezone: this.envTimezone, timezone_source: "env" };
    if (this.cached && (this.retryAt === 0 || this.now() < this.retryAt)) return this.cached;
    if (this.inflight) return this.inflight;
    this.inflight = (async () => {
      try {
        const tz = await this.lookup();
        if (tz && isValidTimeZone(tz)) {
          this.cached = { timezone: tz, timezone_source: "canvas" };
        } else {
          // Canvas answered but has no usable zone: a stable answer, no retry.
          this.cached = { timezone: "UTC", timezone_source: "fallback" };
        }
        this.retryAt = 0;
      } catch {
        this.cached = { timezone: "UTC", timezone_source: "fallback" };
        this.retryAt = this.now() + RETRY_AFTER_FAILURE_MS;
      } finally {
        this.inflight = null;
      }
      return this.cached!;
    })();
    return this.inflight;
  }
}

/** Fields every dated tool response carries. */
export function tzFields(tz: ResolvedTimezone, now: Date | number = Date.now()) {
  return { timezone: tz.timezone, timezone_source: tz.timezone_source, today_local: todayLocal(tz.timezone, now) };
}
