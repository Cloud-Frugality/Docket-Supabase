-- Taking a person out of some teams and adding them to others was two steps, so a failure between them
-- left them out of the old teams and not yet in the new. Both now happen together. A team they are
-- already in keeps the role they have there.
create or replace function public.change_person_teams(p_user uuid, p_add uuid[], p_remove uuid[], p_actor uuid)
returns void
language plpgsql
security definer
set search_path = ''
as $$
begin
  delete from public.team_members
   where user_id = p_user and team_id = any (coalesce(p_remove, '{}'));
  insert into public.team_members (team_id, user_id, role, created_by)
  select distinct t, p_user, 'member', p_actor from unnest(coalesce(p_add, '{}')) as t
  on conflict (team_id, user_id) do nothing;
end;
$$;
revoke execute on function public.change_person_teams(uuid, uuid[], uuid[], uuid) from public, anon, authenticated;
grant execute on function public.change_person_teams(uuid, uuid[], uuid[], uuid) to service_role;
