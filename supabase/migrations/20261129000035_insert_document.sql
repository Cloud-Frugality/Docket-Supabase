-- Filing an upload: a new file and its first version, or the next version of
-- a file, in one transaction. A name already live in the place is refused by
-- files_live_name (23505), whether the file is new or a version renames it;
-- two versions numbered at once by the (file_id, version) key.
-- p_row holds the version's columns as the functions name them.
create or replace function public.insert_document(p_record text, p_record_id uuid, p_folder uuid, p_family uuid, p_row jsonb)
returns jsonb
language plpgsql
set search_path = ''
as $$
declare
  file uuid := p_family;
  version_id uuid;
begin
  if p_record not in ('client', 'engagement') then
    raise exception 'Invalid record.';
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
  insert into public.file_versions (file_id, version, file_name, content_type, size_bytes, storage_path, uploaded_by, document_type, status,
                                    reference, effective_from, effective_to, note, custom)
  values (file,
          (select coalesce(max(v.version), 0) + 1 from public.file_versions v where v.file_id = file),
          p_row ->> 'file_name', p_row ->> 'content_type', (p_row ->> 'size_bytes')::bigint, p_row ->> 'storage_path',
          (p_row ->> 'uploaded_by')::uuid, coalesce(p_row ->> 'document_type', 'Other'), coalesce(p_row ->> 'status', 'Final'),
          p_row ->> 'reference', (p_row ->> 'effective_from')::date, (p_row ->> 'effective_to')::date, p_row ->> 'note',
          coalesce(p_row -> 'custom', '{}'::jsonb))
  returning id into version_id;
  return jsonb_build_object('id', version_id, 'family_id', file);
end;
$$;
revoke execute on function public.insert_document(text, uuid, uuid, uuid, jsonb) from public, anon, authenticated;
grant execute on function public.insert_document(text, uuid, uuid, uuid, jsonb) to service_role;
