# Security

## Threat model

Pensum is **single tenant**: one deployment holds one person's Canvas token and serves only that person. It has no user accounts, and nothing separates one caller from another. Whoever presents `MCP_AUTH_TOKEN` is treated as you.

What that means:

- **Anyone with `MCP_AUTH_TOKEN` can read your Canvas data** through the server: courses, assignments, submissions, grades, announcements, files, instructor contacts, and your saved profile. They can also overwrite your profile with `profile_save`. They cannot write to Canvas through the server: every Canvas tool is read-only, and `profile_save` writes only to the server's own profile storage.
- **The Canvas token is more powerful than the server.** A Canvas personal access token can do whatever your account can, including submitting work. The server only uses it to read, but anyone who obtains the token itself can act as you in Canvas. Keep it only in your host's environment variables or a local `.env` (git-ignored).
- **The Supabase service-role key never leaves the server.** It is optional (profile storage only) and bypasses row level security. It belongs in the server's environment only, never in a client, a browser, a repo or a chat. The `cm_profiles` and `cm_profile_versions` tables have RLS on with no policies, so the anon key can't read them.

## Built-in protections

- **Bearer auth on every MCP request**, compared in constant time. With `AUTH_IN_PATH=true` the token is also accepted as `/mcp/<MCP_AUTH_TOKEN>`; the server redacts it from its own log lines, but a URL is easier to leak than a header (screenshots, shared settings, browser history, proxy and host request logs). Use the header where your client supports it.
- **Failed-auth rate limit:** after 10 failed attempts from one IP within 10 minutes, that IP gets `429` for 10 minutes (in memory, reset on restart). A request with the correct token is never blocked. The client IP comes from `X-Forwarded-For` according to `TRUST_PROXY` (default 1 hop); set it to match your proxy chain so the limit applies to the real client.
- **Health endpoint reveals nothing:** `GET /health` is unauthenticated and returns only `{"ok":true}`, with no version, tool list or configuration.
- **Upstream errors are trimmed:** error text passed back to clients is capped at 200 characters, with URLs that carry query strings, `Bearer ...` values and long JWT/base64-looking strings redacted.
- **Config checks at startup:** `MCP_AUTH_TOKEN` must be at least 24 characters when `TRANSPORT=http`; the server refuses to start otherwise.
- **Container runs as a non-root user.**

## Rotating secrets

Rotate a secret whenever it may have been exposed (pasted into a chat, committed, shown in a screenshot, or present on a lost device):

| Secret | How to rotate |
|---|---|
| `MCP_AUTH_TOKEN` | `openssl rand -hex 32`, update the host variable, redeploy, update every connector URL or header |
| `CANVAS_API_TOKEN` | Delete it in Canvas (**Account > Settings > Approved Integrations**), create a new one, update the host variable. Canvas tokens may also expire on their own. |
| `SUPABASE_SERVICE_ROLE_KEY` | Roll or replace the key in the Supabase dashboard, update the host variable, redeploy |

Rotate `MCP_AUTH_TOKEN` routinely if you use `AUTH_IN_PATH=true`.

## Things this project does not do

- No OAuth and no multi-user support. Don't share one deployment between people.
- No TLS termination. Run it behind your host's HTTPS or a reverse proxy; never expose plain HTTP to the internet.
- The rate limit is per process and in memory. It slows token guessing; it is not a substitute for a long random token.

Check your school's policy on personal access tokens and third-party tools before you deploy.

## Reporting a vulnerability

Please report security issues privately by opening a **private security advisory** on GitHub: the repository's **Security** tab > **Report a vulnerability** (https://github.com/LukePAndersen/pensum/security/advisories/new). Don't open a public issue for a vulnerability.

Include what you found, how to reproduce it, and the version (`3.0.0` or a commit hash). Never include real tokens, keys or Canvas data in a report.
