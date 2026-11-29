-- A bulk upload is filed first and checked afterwards. Each version says where
-- its check stands: 'passed' (every file so far, and every single upload, which
-- is still checked before it is filed), 'pending' (filed in bulk, waiting for
-- the worker) or 'refused' (the check found something; the stored object is
-- gone and the row stays so its uploader sees why, in inspection_note).

alter table public.file_versions
  add column inspection text not null default 'passed' check (inspection in ('passed', 'pending', 'refused')),
  add column inspection_note text;

-- The register carries both, at the end.
create or replace view public.document_register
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
       v.file_name, v.content_type, v.size_bytes, v.uploaded_by, v.created_at, dc.name as document_type, v.status, v.reference,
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
       v.decided_for_group,
       f.path,
       f.lock_root,
       v.category_id,
       v.inspection,
       v.inspection_note
  from public.file_versions v
  join public.files f on f.id = v.file_id
  join public.clients c on c.id = f.client_id
  join public.document_categories dc on dc.id = v.category_id
  left join public.engagements e on e.id = f.engagement_id
  left join public.engagement_types t on t.id = e.engagement_type_id
  left join public.profiles p on p.id = v.uploaded_by;

-- Filing an upload, as before; p_row may now say the version is still to be checked.
create or replace function public.insert_document(p_record text, p_record_id uuid, p_folder uuid, p_family uuid, p_row jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  file uuid := p_family;
  version_id uuid;
  category uuid;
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
  end if;
  -- One above the highest version, removed ones included, so a number is never reused.
  insert into public.file_versions (file_id, version, file_name, content_type, size_bytes, storage_path, uploaded_by, category_id, status,
                                    reference, effective_from, effective_to, note, custom, inspection)
  values (file,
          (select coalesce(max(v.version), 0) + 1 from public.file_versions v where v.file_id = file),
          p_row ->> 'file_name', p_row ->> 'content_type', (p_row ->> 'size_bytes')::bigint, p_row ->> 'storage_path',
          (p_row ->> 'uploaded_by')::uuid, category, coalesce(p_row ->> 'status', 'Final'),
          p_row ->> 'reference', (p_row ->> 'effective_from')::date, (p_row ->> 'effective_to')::date, p_row ->> 'note',
          coalesce(p_row -> 'custom', '{}'::jsonb), coalesce(p_row ->> 'inspection', 'passed'))
  returning id into version_id;
  return jsonb_build_object('id', version_id, 'family_id', file);
end;
$$;
revoke execute on function public.insert_document(text, uuid, uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.insert_document(text, uuid, uuid, uuid, jsonb) to service_role;
