-- The nightly recycle bin sweep deletes files for good, so each one gets its audit line in the same
-- transaction: if the line can't be written, nothing in that batch is deleted. sweep_bin as 20261129000053
-- left it, with that one step more. trim_history is not changed and never touches the audit log.

create or replace function public.sweep_bin(p_limit integer default 500)
returns table (bucket text, storage_path text)
language plpgsql
set search_path = ''
as $$
declare
  days integer;
  today date := public.app_today();
  ids uuid[];
begin
  select o.bin_retention_days into days from public.organisations o order by o.created_at limit 1;
  if days is null or days < 1 then
    return;
  end if;
  ids := array(
    select v.id
      from public.file_versions v
      join public.files f on f.id = v.file_id
      join public.clients c on c.id = f.client_id
      left join public.engagements e on e.id = f.engagement_id
     where v.archived_at is not null and v.archived_at < now() - make_interval(days => days)
       and not v.on_hold and (v.retain_until is null or v.retain_until <= today)
       and not c.on_hold and not coalesce(e.on_hold, false)
     order by v.archived_at
     limit greatest(1, least(coalesce(p_limit, 500), 1000))
       for update of v skip locked);
  if cardinality(ids) = 0 then
    return;
  end if;
  -- No actor: the history reads this as the automatic clean-up.
  insert into public.document_events (record, document_id, family_id, file_name, action, detail)
  select case when f.engagement_id is null then 'client' else 'engagement' end, v.id, v.file_id, v.file_name, 'deleted',
         format('After %s days in the recycle bin', days)
    from public.file_versions v join public.files f on f.id = v.file_id
   where v.id = any(ids);
  perform public.write_audit(null, 'deleted', 'file', v.file_id, v.file_name, format('After %s days in the recycle bin', days),
                             f.team_id, f.client_id, f.engagement_id)
     from public.file_versions v join public.files f on f.id = v.file_id
    where v.id = any(ids);
  return query
    select case when f.engagement_id is null then 'client-documents' else 'engagement-documents' end, v.storage_path
      from public.file_versions v join public.files f on f.id = v.file_id
     where v.id = any(ids);
  delete from public.file_versions v where v.id = any(ids);
end;
$$;
revoke execute on function public.sweep_bin(integer) from public, anon, authenticated;
grant execute on function public.sweep_bin(integer) to service_role;
