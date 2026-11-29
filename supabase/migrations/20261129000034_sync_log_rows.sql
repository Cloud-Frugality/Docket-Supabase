-- The sync log, fit to feed a folder sync: each line carries the team, the
-- parent and the name from the row itself, so a line written while a client is
-- being deleted still has its team; files are logged from their own table, so
-- moving one between a client and an engagement is one "moved"; and shares and
-- team membership are logged, since both change what someone sees.

alter table public.sync_log add column parent_id uuid;
alter table public.sync_log add column name text;
alter table public.sync_log drop constraint if exists sync_log_kind_check;
alter table public.sync_log add constraint sync_log_kind_check
  check (kind in ('client', 'engagement', 'folder', 'file', 'access', 'share', 'member'));

create or replace function public.log_sync()
returns trigger
language plpgsql
security definer
set search_path = ''
as $$
declare
  row_now jsonb := case when tg_op = 'DELETE' then to_jsonb(old) else to_jsonb(new) end;
  row_before jsonb := case when tg_op = 'INSERT' then null else to_jsonb(old) end;
  item_kind text;
  item uuid;
  team uuid;
  parent uuid;
  label text;
  what text;
begin
  item_kind := case tg_table_name
    when 'clients' then 'client' when 'engagements' then 'engagement' when 'document_folders' then 'folder'
    when 'files' then 'file' when 'document_access' then 'access' when 'document_shares' then 'share'
    when 'team_members' then 'member' end;

  if item_kind in ('access', 'share') then
    -- What is shared or who is added hangs on an item; its team is read from it while it is there.
    item := coalesce(row_now ->> 'client_id', row_now ->> 'engagement_id', row_now ->> 'folder_id', row_now ->> 'family_id')::uuid;
    team := coalesce(
      (select c.team_id from public.clients c where c.id = item),
      (select e.team_id from public.engagements e where e.id = item),
      (select d.team_id from public.document_folders d where d.id = item),
      (select f.team_id from public.files f where f.id = item));
  elsif item_kind = 'member' then
    item := (row_now ->> 'user_id')::uuid;
    team := (row_now ->> 'team_id')::uuid;
  else
    item := (row_now ->> 'id')::uuid;
    team := (row_now ->> 'team_id')::uuid;
    parent := case item_kind
      when 'client' then (row_now ->> 'team_id')::uuid
      when 'engagement' then (row_now ->> 'client_id')::uuid
      when 'folder' then coalesce(row_now ->> 'parent_id', row_now ->> 'engagement_id', row_now ->> 'client_id')::uuid
      else coalesce(row_now ->> 'folder_id', row_now ->> 'engagement_id', row_now ->> 'client_id')::uuid end;
    label := coalesce(row_now ->> 'name', row_now ->> 'file_name');
  end if;

  what := case
    when item_kind = 'access' then 'locked'
    when tg_op = 'INSERT' then 'created'
    when tg_op = 'DELETE' then 'deleted'
    when item_kind in ('share', 'member') then 'changed'
    when row_now -> 'restricted' is distinct from row_before -> 'restricted' then 'locked'
    when row_before ->> 'archived_at' is null and row_now ->> 'archived_at' is not null then 'removed'
    when row_before ->> 'archived_at' is not null and row_now ->> 'archived_at' is null then 'restored'
    when coalesce(row_now ->> 'name', row_now ->> 'file_name') is distinct from coalesce(row_before ->> 'name', row_before ->> 'file_name') then 'renamed'
    when row_now -> 'parent_id' is distinct from row_before -> 'parent_id'
      or row_now -> 'folder_id' is distinct from row_before -> 'folder_id'
      or row_now -> 'client_id' is distinct from row_before -> 'client_id'
      or row_now -> 'engagement_id' is distinct from row_before -> 'engagement_id' then 'moved'
    else 'changed'
  end;
  insert into public.sync_log (team_id, kind, item_id, action, parent_id, name) values (team, item_kind, item, what, parent, label);
  return null;
end;
$$;
revoke execute on function public.log_sync() from public, anon, authenticated;

-- A file's lines come from its own row. The columns its markers keep (path,
-- lock_root, team_id) are left out, so working those out again is not news:
-- the lock or move that caused it has its own line.
create trigger log_sync after insert or delete on public.files
  for each row execute function public.log_sync();
create trigger log_sync_update after update of client_id, engagement_id, folder_id, restricted, access_by_admin, latest_version_id,
  version, version_count, file_name, content_type, size_bytes, document_type, status, reference, effective_from, effective_to, note,
  approval_state, on_hold, retain_until, updated_at, archived_at on public.files
  for each row execute function public.log_sync();
create trigger log_sync after insert or update or delete on public.document_shares
  for each row execute function public.log_sync();
create trigger log_sync after insert or update or delete on public.team_members
  for each row execute function public.log_sync();

-- The same for engagements and folders: their markers are left out.
drop trigger if exists log_sync on public.engagements;
create trigger log_sync after insert or delete on public.engagements
  for each row execute function public.log_sync();
create trigger log_sync_update after update of client_id, name, status, country_code, start_date, end_date, archived_at, archived_by,
  team_id, engagement_type_id, reference, description, updated_at, updated_by, our_entity_id, client_entity_id, restricted, on_hold
  on public.engagements
  for each row execute function public.log_sync();
drop trigger if exists log_sync on public.document_folders;
create trigger log_sync after insert or delete on public.document_folders
  for each row execute function public.log_sync();
create trigger log_sync_update after update of client_id, engagement_id, parent_id, name, restricted on public.document_folders
  for each row execute function public.log_sync();
