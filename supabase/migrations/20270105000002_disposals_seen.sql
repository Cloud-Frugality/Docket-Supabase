-- The disposal record went by team alone, so a line about a file in a restricted client, engagement or folder
-- (its name, its client's and engagement's, the reason given) reached people of the team who were never let
-- in. A line now keeps where its file sat and who uploaded it, and is read through disposals_for, which asks
-- private.sees as every other read of a file does, with Documents Own narrowed as register_for narrows it.
-- A line written before this has no place: only its team's admins and global admins read it, as nobody can
-- say now what restricted it. The lines of the last week are filled from deleted_files, which still knows.
alter table public.document_disposals
  add column if not exists path uuid[],
  add column if not exists lock_root uuid,
  add column if not exists uploaded_by uuid;

-- The record is permanent, so its guard is set aside for this one fill and put straight back.
alter table public.document_disposals disable trigger document_disposals_guard;
update public.document_disposals d
   set path = g.path, lock_root = g.lock_root, uploaded_by = g.uploaded_by
  from public.deleted_files g
 where g.id = d.family_id and d.path is null;
alter table public.document_disposals enable trigger document_disposals_guard;

-- As before, and the line keeps the file's place, its lock and its first uploader, read before the rows go.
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
  place uuid[];
  lock uuid;
  uploader uuid;
begin
  select f.team_id, f.path, f.lock_root, f.uploaded_by, array(select v.storage_path from public.file_versions v where v.file_id = f.id)
    into team, place, lock, uploader, paths
    from public.files f
   where f.id = p_family_id and (case when f.engagement_id is null then 'client' else 'engagement' end) = p_record;
  if paths is null or cardinality(paths) = 0 then
    raise exception 'No such document.';
  end if;
  -- Its versions, who it was shared with and who was added go with it.
  delete from public.files where id = p_family_id;

  insert into public.document_disposals
    (record, family_id, file_name, document_type, client_name, record_name, versions, retained_until, reason, disposed_by, disposed_by_name, team_id,
     path, lock_root, uploaded_by)
  values
    (p_record, p_family_id, p_file_name, p_document_type, p_client_name, p_record_name, cardinality(paths), p_retained_until, p_reason, p_by, p_by_name, team,
     place, lock, uploader);
  return paths;
end;
$$;
revoke execute on function public.dispose_document_family(text, uuid, text, text, text, text, date, text, uuid, text) from public, anon, authenticated;

-- The disposal lines this person may read: those about a file they could have seen, by the one rule. Plain SQL
-- with no search_path, as register_for is, so PostgREST's filters, paging and count go inside it.
create or replace function public.disposals_for(p_user uuid, p_own boolean default false)
returns setof public.document_disposals
language sql
stable
as $$
  select d.*
    from private.access_context(p_user) c, public.document_disposals d
   where case
           when d.path is null then c.active and (c.global_admin or d.team_id = any(c.admin_team_ids))
           else private.sees(c, d.team_id, d.path, d.lock_root, d.uploaded_by)
                and (not p_own or d.uploaded_by = c.user_id or d.path && (c.added_ids || c.shared_ids))
         end
$$;
revoke execute on function public.disposals_for(uuid, boolean) from public, anon, authenticated;
grant execute on function public.disposals_for(uuid, boolean) to service_role;
