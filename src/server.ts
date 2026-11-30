import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { CanvasClient } from "./canvas.js";
import type { Config } from "./config.js";
import type { ToolContext } from "./context.js";
import { registerPlannerTools } from "./planner.js";
import { FileProfileStore, type ProfileStore, SupabaseProfileStore, registerProfileTools } from "./profile.js";
import { SupabaseClient } from "./supabase.js";
import { TimezoneResolver } from "./time.js";
import { registerExtraTools } from "./tools-extra.js";
import { registerTools } from "./tools.js";

export const SERVER_NAME = "pensum";
export const SERVER_VERSION = "3.0.0";

/** Long-lived objects shared by every request (clients, caches, the resolved timezone). */
export interface Deps {
  ctx: ToolContext;
  supabase: SupabaseClient | null;
  profiles: ProfileStore | null;
}

export function createDeps(config: Config): Deps {
  const client = new CanvasClient({ domain: config.canvasDomain, token: config.canvasToken });
  const tz = new TimezoneResolver(config.timezone, async () => (await client.whoami()).time_zone ?? null);
  const supabase = config.supabase
    ? new SupabaseClient({ url: config.supabase.url, serviceKey: config.supabase.key })
    : null;
  const profiles: ProfileStore | null = supabase
    ? new SupabaseProfileStore(supabase)
    : config.profilePath
      ? new FileProfileStore(config.profilePath)
      : null;
  return { ctx: { client, tz, excludeTerms: config.excludeTerms }, supabase, profiles };
}

/** A fresh MCP server with every tool registered. */
export function buildServer(deps: Deps): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  registerTools(server, deps.ctx);
  registerExtraTools(server, deps.ctx);
  registerPlannerTools(server, deps.ctx);
  registerProfileTools(server, deps.profiles);
  return server;
}
