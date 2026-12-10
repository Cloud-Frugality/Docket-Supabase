-- A hold and a retention date are the file's, not one version's. A file's row showed only its newest
-- version's, so a new version hid a hold or a retention on an older one: the file left the On Hold or
-- Retained filter and the Retention page, while the older version still stopped it being moved or deleted.
-- Now the row shows a file as held when any version is, and retained until the latest day any version is,
-- and a new version of a held file is held too. refresh_files is otherwise as 20261205000003 left it, and
-- insert_document as 20261129000052 left it.

CREATE OR REPLACE FUNCTION private.refresh_files(p_ids uuid[])
 RETURNS void
 LANGUAGE plpgsql
 SECURITY DEFINER
 SET search_path TO ''
AS $function$
begin
  with latest as (
    select distinct on (v.file_id) v.*
      from public.file_versions v
     where v.file_id = any(p_ids)
     order by v.file_id, (v.archived_at is null) desc, v.version desc
  ),
  counted as (
    -- Every version counts towards a hold and retention, as the guards on moving and deleting look at them all.
    select v.file_id, count(*) filter (where v.archived_at is null)::int as live, max(v.archived_at) as last_removed,
           coalesce(bool_or(v.on_hold), false) as on_hold, max(v.retain_until) as retain_until
      from public.file_versions v
     where v.file_id = any(p_ids)
     group by v.file_id
  ),
  shown as (
    select l.file_id,
           case when c.live > 0 then l.id end as latest_version_id, l.version, c.live as version_count, l.file_name, l.content_type,
           l.size_bytes, l.category_id, l.status, l.reference, l.effective_from, l.effective_to, l.note, l.approval_state,
           c.on_hold, c.retain_until, l.uploaded_by, l.created_at, l.updated_at, coalesce(l.custom, '{}'::jsonb) as custom,
           case when c.live = 0 then c.last_removed end as archived_at
      from latest l join counted c on c.file_id = l.file_id
  )
  update public.files f
     set latest_version_id = s.latest_version_id, version = s.version, version_count = s.version_count, file_name = s.file_name,
         content_type = s.content_type, size_bytes = s.size_bytes, category_id = s.category_id, status = s.status,
         reference = s.reference, effective_from = s.effective_from, effective_to = s.effective_to, note = s.note,
         approval_state = s.approval_state, on_hold = s.on_hold, retain_until = s.retain_until,
         version_uploaded_by = s.uploaded_by, version_created_at = s.created_at, updated_at = s.updated_at, archived_at = s.archived_at,
         custom = s.custom
    from shown s
   where f.id = s.file_id
     and (f.latest_version_id, f.version, f.version_count, f.file_name, f.content_type, f.size_bytes, f.category_id, f.status,
          f.reference, f.effective_from, f.effective_to, f.note, f.approval_state, f.on_hold, f.retain_until,
          f.version_uploaded_by, f.version_created_at, f.updated_at, f.archived_at, f.custom)
         is distinct from
         (s.latest_version_id, s.version, s.version_count, s.file_name, s.content_type, s.size_bytes, s.category_id, s.status,
          s.reference, s.effective_from, s.effective_to, s.note, s.approval_state, s.on_hold, s.retain_until,
          s.uploaded_by, s.created_at, s.updated_at, s.archived_at, s.custom);

  -- A file whose last version was deleted goes with it.
  delete from public.files f
   where f.id = any(p_ids)
     and not exists (select 1 from public.file_versions v where v.file_id = f.id);
end;
$function$;

create or replace function public.insert_document(p_record text, p_record_id uuid, p_folder uuid, p_family uuid, p_row jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  file uuid := p_family;
  version_id uuid;
  category uuid;
  held public.file_versions%rowtype;
begin
  if p_record not in ('client', 'engagement') then
    raise exception 'Invalid record.';
  end if;
  -- The category arrives by name, as the app sends it, and is kept by id.
  select c.id into category from public.document_categories c where c.name = coalesce(p_row ->> 'document_type', 'Other');
  if category is null then
    raise exception 'Unknown document category.';
  end if;
  if file is null then
    insert into public.files (id, client_id, engagement_id, folder_id, uploaded_by, file_name)
    values (gen_random_uuid(),
            case when p_record = 'client' then p_record_id else (select e.client_id from public.engagements e where e.id = p_record_id) end,
            case when p_record = 'engagement' then p_record_id end,
            p_folder, (p_row ->> 'uploaded_by')::uuid, p_row ->> 'file_name')
    returning id into file;
  else
    -- A hold is the file's, so a new version of a held file is held from the start.
    select v.* into held from public.file_versions v where v.file_id = file and v.on_hold order by v.hold_at desc nulls last limit 1;
  end if;
  -- One above the highest version, removed ones included, so a number is never reused.
  insert into public.file_versions (file_id, version, file_name, content_type, size_bytes, storage_path, uploaded_by, category_id, status,
                                    reference, effective_from, effective_to, note, custom, inspection, on_hold, hold_by, hold_at)
  values (file,
          (select coalesce(max(v.version), 0) + 1 from public.file_versions v where v.file_id = file),
          p_row ->> 'file_name', p_row ->> 'content_type', (p_row ->> 'size_bytes')::bigint, p_row ->> 'storage_path',
          (p_row ->> 'uploaded_by')::uuid, category, coalesce(p_row ->> 'status', 'Final'),
          p_row ->> 'reference', (p_row ->> 'effective_from')::date, (p_row ->> 'effective_to')::date, p_row ->> 'note',
          coalesce(p_row -> 'custom', '{}'::jsonb), coalesce(p_row ->> 'inspection', 'passed'),
          coalesce(held.on_hold, false), held.hold_by, held.hold_at)
  returning id into version_id;
  return jsonb_build_object('id', version_id, 'family_id', file);
end;
$$;
revoke execute on function public.insert_document(text, uuid, uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.insert_document(text, uuid, uuid, uuid, jsonb) to service_role;

-- Files already caught out: every version of a held file is held, and each such file's row is read again.
update public.file_versions v
   set on_hold = true, hold_by = h.hold_by, hold_at = h.hold_at
  from (select distinct on (x.file_id) x.file_id, x.hold_by, x.hold_at
          from public.file_versions x
         where x.on_hold
         order by x.file_id, x.hold_at desc nulls last) h
 where v.file_id = h.file_id and not v.on_hold;

select private.refresh_files(array(select distinct v.file_id from public.file_versions v where v.on_hold or v.retain_until is not null));
