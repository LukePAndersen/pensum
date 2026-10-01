# canvas-mcp

Remotely-hosted MCP server for Canvas. Replaces the local
Canvas desktop extension so Canvas is reachable from web chat,
Cowork, mobile, and both machines — not just Claude Desktop on one laptop.

Private by authentication, not by obscurity: the endpoint is public, but every
request must present a bearer token only you hold.

## Tools

| Tool | Purpose |
|---|---|
| `canvas_whoami` | Verify the token and report the account. Run this first when debugging auth. |
| `canvas_list_courses` | Courses, optionally filtered by term. Returns the ids other tools need. |
| `canvas_list_assignments` | Assignments for one course with submission status. |
| `canvas_upcoming_work` | **Main daily tool.** Everything due in N days across all courses, plus overdue. |
| `canvas_get_grades` | Current score and letter grade per course. |
| `canvas_get_syllabus` | Syllabus body as plain text. |
| `canvas_list_announcements` | Recent instructor announcements across courses. |
| `canvas_priority_dashboard` | Pending work ranked by urgency, bucketed in local time. |
| `canvas_get_grade_breakdown` | Grade by assignment group, weighted-aware. |
| `canvas_get_assignment` | One assignment's full description and rubric. |
| `canvas_list_modules` | Modules and items with completion state. |
| `canvas_list_files` | Course files, optionally filtered. |
| `canvas_get_instructor_info` | Teacher and TA contacts. |

All tools are read-only. Nothing in this server writes to Canvas.

### Textbook tools (v2.2, optional)

Lookup and question-answering for ingested textbooks (Supabase).
These do not use the Canvas token, so they keep working after Canvas tokens expire.
They register only when `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` are set.

- **Lookup layer** — tables `tb_books` / `tb_pages` / `tb_items`, private bucket `textbooks`.
  Every page is an image; a reference resolves to its page images.
- **Content layer** — table `tb_chunks`: passages of clean text with full-text and
  `gte-small` embeddings, searched by the SQL function `tb_search_chunks`. Questions are
  embedded through the Supabase Edge Function `tb-embed` (same service-role key, no extra
  variables). Only books with clean text have passages (`corp-finance-demo`, `valuation-demo`; not `intro-stats`).

| Tool | Purpose |
|---|---|
| `textbook_list_books` | Ingested books, their aliases (`101`, `stats`, `201`, `finance`, …), item counts and whether they are ready for `textbook_ask`. |
| `textbook_outline` | Chapter map, or one chapter's sections, learning goals, exercise/problem groups, examples, tables, figures, exhibits, equations, boxes, key terms. |
| `textbook_find` | Resolve `5.23`, `problem 3-1`, `5.23-5.27`, `example 6.2`, `table 1.4`, `exhibit 3.12`, `LG 3-1`, `section 5.2`, `page 198`, `page xiv`, `intermediate problems 3`, `t table`, or free text to its pages. `3.1` and `3-1` are the same reference. In a book that labels everything as exhibits, a bare `3.12`, `figure 3.12` and `table 3.12` all mean Exhibit 3.12. |
| `textbook_get_pages` | **The read tool.** Page images (inline) and 15-minute signed links for a ref or explicit pdf pages, max 3 per call. |
| `textbook_search` | Ranked full-text search over pages plus name search over indexed items. Returns locations. |
| `textbook_ask` | **The reasoning tool.** "What does the book say about X": returns the most relevant passages as text with printed page numbers, and a `low_confidence` flag when the book may not cover it. |

"Page N" always resolves through `tb_pages.printed_page` (roman numerals included); there
is no page offset in the code. A printed page can be more than one image.

In `intro-stats` the page text is math-mangled and is used for search only; problems are
always read from the page image. Exercises that cross a page break return two
pages. Items flagged `suspect` carry a note about a misprint in the book.

## Deploy to Railway

```bash
git init && git add -A && git commit -m "canvas-mcp"
# push to a private GitHub repo, then point a new Railway service at it
```

Set three variables in Railway → Variables:

| Variable | Value |
|---|---|
| `CANVAS_API_TOKEN` | Your Canvas token |
| `CANVAS_DOMAIN` | `your-school.instructure.com` — bare hostname, no protocol |
| `MCP_AUTH_TOKEN` | `openssl rand -hex 32` |

`PORT` is injected by Railway. `TRANSPORT` defaults to `http`.

Optional, for the textbook tools:

| Variable | Value |
|---|---|
| `SUPABASE_URL` | `https://<ref>.supabase.co` of the project holding the `tb_*` tables |
| `SUPABASE_SERVICE_ROLE_KEY` | that project's service-role key (RLS is on with no policies, so nothing weaker can read the tables) |
| `TEXTBOOK_BUCKET` | defaults to `textbooks` |

Railway health-checks `/health`, which is intentionally unauthenticated.

## Add as a connector

Claude → Settings → Connectors → Add custom connector:

- **URL:** `https://<your-service>.up.railway.app/mcp`
- **Header:** `Authorization: Bearer <MCP_AUTH_TOKEN>`

## Verify

```bash
curl https://<service>.up.railway.app/health

curl -X POST https://<service>.up.railway.app/mcp \
  -H "Authorization: Bearer $MCP_AUTH_TOKEN" \
  -H 'Content-Type: application/json' \
  -H 'Accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
```

A request without the header must return `401`.

## Local stdio mode

The same code still runs as a desktop extension:

```bash
TRANSPORT=stdio CANVAS_API_TOKEN=... node dist/index.js
```

## Notes

- `CANVAS_DOMAIN` is normalized — `https://your-school.instructure.com/` and
  `your-school.instructure.com` both work. The old extension's bug was string
  interpolation without this guard.
- Responses cache for 60 seconds to avoid hammering Canvas during a burst
  of tool calls in one conversation.
- Canvas throttles aggressively; 403 is usually rate limiting, not permissions.
- Canvas does **not** expose class meeting times or room numbers. Sections
  come back with null start/end. Build the class-block calendar from the
  registrar schedule instead.
