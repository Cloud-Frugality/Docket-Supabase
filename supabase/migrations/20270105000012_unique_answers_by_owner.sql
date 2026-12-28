-- A unique answer is unique among the records whose form has that field: a team's own field among that team's
-- records, and a category's field among the files of that category. A team that takes another team's key no
-- longer clashes with that team's answers, nor learns from a refusal what they hold. p_team and p_category null
-- are the whole organisation, as before. The four-argument function stays for functions deployed before this.
create or replace function public.custom_answer_taken(p_where text, p_key text, p_value text, p_self uuid, p_team uuid, p_category uuid)
returns boolean
language sql
stable
security definer
set search_path = ''
as $$
  select case p_where
    when 'client' then exists (
      select 1 from public.clients c
      where lower(c.custom->>p_key) = lower(p_value) and (p_self is null or c.id <> p_self)
        and (p_team is null or c.team_id = p_team))
    when 'engagement' then exists (
      select 1 from public.engagements e
      where lower(e.custom->>p_key) = lower(p_value) and (p_self is null or e.id <> p_self)
        and (p_team is null or e.team_id = p_team))
    when 'folder' then exists (
      select 1 from public.document_folders d
      where lower(d.custom->>p_key) = lower(p_value) and (p_self is null or d.id <> p_self)
        and (p_team is null or d.team_id = p_team))
    when 'file' then exists (
      select 1 from public.files f
      join public.file_versions v on v.id = f.latest_version_id
      where lower(v.custom->>p_key) = lower(p_value) and (p_self is null or f.id <> p_self)
        and (p_team is null or f.team_id = p_team)
        and (p_category is null or v.category_id = p_category))
    else false
  end
$$;
revoke execute on function public.custom_answer_taken(text, text, text, uuid, uuid, uuid) from public, anon, authenticated;
grant execute on function public.custom_answer_taken(text, text, text, uuid, uuid, uuid) to service_role;
