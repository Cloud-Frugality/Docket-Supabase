-- How many live files each team, client, record (a client's own files or an
-- engagement's) and folder holds, kept by a trigger so a total never means
-- counting the files. Only files a plain team member sees are counted: live
-- (not every version in the bin) and under no lock. So a count never gives a
-- locked file away; whoever sees more adds the few locked files they see.

create table public.file_counts (
  kind text not null check (kind in ('team', 'client', 'record', 'folder')),
  id uuid not null,
  files integer not null default 0,
  primary key (kind, id)
);
-- Read and written by the functions only, so no policies.
alter table public.file_counts enable row level security;

-- A changed file takes one off where it was counted and adds one where it now is.
create or replace function private.file_counts_changed()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  with moved as (
    select o.team_id, o.client_id, coalesce(o.engagement_id, o.client_id) as record_id, o.folder_id, -1 as n
      from old_rows o where o.archived_at is null and o.lock_root is null
    union all
    select n.team_id, n.client_id, coalesce(n.engagement_id, n.client_id), n.folder_id, 1
      from new_rows n where n.archived_at is null and n.lock_root is null
  ),
  keyed as (
    select 'team' as kind, team_id as id, n from moved
    union all select 'client', client_id, n from moved
    union all select 'record', record_id, n from moved
    union all select 'folder', folder_id, n from moved where folder_id is not null
  ),
  summed as (
    select kind, id, sum(n)::int as n from keyed group by kind, id having sum(n) <> 0
  )
  insert into public.file_counts (kind, id, files)
  select kind, id, n from summed
  on conflict (kind, id) do update set files = public.file_counts.files + excluded.files;
  return null;
end;
$$;
revoke execute on function private.file_counts_changed() from public, anon, authenticated;

-- A trigger with transition tables names one event, so inserts and deletes have their own.
create or replace function private.file_counts_inserted()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.file_counts (kind, id, files)
  select kind, id, n from (
    select 'team' as kind, team_id as id, count(*)::int as n from new_rows where archived_at is null and lock_root is null group by team_id
    union all select 'client', client_id, count(*)::int from new_rows where archived_at is null and lock_root is null group by client_id
    union all select 'record', coalesce(engagement_id, client_id), count(*)::int from new_rows where archived_at is null and lock_root is null group by 2
    union all select 'folder', folder_id, count(*)::int from new_rows where archived_at is null and lock_root is null and folder_id is not null group by folder_id
  ) x
  on conflict (kind, id) do update set files = public.file_counts.files + excluded.files;
  return null;
end;
$$;
revoke execute on function private.file_counts_inserted() from public, anon, authenticated;

create or replace function private.file_counts_deleted()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
begin
  insert into public.file_counts (kind, id, files)
  select kind, id, -n from (
    select 'team' as kind, team_id as id, count(*)::int as n from old_rows where archived_at is null and lock_root is null group by team_id
    union all select 'client', client_id, count(*)::int from old_rows where archived_at is null and lock_root is null group by client_id
    union all select 'record', coalesce(engagement_id, client_id), count(*)::int from old_rows where archived_at is null and lock_root is null group by 2
    union all select 'folder', folder_id, count(*)::int from old_rows where archived_at is null and lock_root is null and folder_id is not null group by folder_id
  ) x
  on conflict (kind, id) do update set files = public.file_counts.files + excluded.files;
  return null;
end;
$$;
revoke execute on function private.file_counts_deleted() from public, anon, authenticated;

create trigger file_counts_inserted after insert on public.files
  referencing new table as new_rows for each statement execute function private.file_counts_inserted();
create trigger file_counts_updated after update on public.files
  referencing old table as old_rows new table as new_rows for each statement execute function private.file_counts_changed();
create trigger file_counts_deleted after delete on public.files
  referencing old table as old_rows for each statement execute function private.file_counts_deleted();

-- Everything as it stands now.
insert into public.file_counts (kind, id, files)
select kind, id, n from (
  select 'team' as kind, team_id as id, count(*)::int as n from public.files where archived_at is null and lock_root is null group by team_id
  union all select 'client', client_id, count(*)::int from public.files where archived_at is null and lock_root is null group by client_id
  union all select 'record', coalesce(engagement_id, client_id), count(*)::int from public.files where archived_at is null and lock_root is null group by 2
  union all select 'folder', folder_id, count(*)::int from public.files where archived_at is null and lock_root is null and folder_id is not null group by folder_id
) x;
