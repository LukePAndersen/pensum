# Skills

Two skills that sit on top of the Pensum connector (a Canvas LMS MCP server). They only call the connector's tools; none of them opens a browser or writes to Canvas.

| Skill | What it does | Tools it relies on |
|---|---|---|
| [`canvas-setup`](canvas-setup/SKILL.md) | Reads every course (syllabus, grade weights, assignments with checkpoints, modules, three weeks of planner items, announcements), detects the rules a plain due list gets wrong, asks you only what it couldn't settle (with a proposed default for each), and saves your profile. **Repair mode:** tell it what a due check missed and it adds the smallest rule that fixes it, shows you the diff, and saves after you confirm. | `canvas_whoami`, `canvas_list_courses`, `canvas_get_syllabus`, `canvas_get_grade_breakdown`, `canvas_list_assignments`, `canvas_list_modules`, `canvas_planner_items`, `canvas_list_announcements`, `profile_get`, `profile_save`; optionally Excerpta's `book_list` |
| [`canvas-due`](canvas-due/SKILL.md) | Everything still to do on one day (default today): an **Early warning** section (including next-morning deadlines), **Due today** and **Discussions**, each item a link with points and local time. Never filters by points; treats auto-zeroed and missing work as not done; labels inferred deadlines. Ends by naming any source that failed. | `canvas_whoami`, `canvas_planner_items`, `canvas_upcoming_work`, `canvas_priority_dashboard`, `canvas_list_assignments`, `canvas_list_modules`, `canvas_get_assignment`, `profile_get` |

## Before you start

1. Deploy the server and add it as a connector named `Canvas` (see the main [README](../README.md#quick-start)).
2. Run `canvas-setup` once per term, and again after you add or drop a course.
3. Optional: if you also connect [Excerpta](https://github.com/LukePAndersen/excerpta) (a book indexer and MCP server), `canvas-setup` links the textbooks named in your syllabi to its book ids. Neither skill needs it.

## Where the profile goes

`canvas-setup` saves with `profile_save`. Where that lands depends on the server (`profile_get` reports it as `storage`):

- `supabase` or `file`: saved on the server, and `canvas-due` reads it automatically.
- `none`: the skill prints the profile as one JSON block. Save it as a file in a Claude Project and run the due check inside that Project.

`ignore` rules (items the due check should drop) come only from what you say. The skills never create them from Canvas text, and every inferred rule is labeled "inferred" until you confirm it.

## Install

### Claude Code (plugin)

This repo is a plugin marketplace whose plugin contains these two skills.

```
/plugin marketplace add LukePAndersen/pensum
/plugin install pensum@pensum
```

Plugin skills are namespaced by the plugin name:

| Skill | Run it as |
|---|---|
| `canvas-setup` | `/pensum:canvas-setup` |
| `canvas-due` | `/pensum:canvas-due` (e.g. `/pensum:canvas-due tomorrow`) |

You can also just ask ("what's due Friday?", "set up my courses for the new term") and Claude picks the skill from its description.

To try the skills from a local clone without installing: `claude --plugin-dir /path/to/pensum`.

### claude.ai

Upload each skill on its own:

```sh
cd skills
zip -r canvas-setup.zip canvas-setup
zip -r canvas-due.zip canvas-due
```

Then upload the skill folder as a zip in Claude's skill settings, once per skill. On claude.ai a skill keeps its plain name (`canvas-setup`, `canvas-due`). Ask in plain words, or start a message with the trigger the skill describes (`/due`); Claude matches it to the skill's description.

## Tool names in your client

Clients may show the connector's tools with a prefix (for example a `Canvas` connector's `canvas_planner_items`). The skills refer to tools by their plain names and work with either form.

## Changing a skill

Each skill is a single `SKILL.md` with YAML frontmatter (`name`, `description`) and plain Markdown instructions. Keep them generic: no school, course, person or book names, since your specifics belong in your profile, not in the skill.
