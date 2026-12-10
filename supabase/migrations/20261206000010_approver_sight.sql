-- A waiting file went to its approvers whether or not they could open it. One in a locked folder its
-- approvers were not added to, or one sent to an organisation's group with members outside the file's
-- team, then waited for good: the people asked got "not found", and nobody else was asked because the
-- pool was not empty. This says which of the people named see which of the files, by the one visibility
-- rule, so the routing can leave out whoever can't (a disabled person sees nothing, so they go too).
create or replace function public.approver_sight(p_versions uuid[], p_users uuid[])
returns table (version_id uuid, user_id uuid)
language sql
stable
set search_path = ''
as $$
  select v.id, u.id
    from unnest(p_users) as u (id)
   cross join lateral private.access_context(u.id) c
    join public.file_versions v on v.id = any(p_versions)
    join public.files f on f.id = v.file_id
   where private.sees(c, f.team_id, f.path, f.lock_root, f.uploaded_by)
$$;
revoke execute on function public.approver_sight(uuid[], uuid[]) from public, anon, authenticated;
grant execute on function public.approver_sight(uuid[], uuid[]) to service_role;
