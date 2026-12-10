-- A file of a bulk upload is filed as still to be checked, and a job checks it. When that job was given
-- up on (its worker died three times, or it failed for a reason that was not one file's), or was never
-- queued, its files stayed "still being checked" for good: nobody could open them. This settles them:
-- every version still waiting after fifteen minutes that no job waiting or running names is refused,
-- as a file that fails a check is. It gives back what was settled, so the function can remove the stored
-- objects and write the history lines. The fifteen minutes leave room for an upload still being filed.
create index if not exists file_versions_unchecked on public.file_versions (created_at) where inspection = 'pending';

create or replace function public.refuse_unchecked_uploads(p_note text, p_limit integer default 200)
returns table (version_id uuid, family_id uuid, name text, path text, record text)
language sql
set search_path = ''
as $$
  with stuck as (
    select v.id
      from public.file_versions v
     where v.inspection = 'pending' and v.created_at < now() - interval '15 minutes'
       and not exists (select 1 from public.jobs j
                        where j.kind = 'inspect_uploads' and j.state in ('queued', 'running')
                          and j.payload -> 'versionIds' ? v.id::text)
     order by v.created_at
     limit greatest(1, least(coalesce(p_limit, 200), 1000))
       for update of v skip locked
  ),
  settled as (
    update public.file_versions v
       set inspection = 'refused', inspection_note = p_note
      from stuck s
     where v.id = s.id
    returning v.id, v.file_id, v.file_name, v.storage_path
  )
  select s.id, s.file_id, s.file_name, s.storage_path, case when f.engagement_id is null then 'client' else 'engagement' end
    from settled s join public.files f on f.id = s.file_id
$$;
revoke execute on function public.refuse_unchecked_uploads(text, integer) from public, anon, authenticated;
grant execute on function public.refuse_unchecked_uploads(text, integer) to service_role;
