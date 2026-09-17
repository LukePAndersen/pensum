#!/usr/bin/env node
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import express, { type Request, type Response, type NextFunction } from "express";
import { timingSafeEqual } from "node:crypto";
import { CanvasClient } from "./canvas.js";
import { registerTools } from "./tools.js";
import { registerExtraTools } from "./tools-extra.js";
import { SupabaseClient } from "./supabase.js";
import { registerTextbookTools } from "./textbook.js";

const SERVER_NAME = "canvas-mcp";
const SERVER_VERSION = "2.1.0";

/**
 * Textbook tools are optional: they need SUPABASE_URL + SUPABASE_SERVICE_ROLE_KEY.
 * Without them the server still serves the 13 Canvas tools and logs once at start.
 */
function buildTextbookClient(): SupabaseClient | null {
  const url = process.env.SUPABASE_URL?.trim();
  const key = process.env.SUPABASE_SERVICE_ROLE_KEY?.trim();
  if (!url || !key) return null;
  return new SupabaseClient({ url, serviceKey: key, bucket: process.env.TEXTBOOK_BUCKET?.trim() || "textbooks" });
}

function buildServer(client: CanvasClient, textbooks: SupabaseClient | null): McpServer {
  const server = new McpServer({ name: SERVER_NAME, version: SERVER_VERSION });
  registerTools(server, client);
  registerExtraTools(server, client);
  if (textbooks) registerTextbookTools(server, textbooks);
  return server;
}

function requireEnv(name: string): string {
  const v = process.env[name];
  if (!v || !v.trim()) {
    console.error(
      `[${SERVER_NAME}] Missing required environment variable ${name}. ` +
        `Set it in Railway > Variables (or your local .env) and redeploy.`,
    );
    process.exit(1);
  }
  return v.trim();
}

/** Constant-time compare that never throws on length mismatch. */
function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return timingSafeEqual(ab, bb);
}

async function runHttp(client: CanvasClient, textbooks: SupabaseClient | null): Promise<void> {
  const authToken = requireEnv("MCP_AUTH_TOKEN");
  if (authToken.length < 24) {
    console.error(
      `[${SERVER_NAME}] MCP_AUTH_TOKEN is too short. Use at least 24 random characters ` +
        `(e.g. output of: openssl rand -hex 32).`,
    );
    process.exit(1);
  }

  const app = express();
  app.use(express.json({ limit: "4mb" }));

  // Health check — deliberately unauthenticated so Railway can probe it.
  app.get("/health", (_req: Request, res: Response) => {
    res.json({ ok: true, server: SERVER_NAME, version: SERVER_VERSION });
  });

  const auth = (req: Request, res: Response, next: NextFunction): void => {
    const header = req.headers.authorization ?? "";
    const presented = header.startsWith("Bearer ") ? header.slice(7).trim() : "";
    if (!presented || !safeEqual(presented, authToken)) {
      res.status(401).json({
        jsonrpc: "2.0",
        error: { code: -32001, message: "Unauthorized. Send 'Authorization: Bearer <MCP_AUTH_TOKEN>'." },
        id: null,
      });
      return;
    }
    next();
  };

  app.post("/mcp", auth, async (req: Request, res: Response) => {
    // Stateless: a fresh transport per request avoids request-id collisions
    // and lets the service scale horizontally without sticky sessions.
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });
    res.on("close", () => void transport.close());
    try {
      const server = buildServer(client, textbooks);
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      console.error(`[${SERVER_NAME}] request failed:`, err);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal server error" },
          id: null,
        });
      }
    }
  });

  const port = Number.parseInt(process.env.PORT ?? "3000", 10);
  app.listen(port, "0.0.0.0", () => {
    console.error(`[${SERVER_NAME}] listening on :${port} — MCP endpoint POST /mcp`);
  });
}

async function runStdio(client: CanvasClient, textbooks: SupabaseClient | null): Promise<void> {
  const server = buildServer(client, textbooks);
  await server.connect(new StdioServerTransport());
  console.error(`[${SERVER_NAME}] stdio transport ready`);
}

async function main(): Promise<void> {
  const client = new CanvasClient({
    domain: process.env.CANVAS_DOMAIN ?? "your-school.instructure.com",
    token: requireEnv("CANVAS_API_TOKEN"),
  });

  const textbooks = buildTextbookClient();
  console.error(
    textbooks
      ? `[${SERVER_NAME}] textbook tools enabled (bucket "${textbooks.bucket}")`
      : `[${SERVER_NAME}] textbook tools disabled: set SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY to enable them`,
  );

  const mode = (process.env.TRANSPORT ?? "http").toLowerCase();
  if (mode === "stdio") await runStdio(client, textbooks);
  else await runHttp(client, textbooks);
}

main().catch((err: unknown) => {
  console.error(`[${SERVER_NAME}] fatal:`, err);
  process.exit(1);
});
