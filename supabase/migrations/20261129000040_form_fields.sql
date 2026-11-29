-- Fields of the organisation's own on every create and edit form, and a team's
-- own on top. The organisation's fields for clients, engagements and folders
-- are the rows with no team; a team's are the rows with its team. A document
-- category's organisation fields stay in document_categories.fields, so a
-- 'category' row is always a team's additions to one category.
--
-- Folders can now be switched off too. Off, nothing is deleted: the functions
-- refuse folder actions and the lists show every file on its record.

alter table public.organisations
  add column folders_enabled boolean not null default true;

-- Answers to the form's fields, by field key, as files have in file_versions.custom.
alter table public.clients add column custom jsonb not null default '{}'::jsonb;
alter table public.engagements add column custom jsonb not null default '{}'::jsonb;
alter table public.document_folders add column custom jsonb not null default '{}'::jsonb;

create table public.form_field_sets (
  id uuid primary key default gen_random_uuid(),
  kind text not null check (kind in ('client', 'engagement', 'folder', 'category')),
  -- Null is the organisation's.
  team_id uuid references public.teams (id) on delete cascade,
  category_id uuid references public.document_categories (id) on delete cascade,
  -- The same shape as document_categories.fields (document-fields.ts).
  fields jsonb not null default '[]'::jsonb,
  updated_at timestamptz not null default now(),
  updated_by uuid references auth.users (id) on delete set null,
  -- Only a category's set names a category, and it is always a team's.
  check ((kind = 'category') = (category_id is not null)),
  check (kind <> 'category' or team_id is not null)
);
-- Read and written by the Edge Functions only, so no policies.
alter table public.form_field_sets enable row level security;

-- One set for each form, team and category.
create unique index form_field_sets_target
  on public.form_field_sets (
    kind,
    coalesce(team_id, '00000000-0000-0000-0000-000000000000'::uuid),
    coalesce(category_id, '00000000-0000-0000-0000-000000000000'::uuid)
  );

create trigger notify_invalidate after insert or update or delete on public.form_field_sets
  for each statement execute function public.notify_invalidate();

-- Saves one set whole, made the first time it is saved.
create or replace function public.save_form_field_set(p_kind text, p_team uuid, p_category uuid, p_fields jsonb, p_actor uuid)
returns void
language sql
security definer
set search_path = ''
as $$
  insert into public.form_field_sets (kind, team_id, category_id, fields, updated_at, updated_by)
  values (p_kind, p_team, p_category, p_fields, now(), p_actor)
  on conflict (kind, coalesce(team_id, '00000000-0000-0000-0000-000000000000'::uuid),
               coalesce(category_id, '00000000-0000-0000-0000-000000000000'::uuid))
  do update set fields = excluded.fields, updated_at = excluded.updated_at, updated_by = excluded.updated_by
$$;
revoke execute on function public.save_form_field_set(text, uuid, uuid, jsonb, uuid) from public, anon, authenticated;
grant execute on function public.save_form_field_set(text, uuid, uuid, jsonb, uuid) to service_role;
