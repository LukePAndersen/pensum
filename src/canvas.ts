import { redactUpstream } from "./redact.js";

/**
 * Canvas LMS API client. Read-only: it only ever issues GET requests.
 * Handles auth, Link-header pagination, TTL caching, timeouts, and
 * error messages that tell the caller what to actually do about it.
 */

export interface CanvasConfig {
  domain: string;
  token: string;
}

export class CanvasError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "CanvasError";
  }
}

interface CacheEntry {
  value: unknown;
  expires: number;
}

const CACHE_TTL_MS = 60_000;
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_PAGES = 20;

/** Strip protocol/slashes so `https://your-school.instructure.com/` and `your-school.instructure.com` both work. */
export function normalizeDomain(raw: string): string {
  return raw
    .trim()
    .replace(/^https?:\/\//i, "")
    .replace(/\/+$/, "")
    .replace(/\/api\/v1$/i, "");
}

export class CanvasClient {
  private readonly baseUrl: string;
  /** https://<domain> — used to make relative Canvas links absolute. */
  readonly origin: string;
  private readonly token: string;
  private readonly cache = new Map<string, CacheEntry>();

  constructor(config: CanvasConfig) {
    const domain = normalizeDomain(config.domain);
    if (!domain) {
      throw new CanvasError(
        "CANVAS_DOMAIN is empty. Set it to a bare hostname such as 'your-school.instructure.com' (no https://, no trailing slash, no /api/v1).",
      );
    }
    if (!config.token) {
      throw new CanvasError(
        "CANVAS_API_TOKEN is empty. Generate one at Canvas > Account > Settings > Approved Integrations.",
      );
    }
    this.origin = `https://${domain}`;
    this.baseUrl = `${this.origin}/api/v1`;
    this.token = config.token;
  }

  private cacheGet(key: string): unknown | undefined {
    const hit = this.cache.get(key);
    if (!hit) return undefined;
    if (Date.now() > hit.expires) {
      this.cache.delete(key);
      return undefined;
    }
    return hit.value;
  }

  private cacheSet(key: string, value: unknown): void {
    if (this.cache.size > 200) this.cache.clear();
    this.cache.set(key, { value, expires: Date.now() + CACHE_TTL_MS });
  }

  /** Parse the `next` URL out of a Canvas Link header. */
  private static nextLink(header: string | null): string | undefined {
    if (!header) return undefined;
    for (const part of header.split(",")) {
      const m = part.match(/<([^>]+)>\s*;\s*rel="next"/);
      if (m) return m[1];
    }
    return undefined;
  }

  private async raw(url: string): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
    try {
      return await fetch(url, {
        headers: {
          Authorization: `Bearer ${this.token}`,
          Accept: "application/json",
        },
        signal: controller.signal,
      });
    } catch (err) {
      if (err instanceof Error && err.name === "AbortError") {
        throw new CanvasError(
          `Canvas request timed out after ${REQUEST_TIMEOUT_MS / 1000}s. Canvas may be slow or unreachable.`,
        );
      }
      throw new CanvasError(
        `Could not reach Canvas at ${this.origin}. Check CANVAS_DOMAIN is a bare hostname and the host is reachable. (${redactUpstream(
          err instanceof Error ? err.message : String(err),
        )})`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  private async check(res: Response, path: string): Promise<void> {
    if (res.ok) return;
    const body = await res.text().catch(() => "");
    const snippet = redactUpstream(body);
    switch (res.status) {
      case 401:
        throw new CanvasError(
          "Canvas rejected the token (401). It is expired, revoked, or belongs to a different Canvas instance. Verify CANVAS_API_TOKEN, then confirm CANVAS_DOMAIN matches the institution that issued it.",
          401,
        );
      case 403:
        throw new CanvasError(
          `Canvas returned 403 for ${path}. The token is valid but lacks permission, or you are rate limited. Canvas throttles bursts — retry in a few seconds.`,
          403,
        );
      case 404:
        throw new CanvasError(
          `Canvas returned 404 for ${path}. The course or item does not exist, is unpublished, or is not visible to this account.`,
          404,
        );
      default:
        throw new CanvasError(
          `Canvas returned ${res.status} for ${path}. ${snippet}`,
          res.status,
        );
    }
  }

  /** GET a single (non-list) resource. */
  async get<T>(path: string, params: Record<string, string | string[]> = {}): Promise<T> {
    const url = this.buildUrl(path, params);
    const cached = this.cacheGet(url);
    if (cached !== undefined) return cached as T;

    const res = await this.raw(url);
    await this.check(res, path);
    const data = (await res.json()) as T;
    this.cacheSet(url, data);
    return data;
  }

  /** GET a list resource, following Link-header pagination up to `limit` items. */
  async list<T>(
    path: string,
    params: Record<string, string | string[]> = {},
    limit = 100,
  ): Promise<T[]> {
    const first = this.buildUrl(path, { per_page: "100", ...params });
    const cached = this.cacheGet(`list:${first}:${limit}`);
    if (cached !== undefined) return cached as T[];

    const out: T[] = [];
    let url: string | undefined = first;
    let pages = 0;

    while (url && out.length < limit && pages < MAX_PAGES) {
      const res: Response = await this.raw(url);
      await this.check(res, path);
      const page = (await res.json()) as T[];
      if (!Array.isArray(page)) {
        throw new CanvasError(`Expected a list from ${path} but Canvas returned an object.`);
      }
      out.push(...page);
      url = CanvasClient.nextLink(res.headers.get("link"));
      pages++;
    }

    const sliced = out.slice(0, limit);
    this.cacheSet(`list:${first}:${limit}`, sliced);
    return sliced;
  }

  private buildUrl(path: string, params: Record<string, string | string[]>): string {
    const u = new URL(`${this.baseUrl}/${path.replace(/^\//, "")}`);
    for (const [k, v] of Object.entries(params)) {
      if (Array.isArray(v)) for (const item of v) u.searchParams.append(k, item);
      else u.searchParams.set(k, v);
    }
    return u.toString();
  }

  /** Verify the token works. Returns the authenticated user's profile (includes the user's time_zone). */
  async whoami(): Promise<{ id: number; name: string; primary_email?: string; time_zone?: string | null; locale?: string | null }> {
    return this.get("users/self/profile");
  }

  /** Make a Canvas link absolute (planner and some list endpoints return relative html_url). */
  absoluteUrl(url: string | null | undefined): string | null {
    if (!url) return null;
    if (/^https?:\/\//i.test(url)) return url;
    return `${this.origin}${url.startsWith("/") ? "" : "/"}${url}`;
  }
}

/** Convert Canvas HTML bodies into readable plain text. */
export function htmlToText(html: string | null | undefined): string {
  if (!html) return "";
  return html
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h[1-6]|tr)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, " ")
    .replace(/&nbsp;/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s*\n\s*\n+/g, "\n\n")
    .trim();
}

/** Truncate long text with an explicit marker so callers know data was cut. */
export function truncate(text: string, max: number): string {
  if (text.length <= max) return text;
  return `${text.slice(0, max)}\n\n[truncated — ${text.length - max} more characters]`;
}
