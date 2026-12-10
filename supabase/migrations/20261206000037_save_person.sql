-- A person's roles were replaced and then their profile saved, as two steps: a failure on the second left
-- new roles with the old details, and the person told the save had failed. Both now go in together.
-- p_profile holds only the columns to change, by column name; p_role_ids is null to leave the roles alone.
-- Returns false when there is no such person.
create or replace function public.save_person(p_user uuid, p_profile jsonb, p_role_ids uuid[], p_actor uuid)
returns boolean
language plpgsql
security definer
set search_path = ''
as $$
declare
  p jsonb := coalesce(p_profile, '{}'::jsonb);
begin
  update public.profiles
     set first_name = case when p ? 'first_name' then p ->> 'first_name' else first_name end,
         last_name = case when p ? 'last_name' then p ->> 'last_name' else last_name end,
         phone = case when p ? 'phone' then coalesce(p ->> 'phone', '') else phone end,
         country_code = case when p ? 'country_code' then coalesce(p ->> 'country_code', '') else country_code end,
         employing_entity_id = case when p ? 'employing_entity_id' then (p ->> 'employing_entity_id')::uuid else employing_entity_id end,
         delegate_id = case when p ? 'delegate_id' then (p ->> 'delegate_id')::uuid else delegate_id end,
         can_sign = case when p ? 'can_sign' then coalesce((p ->> 'can_sign')::boolean, false) else can_sign end,
         signing_limit = case when p ? 'signing_limit' then (p ->> 'signing_limit')::numeric else signing_limit end,
         expires_at = case when p ? 'expires_at' then (p ->> 'expires_at')::date else expires_at end,
         updated_by = p_actor
   where id = p_user;
  if not found then
    return false;
  end if;
  if p_role_ids is not null then
    delete from public.user_access_roles where user_id = p_user;
    insert into public.user_access_roles (user_id, role_id, created_by)
    select distinct p_user, r, p_actor from unnest(p_role_ids) as r;
  end if;
  return true;
end;
$$;
revoke execute on function public.save_person(uuid, jsonb, uuid[], uuid) from public, anon, authenticated;
grant execute on function public.save_person(uuid, jsonb, uuid[], uuid) to service_role;
