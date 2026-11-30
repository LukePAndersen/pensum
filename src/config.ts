/**
 * Environment configuration. Pure: `loadConfig(env)` never exits the process;
 * it throws ConfigError naming every variable that needs fixing.
 */
import { normalizeDomain } from "./canvas.js";
import { isValidTimeZone } from "./time.js";

export type Transport = "http" | "stdio";

/** Optional Supabase project used only for profile storage. */
export interface SupabaseSettings {
  url: string;
  key: string;
}

export interface Config {
  canvasToken: string;
  canvasDomain: string;
  transport: Transport;
  port: number;
  /** Required when transport is http. */
  authToken?: string;
  /** Also accept /mcp/<MCP_AUTH_TOKEN> (for clients that cannot set a header). */
  authInPath: boolean;
  /** Express `trust proxy` hop count. */
  trustProxy: number;
  /** TIMEZONE override; when unset the Canvas profile's zone is used. */
  timezone?: string;
  /** Term names whose courses are excluded from course listings (case-insensitive). */
  excludeTerms: string[];
  supabase?: SupabaseSettings;
  profilePath?: string;
}

export class ConfigError extends Error {
  constructor(public readonly problems: string[]) {
    super(`Configuration error:\n  - ${problems.join("\n  - ")}`);
    this.name = "ConfigError";
  }
}

export const MIN_AUTH_TOKEN_LENGTH = 24;

const val = (env: NodeJS.ProcessEnv, name: string): string | undefined => {
  const v = env[name];
  return v && v.trim() ? v.trim() : undefined;
};

const truthy = (v: string | undefined) => !!v && /^(1|true|yes|on)$/i.test(v);

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const problems: string[] = [];

  const canvasToken = val(env, "CANVAS_API_TOKEN");
  if (!canvasToken) {
    problems.push("CANVAS_API_TOKEN is required. Create one in Canvas > Account > Settings > Approved Integrations > New Access Token.");
  }

  const rawDomain = val(env, "CANVAS_DOMAIN");
  const canvasDomain = rawDomain ? normalizeDomain(rawDomain) : "";
  if (!canvasDomain) {
    problems.push("CANVAS_DOMAIN is required: your school's Canvas hostname, e.g. your-school.instructure.com (no https://, no path).");
  }

  const transportRaw = (val(env, "TRANSPORT") ?? "http").toLowerCase();
  let transport: Transport = "http";
  if (transportRaw === "stdio" || transportRaw === "http") transport = transportRaw;
  else problems.push(`TRANSPORT must be "http" or "stdio" (got "${transportRaw}").`);

  const authToken = val(env, "MCP_AUTH_TOKEN");
  if (transport === "http") {
    if (!authToken) {
      problems.push("MCP_AUTH_TOKEN is required when TRANSPORT=http. Generate one with: openssl rand -hex 32");
    } else if (authToken.length < MIN_AUTH_TOKEN_LENGTH) {
      problems.push(`MCP_AUTH_TOKEN is too short (${authToken.length} chars). Use at least ${MIN_AUTH_TOKEN_LENGTH} random characters, e.g. openssl rand -hex 32`);
    } else if (truthy(val(env, "AUTH_IN_PATH")) && !/^[A-Za-z0-9._~-]+$/.test(authToken)) {
      problems.push("MCP_AUTH_TOKEN must be URL-safe (letters, digits, . _ ~ -) when AUTH_IN_PATH=true.");
    }
  }

  const portRaw = val(env, "PORT") ?? "3000";
  const port = Number.parseInt(portRaw, 10);
  if (!Number.isInteger(port) || port < 0 || port > 65535) problems.push(`PORT must be a number 0-65535 (got "${portRaw}").`);

  const trustRaw = val(env, "TRUST_PROXY") ?? "1";
  let trustProxy = Number(trustRaw);
  if (!Number.isInteger(trustProxy) || trustProxy < 0) {
    if (/^false$/i.test(trustRaw)) trustProxy = 0;
    else problems.push(`TRUST_PROXY must be a non-negative integer hop count (got "${trustRaw}").`);
  }

  const timezone = val(env, "TIMEZONE");
  if (timezone && !isValidTimeZone(timezone)) {
    problems.push(`TIMEZONE "${timezone}" is not a valid IANA zone (e.g. America/New_York, Europe/London, UTC).`);
  }

  const excludeTerms = (val(env, "EXCLUDE_TERMS") ?? "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  let supabase: SupabaseSettings | undefined;
  const sbUrl = val(env, "SUPABASE_URL");
  const sbKey = val(env, "SUPABASE_SERVICE_ROLE_KEY");
  if (sbUrl || sbKey) {
    if (!sbUrl || !sbKey) {
      problems.push("Set both SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY, or neither.");
    } else if (!/^https:\/\/[^\s/]+/i.test(sbUrl)) {
      problems.push("SUPABASE_URL must be an https:// URL, e.g. https://YOUR-PROJECT-REF.supabase.co");
    } else if (sbKey.length < 20) {
      problems.push("SUPABASE_SERVICE_ROLE_KEY looks too short. Use the service_role (legacy JWT) or sb_secret_… key.");
    } else {
      supabase = { url: sbUrl, key: sbKey };
    }
  }

  const profilePath = val(env, "PROFILE_PATH");

  if (problems.length) throw new ConfigError(problems);

  return {
    canvasToken: canvasToken!,
    canvasDomain,
    transport,
    port,
    authToken,
    authInPath: truthy(val(env, "AUTH_IN_PATH")),
    trustProxy,
    timezone,
    excludeTerms,
    supabase,
    profilePath,
  };
}
