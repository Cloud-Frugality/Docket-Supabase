-- Whether another client, engagement, folder or file already holds this answer to a form field, for a field
-- that must be unique (form-field-sets.ts, takenAnswer). A file is read by its latest version, so its own
-- earlier versions never count against it; p_self is the record being changed. Capitals are not told apart:
-- AB-1 and ab-1 are the same answer.
create or replace function public.custom_answer_taken(p_where text, p_key text, p_value text, p_self uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select case p_where
    when 'client' then exists (
      select 1 from public.clients c
      where lower(c.custom->>p_key) = lower(p_value) and (p_self is null or c.id <> p_self))
    when 'engagement' then exists (
      select 1 from public.engagements e
      where lower(e.custom->>p_key) = lower(p_value) and (p_self is null or e.id <> p_self))
    when 'folder' then exists (
      select 1 from public.document_folders d
      where lower(d.custom->>p_key) = lower(p_value) and (p_self is null or d.id <> p_self))
    when 'file' then exists (
      select 1 from public.files f
      join public.file_versions v on v.id = f.latest_version_id
      where lower(v.custom->>p_key) = lower(p_value) and (p_self is null or f.id <> p_self))
    else false
  end
$$;
revoke execute on function public.custom_answer_taken(text, text, text, uuid) from public, anon, authenticated;
grant execute on function public.custom_answer_taken(text, text, text, uuid) to service_role;
