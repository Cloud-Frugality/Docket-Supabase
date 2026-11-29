-- One row per file. A client's and an engagement's files were one row per
-- version in two tables, so every list read, numbered and sorted every version
-- to find the latest. Now `files` holds what a file is (where it sits, its
-- lock, who started it) and a copy of its latest live version, and
-- `file_versions` holds each version as before: its name, details, approval,
-- hold, retention and bin state stay per version, because they are today
-- (a new version starts unapproved while an old one stays approved and
-- retained, and a version is removed and restored on its own).
--
-- Ids do not change: a file's id is the old family_id and a version's id is the
-- old document id. The old tables are kept, renamed to client_documents_old and
-- engagement_documents_old with their triggers and keys taken off, until the
-- new ones are proven; a later migration drops them.

create extension if not exists pg_trgm with schema extensions;

-- ---------------------------------------------------------------- tables

create table public.files (
  id uuid primary key,
  team_id uuid not null references public.teams (id),
  -- Always the client, for an engagement's file too, so a client's files are one filter.
  client_id uuid not null references public.clients (id) on delete cascade,
  -- Null on a client's own file.
  engagement_id uuid references public.engagements (id) on delete cascade,
  folder_id uuid references public.document_folders (id) on delete set null,
  restricted boolean not null default false,
  -- Set when an admin last chose who sees the file: from then on its uploader can't change that.
  access_by_admin boolean not null default false,
  -- Whoever uploaded the first version. That makes it their file; a later version's uploader gets nothing from it.
  uploaded_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  -- The latest live version, copied here by refresh_files so a list reads one row a file.
  -- When every version is in the bin these hold the newest version and archived_at is set.
  latest_version_id uuid,
  version integer not null default 1,
  version_count integer not null default 0,
  file_name text not null default '',
  content_type text not null default '',
  size_bytes bigint not null default 0,
  document_type text not null default 'Other',
  status text not null default 'Final',
  reference text,
  effective_from date,
  effective_to date,
  note text,
  approval_state text not null default 'none',
  on_hold boolean not null default false,
  retain_until date,
  version_uploaded_by uuid,
  version_created_at timestamptz not null default now(),
  updated_at timestamptz,
  archived_at timestamptz
);
alter table public.files enable row level security;

create table public.file_versions (
  id uuid primary key default gen_random_uuid(),
  file_id uuid not null references public.files (id) on delete cascade,
  version integer not null default 1 check (version >= 1),
  file_name text not null,
  content_type text not null,
  size_bytes bigint not null,
  storage_path text not null unique,
  document_type text not null default 'Other',
  status text not null default 'Final' check (status in ('Draft', 'Final', 'Signed')),
  reference text,
  effective_from date,
  effective_to date,
  check (effective_to is null or effective_from is null or effective_to >= effective_from),
  note text,
  custom jsonb not null default '{}'::jsonb,
  uploaded_by uuid references auth.users (id) on delete set null,
  created_at timestamptz not null default now(),
  updated_at timestamptz,
  updated_by uuid references auth.users (id) on delete set null,
  approval_state text not null default 'none' check (approval_state in ('none', 'pending', 'approved', 'sent_back')),
  submitted_by uuid references auth.users (id) on delete set null,
  submitted_at timestamptz,
  decided_by uuid references auth.users (id) on delete set null,
  decided_for uuid references auth.users (id) on delete set null,
  decided_at timestamptz,
  decision_comment text,
  decided_for_group boolean not null default false,
  on_hold boolean not null default false,
  hold_by uuid references auth.users (id) on delete set null,
  hold_at timestamptz,
  retain_until date,
  archived_at timestamptz,
  archived_by uuid references auth.users (id) on delete set null,
  unique (file_id, version)
);
alter table public.file_versions enable row level security;

-- ---------------------------------------------------------------- the data

do $$
begin
  if exists (select 1 from public.client_documents c join public.engagement_documents e on e.family_id = c.family_id) then
    raise exception 'A file has versions in both the client and the engagement tables. Settle it before moving.';
  end if;
end;
$$;

-- One row a family. Its place, lock and who set it are the same on every version
-- (a new version takes its family's); its uploader and start are the first version's.
insert into public.files (id, team_id, client_id, engagement_id, folder_id, restricted, access_by_admin, uploaded_by, created_at)
select d.family_id, d.team_id, d.client_id, d.engagement_id,
       (array_agg(d.folder_id order by d.version desc))[1],
       bool_or(d.restricted), bool_or(d.access_by_admin),
       (array_agg(d.uploaded_by order by d.version))[1],
       min(d.created_at)
  from (
    select x.family_id, c.team_id, x.client_id, null::uuid as engagement_id, x.folder_id, x.restricted, x.access_by_admin,
           x.uploaded_by, x.created_at, x.version
      from public.client_documents x join public.clients c on c.id = x.client_id
    union all
    select x.family_id, e.team_id, e.client_id, x.engagement_id, x.folder_id, x.restricted, x.access_by_admin,
           x.uploaded_by, x.created_at, x.version
      from public.engagement_documents x join public.engagements e on e.id = x.engagement_id
  ) d
 group by d.family_id, d.team_id, d.client_id, d.engagement_id;

insert into public.file_versions (id, file_id, version, file_name, content_type, size_bytes, storage_path, document_type, status,
                                  reference, effective_from, effective_to, note, custom, uploaded_by, created_at, updated_at, updated_by,
                                  approval_state, submitted_by, submitted_at, decided_by, decided_for, decided_at, decision_comment,
                                  decided_for_group, on_hold, hold_by, hold_at, retain_until, archived_at, archived_by)
select id, family_id, version, file_name, content_type, size_bytes, storage_path, document_type, status,
       reference, effective_from, effective_to, note, custom, uploaded_by, created_at, updated_at, updated_by,
       approval_state, submitted_by, submitted_at, decided_by, decided_for, decided_at, decision_comment,
       decided_for_group, on_hold, hold_by, hold_at, retain_until, archived_at, archived_by
  from public.client_documents
union all
select id, family_id, version, file_name, content_type, size_bytes, storage_path, document_type, status,
       reference, effective_from, effective_to, note, custom, uploaded_by, created_at, updated_at, updated_by,
       approval_state, submitted_by, submitted_at, decided_by, decided_for, decided_at, decision_comment,
       decided_for_group, on_hold, hold_by, hold_at, retain_until, archived_at, archived_by
  from public.engagement_documents;

-- ---------------------------------------------------------------- the copy of the latest version

-- Copies each named file's latest live version onto its row (the newest version
-- when all are in the bin), and deletes a file left with no versions. One
-- statement for any number of files, so a bulk change costs one pass.
create or replace function private.refresh_files(p_ids uuid[])
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  with latest as (
    select distinct on (v.file_id) v.*
      from public.file_versions v
     where v.file_id = any(p_ids)
     order by v.file_id, (v.archived_at is null) desc, v.version desc
  ),
  counted as (
    select v.file_id, count(*) filter (where v.archived_at is null)::int as live, max(v.archived_at) as last_removed
      from public.file_versions v
     where v.file_id = any(p_ids)
     group by v.file_id
  ),
  shown as (
    select l.file_id,
           case when c.live > 0 then l.id end as latest_version_id, l.version, c.live as version_count, l.file_name, l.content_type,
           l.size_bytes, l.document_type, l.status, l.reference, l.effective_from, l.effective_to, l.note, l.approval_state,
           l.on_hold, l.retain_until, l.uploaded_by, l.created_at, l.updated_at,
           case when c.live = 0 then c.last_removed end as archived_at
      from latest l join counted c on c.file_id = l.file_id
  )
  update public.files f
     set latest_version_id = s.latest_version_id, version = s.version, version_count = s.version_count, file_name = s.file_name,
         content_type = s.content_type, size_bytes = s.size_bytes, document_type = s.document_type, status = s.status,
         reference = s.reference, effective_from = s.effective_from, effective_to = s.effective_to, note = s.note,
         approval_state = s.approval_state, on_hold = s.on_hold, retain_until = s.retain_until,
         version_uploaded_by = s.uploaded_by, version_created_at = s.created_at, updated_at = s.updated_at, archived_at = s.archived_at
    from shown s
   where f.id = s.file_id
     and (f.latest_version_id, f.version, f.version_count, f.file_name, f.content_type, f.size_bytes, f.document_type, f.status,
          f.reference, f.effective_from, f.effective_to, f.note, f.approval_state, f.on_hold, f.retain_until,
          f.version_uploaded_by, f.version_created_at, f.updated_at, f.archived_at)
         is distinct from
         (s.latest_version_id, s.version, s.version_count, s.file_name, s.content_type, s.size_bytes, s.document_type, s.status,
          s.reference, s.effective_from, s.effective_to, s.note, s.approval_state, s.on_hold, s.retain_until,
          s.uploaded_by, s.created_at, s.updated_at, s.archived_at);

  -- A file whose last version was deleted goes with it.
  delete from public.files f
   where f.id = any(p_ids)
     and not exists (select 1 from public.file_versions v where v.file_id = f.id);
end;
$$;
revoke execute on function private.refresh_files(uuid[]) from public, anon, authenticated;

select private.refresh_files(array(select id from public.files));

-- Each change to versions refreshes their files once, for the whole statement.
create or replace function private.file_versions_changed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  if tg_op = 'INSERT' then
    perform private.refresh_files(array(select distinct file_id from new_rows));
  elsif tg_op = 'UPDATE' then
    perform private.refresh_files(array(select file_id from new_rows union select file_id from old_rows));
  else
    perform private.refresh_files(array(select distinct file_id from old_rows));
  end if;
  return null;
end;
$$;
revoke execute on function private.file_versions_changed() from public, anon, authenticated;

create trigger file_versions_inserted after insert on public.file_versions
  referencing new table as new_rows for each statement execute function private.file_versions_changed();
create trigger file_versions_updated after update on public.file_versions
  referencing old table as old_rows new table as new_rows for each statement execute function private.file_versions_changed();
create trigger file_versions_deleted after delete on public.file_versions
  referencing old table as old_rows for each statement execute function private.file_versions_changed();

-- ---------------------------------------------------------------- one live name a place

-- Clashes that crept in since names were made unique get " (2)", " (3)" before
-- the extension, on the latest live version, so the index can go on.
with ranked as (
  select f.id, f.latest_version_id, f.file_name,
         row_number() over (partition by coalesce(f.folder_id, f.engagement_id, f.client_id), lower(f.file_name)
                            order by f.created_at, f.id) as n
    from public.files f
   where f.archived_at is null
)
update public.file_versions v
   set file_name = case when r.file_name ~ '\.[^.]+$'
                        then regexp_replace(r.file_name, '(\.[^.]+)$', ' (' || r.n || ')\1')
                        else r.file_name || ' (' || r.n || ')' end
  from ranked r
 where v.id = r.latest_version_id and r.n > 1;

-- Its folder, else its engagement, else its client: one live file of a name there.
create unique index files_live_name on public.files (coalesce(folder_id, engagement_id, client_id), lower(file_name))
  where archived_at is null;

-- ---------------------------------------------------------------- indexes

-- A team's list, newest first, read in order. A client, record or folder holds
-- few enough files that its own index and a sort do; these also serve the
-- foreign keys, for deletes that cascade or set null.
create index files_team_newest on public.files (team_id, version_created_at desc, latest_version_id) where archived_at is null;
create index files_client on public.files (client_id);
create index files_engagement on public.files (engagement_id);
create index files_folder on public.files (folder_id);
create index files_uploaded_by on public.files (uploaded_by);
-- Waiting for approval, and retention that has come up for review.
create index files_pending on public.files (team_id) where approval_state = 'pending' and archived_at is null;
create index files_retain_until on public.files (retain_until) where retain_until is not null and not on_hold;
-- Search: any part of a name, a reference or a note.
create index files_name_trgm on public.files using gin (file_name extensions.gin_trgm_ops) where archived_at is null;
create index files_reference_trgm on public.files using gin (reference extensions.gin_trgm_ops) where archived_at is null and reference is not null;
create index files_note_trgm on public.files using gin (note extensions.gin_trgm_ops) where archived_at is null and note is not null;

-- A file's versions come from the unique (file_id, version).
create index file_versions_removed on public.file_versions (archived_at desc, id) where archived_at is not null;
create index file_versions_pending on public.file_versions (id) where approval_state = 'pending';
create index file_versions_newest on public.file_versions (created_at desc);
create index file_versions_retain_until on public.file_versions (retain_until) where retain_until is not null and not on_hold;
create index file_versions_document_type on public.file_versions (document_type);
-- The people columns: each points at a login, and deleting one checks them all.
create index file_versions_uploaded_by on public.file_versions (uploaded_by);
create index file_versions_archived_by on public.file_versions (archived_by);
create index file_versions_updated_by on public.file_versions (updated_by);
create index file_versions_submitted_by on public.file_versions (submitted_by);
create index file_versions_decided_by on public.file_versions (decided_by);
create index file_versions_decided_for on public.file_versions (decided_for);
create index file_versions_hold_by on public.file_versions (hold_by);

-- ---------------------------------------------------------------- the tables that name a file

-- Rows about a file go with it. Nothing points at a family that is gone today,
-- but a stray one would stop the key going on, so any is cleared first.
delete from public.document_access a where a.family_id is not null and not exists (select 1 from public.files f where f.id = a.family_id);
delete from public.document_shares s where s.family_id is not null and not exists (select 1 from public.files f where f.id = s.family_id);
delete from public.document_checkouts k where not exists (select 1 from public.files f where f.id = k.family_id);
delete from public.document_approvals a where not exists (select 1 from public.file_versions v where v.id = a.document_id);
alter table public.document_access add constraint document_access_family_fkey
  foreign key (family_id) references public.files (id) on delete cascade;
alter table public.document_shares add constraint document_shares_family_fkey
  foreign key (family_id) references public.files (id) on delete cascade;
alter table public.document_checkouts add constraint document_checkouts_family_fkey
  foreign key (family_id) references public.files (id) on delete cascade;
-- This replaces the clear_document_approvals triggers.
alter table public.document_approvals add constraint document_approvals_version_fkey
  foreign key (document_id) references public.file_versions (id) on delete cascade;
create index document_approvals_document on public.document_approvals (document_id);

-- ---------------------------------------------------------------- the old tables, set aside

-- The register and the functions over the old tables go now; the next
-- migrations make them again over the new ones.
drop function if exists public.register_column_values;
drop function if exists public.register_under(uuid, uuid);
drop function if exists public.folder_paths_for(uuid, uuid[]);
drop function if exists public.register_for(uuid);
drop function if exists public.document_marks_for(uuid, uuid[]);
drop view if exists public.document_register;

alter table public.client_documents rename to client_documents_old;
alter table public.engagement_documents rename to engagement_documents_old;
-- Inert copies: nothing fires on them and nothing cascades into them.
drop trigger if exists clear_document_approvals on public.client_documents_old;
drop trigger if exists inherit_document_restriction on public.client_documents_old;
drop trigger if exists log_sync on public.client_documents_old;
drop trigger if exists notify_invalidate on public.client_documents_old;
drop trigger if exists retained_document_guard on public.client_documents_old;
drop trigger if exists clear_document_approvals on public.engagement_documents_old;
drop trigger if exists inherit_document_restriction on public.engagement_documents_old;
drop trigger if exists log_sync on public.engagement_documents_old;
drop trigger if exists notify_invalidate on public.engagement_documents_old;
drop trigger if exists retained_document_guard on public.engagement_documents_old;
alter table public.client_documents_old drop constraint if exists client_documents_client_id_fkey;
alter table public.client_documents_old drop constraint if exists client_documents_folder_id_fkey;
alter table public.engagement_documents_old drop constraint if exists engagement_documents_engagement_id_fkey;
alter table public.engagement_documents_old drop constraint if exists engagement_documents_folder_id_fkey;
drop function if exists public.clear_document_approvals();
drop function if exists public.inherit_document_restriction();

-- ---------------------------------------------------------------- the register

-- Every version, with its file's place, in the shape the functions read: the
-- same columns as before, now from one join and no window. is_latest and
-- version_count come from the file's row. The columns after uploaded_by_name
-- are new.
create view public.document_register
with (security_invoker = true)
as
select case when f.engagement_id is null then 'client' else 'engagement' end as record,
       v.id,
       coalesce(f.engagement_id, f.client_id) as record_id,
       f.client_id,
       coalesce(e.name, c.name) as record_name,
       t.name as work_type,
       f.team_id,
       coalesce(e.archived_at, c.archived_at) as record_archived_at,
       v.file_name, v.content_type, v.size_bytes, v.uploaded_by, v.created_at, v.document_type, v.status, v.reference,
       v.effective_from, v.effective_to, v.note,
       f.id as family_id,
       v.version, v.archived_at, v.archived_by, v.updated_at, v.updated_by,
       v.approval_state, v.submitted_by, v.submitted_at, v.decided_by, v.decided_for, v.decided_at,
       v.decision_comment, v.on_hold, v.retain_until, f.folder_id, v.custom, f.restricted,
       c.name as client_name,
       v.id = f.latest_version_id as is_latest,
       f.version_count::bigint as version_count,
       p.full_name as uploaded_by_name,
       f.uploaded_by as file_uploaded_by,
       f.engagement_id,
       f.access_by_admin,
       v.decided_for_group
  from public.file_versions v
  join public.files f on f.id = v.file_id
  join public.clients c on c.id = f.client_id
  left join public.engagements e on e.id = f.engagement_id
  left join public.engagement_types t on t.id = e.engagement_type_id
  left join public.profiles p on p.id = v.uploaded_by;

-- ---------------------------------------------------------------- the rules that used the old tables

-- A held or retained version is never deleted, nor one under a held client or
-- engagement. It reads those tables whoever asks.
create or replace function public.retained_document_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  place_held boolean;
begin
  if old.on_hold then
    raise exception 'This document is on hold and cannot be deleted.';
  end if;
  if old.retain_until is not null and old.retain_until > public.app_today() then
    raise exception 'This document is retained until % and cannot be deleted.', old.retain_until;
  end if;
  select coalesce(e.on_hold, false) or c.on_hold into place_held
    from public.files f
    join public.clients c on c.id = f.client_id
    left join public.engagements e on e.id = f.engagement_id
   where f.id = old.file_id;
  if coalesce(place_held, false) then
    raise exception 'This document''s client or engagement is on hold, so it cannot be deleted.';
  end if;
  return old;
end;
$$;
revoke execute on function public.retained_document_guard() from public, anon, authenticated;
create trigger retained_document_guard before delete on public.file_versions
  for each row execute function public.retained_document_guard();

-- Deleting a file deletes its versions by cascade, by which time the file's row
-- is gone and the check above can't find its place, so the file is checked first.
create or replace function public.retained_file_guard()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  place_held boolean;
begin
  if exists (select 1 from public.file_versions v
              where v.file_id = old.id and (v.on_hold or (v.retain_until is not null and v.retain_until > public.app_today()))) then
    raise exception 'This document is on hold or retained and cannot be deleted.';
  end if;
  select coalesce(e.on_hold, false) or c.on_hold into place_held
    from public.clients c left join public.engagements e on e.id = old.engagement_id
   where c.id = old.client_id;
  if coalesce(place_held, false) then
    raise exception 'This document''s client or engagement is on hold, so it cannot be deleted.';
  end if;
  return old;
end;
$$;
revoke execute on function public.retained_file_guard() from public, anon, authenticated;
create trigger retained_file_guard before delete on public.files
  for each row execute function public.retained_file_guard();

-- Moving a file takes every version with it and starts its approval and
-- retention again, so no version may be held or still retained. It is one row
-- now, whichever record it goes to. p_from is the record it is on.
create or replace function public.move_document_family(
  p_family uuid,
  p_from text,
  p_to text,
  p_to_id uuid,
  p_folder uuid
)
returns void
language plpgsql
set search_path = ''
as $$
declare
  to_client uuid;
begin
  if p_from not in ('client', 'engagement') or p_to not in ('client', 'engagement') then
    raise exception 'Invalid record.';
  end if;
  if not exists (select 1 from public.files f where f.id = p_family
                    and (case when f.engagement_id is null then 'client' else 'engagement' end) = p_from) then
    raise exception 'No such document.';
  end if;
  if exists (select 1 from public.file_versions v
              where v.file_id = p_family and (v.on_hold or v.retain_until > public.app_today())) then
    raise exception 'A held or retained file stays where it is filed.';
  end if;
  to_client := case when p_to = 'client' then p_to_id else (select e.client_id from public.engagements e where e.id = p_to_id) end;
  if to_client is null then
    raise exception 'Invalid record.';
  end if;

  delete from public.document_approvals a using public.file_versions v where v.file_id = p_family and a.document_id = v.id;
  update public.file_versions
     set approval_state = 'none', decided_for_group = false, submitted_by = null, submitted_at = null, decided_by = null,
         decided_for = null, decided_at = null, decision_comment = null, retain_until = null
   where file_id = p_family;
  update public.files
     set client_id = to_client, engagement_id = case when p_to = 'engagement' then p_to_id end, folder_id = p_folder
   where id = p_family;
  if p_from <> p_to then
    -- Its history and its check-out follow it.
    update public.document_events set record = p_to where family_id = p_family and record = p_from;
    update public.document_checkouts set record = p_to where family_id = p_family;
  end if;
end;
$$;
revoke execute on function public.move_document_family(uuid, text, text, uuid, uuid) from public, anon, authenticated;

-- As before: every version goes, the disposal line is written with the file's team.
create or replace function public.dispose_document_family(
  p_record text,
  p_family_id uuid,
  p_file_name text,
  p_document_type text,
  p_client_name text,
  p_record_name text,
  p_retained_until date,
  p_reason text,
  p_by uuid,
  p_by_name text
)
returns text[]
language plpgsql
set search_path = ''
as $$
declare
  paths text[];
  team uuid;
begin
  select f.team_id, array(select v.storage_path from public.file_versions v where v.file_id = f.id)
    into team, paths
    from public.files f
   where f.id = p_family_id and (case when f.engagement_id is null then 'client' else 'engagement' end) = p_record;
  if paths is null or cardinality(paths) = 0 then
    raise exception 'No such document.';
  end if;
  -- Its versions, who it was shared with and who was added go with it.
  delete from public.files where id = p_family_id;

  insert into public.document_disposals
    (record, family_id, file_name, document_type, client_name, record_name, versions, retained_until, reason, disposed_by, disposed_by_name, team_id)
  values
    (p_record, p_family_id, p_file_name, p_document_type, p_client_name, p_record_name, cardinality(paths), p_retained_until, p_reason, p_by, p_by_name, team);
  return paths;
end;
$$;
revoke execute on function public.dispose_document_family(text, uuid, text, text, text, text, date, text, uuid, text) from public, anon, authenticated;

-- A category rename follows through to the files, by name as before.
create or replace function public.update_document_category(p_category_id uuid, p_name text, p_code text, p_is_active boolean, p_is_binding boolean, p_actor uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  v_old text;
begin
  select name into v_old from public.document_categories where id = p_category_id for update;
  if not found then
    return false;
  end if;
  update public.document_categories
     set name = p_name, code = p_code, is_active = p_is_active, is_binding = p_is_binding,
         updated_at = now(), updated_by = p_actor
   where id = p_category_id;
  if v_old <> p_name then
    update public.file_versions set document_type = p_name where document_type = v_old;
  end if;
  return true;
end;
$$;
revoke execute on function public.update_document_category(uuid, text, text, boolean, boolean, uuid) from public, anon, authenticated;

-- Uploads no row names, for the nightly sweep: as before, over the new table.
create or replace function public.unregistered_uploads(p_before timestamptz, p_limit integer)
returns table (bucket_id text, name text)
language sql
stable
set search_path = ''
as $$
  select o.bucket_id, o.name
    from storage.objects o
   where o.bucket_id in ('client-documents', 'engagement-documents', 'feature-request-documents')
     and o.created_at < p_before
     and not exists (select 1 from public.file_versions v where v.storage_path = o.name)
     and not exists (select 1 from public.feature_request_documents d where d.storage_path = o.name)
   order by o.created_at
   limit greatest(0, least(coalesce(p_limit, 0), 1000))
$$;
revoke execute on function public.unregistered_uploads(timestamptz, integer) from public, anon, authenticated;
grant execute on function public.unregistered_uploads(timestamptz, integer) to service_role;

-- Every change to files is announced, as the old tables were.
create trigger notify_invalidate after insert or update or delete on public.files
  for each statement execute function public.notify_invalidate();
