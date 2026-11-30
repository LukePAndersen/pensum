-- 0001_profiles.sql — storage for the user's course profile (profile_get / profile_save).
--
-- Optional: the server uses these tables when SUPABASE_URL and SUPABASE_SERVICE_ROLE_KEY are set.
-- Safe to run more than once.
--
-- cm_profiles          one row per profile; the server uses id 'default'.
-- cm_profile_versions  the previous profile, saved on every profile_save; newest 5 per profile kept.
--
-- The server upserts with
--   POST /rest/v1/cm_profiles?on_conflict=id
--   Prefer: resolution=merge-duplicates,return=representation
-- Access: RLS on, no policies, no privileges for anon / authenticated. service_role only.

create table if not exists public.cm_profiles (
  id          text primary key,
  profile     jsonb not null,
  updated_at  timestamptz not null default now()
);

create table if not exists public.cm_profile_versions (
  id          bigserial primary key,
  profile_id  text not null,
  profile     jsonb not null,
  saved_at    timestamptz not null default now()
);

create index if not exists cm_profile_versions_profile_idx
  on public.cm_profile_versions (profile_id, saved_at desc, id desc);

alter table public.cm_profiles         enable row level security;
alter table public.cm_profile_versions enable row level security;

revoke all on table public.cm_profiles, public.cm_profile_versions from anon, authenticated;
grant select, insert, update, delete on table public.cm_profiles, public.cm_profile_versions to service_role;
revoke all on sequence public.cm_profile_versions_id_seq from anon, authenticated;
grant usage, select on sequence public.cm_profile_versions_id_seq to service_role;

-- Keep updated_at moving even if an upsert leaves the column out (merge-duplicates only updates
-- the columns it is given). A value the server does send is kept.
create or replace function public.cm_profiles_touch()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  if tg_op = 'UPDATE' and new.updated_at is not distinct from old.updated_at then
    new.updated_at := now();
  end if;
  return new;
end;
$$;

create or replace trigger cm_profiles_touch
  before update on public.cm_profiles
  for each row execute function public.cm_profiles_touch();

-- Safety net for the "newest 5 versions" rule. The server also prunes; this keeps the table
-- small if a prune request ever fails.
create or replace function public.cm_profile_versions_prune()
returns trigger
language plpgsql
set search_path = ''
as $$
begin
  delete from public.cm_profile_versions v
  where v.profile_id = new.profile_id
    and v.id not in (
      select k.id from public.cm_profile_versions k
      where k.profile_id = new.profile_id
      order by k.saved_at desc, k.id desc
      limit 5
    );
  return null;
end;
$$;

create or replace trigger cm_profile_versions_prune
  after insert on public.cm_profile_versions
  for each row execute function public.cm_profile_versions_prune();

revoke execute on function public.cm_profiles_touch()         from public, anon, authenticated;
revoke execute on function public.cm_profile_versions_prune() from public, anon, authenticated;
