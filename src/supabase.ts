/**
 * Minimal Supabase REST client for profile storage (PostgREST tables over fetch).
 * No SDK dependency, same shape as CanvasClient: auth, timeouts, useful errors.
 *
 * Uses the service-role key (legacy JWT or new sb_secret_… key): the cm_* tables have RLS on with
 * no policies, so nothing else can read them. The key only ever lives in the host's environment
 * variables (or a local .env), never in code or chat.
 */
import { log, redactUpstream } from "./redact.js";

export interface SupabaseConfig {
  url: string;
  serviceKey: string;
}

/** Three dot-separated base64url parts (a legacy Supabase JWT key). */
export function looksLikeJwt(key: string): boolean {
  return /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(key);
}

export class SupabaseError extends Error {
  constructor(
    message: string,
    public readonly status?: number,
  ) {
    super(message);
    this.name = "SupabaseError";
  }
}

const REQUEST_TIMEOUT_MS = 20_000;

export class SupabaseClient {
  private readonly url: string;
  private readonly key: string;

  constructor(config: SupabaseConfig) {
    this.url = config.url.trim().replace(/\/+$/, "");
    this.key = config.serviceKey.trim();
    if (!/^https:\/\/[^\s/]+/i.test(this.url)) {
      throw new SupabaseError("SUPABASE_URL must be an https:// URL, e.g. https://YOUR-PROJECT-REF.supabase.co");
    }
    if (!/^https:\/\/[a-z0-9-]+\.supabase\.co$/i.test(this.url)) {
      log("[pensum] warning: SUPABASE_URL is not a *.supabase.co project URL; continuing (self-hosted or proxied Supabase).");
    }
    if (this.key.length < 20) throw new SupabaseError("SUPABASE_SERVICE_ROLE_KEY is missing or too short.");
  }

  /** apikey on every request; Authorization only for JWT-style keys (sb_secret_… keys are not JWTs). */
  headers(extra: Record<string, string> = {}): Record<string, string> {
    const h: Record<string, string> = { apikey: this.key };
    if (looksLikeJwt(this.key)) h.Authorization = `Bearer ${this.key}`;
    return { ...h, ...extra };
  }

  private async request(path: string, init: RequestInit = {}): Promise<Response> {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(`${this.url}${path}`, { ...init, signal: ctrl.signal });
      if (!res.ok) {
        let detail = "";
        try {
          detail = redactUpstream(await res.text());
        } catch {
          /* ignore */
        }
        throw new SupabaseError(`Supabase ${res.status} on ${path.split("?")[0]}: ${detail || res.statusText}`, res.status);
      }
      return res;
    } catch (err) {
      if (err instanceof SupabaseError) throw err;
      if ((err as Error).name === "AbortError") throw new SupabaseError(`Supabase request timed out after ${REQUEST_TIMEOUT_MS / 1000}s: ${path}`);
      throw new SupabaseError(`Supabase request failed: ${redactUpstream((err as Error).message)}`);
    } finally {
      clearTimeout(timer);
    }
  }

  /** GET /rest/v1/<table>?<PostgREST filters>. `params` values are raw PostgREST operators, e.g. { id: "eq.default" }. */
  async select<T>(table: string, params: Record<string, string>, opts: { limit?: number; order?: string } = {}): Promise<T[]> {
    const qs = new URLSearchParams(params);
    if (opts.order) qs.set("order", opts.order);
    if (opts.limit) qs.set("limit", String(opts.limit));
    const res = await this.request(`/rest/v1/${table}?${qs.toString()}`, { headers: this.headers() });
    return (await res.json()) as T[];
  }

  /**
   * POST /rest/v1/<table> — insert rows; with `onConflict` it is an upsert
   * (Prefer: resolution=merge-duplicates). Returns the written rows.
   */
  async insert<T>(table: string, rows: unknown[], opts: { onConflict?: string } = {}): Promise<T[]> {
    const qs = opts.onConflict ? `?on_conflict=${encodeURIComponent(opts.onConflict)}` : "";
    const prefer = opts.onConflict ? "resolution=merge-duplicates,return=representation" : "return=representation";
    const res = await this.request(`/rest/v1/${table}${qs}`, {
      method: "POST",
      headers: this.headers({ "Content-Type": "application/json", Prefer: prefer }),
      body: JSON.stringify(rows),
    });
    const text = await res.text();
    return text ? (JSON.parse(text) as T[]) : [];
  }

  /** DELETE /rest/v1/<table>?<PostgREST filters>. Refuses an unfiltered delete. */
  async delete(table: string, params: Record<string, string>): Promise<void> {
    if (Object.keys(params).length === 0) throw new SupabaseError("Refusing to delete without a filter.");
    const qs = new URLSearchParams(params);
    await this.request(`/rest/v1/${table}?${qs.toString()}`, { method: "DELETE", headers: this.headers({ Prefer: "return=minimal" }) });
  }
}
