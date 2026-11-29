-- A disposal line says whose team the file was, so each team reads its own
-- lines and not another's. No foreign key: the line outlives its team, and a
-- cascade would be an update, which the guard refuses.
alter table public.document_disposals add column team_id uuid;
create index document_disposals_team on public.document_disposals (team_id, disposed_at desc);

-- The lines already here have no team. The sync log has kept the team of every
-- deleted file since it began, so those are filled from it. A line older than
-- the log stays without one, and only global admins read it. The guard is set
-- aside for this one update and put straight back.
alter table public.document_disposals disable trigger document_disposals_guard;
update public.document_disposals d
   set team_id = (
     select s.team_id
       from public.sync_log s
      where s.kind = 'file' and s.action = 'deleted' and s.item_id = d.family_id and s.team_id is not null
      order by s.id desc
      limit 1
   )
 where d.team_id is null;
alter table public.document_disposals enable trigger document_disposals_guard;

-- As before, and the line now carries the file's team: its client's, or its
-- engagement's, read before the rows go.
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
  if p_record = 'client' then
    select c.team_id into team
      from public.client_documents d join public.clients c on c.id = d.client_id
     where d.family_id = p_family_id
     limit 1;
    with gone as (delete from public.client_documents where family_id = p_family_id returning storage_path)
    select array_agg(storage_path) into paths from gone;
  else
    select e.team_id into team
      from public.engagement_documents d join public.engagements e on e.id = d.engagement_id
     where d.family_id = p_family_id
     limit 1;
    with gone as (delete from public.engagement_documents where family_id = p_family_id returning storage_path)
    select array_agg(storage_path) into paths from gone;
  end if;
  if paths is null then
    raise exception 'No such document.';
  end if;

  -- Who could see it no longer matters.
  delete from public.document_access where family_id = p_family_id;
  delete from public.document_shares where family_id = p_family_id;

  insert into public.document_disposals
    (record, family_id, file_name, document_type, client_name, record_name, versions, retained_until, reason, disposed_by, disposed_by_name, team_id)
  values
    (p_record, p_family_id, p_file_name, p_document_type, p_client_name, p_record_name, cardinality(paths), p_retained_until, p_reason, p_by, p_by_name, team);
  return paths;
end;
$$;
revoke execute on function public.dispose_document_family(text, uuid, text, text, text, text, date, text, uuid, text) from public, anon, authenticated;
