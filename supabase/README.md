# Supabase setup (optional)

You only need this folder if you want **profile storage in Supabase**: `profile_get` /
`profile_save` keep your course profile in your own database, and it survives redeploys.
Without Supabase the server can use a local file (`PROFILE_PATH`) instead, or no storage at all.

Use **your own** Supabase project. Nothing here is shared with anyone else.

```
supabase/
  migrations/0001_profiles.sql    cm_profiles + cm_profile_versions
```

## 1. Create a project

Create a project at supabase.com (the free tier is plenty for a profile). From
**Project Settings > API** note the project URL (`https://YOUR-PROJECT-REF.supabase.co`) and the
**service-role** key (or a new-style **secret** key, `sb_secret_...`). The server needs both:

```
SUPABASE_URL=https://YOUR-PROJECT-REF.supabase.co
SUPABASE_SERVICE_ROLE_KEY=<service-role or secret key>
```

The service-role key bypasses row level security. Keep it in the server's environment and your
local `.env` only. Never put it in a browser, a client app, a repo, or a chat.

## 2. Apply the migration

The migration is idempotent (safe to run again).

**Option A: SQL editor.** In the dashboard open **SQL Editor**, paste the contents of
`migrations/0001_profiles.sql` and run it.

**Option B: Supabase CLI.** From the repo root:

```sh
supabase login
supabase init            # only if supabase/config.toml does not exist yet; keeps these files
supabase link --project-ref YOUR-PROJECT-REF
supabase db push
```

What it creates:

- Tables `cm_profiles` (one row per profile; the server uses id `default`) and
  `cm_profile_versions` (the previous profile, saved on every `profile_save`).
  Row level security is **on** with **no policies**, and the `anon` / `authenticated` roles get
  no privileges, so only the service-role key can read or write them.
- Triggers that keep `updated_at` current and keep only the newest five versions per profile id
  (the server prunes too; the trigger is a safety net).

## 3. Point the server at it

Set `SUPABASE_URL` and `SUPABASE_SERVICE_ROLE_KEY` on the server and redeploy. The startup log
says `profile storage: supabase`, and `profile_get` reports `"storage": "supabase"`.

## Security checklist

- Do not add RLS policies to the `cm_*` tables; the server uses the service-role key.
- Keep `SUPABASE_SERVICE_ROLE_KEY` out of git (`.env` is ignored).
- Rotate the key from the dashboard if it leaks, then update the server.
